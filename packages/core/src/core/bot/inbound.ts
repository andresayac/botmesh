/**
 * The inbound pipeline of one bot: the provider's normalized event stream routed to
 * persistence, the Dispatcher, the hooks and the bot events.
 *
 * Messages/interactions: `fromMe` → echo filter (`BotConfig.echoFilter`) → access lists →
 * dedupe (`runInboundOnce`) → persistence → groupMode → Dispatcher; the full order is
 * documented on `Dispatcher.run`. The listener returns the event's acceptance (journaled, or
 * stored and queued: see `acceptance.ts`), which providers wait for before confirming it.
 */
import type { StoredMessage } from '../../store/IStore.js'
import type { DispatchContext } from '../Dispatcher.js'
import { callToInbound, RecentIds } from '../calls.js'
import { guardDownload } from '../mediaRefs.js'
import { receiveTimestamp } from '../ledger.js'
import { BotNotRunningError, InvalidProviderEventError } from '../errors.js'
import { invalidEventReason, isUnknownEventKind } from '../eventShape.js'
import type { CallEvent, ChatId, HookEvent, InboundEvent, InboundInteraction, InboundMessage, MessageContext, UserId } from '../types.js'
import type { ContextFactory } from './contextFactory.js'
import { InteractionAck } from './interactionAck.js'
import { Acceptance, AcceptanceTracker } from './acceptance.js'
import { admitAccess, admitHandoff } from './gates.js'
import { assertCoordinated, type BotKernel } from './kernel.js'
import { presenceAllowed } from './presence.js'
import type { Persistence } from './persistence.js'
import { SPAN_NAMES, TRACE_ATTR } from '../../telemetry/attributes.js'
import type { TracingImpl } from '../../telemetry/tracing.js'

/** The interaction projection a message-shaped context carries (`ctx.interaction`). */
export type InteractionInfo = { id: string; data: string; respondBy?: number }

/** Interactions whose deferred ack shows a placeholder ("thinking…") that the reply must replace. */
const placeholders = new WeakSet<InteractionInfo>()

/** Project an interaction (button/slash/callback) into the inbound message its context is built from. */
export function projectInteraction(it: InboundInteraction): { inbound: InboundMessage; interaction: InteractionInfo } {
  const interaction: InteractionInfo = { id: it.interactionId, data: it.data, respondBy: it.respondBy }
  if (it.kind === 'command' || it.kind === 'modal') placeholders.add(interaction)
  return {
    inbound: {
      ref: it.ref,
      chat: it.chat,
      senderInfo: it.senderInfo,
      from: it.from,
      sender: it.sender,
      chatId: it.chatId,
      senderId: it.senderId,
      isGroup: it.isGroup,
      isBroadcast: false,
      fromMe: false,
      type: 'buttons',
      body: it.data,
      timestamp: it.timestamp,
      mentions: [],
      raw: it.raw,
    },
    interaction,
  }
}

export class InboundPipeline {
  /** Call ids already handed to `CALL` triggers (fire once per call). */
  private readonly seenCalls = new RecentIds()
  private readonly acceptances: AcceptanceTracker

  constructor(
    private readonly k: BotKernel,
    private readonly contextFor: ContextFactory,
    private readonly persistence: Persistence,
  ) {
    this.acceptances = new AcceptanceTracker(k)
  }

  /** Subscribe to the provider's normalized event stream and route each kind. */
  attach(): () => void {
    return this.k.provider.onEvent((event: InboundEvent) => {
      // A broken event is reported once, clearly, and dropped (never a TypeError mid-pipeline).
      const invalid = invalidEventReason(event)
      if (invalid !== undefined) {
        this.k.events.error({ error: new InvalidProviderEventError(this.k.provider.id, invalid) })
        return
      }
      // Forward compatibility: a kind this core does not know (a newer provider) is skipped.
      if (isUnknownEventKind(event)) {
        this.k.logger.debug({ kind: String((event as { kind: string }).kind).slice(0, 40) }, 'provider event of an unknown kind ignored')
        return
      }
      return this.receive(event)
    })
  }

