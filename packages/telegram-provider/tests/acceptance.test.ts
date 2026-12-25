/** Polling confirms an update to Telegram (the next `offset`) only once the bot accepted it. */
import { afterEach, describe, expect, it } from 'vitest'
import { Bot, MemoryDurability } from '@botmesh/core'
import { MemoryScheduleStore } from '@botmesh/core/spi'
import { TelegramProvider } from '../src/index.js'
import { FakeBotApi } from './fake-bot-api.js'

const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, fatal() {}, child() { return logger } } as never
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
async function until(fn: () => boolean): Promise<void> {
  const end = Date.now() + 5_000
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await sleep(5) }
}

let api: FakeBotApi | undefined
let bot: Bot | undefined
afterEach(async () => { await bot?.stop(); await api?.close(); bot = api = undefined })

async function make(config: Record<string, unknown> = {}) {
  api = await new FakeBotApi().start()
  const provider = new TelegramProvider({ token: api.token, baseUrl: api.baseUrl, errorBackoffMs: 5, maxBackoffMs: 20, pollIdleMs: 5, logger })
  bot = new Bot({ provider, logger, ...config } as never)
  const seen: string[] = []
  bot.onMessage((ctx) => { seen.push(ctx.body) })
  return { api, bot, seen }
}
const offsets = () => api!.sent('getUpdates').map((c) => (c.params as { offset?: number }).offset)

describe('Telegram polling and acceptance', () => {
  it('asks again for an update the journal could not record, and processes it once', async () => {
    const { api, bot, seen } = await make({ durability: { journal: new MemoryDurability() } })
    bot.on('error', () => {})
    await bot.start()
    const inbox = bot.durability!.inbox
    const append = inbox.append.bind(inbox)
    let failures = 2
    inbox.append = async (...args) => { if (failures-- > 0) throw new Error('journal down'); return append(...args) }
    api.text(1, 'uno')
    await until(() => seen.length === 1)
    const before = offsets().length
    await until(() => offsets().length > before)
    expect(seen).toEqual(['uno'])
    expect(failures).toBeLessThan(0)
    expect(offsets().at(-1)).toBe(2)
  })

  it('does not confirm what arrives while the bot stops', async () => {
    const { api, bot, seen } = await make()
    let release!: () => void
    bot.command('lento', () => new Promise<void>((r) => { release = r }))
    await bot.start()
    api.text(1, '/lento')
    await until(() => release !== undefined)
    const stopping = bot.stop({ drain: true, timeout: '5s' })
    api.text(2, 'durante')
    await sleep(80)
    release()
    await stopping
    expect(seen).toEqual([])
    expect(offsets().filter((o) => o !== undefined && o > 2)).toEqual([])
    await bot.start()
    await until(() => seen.length === 1)
    expect(seen).toEqual(['durante'])
  })

  it('processes the backlog delivered while a slow start is finishing', async () => {
    const store = new (class extends MemoryScheduleStore {
      override async register(...args: Parameters<MemoryScheduleStore['register']>) { await sleep(80); return super.register(...args) }
    })()
    const { api, bot, seen } = await make({ scheduler: { store } })
    bot.schedule('0 0 1 1 *', { id: 'anual' }, () => {})
    api.text(1, 'uno'); api.text(1, 'dos'); api.text(1, 'tres')
    await bot.start()
    await until(() => seen.length === 3)
    expect(seen).toEqual(['uno', 'dos', 'tres'])
  })
})
