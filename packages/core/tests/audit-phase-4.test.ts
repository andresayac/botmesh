/** Failures that lost, repeated or flooded messages in the core (listeners, replacement, replicas, jumps). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Bot, MemoryDurability, MemoryStore, flow, type BotConfig } from '../src/index.js'
import { MemoryCoordinationHub, MemoryCoordinator, MockProvider, crashable } from '../src/testing/index.js'

const bots: Bot[] = []
afterEach(async () => { for (const b of bots.splice(0)) await b.stop().catch(() => {}) })

function silent(): BotConfig['logger'] {
  const noop = () => {}
  const l = { debug: noop, info: noop, warn: noop, error: noop, trace: noop, fatal: noop, child: () => l, level: 'silent' }
  return l as unknown as BotConfig['logger']
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const texts = (p: MockProvider) => p.outbox.map((m) => (m.content.kind === 'text' ? m.content.text : m.content.kind))
function make(config: Partial<BotConfig> = {}, provider = new MockProvider()) {
  const bot = new Bot({ provider, logger: silent(), ...config })
  bots.push(bot)
  return { bot, provider }
}

describe("a listener that throws", () => {
  it.each([['without durability', undefined], ['with durability', { pollMs: 10 }]] as const)(
    "of 'message' is reported and the message is not handled again (%s)", async (_name, durability) => {
      const { bot, provider } = make({ durability })
      const errors: unknown[] = []
      let handled = 0
      bot.on('error', ({ error }) => { errors.push(error) })
      bot.on('message', () => { throw new Error('listener bug') })
      bot.onMessage(async (ctx) => { handled++; await ctx.reply('ok') })
      await bot.start()
      provider.incoming('hola', { from: 'u1', id: 'm1' })
      await vi.waitFor(() => expect(errors).toHaveLength(1))
      provider.incoming('hola', { from: 'u1', id: 'm1' })
      await sleep(150)
      expect(handled).toBe(1)
      expect(texts(provider)).toEqual(['ok'])
      expect((errors[0] as Error).message).toBe('listener bug')
    })

  it("of 'error' does not make a failed handler run again", async () => {
    const { bot, provider } = make({ durability: { pollMs: 10 } })
    let handled = 0
    bot.on('error', () => { throw new Error('error listener bug') })
    bot.onMessage(() => { handled++; throw new Error('handler bug') })
    await bot.start()
    provider.incoming('hola', { from: 'u1', id: 'm1' })
    await sleep(150)
    provider.incoming('hola', { from: 'u1', id: 'm1' })
    await sleep(50)
    expect(handled).toBe(1)
  })
})

describe('replacing a flow that keeps a checkpoint', () => {
  /** A store whose writes take a while, so their order matters. */
  function slowStore(): MemoryStore {
    const store = new MemoryStore()
    for (const m of ['setCheckpoint', 'setCheckpointIf', 'clearCheckpoint', 'clearCheckpointIf'] as const) {
      const real = (store[m] as (...a: unknown[]) => Promise<unknown>).bind(store)
      ;(store as unknown as Record<string, unknown>)[m] = async (...a: unknown[]) => { await sleep(5); return real(...a) }
    }
    return store
  }
  it.each([
    ['one process', false, () => new MemoryStore()],
    ['one process, slow store', false, slowStore],
    ['coordination', true, () => new MemoryStore()],
    ['coordination, slow store', true, slowStore],
  ] as const)('starts the new flow and keeps its checkpoint (%s)', async (_n, coordinated, makeStore) => {
    const store = makeStore()
    const { bot, provider } = make({
      store,
      ...(coordinated ? { coordination: { coordinator: new MemoryCoordinator({ hub: new MemoryCoordinationHub(), replicaId: 'a' }) } } : {}),
    })
    bot.use(flow('survey').persistent().ask('survey?', 'a').say('thanks'))
    bot.use(flow('order').persistent().ask('product?', 'p').ask('address?', 'd').say('done'))
    await bot.start()
    provider.incoming('survey', { from: 'c1' })
    await vi.waitFor(() => expect(texts(provider)).toEqual(['survey?']))
    expect(await bot.trigger('order', { chatId: 'c1', ifActive: 'replace' })).toMatchObject({ started: true })
    await vi.waitFor(() => expect(texts(provider)).toEqual(['survey?', 'product?']))
    await sleep(40)
    expect((await store.listCheckpoints()).map(([, cp]) => cp.flowId)).toEqual(['order'])

    await bot.stop()
    await bot.start()
    provider.incoming('hi', { from: 'c1' })
    await vi.waitFor(() => expect(texts(provider)).toEqual(['survey?', 'product?', 'product?']))
  })
})

