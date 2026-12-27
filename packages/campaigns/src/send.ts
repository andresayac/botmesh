/**
 * sendCampaign — plans a campaign and sends it with `bot.broadcast()`, settling every
 * queued delivery as soon as its outcome is known: accepted sends count (`sent`), final
 * failures and chats a hook skipped or the abort left pending release their slot
 * (`failed`). Each delivery is marked right before its send, so an interrupted run never
 * sends to the same person again by itself, and its reservations are renewed meanwhile. The per-chat FIFO is not involved (broadcast bypasses it); the bot's
 * `before`/`after('send')` hooks still run for every send.
 */

import type { Bot, BroadcastOptions, BroadcastResult, OutboundContent } from '@botmesh/core'
import type { CampaignPlanner } from './planner.js'
import { UnknownDeliveryError, type Campaign, type CampaignRecipient, type Delivery } from './types.js'

/** One delivery the run could not settle (the broadcast itself already finished). */
export interface CampaignSettleError {
  deliveryId: string
  error: Error
}

/** What {@link sendCampaign} returns. */
export interface CampaignRun {
  /** Final deliveries, in the order `plan()` returned them (queued ones could not be settled). */
  deliveries: Delivery[]
  /** The raw broadcast result. */
  broadcast: BroadcastResult
  /** Settlements that failed (e.g. contention). The delivery ends as `unknown` when its reservation expires. */
  settleErrors: CampaignSettleError[]
}

/**
 * Plan `campaign` over `recipients` and send `content` to the queued ones with
 * `bot.broadcast()`. A queued delivery is settled as `sent` when the provider accepted the
 * send to its chat (matched by the target chat id, whatever id the provider puts in the
 * message ref), and as `failed` when it failed, was skipped by a `before('send')` hook
 * or was left pending by an abort (with a reason in `error`). Two recipients that share
 * a `chatId` (defaults to the recipient id) are sent once; the repeats fail with
 * `'duplicate chatId'`. When `bot.broadcast()` itself rejects (invalid options), every
 * queued delivery is released as `failed` (`'broadcast rejected'`) before the error is rethrown.
 * With durability, a message the outbox will deliver later ends as `unknown`.
 *
 * `options` is passed to `bot.broadcast()` (`batchSize`, `delayBetween`, `concurrency`,
 * `retries`, `sendOptions`, `onProgress`, `onFail`, `signal`). Each send gets its `deliveryId`
 * as `idempotencyKey` unless `sendOptions` sets one.
 */
