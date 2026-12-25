/** Usage limits of the autoresponder: a stranger must not be able to run up the bill. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestBot } from '@botmesh/core/testing'
import { MockAIProvider } from '../src/MockAIProvider.js'
import { ContextManager } from '../src/ContextManager.js'
import { AutoreplyLimits } from '../src/limits.js'
import { aiPlugin, type AIPluginConfig } from '../src/plugin.js'
import type { GenerateInput } from '../src/types.js'

afterEach(() => { vi.useRealTimers() })

async function setup(cfg: AIPluginConfig = {}, usage?: { input: number; output: number }) {
  const calls: GenerateInput[] = []
  const mock = new MockAIProvider({ reply: 'ok' })
  const generate = mock.generate.bind(mock)
  mock.generate = async (input) => { calls.push(input); return { ...await generate(input), usage } }
  const { bot, chat } = await createTestBot({ lang: 'en' })
  bot.plug(aiPlugin({ instance: mock, humanizeTyping: false, ...cfg }))
  const send = async (text: string, times = 1) => { for (let i = 0; i < times; i++) await chat.send(text); await new Promise((r) => setTimeout(r, 30)) }
  return { bot, chat, calls, send }
}

describe('aiPlugin limits', () => {
  it('answers 30 messages in 10 minutes by default, then says so once', async () => {
    const t = await setup()
    await t.send('hi', 40)
    expect(t.calls).toHaveLength(30)
    expect(t.chat.replies().filter((r) => r !== 'ok')).toEqual(['You have sent a lot of messages. Please wait a few minutes and write again.'])
  })

  it('refuses a message that is too long before calling the model', async () => {
    const t = await setup({ limits: { maxInputChars: 10 } })
    await t.send('x'.repeat(11))
    expect(t.calls).toHaveLength(0)
    expect(t.chat.replies()).toEqual(['Your message is too long. Please send it in under 10 characters.'])
    await t.send('x'.repeat(10))
    expect(t.calls).toHaveLength(1)
  })

  it('caps the characters of history sent', async () => {
    const t = await setup({ limits: { maxHistoryChars: 100 } })
    await t.send('y'.repeat(40), 6)
    const last = t.calls.at(-1)!.messages
    expect(last[0]!.role).toBe('user')
    expect(JSON.stringify(last.slice(0, -1)).length).toBeLessThan(250)
    expect(last.length).toBe(5) // two past turns + the question
  })

  it('stops at the daily token budget, tells each user once, and starts over the next day', async () => {
    let now = Date.UTC(2026, 0, 1, 23)
    const limits = new AutoreplyLimits({ dailyTokens: 100 }, () => now)
    const provider = limits.meter(Object.assign(new MockAIProvider({ reply: 'ok' }), { generate: async () => ({ text: 'ok', usage: { input: 80, output: 20 } }) }))
    expect(limits.check('a', 'hi')).toBeUndefined()
    await provider.generate({ messages: [] })
    expect(limits.check('a', 'hi')).toEqual({ reason: 'budget', notify: true })
    expect(limits.check('a', 'hi')).toEqual({ reason: 'budget', notify: false })
    expect(limits.check('b', 'hi')).toEqual({ reason: 'budget', notify: true })
    now += 2 * 3_600_000
    expect(limits.check('a', 'hi')).toBeUndefined()
  })

  it('counts the tokens of the whole plugin and stops the autoreply', async () => {
    const t = await setup({ limits: { dailyTokens: 150 } }, { input: 90, output: 10 })
    await t.send('hi', 4)
    expect(t.calls).toHaveLength(2)
    expect(t.chat.replies().at(-1)).toMatch(/today/)
  })

  it('estimates streams that report no usage, also when they are cut short', async () => {
    const limits = new AutoreplyLimits({ dailyTokens: 1000 })
    const provider = limits.meter({ name: 'x', generate: async () => ({ text: '', model: 'x' }), async *stream() { yield 'a'.repeat(400); yield 'b'.repeat(400) } })
    for await (const _ of provider.stream({ messages: [{ role: 'user', content: 'hi' }] })) break
    expect(limits.spentToday).toBeGreaterThanOrEqual(100)
    expect(limits.spentToday).toBeLessThan(200)
  })

  it('lets a user in again once the window slides', () => {
    let now = 0
    const limits = new AutoreplyLimits({ perUser: { max: 2, window: '1m' } }, () => now)
    expect([limits.check('a', ''), limits.check('a', '')]).toEqual([undefined, undefined])
    expect(limits.check('a', '')).toEqual({ reason: 'rate', notify: true })
    expect(limits.check('b', '')).toBeUndefined()
    now = 60_001
    expect(limits.check('a', '')).toBeUndefined()
  })

  it('false removes every limit', async () => {
    const t = await setup({ limits: false })
    await t.send('z'.repeat(9000), 35)
    expect(t.calls).toHaveLength(35)
  })

  it.each([
    [{ maxInputChars: 0 }, /limits\.maxInputChars/],
    [{ dailyTokens: Number.NaN }, /limits\.dailyTokens/],
    [{ perUser: { max: 0, window: '1m' } }, /limits\.perUser\.max/],
    [{ perUser: { max: 1, window: 'soon' } }, /limits\.perUser\.window/],
  ])('rejects %j at config time', (limits, message) => {
    expect(() => aiPlugin({ limits })).toThrow(message)
  })

  it('ContextManager keeps everything without maxChars', async () => {
    const store = new Map<string, never[]>()
    const ctx = new ContextManager({ getConversation: async (k) => store.get(k), setConversation: async (k, m) => { store.set(k, m as never[]) }, clearConversation: async () => {} })
    await ctx.append('k', { role: 'user', content: 'x'.repeat(100_000) })
    expect(await ctx.history('k')).toHaveLength(1)
  })
})
