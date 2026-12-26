/**
 * Acceptance: the listener the bot registers with `onEvent` returns a promise that settles when
 * the bot took responsibility for the event (journaled, or stored and queued), not when its
 * handlers finish. Providers wait for it before they confirm the delivery to their platform.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Bot, MemoryDurability, MemoryStore, type BotConfig, type InboundEvent } from '../src/index.js'
import { InboundFeed, InboundNotAcceptedError, ingestStatus } from '../src/spi.js'
import { MockProvider } from '../src/testing/MockProvider.js'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, fatal() {}, child() { return logger } } as never

function message(id: string, body = 'hola', extra: Record<string, unknown> = {}): InboundEvent {
  return {
    kind: 'message',
    message: {
      ref: { id, chatId: 'c1' }, chat: { id: 'c1', kind: 'private' }, senderInfo: { id: 'u1' }, from: 'c1', sender: 'u1',
      chatId: 'c1', senderId: 'u1', isGroup: false, isBroadcast: false, fromMe: false, type: 'text', body,
      timestamp: Date.now(), mentions: [], raw: {}, ...extra,
    },
  } as never
}

/** What every provider does: hand the event to its listeners, keeping what they return. */
function deliver(provider: MockProvider, event: InboundEvent): Promise<string> {
  const listeners = [...(provider as unknown as { listeners: Set<(e: InboundEvent) => unknown> }).listeners]
  return Promise.all(listeners.map((l) => l(event))).then(() => 'accepted', (e: InboundNotAcceptedError) => e.reason)
}

const bots: Bot[] = []
function make(config: Partial<BotConfig> = {}) {
  const provider = new MockProvider()
  const bot = new Bot({ provider, logger, ...config })
  bots.push(bot)
  const seen: string[] = []
  const errors: string[] = []
  bot.on('error', ({ error }) => errors.push((error as Error).message))
  bot.onMessage((ctx) => { seen.push(ctx.body) })
  return { provider, bot, seen, errors }
}

afterEach(async () => {
  vi.useRealTimers()
  for (const bot of bots.splice(0)) await bot.stop().catch(() => undefined)
})

describe('acceptance of an inbound event', () => {
  it('settles once the message is stored and queued, without waiting for its handler', async () => {
    const provider = new MockProvider()
    const bot = new Bot({ provider, logger })
    bots.push(bot)
    let release!: () => void
    bot.onMessage(() => new Promise<void>((r) => { release = r }))
    await bot.start()
    expect(await Promise.race([deliver(provider, message('m1')), sleep(200)])).toBe('accepted')
    await sleep(0)
    release()
  })

  it('waits for the journal, and refuses when the journal fails', async () => {
    const journal = new MemoryDurability()
    const { provider, bot, seen, errors } = make({ durability: { journal } })
    await bot.start()
    const inbox = bot.durability!.inbox
    const append = inbox.append.bind(inbox)
    let written = false
    inbox.append = async (...args) => { await sleep(30); written = true; return append(...args) }
    expect(await deliver(provider, message('m1'))).toBe('accepted')
    expect(written).toBe(true)

    inbox.append = async () => { throw new Error('journal down') }
    expect(await deliver(provider, message('m2', 'dos'))).toBe('failed')
    expect(errors).toEqual(['journal down'])
    // The platform sends it again with the same id: it is processed.
    inbox.append = append
    expect(await deliver(provider, message('m2', 'dos'))).toBe('accepted')
    await sleep(10)
    expect(seen).toEqual(['hola', 'dos'])
  })

  it('refuses when the store fails without durability', async () => {
    const store = new MemoryStore()
    const save = store.saveMessage.bind(store)
    store.saveMessage = async () => { throw new Error('store down') }
    const { provider, bot, seen } = make({ store })
    await bot.start()
    expect(await deliver(provider, message('m1'))).toBe('failed')
    store.saveMessage = save
    expect(await deliver(provider, message('m1'))).toBe('accepted')
    await sleep(5)
    expect(seen).toEqual(['hola'])
  })

  it('a second delivery of an event still being accepted shares its outcome', async () => {
    const { provider, bot, seen } = make({ durability: {} })
    await bot.start()
    const inbox = bot.durability!.inbox
    inbox.append = async () => { await sleep(20); throw new Error('journal down') }
    const both = await Promise.all([deliver(provider, message('m1')), deliver(provider, message('m1'))])
    expect(both).toEqual(['failed', 'failed'])
    expect(seen).toEqual([])
  })

  it('accepts what it drops on purpose: own messages, blocked senders, broken events', async () => {
    const { provider, bot, seen } = make()
    bot.blacklist.add('u1')
    await bot.start()
    expect(await deliver(provider, message('m1'))).toBe('accepted')
    expect(await deliver(provider, message('m2', 'x', { fromMe: true }))).toBe('accepted')
    expect(await deliver(provider, { kind: 'message' } as never)).toBe('accepted')
    expect(seen).toEqual([])
  })

  it('a provider that ignores the returned promise causes no unhandled rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const { provider } = make()
      for (const l of (provider as unknown as { listeners: Set<(e: InboundEvent) => unknown> }).listeners) l(message('m1'))
      await sleep(10)
      expect(unhandled).not.toHaveBeenCalled()
    } finally { process.off('unhandledRejection', unhandled) }
  })
})

