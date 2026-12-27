/** A campaign launched twice, or again after a crash, never writes twice to the same person. */
import { describe, expect, it, vi } from 'vitest'
import { Bot, type OutboundContent, type SendOptions, type SendResult } from '@botmesh/core'
import { MemoryKv } from '@botmesh/core/spi'
import { MockProvider } from '@botmesh/core/testing'
import { CampaignPlanner, KvCampaignStore, MemoryCampaignStore, sendCampaign, type CampaignStore } from '../src/index.js'

const MIN = 60_000
const campaign = { id: 'sale', tenantId: 'a' }
const people = ['p1', 'p2', 'p3'].map((id) => ({ id, tenantId: 'a', channel: 'wa', optedIn: true }))

/** Runs `onSend` before each send. */
class HookedProvider extends MockProvider {
  options: Array<SendOptions | undefined> = []
  delivered: string[] = []
  constructor(private readonly onSend: (chatId: string) => void | Promise<void> = () => {}) { super() }
  override async send(chatId: string, content: OutboundContent, options?: SendOptions): Promise<SendResult> {
    this.options.push(options)
    await this.onSend(chatId)
    this.delivered.push(chatId)
    return super.send(chatId, content, options)
  }
}
const chats = (provider: HookedProvider) => provider.delivered

const stores: Array<[string, (clock: () => number) => CampaignStore]> = [
  ['memory', (clock) => new MemoryCampaignStore({ clock })],
  ['kv', (clock) => new KvCampaignStore(new MemoryKv(), { clock })],
]

describe.each(stores)('sendCampaign over the %s store', (_name, makeStore) => {
  async function setup(onSend?: (chatId: string) => void | Promise<void>, ttl: number | string = '15m') {
    const time = { now: 1_000_000 }
    const planner = new CampaignPlanner(makeStore(() => time.now), { clock: () => time.now, reservationTtl: ttl })
    const provider = new HookedProvider(onSend)
    const bot = new Bot({ provider })
    await bot.start()
    return { time, planner, provider, bot }
  }

  it('a second launch 16 minutes into the first one sends nobody a second message', async () => {
    let second: Promise<unknown> | undefined
    const s = await setup(async (chatId) => {
      if (chatId !== 'p2' || second) return
      s.time.now += 16 * MIN
      second = sendCampaign(s.bot, s.planner, campaign, people, 'promo')
      await second
    })
    const run = await sendCampaign(s.bot, s.planner, campaign, people, 'promo')
    expect(chats(s.provider).sort()).toEqual(['p1', 'p2', 'p3'])
    expect(run.deliveries.map((d) => [d.state, d.error])).toEqual([['sent', undefined], ['sent', undefined], ['failed', 'reservation lost']])
    expect(run.settleErrors).toEqual([])
    for (const p of people) expect(await s.planner.sentCount('a', 'sale', p.id)).toBe(1)
    await s.bot.stop()
  })

  it('after a crash with two sends done, a new launch only writes to the one it never reached', async () => {
    // The process dies inside the second send: the run never comes back.
    const s = await setup((chatId) => (chatId === 'p2' ? new Promise(() => {}) : undefined))
    sendCampaign(s.bot, s.planner, campaign, people, 'promo').catch(() => {})
    await vi.waitFor(async () => {
      expect(s.provider.options).toHaveLength(2)
      expect(await s.planner.sentCount('a', 'sale', 'p1')).toBe(1)
    })
    s.time.now += 16 * MIN
    const provider = new HookedProvider()
    const bot = new Bot({ provider })
    await bot.start()
    const run = await sendCampaign(bot, s.planner, campaign, people, 'promo')
    expect(chats(provider)).toEqual(['p3'])
    expect(run.deliveries.map((d) => [d.state, d.reason])).toEqual([['skipped', 'duplicate'], ['skipped', 'unknown'], ['sent', undefined]])
    // Somebody checks it did not arrive: the person can be reached again.
    await s.planner.markFailed(run.deliveries[1]!.deliveryId!, 'checked')
    await sendCampaign(bot, s.planner, campaign, people, 'promo')
    expect(chats(provider)).toEqual(['p3', 'p2'])
    await bot.stop()
  })

  it('renews the reservations of a broadcast longer than their TTL', async () => {
    const s = await setup(() => new Promise((r) => setTimeout(r, 60)), 90)
    const real = setInterval(() => { s.time.now += 10 }, 10)
    try {
      const run = await sendCampaign(s.bot, s.planner, campaign, people, 'promo')
      expect(run.deliveries.map((d) => d.state)).toEqual(['sent', 'sent', 'sent'])
    } finally { clearInterval(real) }
    await s.bot.stop()
  })

  it('sends each delivery with its own idempotency key and keeps the caller options', async () => {
    const s = await setup()
    const run = await sendCampaign(s.bot, s.planner, campaign, people, 'promo', { sendOptions: { mentions: ['x'] } })
    expect(s.provider.options).toEqual(run.deliveries.map((d) => ({ mentions: ['x'], idempotencyKey: d.deliveryId })))
    await s.bot.stop()
  })
})

it('a message left in the durable outbox ends as unknown, not failed', async () => {
  const planner = new CampaignPlanner()
  const bot = new Bot({ provider: new HookedProvider(() => { throw Object.assign(new Error('later'), { name: 'SendDeferredError' }) }) })
  await bot.start()
  const run = await sendCampaign(bot, planner, campaign, people.slice(0, 1), 'promo')
  expect(run.deliveries[0]).toMatchObject({ state: 'unknown' })
  expect((await planner.plan(campaign, people.slice(0, 1)))[0]).toMatchObject({ state: 'skipped', reason: 'unknown', deliveryId: run.deliveries[0]!.deliveryId })
  await bot.stop()
})
