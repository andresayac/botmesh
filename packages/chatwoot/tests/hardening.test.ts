import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createTestBot } from '@botmesh/core/testing'
import { chatwootPlugin } from '../src/index.js'
import { ChatwootMapping, memoryKeyValue } from '../src/mapping.js'
import { FakeChatwoot, publicResolver } from './fakeChatwoot.js'

function plugin(over: Record<string, unknown> = {}) {
  const fake = new FakeChatwoot()
  return chatwootPlugin({
    baseUrl: 'https://chatwoot.test', apiKey: 'k', accountId: 1, inboxId: 1,
    webhookSecret: 'shh', now: () => 1_800_000_000_000,
    http: { fetch: fake.fetch as typeof globalThis.fetch, resolver: publicResolver },
    ...over,
  } as Parameters<typeof chatwootPlugin>[0])
}

describe('chatwoot — webhook signatures are bound to a timestamp', () => {
  const raw = Buffer.from(JSON.stringify({ event: 'conversation_created', id: 1 }))
  const sig = (msg: string | Buffer) => createHmac('sha256', 'shh').update(msg).digest('hex')

  it('rejects a signature without x-chatwoot-timestamp by default (it could be replayed forever)', async () => {
    const { bot } = await createTestBot()
    const p = plugin()
    bot.plug(p)
    expect((await p.handleWebhook({ rawBody: raw, headers: { 'x-chatwoot-signature': sig(raw) } })).status).toBe(401)
    // A timestamp header does not unlock the untimed form either.
    const ts = String(1_800_000_000)
    expect((await p.handleWebhook({ rawBody: raw, headers: { 'x-chatwoot-signature': sig(raw), 'x-chatwoot-timestamp': ts } })).status).toBe(401)
    expect((await p.handleWebhook({ rawBody: raw, headers: { 'x-chatwoot-signature': sig(`${ts}.${raw.toString()}`), 'x-chatwoot-timestamp': ts } })).status).toBe(200)
    await bot.stop()
  })

  it('accepts the untimed form only with webhookAllowUntimedSignature: true', async () => {
    const { bot } = await createTestBot()
    const p = plugin({ webhookAllowUntimedSignature: true })
    bot.plug(p)
    expect((await p.handleWebhook({ rawBody: raw, headers: { 'x-chatwoot-signature': sig(raw) } })).status).toBe(200)
    await bot.stop()
  })
})

describe('chatwoot — mapping cache is bounded', () => {
  it('keeps at most maxCached links in memory and still answers from storage', async () => {
    const kv = memoryKeyValue()
    const m = new ChatwootMapping(kv, 'chatwoot:', 100)
    for (let i = 0; i < 1_000; i++) await m.set(`c${i}`, { contactId: i, conversationId: 10_000 + i })
    const internals = m as unknown as { links: Map<string, unknown>; reverse: Map<number, string> }
    expect(internals.links.size).toBeLessThanOrEqual(100)
    expect(internals.reverse.size).toBeLessThanOrEqual(100)
    expect(await m.get('c1')).toEqual({ contactId: 1, conversationId: 10_001 })
    expect(await m.chatOf(10_002)).toBe('c2')
    expect(internals.links.size).toBeLessThanOrEqual(100)
  })
})

describe('chatwoot — data-subject requests', () => {
  it('exportSubject() returns the link and deleteSubject() removes it in both directions', async () => {
    const { bot, provider } = await createTestBot()
    const storage = memoryKeyValue()
    const p = plugin({ storage, inboxId: 2, apiKey: 'secret-key' })
    bot.plug(p)
    provider.incoming('hola', { from: 'dm-1', sender: 'ana' })
    await new Promise((r) => setTimeout(r, 20))
    await p.flush()
    const conversationId = await p.conversationOf('dm-1')
    expect(conversationId).toBeDefined()
    expect((await bot.exportSubject('ana')).plugins.chatwoot).toMatchObject([{ chatId: 'dm-1', conversationId }])
    expect((await bot.deleteSubject('ana')).plugins).toEqual({ chatwoot: 1 })
    expect(await p.conversationOf('dm-1')).toBeUndefined()
    expect(await p.chatOf(conversationId!)).toBeUndefined()
    expect(await storage.get('chatwoot:chat:dm-1')).toBe('')
    await bot.stop()
  })

  it('reports a storage failure instead of counting the link as erased', async () => {
    const { bot } = await createTestBot()
    const base = memoryKeyValue()
    await base.set('chatwoot:chat:ana', JSON.stringify({ contactId: 1 }))
    bot.plug(plugin({ storage: { get: base.get, set: async () => { throw new Error('read-only') } } }))
    const result = await bot.deleteSubject('ana')
    expect(result.plugins).toEqual({})
    expect(result.failures).toMatchObject([{ source: 'chatwoot', error: { message: 'read-only' } }])
    await bot.stop()
  })
})