describe('durability on a replica without the provider session', () => {
  class SlowStart extends MockProvider {
    override async start(): Promise<void> { await sleep(80); return super.start() }
  }
  const replica = (hub: MemoryCoordinationHub, store: MemoryStore, backend: BotConfig['durability'] extends infer D ? D : never, id: string, provider: MockProvider) => {
    const coordinator = new MemoryCoordinator({ hub, replicaId: id })
    return { ...make({ store, botId: 'shop', coordination: { coordinator }, durability: backend }, provider), coordinator }
  }

  it('answers a recovered message once it leads, instead of acknowledging it unanswered', async () => {
    const hub = new MemoryCoordinationHub(), store = new MemoryStore(), journal = new MemoryDurability()
    const dying = crashable(journal)
    const first = replica(hub, store, { backend: dying, instanceId: 'a', pollMs: 10 }, 'a#1', new MockProvider({ exclusiveSession: true }))
    first.bot.onMessage(() => new Promise<void>(() => {}))
    await first.bot.start()
    await vi.waitFor(() => expect(first.provider.starts).toBe(1))
    first.provider.incoming('hola', { from: 'u1', id: 'm1' })
    await sleep(30)
    dying.crash()
    first.coordinator.crash()

    const second = replica(hub, store, { backend: journal, instanceId: 'a', pollMs: 10 }, 'a#2', new SlowStart({ exclusiveSession: true }))
    const errors: unknown[] = []
    second.bot.on('error', (e) => { errors.push(e) })
    second.bot.onMessage(async (ctx) => { await ctx.reply(`echo ${ctx.body}`) })
    await second.bot.start()
    await vi.waitFor(() => expect(texts(second.provider)).toEqual(['echo hola']), { timeout: 3_000 })
    await vi.waitFor(async () => expect((await second.bot.durability!.inbox.list()).map((r) => r.state)).toEqual(['done']))
    expect(errors).toEqual([])
    bots.splice(bots.indexOf(first.bot), 1)
  })

  it('never uses up the retries of a queued send; the leader delivers it', async () => {
    const hub = new MemoryCoordinationHub(), store = new MemoryStore(), journal = new MemoryDurability()
    const fast = { backend: journal, pollMs: 5, outbox: { retries: 1, backoff: { baseMs: 1, capMs: 2, jitter: 0 } } }
    const other = new MemoryCoordinator({ hub, replicaId: 'other' })
    await other.start()
    const standby = replica(hub, store, { ...fast, instanceId: 'b' }, 'b', new MockProvider({ exclusiveSession: true }))
    const held = await other.lead(`provider:${standby.provider.id}`)
    await standby.bot.start()
    await standby.bot.enqueue('u1', 'reminder', { idempotencyKey: 'r1' })
    await sleep(120)
    expect(await standby.bot.durability!.outbox.list()).toMatchObject([{ state: 'pending', attempts: 0 }])
    await held.release()
    await vi.waitFor(() => expect(texts(standby.provider)).toEqual(['reminder']), { timeout: 3_000 })
    await other.stop()
  })
})

describe('c.goto() without waiting for the user', () => {
  it('stops a loop, reports it and keeps the process responsive', async () => {
    const { bot, provider } = make()
    const errors: string[] = []
    bot.on('error', ({ error }) => { errors.push((error as Error).message) })
    bot.conversation('a', async (c) => { await c.say('a'); c.goto('b') })
    bot.conversation('b', async (c) => { c.goto('a') })
    await bot.start()
    await bot.trigger('a', { chatId: 'u1' })
    await vi.waitFor(() => expect(errors).toHaveLength(1))
    expect(errors[0]).toContain('without waiting for the user')
    expect(texts(provider).length).toBeLessThanOrEqual(51)
    expect(bot.listConversations()).toEqual([])
  })

  it('does not limit a menu the user goes back to', async () => {
    const { bot, provider } = make()
    const errors: unknown[] = []
    bot.on('error', (e) => { errors.push(e) })
    bot.conversation('menu', async (c) => { await c.ask('menu?'); c.goto('menu') })
    await bot.start()
    await bot.trigger('menu', { chatId: 'u1' })
    for (let i = 1; i <= 120; i++) {
      await vi.waitFor(() => expect(provider.outbox).toHaveLength(i), { interval: 1 })
      provider.incoming(`x${i}`, { from: 'u1' })
    }
    await vi.waitFor(() => expect(provider.outbox).toHaveLength(121))
    expect(errors).toEqual([])
  })
})