describe('retry of a message the store or the journal refused', () => {
  it('is processed on its own when the platform does not send it again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const store = new MemoryStore()
    const save = store.saveMessage.bind(store)
    let failures = 2
    store.saveMessage = async (m) => { if (failures-- > 0) throw new Error('store down'); return save(m) }
    const { provider, bot, seen } = make({ store })
    await bot.start()
    expect(await deliver(provider, message('m1'))).toBe('failed')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(seen).toEqual(['hola'])
    expect(bot.metrics().dropped.failed).toBeUndefined()
  })

  it('gives up after its attempts, counts it, and never retries a message without id', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const store = new MemoryStore()
    const save = vi.fn(async () => { throw new Error('store down') })
    store.saveMessage = save
    const { provider, bot } = make({ store })
    await bot.start()
    await deliver(provider, message(''))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(save).toHaveBeenCalledTimes(1)
    await deliver(provider, message('m1'))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(save).toHaveBeenCalledTimes(5)
    expect(bot.metrics().dropped.failed).toBe(2)
  })
})

describe('while the bot starts and stops', () => {
  it('refuses before start() and after stop(), and counts it', async () => {
    const { provider, bot, seen } = make()
    expect(await deliver(provider, message('m1'))).toBe('stopped')
    await bot.start()
    await bot.stop()
    expect(await deliver(provider, message('m2'))).toBe('stopped')
    expect(bot.metrics().dropped.stopped).toBe(2)
    expect(seen).toEqual([])
  })

  it('holds what arrives while start() is still running, in order', async () => {
    const { provider, bot, seen } = make()
    const start = provider.start.bind(provider)
    const outcomes: Array<Promise<string>> = []
    provider.start = async () => {
      await start()
      outcomes.push(deliver(provider, message('m1', 'uno')), deliver(provider, message('m2', 'dos')))
      await sleep(20)
    }
    await bot.start()
    expect(await Promise.all(outcomes)).toEqual(['accepted', 'accepted'])
    await sleep(5)
    expect(seen).toEqual(['uno', 'dos'])
  })

  it('refuses what it held when start() fails', async () => {
    const { provider, bot } = make()
    let outcome!: Promise<string>
    provider.start = async () => { outcome = deliver(provider, message('m1')); await sleep(5); throw new Error('no session') }
    await expect(bot.start()).rejects.toThrow('no session')
    expect(await outcome).toBe('stopped')
  })

  it('with durability, journals what arrives during the drain and processes it on the next start', async () => {
    const journal = new MemoryDurability()
    const { provider, bot, seen } = make({ durability: { journal } })
    await bot.start()
    let outcome: Promise<string> | undefined
    bot.on('stopping', () => { outcome = deliver(provider, message('m1', 'durante')) })
    await bot.stop({ drain: true })
    expect(await outcome).toBe('accepted')
    expect(seen).toEqual([])
    await bot.start()
    await sleep(20)
    expect(seen).toEqual(['durante'])
  })
})

describe('stop({ drain: true })', () => {
  it('waits for a handler still preparing its reply, and for the messages queued behind it', async () => {
    const provider = new MockProvider()
    const bot = new Bot({ provider, logger })
    bots.push(bot)
    bot.onMessage(async (ctx) => { await sleep(40); await ctx.reply(`re: ${ctx.body}`) })
    await bot.start()
    await deliver(provider, message('m1', 'uno'))
    await deliver(provider, message('m2', 'dos'))
    await bot.stop({ drain: true, timeout: '5s' })
    expect(provider.outbox.map((o) => (o.content as { text: string }).text)).toEqual(['re: uno', 're: dos'])
  })

  it('stops at its deadline', async () => {
    const provider = new MockProvider()
    const bot = new Bot({ provider, logger })
    bots.push(bot)
    bot.onMessage(() => new Promise<void>(() => {}))
    await bot.start()
    await deliver(provider, message('m1'))
    const t0 = Date.now()
    await bot.stop({ drain: true, timeout: 60 })
    expect(Date.now() - t0).toBeLessThan(1_000)
  })

  it("tells 'stopping' listeners whether it drains, with a signal that aborts when the drain ends", async () => {
    const provider = new MockProvider()
    const bot = new Bot({ provider, logger })
    bots.push(bot)
    bot.onMessage(() => sleep(40))
    await bot.start()
    await deliver(provider, message('m1'))
    let during: boolean | undefined
    let signal: AbortSignal | undefined
    bot.on('stopping', (e) => { signal = e.signal; expect(e.drain).toBe(true); setTimeout(() => { during = e.signal.aborted }, 10) })
    await bot.stop({ drain: true })
    expect(during).toBe(false)
    expect(signal!.aborted).toBe(true)
  })
})

describe('InboundFeed + ingestStatus (provider side)', () => {
  const quiet = { error: vi.fn(), debug: vi.fn() }

  it('stays synchronous when no listener returns a promise', () => {
    const feed = new InboundFeed(quiet)
    feed.onEvent(() => undefined)
    expect(feed.emit(message('m1'))).toBeUndefined()
    expect(ingestStatus([undefined])).toBe(200)
  })

  it('answers 503 when a listener refuses, 200 when a plain listener throws', async () => {
    const feed = new InboundFeed(quiet)
    const off = feed.onEvent(async () => { throw new InboundNotAcceptedError('stopped') })
    expect(await ingestStatus([feed.emit(message('m1'))])).toBe(503)
    off()
    feed.onEvent(async () => { throw new Error('user bug') })
    feed.onEvent(() => { throw new Error('sync bug') })
    expect(await ingestStatus([feed.emit(message('m1'))])).toBe(200)
    expect(quiet.error).toHaveBeenCalledTimes(2)
  })
})
