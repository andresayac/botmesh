/**
 * `bot.exportSubject()` / `bot.deleteSubject()`: a person's data is found by belonging (their
 * direct chats, their keys, what they wrote), whatever shape the channel's ids have.
 */
import { describe, expect, it } from 'vitest'
import { createTestBot } from '../src/testing/createTestBot.js'
import { definePlugin } from '../src/plugins/definePlugin.js'
import { MemoryDurability } from '../src/durability/memory.js'
import { MemoryStore } from '../src/store/MemoryStore.js'
import type { StoredMessage } from '../src/core/types.js'

const settle = () => new Promise((r) => setTimeout(r, 20))
type TestBot = { bot: Awaited<ReturnType<typeof createTestBot>>['bot'] }

const history = [{ role: 'user' as const, content: 'secret' }]
const bodies = async (t: TestBot, chatId: string) => (await t.bot.getStore().getMessagesByChat(chatId, 100)).map((m) => m.body)

/** Fail one inbound record for good, as the engine does after its last attempt. */
async function bury(t: TestBot, id: string): Promise<void> {
  const { inbox } = t.bot.durability!
  const message = { chatId: 'dm-9', senderId: 'ana', body: 'secret' }
  await inbox.append({ id, partitionKey: 'dm-9', kind: 'message', payload: { kind: 'message', message }, receivedAt: Date.now() }, Date.now())
  const record = await inbox.claimOne(id, { now: Date.now(), leaseMs: 1000, owner: 'x' })
  await inbox.fail(id, record!.fencingToken, 'boom', { now: Date.now() - 50, dead: true })
}