export async function sendCampaign(
  bot: Bot,
  planner: CampaignPlanner,
  campaign: Campaign,
  recipients: readonly CampaignRecipient[],
  content: string | OutboundContent,
  options: BroadcastOptions = {},
): Promise<CampaignRun> {
  const deliveries = await planner.plan(campaign, recipients)
  // The first occurrence of a repeated recipient is the one plan() queued.
  const byId = new Map<string, CampaignRecipient>()
  for (const recipient of recipients) if (!byId.has(recipient.id)) byId.set(recipient.id, recipient)
  const chatOf = (delivery: Delivery): string => byId.get(delivery.recipientId)?.chatId ?? delivery.recipientId
  const settleErrors: CampaignSettleError[] = []

  // One target per chat: the first queued delivery wins, the repeats release their slot.
  const targets: string[] = []
  const queued: Delivery[] = []
  const claimed = new Set<string>()
  for (const delivery of deliveries) {
    if (delivery.state !== 'queued' || !delivery.deliveryId) continue
    const chatId = chatOf(delivery)
    if (claimed.has(chatId)) {
      const settled = await settle(delivery, settleErrors, () => planner.markFailed(delivery.deliveryId!, 'duplicate chatId'))
      if (settled) applySettled(delivery, settled)
      continue
    }
    claimed.add(chatId)
    targets.push(chatId)
    queued.push(delivery)
  }

  // Everything is keyed by the target chat id as passed to broadcast(). The accepted
  // messages' `ref.chatId` is the provider's (it may be canonicalized, e.g. a phone number
  // turned into a JID), so it cannot tell which target was sent: onProgress can, because
  // its `last.sent` counter only moves for an accepted (not hook-skipped) send.
  const open = new Map(queued.map((delivery, i) => [targets[i]!, delivery]))
  const failures = new Map<string, Error>()
  const settling: Array<Promise<void>> = []
  /** Settle the delivery of `chatId` as soon as its outcome is known, so a crash or a second run cannot undo it. */
  const close = (chatId: string, run: (deliveryId: string) => Promise<Delivery>): void => {
    const delivery = open.get(chatId)
    if (!delivery) return
    open.delete(chatId)
    settling.push(settle(delivery, settleErrors, () => run(delivery.deliveryId!)).then((settled) => { if (settled) applySettled(delivery, settled) }))
  }

  let sentSoFar = 0
  const onProgress: BroadcastOptions['onProgress'] = (done, total, last) => {
    const accepted = last.sent > sentSoFar
    sentSoFar = last.sent
    const error = failures.get(last.chatId)
    if (last.ok) close(last.chatId, (id) => (accepted ? planner.markSent(id) : planner.markFailed(id, 'skipped')))
    // The durable outbox keeps the message and sends it later: it did not fail.
    else if (error?.name === 'SendDeferredError') close(last.chatId, (id) => planner.markUnknown(id, 'queued in the outbox'))
    else close(last.chatId, (id) => planner.markFailed(id, error?.message))
    options.onProgress?.(done, total, last)
  }
  const onFail: BroadcastOptions['onFail'] = (chatId, error) => {
    failures.set(chatId, error)
    options.onFail?.(chatId, error)
  }
  const sendOptions: BroadcastOptions['sendOptions'] = async (chatId) => {
    const own = typeof options.sendOptions === 'function' ? await options.sendOptions(chatId) : options.sendOptions
    const delivery = open.get(chatId)
    if (!delivery) return own
    try {
      await planner.begin(delivery.deliveryId!)
    } catch (error) {
      if (error instanceof UnknownDeliveryError) {
        // Another run may have this recipient now: not sent here, and nothing of ours to settle.
        open.delete(chatId)
        applySettled(delivery, { ...delivery, state: 'failed', error: 'reservation lost' })
      }
      throw error
    }
    return { ...own, idempotencyKey: own?.idempotencyKey ?? delivery.deliveryId! }
  }

  // A long broadcast outlives the reservations it has not reached yet.
  let renewing = false
  const renewal = setInterval(() => {
    if (renewing) return
    renewing = true
    renewAll(planner, open).finally(() => { renewing = false }).catch(() => {})
  }, Math.min(Math.max(1, Math.floor(planner.ttlMs / 3)), 2 ** 31 - 1))
  renewal.unref?.()

  let broadcast: BroadcastResult
  try {
    broadcast = await bot.broadcast(targets, content, { ...options, sendOptions, onProgress, onFail })
  } catch (error) {
    // Nothing was sent (broadcast only rejects for invalid options): release every slot.
    for (const chatId of [...open.keys()]) close(chatId, (id) => planner.markFailed(id, 'broadcast rejected'))
    await Promise.all(settling)
    throw error
  } finally {
    clearInterval(renewal)
  }
  // What is left was never attempted: the abort came first.
  for (const chatId of [...open.keys()]) close(chatId, (id) => planner.markFailed(id, 'cancelled'))
  await Promise.all(settling)
  return { deliveries, broadcast, settleErrors }
}

/** Extend the reservations still open. One that cannot be extended is refused later, when its turn comes. */
async function renewAll(planner: CampaignPlanner, open: ReadonlyMap<string, Delivery>): Promise<void> {
  for (const [chatId, delivery] of [...open]) {
    if (open.has(chatId)) await planner.renew(delivery.deliveryId!).catch(() => {})
  }
}

/** Copy the final state (and the failure reason, if any) onto the planned delivery. */
function applySettled(delivery: Delivery, settled: Delivery): void {
  delivery.state = settled.state
  if (settled.error !== undefined) delivery.error = settled.error
}

async function settle(
  delivery: Delivery,
  errors: CampaignSettleError[],
  run: () => Promise<Delivery>,
): Promise<Delivery | undefined> {
  try {
    return await run()
  } catch (error) {
    errors.push({ deliveryId: delivery.deliveryId!, error: error instanceof Error ? error : new Error(String(error)) })
    return undefined
  }
}
