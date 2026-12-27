/** The plugin's own messages come back through the webhook: they are never an agent's reply. */
import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@botmesh/core'
import { createTestBot } from '@botmesh/core/testing'
import { chatwootPlugin } from '../src/index.js'
import { FakeChatwoot, publicResolver } from './fakeChatwoot.js'

const CHAT = 'user@s.whatsapp.net'

const pluginFor = (fake: FakeChatwoot) => chatwootPlugin({
  baseUrl: 'https://chatwoot.example.com',
  apiKey: 'secret-key',
  accountId: 1,
  inboxId: 2,
  webhookToken: 'hook-token',
  http: { fetch: fake.fetch as typeof globalThis.fetch, resolver: publicResolver },
})

/** The webhook Chatwoot sends for a stored outgoing message (the token owner is a `user`). */
const webhookOf = (fake: FakeChatwoot, attributes?: unknown) => {
  const conv = fake.onlyConversation()
  const msg = conv.messages.find((m) => m.message_type === 'outgoing')!
  return {
    rawBody: JSON.stringify({
      event: 'message_created', id: msg.id, content: msg.content, message_type: 'outgoing', private: false,
      content_attributes: attributes ?? msg.content_attributes,
      sender: { id: 7, name: 'Ana', type: 'user' }, inbox: { id: 2 }, conversation: { id: conv.id, status: 'open' },
    }),
    headers: {},
    query: { token: 'hook-token' },
  }
}

describe('chatwootPlugin — its own messages in the webhook', () => {
  it('does not resend a message whose creation answered 504 after storing it', async () => {
    const { bot, chat } = await createTestBot()
    const fake = new FakeChatwoot()
    const plugin = pluginFor(fake)
    bot.plug(plugin)
    bot.when('hola', (ctx) => ctx.reply('soy el bot'))
    fake.onMessageCreated = (_id, m) => { fake.failAfterCreate = m.message_type === 'outgoing' }
    await chat.send('hola')
    await chat.expectReply('soy el bot')
    await plugin.flush()
    expect(await plugin.handleWebhook(webhookOf(fake))).toMatchObject({ status: 200 })
    await plugin.flush()
    expect(chat.replies()).toEqual(['soy el bot'])
    expect(bot.isHandedOff(CHAT)).toBe(false)
    await bot.stop()
  })

  it('another replica over the same store does not take it for an agent reply', async () => {
    const store = new MemoryStore()
    const fake = new FakeChatwoot()
    const a = await createTestBot({ store })
    const pluginA = pluginFor(fake)
    a.bot.plug(pluginA)
    a.bot.when('hola', (ctx) => ctx.reply('soy el bot'))
    await a.chat.send('hola')
    await a.chat.expectReply('soy el bot')
    await pluginA.flush()

    const b = await createTestBot({ store })
    const pluginB = pluginFor(fake)
    b.bot.plug(pluginB)
    await pluginB.handleWebhook(webhookOf(fake))
    await pluginB.handleWebhook(webhookOf(fake, JSON.stringify({ botmesh: true })))
    await pluginB.flush()
    expect(b.chat.replies()).toEqual([])
    expect(b.bot.isHandedOff(CHAT)).toBe(false)

    // Without the mark it is a person writing: the check above does see the chat.
    await pluginB.handleWebhook(webhookOf(fake, {}))
    await pluginB.flush()
    expect(b.chat.replies()).toEqual(['soy el bot'])
    expect(b.bot.isHandedOff(CHAT)).toBe(true)
    await a.bot.stop()
    await b.bot.stop()
  })
})