describe('subject data', () => {
  it('erases a direct chat whose id is not the user id (Discord, email)', async () => {
    const t = await createTestBot()
    t.bot.when('hola', async (ctx) => { await ctx.reply('hola Ana') })
    t.provider.incoming('hola', { from: 'dm-9', sender: 'ana' })
    await settle()
    const store = t.bot.getStore()
    await store.setConversation('dm-9', history)
    await store.setConversation('dm-9:t/7', history)
    await store.setCheckpoint('dm-9', { flowId: 'f', step: 1, state: { doc: '123' }, updatedAt: 1 })

    const exported = await t.bot.exportSubject('ana')
    expect(exported.chats.map((c) => c.id)).toEqual(['dm-9'])
    expect(exported.messages.map((m) => m.body).sort()).toEqual(['hola', 'hola Ana'])
    expect(exported.conversation).toEqual(history)
    expect(exported.conversations.map(([key]) => key).sort()).toEqual(['dm-9', 'dm-9:t/7'])
    expect(exported.checkpoints).toHaveLength(1)

    const deleted = await t.bot.deleteSubject('ana')
    expect(deleted).toMatchObject({ contacts: 1, chats: 1, messages: 2, conversations: 2, checkpoints: 1, failures: [] })
    expect(await store.listChats()).toEqual([])
    expect(await bodies(t, 'dm-9')).toEqual([])
    expect(await store.getConversation('dm-9')).toBeUndefined()
    expect(await store.listCheckpoints()).toEqual([])
    await t.bot.stop()
  })

  it('in a group erases what the person wrote and the replies that quote it, and nobody else\'s data', async () => {
    const t = await createTestBot()
    t.bot.when('mi cédula es 1', async (ctx) => { await ctx.quote('recibida tu cédula 1') })
    t.provider.incoming('mi cédula es 1', { from: 'g1', sender: 'ana', isGroup: true, id: 'm1' })
    t.provider.incoming('hola a todos', { from: 'g1', sender: 'luis', isGroup: true })
    await settle()
    const store = t.bot.getStore()
    for (const key of ['g1:ana', 'g1:t/4:ana', 'g1:luis', 'g1']) await store.setConversation(key, history)

    const exported = await t.bot.exportSubject('ana')
    expect(exported.messages.map((m) => m.body)).toEqual(['mi cédula es 1'])
    expect(exported.conversations.map(([key]) => key).sort()).toEqual(['g1:ana', 'g1:t/4:ana'])

    const deleted = await t.bot.deleteSubject('ana')
    expect(deleted).toMatchObject({ chats: 0, messages: 2, conversations: 2 })
    expect(await bodies(t, 'g1')).toEqual(['hola a todos'])
    expect(await store.getConversation('g1:luis')).toEqual(history)
    expect(await store.getConversation('g1')).toEqual(history)
    expect((await store.listContacts()).map((c) => c.id)).toEqual(['luis'])
    await t.bot.stop()
  })

  it('does not take the chat of someone whose id ends like the person\'s', async () => {
    const t = await createTestBot()
    t.provider.incoming('sms', { from: '+1555' })
    t.provider.incoming('whatsapp', { from: 'whatsapp:+1555' })
    await settle()
    const store = t.bot.getStore()
    await store.setConversation('+1555', history)
    await store.setConversation('whatsapp:+1555', history)
    await store.setCheckpoint('whatsapp:+1555', { flowId: 'f', step: 1, state: {}, updatedAt: 1 })
    expect(await t.bot.deleteSubject('+1555')).toMatchObject({ chats: 1, conversations: 1, checkpoints: 0 })
    expect(await bodies(t, 'whatsapp:+1555')).toEqual(['whatsapp'])
    expect(await store.getConversation('whatsapp:+1555')).toEqual(history)
    await t.bot.stop()
  })

  it('keeps what a third party wrote in a shared direct thread', async () => {
    const t = await createTestBot()
    t.provider.incoming('de ana', { from: 'thread-1', sender: 'ana' })
    t.provider.incoming('de luis', { from: 'thread-1', sender: 'luis' })
    await settle()
    expect(await t.bot.deleteSubject('ana')).toMatchObject({ chats: 0, messages: 1 })
    expect(await bodies(t, 'thread-1')).toEqual(['de luis'])
    await t.bot.stop()
  })

  it('covers the aliases given and the ones the channel knows', async () => {
    const t = await createTestBot()
    Object.assign(t.provider, { userAliases: async (id: string) => (id === '57300@s' ? ['99@lid'] : []) })
    for (const from of ['57300@s', '99@lid', '57311@s', 'other']) t.provider.incoming(from, { from })
    await settle()
    const exported = await t.bot.exportSubject('57300@s', { aliases: ['57311@s'] })
    expect(exported.ids.sort()).toEqual(['57300@s', '57311@s', '99@lid'])
    expect(await t.bot.deleteSubject('57300@s', { aliases: ['57311@s'] })).toMatchObject({ chats: 3, contacts: 3 })
    expect((await t.bot.getStore().listChats()).map((c) => c.id)).toEqual(['other'])
    await t.bot.stop()
  })

  it('works on a store without the optional lookups', async () => {
    const store = new MemoryStore()
    Object.assign(store, { getMessagesBySender: undefined, listConversations: undefined })
    const t = await createTestBot({ store })
    t.provider.incoming('hola', { from: 'dm-9', sender: 'ana' })
    t.provider.incoming('en tema', { from: 'g1', sender: 'ana', isGroup: true, threadId: '4' })
    await settle()
    expect(t.bot.getStore().listConversations).toBeUndefined()
    for (const key of ['dm-9', 'g1:t/4:ana']) await t.bot.getStore().setConversation(key, history)
    expect(await t.bot.deleteSubject('ana')).toMatchObject({ messages: 2, conversations: 2 })
    expect(await t.bot.getStore().getConversation('g1:t/4:ana')).toBeUndefined()
    await t.bot.stop()
  })

  it('erases the person from the durable journals, dead records included', async () => {
    const backend = new MemoryDurability()
    const t = await createTestBot({ durability: { backend } })
    t.bot.when('hola', async (ctx) => { await ctx.reply('ok') })
    t.provider.incoming('hola', { from: 'dm-9', sender: 'ana' })
    await bury(t, 'dead-1')
    t.provider.incoming('hola', { from: 'g1', sender: 'ana', isGroup: true })
    t.provider.incoming('hola', { from: 'dm-2', sender: 'luis' })
    await settle()
    const engine = t.bot.durability!
    expect(await engine.inbox.list({ state: 'dead' })).toHaveLength(1)
    const deleted = await t.bot.deleteSubject('ana')
    expect(deleted.failures).toEqual([])
    expect(deleted.journal).toBeGreaterThanOrEqual(5)
    expect((await engine.inbox.list()).map((r) => JSON.parse(r.partitionKey).at(-1))).toEqual(['dm-2'])
    expect((await engine.outbox.list()).map((r) => r.chatId)).toEqual(['dm-2'])
    expect((await t.bot.deleteSubject('ana')).journal).toBe(0)
    expect((await t.bot.deleteSubject('luis')).journal).toBe(2)
    await t.bot.stop()
  })

  it('keeps dead inbound records for `deadRetention`, then drops them', async () => {
    for (const [deadRetention, left] of [['5ms', 0], [undefined, 1], [0, 1]] as const) {
      const t = await createTestBot({
        durability: { backend: new MemoryDurability(), retention: 1, ...(deadRetention !== undefined ? { deadRetention } : {}) },
      })
      await bury(t, 'dead-1')
      ;(t.bot.durability as unknown as { lastPurge: number }).lastPurge = 0
      await t.bot.durability!.sweep()
      expect(await t.bot.durability!.inbox.list({ state: 'dead' }), String(deadRetention)).toHaveLength(left)
      await t.bot.stop()
    }
  })

  it('asks plugins and the provider, and reports what failed instead of hiding it', async () => {
    const t = await createTestBot()
    const seen: unknown[] = []
    const good = definePlugin({
      name: 'good',
      version: '1.0.0',
      install(ctx) {
        ctx.onSubjectData({ export: (s) => ({ notes: s.chatIds.length }), erase: (s) => { seen.push(s); return 2 } })
      },
    })
    const bad = definePlugin({ name: 'bad', version: '1.0.0', install(ctx) { ctx.onSubjectData({ erase: () => { throw new Error('crm down') } }) } })
    const unplug = t.bot.plug(good)
    t.bot.plug(bad)
    Object.assign(t.provider, { eraseSubject: async () => 1 })
    t.provider.incoming('hola', { from: 'dm-9', sender: 'ana' })
    await settle()
    expect((await t.bot.exportSubject('ana')).plugins).toEqual({ good: { notes: 1 } })
    const result = await t.bot.deleteSubject('ana')
    expect(result.plugins).toEqual({ good: 2, provider: 1 })
    expect(result.failures).toEqual([{ source: 'bad', error: expect.objectContaining({ message: 'crm down' }) }])
    expect(result.chats).toBe(1)
    expect(seen).toEqual([{ userId: 'ana', ids: ['ana'], chatIds: ['dm-9'] }])
    unplug()
    expect((await t.bot.deleteSubject('ana')).plugins).toEqual({ provider: 1 })
    await t.bot.stop()
  })

  it('a listing never asks a shared backend for the rows of another bot', async () => {
    const shared = new MemoryStore()
    const other: StoredMessage = { ref: { id: '1', chatId: 'x' }, chatId: 'x', senderId: 'x', timestamp: 1, type: 'text', body: 'x', fromMe: false }
    await shared.saveMessage(other)
    await shared.upsertChat({ id: 'foreign' })
    const prefixes: Array<string | undefined> = []
    const list = shared.listChats.bind(shared)
    shared.listChats = (options) => { prefixes.push(options?.prefix); return list(options) }
    const t = await createTestBot({ store: shared, tenantId: 't1' })
    expect(await t.bot.getStore().listChats()).toEqual([])
    expect(prefixes.length).toBeGreaterThan(0)
    expect(prefixes.every((p) => p !== undefined && p !== '')).toBe(true)
    await t.bot.stop()
  })
})
