/** Threads, deleted messages and shared contacts in the provider contract. */
import { afterEach, describe, expect, it } from 'vitest'
import { Bot, MemoryStore, type BotConfig, type IStore, type MessageDeletion } from '../src/index.js'
import { toInboundContacts } from '../src/spi.js'
import { MockProvider } from '../src/testing/index.js'

const settle = () => new Promise((r) => setTimeout(r, 15))
let bot: Bot | undefined
afterEach(async () => { await bot?.stop(); bot = undefined })

async function make(config: Partial<BotConfig> = {}) {
  const provider = new MockProvider()
  bot = new Bot({ provider, store: new MemoryStore(), ...config })
  // The bot's own view of the store (its keys carry the bot's scope).
  const store = (bot as unknown as { store: IStore }).store
  return { provider, store, bot }
}
const threads = (p: MockProvider) => p.outbox.map((o) => (o.options as { threadId?: string } | undefined)?.threadId)

describe('threads', () => {
  it('every ctx send goes to the thread of its message; bot.send goes where it is told', async () => {
    const { provider, bot, store } = await make()
    bot.when('hola', async (ctx) => { await ctx.reply('uno'); await ctx.quote('dos'); await ctx.photo({ url: 'https://x.test/a.jpg' }); expect(ctx.threadId).toBe('77') })
    await bot.start()
    provider.incoming('hola', { from: 'g', sender: 'ana', isGroup: true, threadId: '77' })
    await settle()
    await bot.send('g', 'general')
    await bot.send('g', 'tema', { threadId: '88' })
    expect(threads(provider)).toEqual(['77', '77', '77', undefined, '88'])
    expect((await store.getMessagesByChat('g', 10)).map((m) => m.threadId)).toEqual(['77', '77', '77', '77', undefined, '88'])
  })

  it('one person holds separate conversations in two threads, in groups and in private', async () => {
    for (const isGroup of [true, false]) {
      const { provider, bot } = await make()
      bot.conversation('nombre', async (c) => { const n = await c.ask('¿nombre?'); await c.say(`hola ${n}`) })
      bot.when('alta', (ctx) => { bot.trigger('nombre', { chatId: ctx.from, userId: ctx.sender, isGroup: ctx.isGroup, threadId: ctx.threadId }).catch(() => {}) })
      await bot.start()
      const say = async (text: string, threadId: string) => { provider.incoming(text, { from: 'c', sender: isGroup ? 'ana' : 'c', isGroup, threadId }); await settle() }
      await say('alta', '1'); await say('alta', '2')
      await say('Ana', '2')
      await say('Bea', '1')
      expect(provider.outbox.map((o) => [(o.content as { text: string }).text, (o.options as { threadId: string }).threadId])).toEqual([
        ['¿nombre?', '1'], ['¿nombre?', '2'], ['hola Ana', '2'], ['hola Bea', '1'],
      ])
      await bot.stop()
    }
  })
})

describe('deleted messages', () => {
  async function stored(config: Partial<BotConfig> = {}) {
    const t = await make(config)
    const events: MessageDeletion[] = []
    t.bot.on('message-deleted', (d) => { events.push(d) })
    await t.bot.start()
    t.provider.incoming('mi clave es 1234', { from: 'g', sender: 'ana', isGroup: true, id: 'm1' } as never)
    await settle()
    const [row] = await t.store.getMessagesByChat('g', 1)
    return { ...t, events, ref: row!.ref, row: () => t.store.getMessage(row!.ref) }
  }

  it('erases the stored content and tells the bot what it was', async () => {
    const t = await stored()
    t.provider.incomingDeletion(t.ref, { deletedBy: 'ana' })
    await settle()
    expect(t.events).toEqual([expect.objectContaining({ deletedBy: 'ana', message: expect.objectContaining({ body: 'mi clave es 1234' }) })])
    const row = await t.row()
    expect(row).toMatchObject({ senderId: 'ana', type: 'text', deletedAt: expect.any(Number) })
    expect(JSON.stringify(row)).not.toContain('1234')
  })

  it("'keep' only marks it", async () => {
    const t = await stored({ deletedMessages: 'keep' })
    t.provider.incomingDeletion(t.ref, { deletedBy: 'ana' })
    await settle()
    expect(await t.row()).toMatchObject({ body: 'mi clave es 1234', deletedAt: expect.any(Number) })
  })

  it('ignores a deletion by someone else, unless the provider vouches for an admin', async () => {
    const t = await stored()
    t.provider.incomingDeletion(t.ref, { deletedBy: 'mallory' })
    await settle()
    expect(t.events).toEqual([])
    expect((await t.row())?.body).toBe('mi clave es 1234')
    t.provider.incomingDeletion(t.ref, { deletedBy: 'admin', byAdmin: true })
    await settle()
    expect(t.events).toHaveLength(1)
    expect((await t.row())?.body).toBeUndefined()
  })

  it('reports a deletion of a message the store does not have', async () => {
    const t = await stored()
    t.provider.incomingDeletion({ id: 'viejo', chatId: 'g' }, { deletedBy: 'ana' })
    await settle()
    expect(t.events).toEqual([expect.objectContaining({ ref: { id: 'viejo', chatId: 'g' } })])
    expect(await t.store.getMessage({ id: 'viejo', chatId: 'g' })).toBeFalsy()
  })
})

describe('shared contacts', () => {
  it('reach the handler and the store', async () => {
    const { provider, bot, store } = await make()
    let got: unknown
    bot.onType('contact', (ctx) => { got = ctx.sharedContacts })
    await bot.start()
    const contacts = [{ name: 'Ana', phones: ['+57 300 111 2233'] }]
    provider.incoming('Ana', { contacts })
    await settle()
    expect(got).toEqual(contacts)
    expect((await store.getMessagesByChat((await store.listChats())[0]!.id, 1))[0]!.contacts).toEqual(contacts)
  })

  it('reads the fields, and a vCard for what they do not give', () => {
    const vcard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nN:Pérez;Ana;;;\r\nFN:Ana\\, la\r\n  de ventas\r\nitem1.TEL;type=CELL;waid=573001112233:+57 300 111\r\n  2233\r\nTEL:tel:+5716000000\r\nEND:VCARD'
    expect(toInboundContacts([{ vcard, userIdOf: (id) => `${id}@w` }])).toEqual([
      { name: 'Ana, la de ventas', phones: ['+57 300 111 2233', '+5716000000'], userId: '573001112233@w' },
    ])
    expect(toInboundContacts([{ vcard: 'N:Pérez;Ana;;;\nTEL;waid=57300:' }])).toEqual([{ name: 'Ana Pérez', phones: ['+57300'] }])
    expect(toInboundContacts([{ name: 'Bea', phones: ['1', 1, ' '], userId: 7 }, null, {}, { name: '  ' }])).toEqual([{ name: 'Bea', phones: ['1'], userId: '7' }])
    expect(toInboundContacts([{}, undefined])).toBeUndefined()
  })
})