  /** Handle one event. A message or interaction returns its acceptance; other kinds, nothing. */
  private receive(event: InboundEvent, attempt = 0): Promise<void> | undefined {
    const acceptance = event.kind === 'message' || event.kind === 'interaction' ? new Acceptance() : undefined
    const tracing = this.k.tracing
    const task = (tracing && isTracedEvent(event) ? this.traceProviderEvent(tracing, event, acceptance) : this.handleProviderEvent(event, acceptance))
      .then(() => { acceptance?.accept() }, (error: unknown) => {
        acceptance?.refuse('failed', error)
        this.k.events.error({ error })
      })
    this.k.inflightEvents.add(task)
    const forget = () => {
      this.k.inflightEvents.delete(task)
      if (acceptance?.refusal?.reason === 'failed') this.acceptances.retry(event, attempt, (next) => { this.receive(event, next)?.catch(() => {}) })
    }
    void task.then(forget, forget)
    return acceptance?.promise
  }

  /** The bot starts accepting inbound (called by the lifecycle). */
  started(): void { this.acceptances.started() }

  /**
   * An event that arrives while the bot is not accepting inbound. During `start()` it waits
   * (`true`: handle it now). Otherwise it is journaled for the next start when durability is
   * on and still open, or refused.
   */
  private async admitWhileClosed(event: Extract<InboundEvent, { kind: 'message' | 'interaction' }>, acceptance: Acceptance | undefined): Promise<boolean> {
    const { state, durable } = this.k
    if (state.starting && await this.acceptances.whenStarted(state.starting)) return true
    this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'stopped')
    if (durable?.isOpen) {
      const ids = event.kind === 'message' ? event.message : event.interaction
      if (event.kind === 'message' && this.k.echoes?.has(event.message.ref)) return false
      if (this.admitsSender(ids) && !(await durable.keep(event)) && acceptance) this.acceptances.refuseStopped(acceptance)
      return false
    }
    if (acceptance) this.acceptances.refuseStopped(acceptance)
    return false
  }

  /**
   * Tracing: one `bot.inbound` span (kind consumer) around a message, interaction or call
   * event — ids through the `ids` policy, never the body. Its `bot.inbound.outcome` is
   * `dispatched` unless a drop site below overwrites it.
   */
  private traceProviderEvent(tracing: TracingImpl, event: TracedEvent, acceptance?: Acceptance): Promise<void> {
    const ids = event.kind === 'call'
      ? { chatId: event.event.chatId ?? event.event.from, senderId: event.event.from, messageId: event.event.id }
      : event.kind === 'message'
        ? { chatId: event.message.chatId, senderId: event.message.senderId, messageId: event.message.ref.id }
        : { chatId: event.interaction.chatId, senderId: event.interaction.senderId, messageId: event.interaction.ref.id }
    const attributes = {
      [TRACE_ATTR.providerId]: this.k.provider.id,
      [TRACE_ATTR.botId]: this.k.namespace.botId,
      [TRACE_ATTR.eventKind]: event.kind,
      [TRACE_ATTR.messageType]: event.kind === 'message' ? event.message.type : event.kind === 'interaction' ? 'buttons' : 'call',
      [TRACE_ATTR.chatKind]: (event.kind === 'call' ? event.event.isGroup === true : event.kind === 'message' ? event.message.isGroup : event.interaction.isGroup)
        ? 'group' : 'private',
      [TRACE_ATTR.inboundOutcome]: 'dispatched',
    }
    return tracing.trace(SPAN_NAMES.inbound, { kind: 'consumer', attributes }, (span) => {
      tracing.setIds(span, ids)
      return this.handleProviderEvent(event, acceptance)
    })
  }

  /** Route one provider event. */
  private async handleProviderEvent(event: InboundEvent, acceptance?: Acceptance): Promise<void> {
    const { state } = this.k
    switch (event.kind) {
      case 'message': {
        if (event.message.fromMe) { this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'from_me'); return }
        if (!state.acceptingInbound && !(await this.admitWhileClosed(event, acceptance))) return
        const message = event.message
        // Echo filter: one of the bot's own sends came back without `fromMe`. Dropped before the
        // access lists, dedupe and the journal, so it is never recorded nor counted as inbound.
        if (this.k.echoes?.has(message.ref)) {
          this.k.counters.echoDropped()
          this.k.logger.debug({ chatId: this.k.logId(message.chatId) }, 'inbound dropped: echo of a bot message')
          this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'echo')
          return
        }
        if (!this.admitsSender(message)) return
        await this.runInboundOnce(event, () => this.handleInbound(message, undefined, acceptance), acceptance)
        return
      }
      case 'interaction': {
        if (!state.acceptingInbound && !(await this.admitWhileClosed(event, acceptance))) return
        const interaction = event.interaction
        if (!this.admitsSender(interaction)) return
        await this.runInboundOnce(event, () => this.handleInteraction(interaction, acceptance), acceptance)
        return
      }
      case 'connection': {
        const u = event.update
        state.connState = u.state
        state.connReported = true
        this.k.coordination?.onConnection(u.state)
        this.k.events.emit('connection', u)
        if (typeof u.authPayload === 'string') this.k.events.emit('qr', u.authPayload)
        if (u.state === 'ready') this.k.events.emit('ready')
        return
      }
      case 'reaction': await this.dispatchHookEvent('reaction', event.reaction); return
      case 'poll-vote': await this.dispatchHookEvent('poll', event.vote); return
      case 'call': await this.handleCall(event.event); return
      case 'group': await this.dispatchHookEvent('group', event.event); return
      case 'presence': await this.dispatchHookEvent('presence', event.event); return
      case 'message-deleted': {
        const { deletion } = event
        const found = await this.k.messageLog.deleted(deletion, this.k.config.deletedMessages ?? 'erase')
        if (found.refused) {
          this.k.logger.debug({ chatId: this.k.logId(deletion.ref.chatId) }, 'deletion by someone who is not the author; ignored')
          return
        }
        await this.dispatchHookEvent('message-deleted', found.message ? { ...deletion, message: found.message } : deletion)
        return
      }
      case 'status':
        await this.k.messageLog.receipt(event.status)
        await this.dispatchHookEvent('status', event.status)
        return
    }
  }

  /**
   * Access gate (blacklist/whitelist) for a message or interaction. Runs BEFORE inbound dedupe,
   * so a blocked delivery is never recorded as seen (a redelivery after un-blocking is
   * processed), and before persistence, hooks and routing. Counts and debug-logs the drop.
   */
  admitsSender(ids: { chatId: ChatId; senderId: UserId }): boolean {
    const admitted = admitAccess(this.k, ids, 'inbound dropped by access list')
    if (!admitted) this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'blocked')
    return admitted
  }

  /**
   * Inbound idempotency gate: a redelivered message/interaction never reaches handlers twice.
   * `handle` resolving `false` (dropped unprocessed because the bot stopped) forgets the key.
   */
  private async runInboundOnce(event: InboundEvent, handle: () => Promise<boolean>, acceptance?: Acceptance): Promise<void> {
    // Durability: journal before dispatch (the in-memory deduper stays as a cheap first filter).
    const durable = this.k.durable
    if (durable) {
      const journaled = handle
      handle = () => durable.admit(event, journaled, acceptance)
    }
    const dedupe = this.k.inboundDedupe
    if (!dedupe) { await handle(); return }
    // A second delivery of an event still being accepted shares its outcome: confirming it
    // while the first one can still fail would lose the message.
    const first = this.acceptances.first(event)
    if (acceptance && !first) this.acceptances.track(event, acceptance)
    const handled = await dedupe.run(event, handle, () => {
      this.k.counters.duplicateDropped()
      this.k.logger.debug({ kind: event.kind }, 'duplicate inbound event dropped')
      this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'duplicate')
    })
    if (!handled && first && acceptance) await acceptance.follow(first)
  }

  /** Persist and dispatch one inbound message; `false` when it was dropped because the bot stopped. */
  async handleInbound(inbound: InboundMessage, interaction?: InteractionInfo, acceptance?: Acceptance): Promise<boolean> {
    const { config, namespace } = this.k
    // The access lists already admitted this sender (admitsSender, before dedupe).
    this.k.counters.inbound()
    const timestamp = receiveTimestamp(inbound.timestamp)
    const stored: StoredMessage = {
      ref: inbound.ref,
      chatId: inbound.chatId,
      senderId: inbound.senderId,
      ...namespace,
      timestamp,
      type: inbound.type,
      body: inbound.body,
      fromMe: inbound.fromMe,
      direction: 'inbound',
      status: 'received',
      quoted: inbound.quoted?.ref,
      ...(inbound.location ? { location: { ...inbound.location } } : {}),
      ...(inbound.contacts ? { contacts: inbound.contacts } : {}),
      ...(inbound.chat.threadId !== undefined ? { threadId: inbound.chat.threadId } : {}),
      raw: config.persistRaw ? inbound.raw : undefined,
    }
    const writes = () => Promise.all([
      this.persistence.persistChat({
        id: inbound.chatId,
        ...namespace,
        kind: inbound.chat.kind,
        name: inbound.chat.name,
        lastMessageAt: timestamp,
        updatedAt: timestamp,
        raw: config.persistRaw ? inbound.chat.platformData : undefined,
      }),
      this.persistence.persistContact({
        id: inbound.senderId,
        ...namespace,
        name: inbound.senderInfo.displayName,
        username: inbound.senderInfo.username,
        phoneNumber: typeof inbound.senderInfo.platformData?.phoneNumber === 'string'
          ? inbound.senderInfo.platformData.phoneNumber
          : undefined,
        updatedAt: timestamp,
        raw: config.persistRaw ? inbound.senderInfo.platformData : undefined,
      }),
      this.k.store.saveMessage(stored),
    ])
    const tracing = this.k.tracing
    await (tracing?.persistSpans ? tracing.trace(SPAN_NAMES.persist, {}, writes) : writes())
    // Runs up to the chat's queue synchronously: from here on the message is the bot's.
    const processed = this.processMessage(inbound, interaction)
    acceptance?.accept()
    return processed
  }

  /** Project an interaction (button/slash/callback) into a message-shaped context. */
  async handleInteraction(it: InboundInteraction, acceptance?: Acceptance): Promise<boolean> {
    const { inbound, interaction } = projectInteraction(it)
    return this.handleInbound(inbound, interaction, acceptance)
  }

  /**
   * The context of a real inbound message (with the seams only a received message has:
   * read receipts, deletes, media download, interaction acknowledgement). Also used to
   * rebuild a conversation's recorded answer on the replica that takes the chat.
   */
  contextOf(inbound: InboundMessage, interaction?: InteractionInfo): MessageContext {
    return this.contextWith(inbound, interaction, this.interactionAck(inbound, interaction))
  }

  /**
   * The auto-ack of an interaction on a transport with `capabilities.interactionsRequireAck`
   * (Discord), or `undefined`: no such capability, no `acknowledgeInteraction`, or a
   * deadline that already passed (a replayed or rebuilt interaction cannot be acked).
   */
  private interactionAck(inbound: InboundMessage, interaction?: InteractionInfo): InteractionAck | undefined {
    const { provider } = this.k
    if (!interaction || !provider.capabilities?.interactionsRequireAck || !provider.acknowledgeInteraction) return undefined
    if (interaction.respondBy !== undefined && interaction.respondBy <= Date.now()) return undefined
    return new InteractionAck(interaction.id, {
      ack: (id, opts) => provider.acknowledgeInteraction!(id, opts),
      onError: (err) => this.k.logger.warn({ err }, 'interaction auto-acknowledgement failed'),
    }, interaction.respondBy, placeholders.has(interaction) ? { chatId: inbound.from } : undefined)
  }

  private contextWith(inbound: InboundMessage, interaction: InteractionInfo | undefined, ack: InteractionAck | undefined): MessageContext {
    const { provider } = this.k
    const ctx: MessageContext = this.contextFor(inbound, {
      markRead: async (ref) => {
        assertCoordinated(this.k)
        // Best-effort while the transport is disconnected (skipped, logged, counted).
        if (!presenceAllowed(this.k, 'markRead', ref.chatId)) return
        await provider.markRead?.([ref])
      },
      deleteMessage: async (ref) => {
        if (!this.k.state.sendsOpen) throw new BotNotRunningError('delete')
        assertCoordinated(this.k)
        await provider.deleteMessage?.(ref)
      },
      downloadMedia: guardDownload(provider.downloadMedia ? (ref) => provider.downloadMedia!(ref) : undefined),
      acknowledgeInteraction: ack
        // Already acked (by a send, the deadline timer or an earlier call): the text becomes a reply.
        ? async (_id, text) => { if (!(await ack.acknowledge(text)) && text) await ctx.say(text) }
        : provider.acknowledgeInteraction
          ? (id, text) => provider.acknowledgeInteraction!(id, { text })
          : undefined,
      interaction,
    }, ack ? (send) => ack.wrap(send) : undefined)
    return ctx
  }

  /** `false` only when the message was dropped unprocessed because the bot stopped. */
  private processMessage(inbound: InboundMessage, interaction?: InteractionInfo): Promise<boolean> {
    const ack = this.interactionAck(inbound, interaction)
    const ctx = this.contextWith(inbound, interaction, ack)
    return ack ? this.routeAcked(ctx, ack) : this.route(ctx)
  }

  /** Whatever the handlers did (or if nothing ran), the interaction is acked once routing ends. */
  private async routeAcked(ctx: MessageContext, ack: InteractionAck): Promise<boolean> {
    try { return await this.route(ctx) } finally { ack.ensure().catch((error: unknown) => this.k.events.error({ error })) }
  }

  private async route(ctx: MessageContext): Promise<boolean> {
    const { provider, config } = this.k

    // Group mode filter.
    if (ctx.isGroup && config.groupMode && config.groupMode !== 'all') {
      const prefix = config.commandPrefix ?? '/'
      if (config.groupMode === 'mentions') {
        const self = provider.selfId ?? null
        const mentioned = self ? ctx.mentions.includes(self) : ctx.mentions.length > 0
        if (!mentioned) { this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'group_filtered'); return true }
      }
      if (config.groupMode === 'commands' && !ctx.body.startsWith(prefix)) {
        this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'group_filtered')
        return true
      }
    }

    this.k.logger.debug({ from: this.k.logId(ctx.from), type: ctx.type }, 'dispatching message')
    const ran = this.k.dispatcher.dispatch(ctx as unknown as DispatchContext)
    const span = this.k.tracing?.activeSpan()
    // Dropped unprocessed because the bot stopped meanwhile (a side branch: `ran` is returned as is).
    if (span) void ran.then((ok) => { if (!ok) span.setAttribute(TRACE_ATTR.inboundOutcome, 'stopped') }, () => {})
    return ran
  }

  /**
   * Run hooks + emit for a provider event: `before` → `after` → `bot.on(event)`. A `before`
   * hook that aborts (or skips `next()`) suppresses the after-hooks and the event.
   * Resolves `false` if a before-hook aborted or it threw.
   */
  private async dispatchHookEvent(event: HookEvent, payload: unknown): Promise<boolean> {
    const { hooks } = this.k
    try {
      // Same contract as 'message' / 'send': an aborted event runs no after-hook and is not emitted.
      if (!(await hooks.runBefore(event, payload as { abort(): void }))) return false
      await hooks.runAfter(event, payload)
      this.k.events.emit(event, payload)
      return true
    } catch (error) {
      try { await hooks.runError(event, payload, error) } catch { /* no error hook registered */ }
      this.k.events.error({ error })
      return false
    }
  }

  /**
   * A call event. Access lists (blacklist / whitelist) and human handoff gate it first, like a
   * message: a blocked call runs no `'call'` hooks, emits no `'call'` event and reaches no `CALL`
   * trigger (it is counted in `metrics().dropped` and debug-logged). An admitted call runs the
   * hooks + `'call'` event, then — only when a `CALL` type trigger is registered — the first event
   * of each call id is projected into a `type: 'call'` context and dispatched to the type-trigger
   * matchers. Group calls follow `groupMode`: anything but `'all'` keeps them away from triggers.
   */
  private async handleCall(call: CallEvent): Promise<void> {
    const { config } = this.k
    const inbound = callToInbound(call)
    if (!admitAccess(this.k, inbound, 'call dropped by access list')) {
      this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'blocked')
      return
    }
    if (!admitHandoff(this.k, inbound, 'call dropped: chat handed off')) {
      this.k.tracing?.annotate(TRACE_ATTR.inboundOutcome, 'handoff')
      return
    }
    const proceed = await this.dispatchHookEvent('call', call)
    if (!proceed || !this.k.state.acceptingInbound || !this.k.dispatcher.hasTypeMatcher('call')) return
    // A call can never mention the bot nor be a command: a restrictive groupMode keeps group calls out.
    if (call.isGroup === true && config.groupMode && config.groupMode !== 'all') return
    if (call.id && !this.seenCalls.add(call.id)) return
    const ctx = this.contextFor(inbound)
    ctx.call = call
    await this.k.dispatcher.dispatchEvent(ctx as unknown as DispatchContext)
  }
}

type TracedEvent = Extract<InboundEvent, { kind: 'message' | 'interaction' | 'call' }>

/** Events that get a `bot.inbound` span (connection, presence, status… do not). */
function isTracedEvent(event: InboundEvent): event is TracedEvent {
  return event.kind === 'message' || event.kind === 'interaction' || event.kind === 'call'
}
