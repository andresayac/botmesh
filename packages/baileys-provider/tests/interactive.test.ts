/** Native buttons, lists, cards and carousels, their taps, message edits and outgoing mentions. */
import { describe, expect, it, vi } from 'vitest'
import { Bot, UnsupportedContentError, type OutboundContent } from '@botmesh/core'
import { assertCapabilityContract } from '@botmesh/core/testing'
import type { WAMessage } from '@whiskeysockets/baileys'
import { connect, ME_LID, ME_PN } from './support/harness.js'

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>()
  const { fakeMakeWASocket } = await import('./support/harness.js')
  return { ...actual, default: fakeMakeWASocket, makeCacheableSignalKeyStore: (keys: unknown) => keys }
})

const { BaileysProvider } = await import('../src/BaileysProvider.js')
const { toOutbound } = await import('../src/toOutbound.js')

const ANA = '573001111111@s.whatsapp.net'
const OTHER_BOT = '573009999999@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const PNG = Buffer.from('png')
const native = (content: OutboundContent) => toOutbound(content, {}, 'native')
const rejected = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e)
const replies = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `b${i}`, title: `B${i}` }))

describe('buttons', () => {
  it('stay numbered text by default, now with their links', async () => {
    expect(await toOutbound({ kind: 'buttons', text: 'Pay?', buttons: [{ id: 'y', title: 'Yes' }, { id: 'l', title: 'Pay', url: 'https://pay.example/1' }] }))
      .toEqual({ text: 'Pay?\n1) Yes\n2) Pay: https://pay.example/1' })
  })

  it('native: reply buttons', async () => {
    expect(await native({ kind: 'buttons', text: 'Sure?', footer: 'Shop', buttons: [{ id: 'y', title: 'Yes' }, { id: 'n', title: 'No' }] }))
      .toEqual({ replyButtons: { body: 'Sure?', footer: 'Shop', buttons: [{ id: 'y', text: 'Yes' }, { id: 'n', text: 'No' }] } })
  })

  it('native: link buttons', async () => {
    expect(await native({ kind: 'buttons', text: 'Pay', buttons: [{ id: 'l', title: 'Open', url: 'https://pay.example/1' }] }))
      .toEqual({ interactive: { body: 'Pay', nativeFlow: { buttons: [{ type: 'cta_url', text: 'Open', url: 'https://pay.example/1' }] } } })
  })

  it('native: WhatsApp Web refuses replies mixed with links, so the links go in the text', async () => {
    expect(await native({ kind: 'buttons', text: 'Pay?', buttons: [{ id: 'y', title: 'Yes' }, { id: 'l', title: 'Pay', url: 'https://pay.example/1' }] }))
      .toEqual({ replyButtons: { body: 'Pay?\n\nPay: https://pay.example/1', buttons: [{ id: 'y', text: 'Yes' }] } })
  })

  it.each([
    ['more than 10 replies', replies(11)],
    ['more than 3 links', replies(4).map((b) => ({ ...b, url: 'https://a.example' }))],
    ['no buttons', []],
    ['a repeated id', [{ id: 'x', title: 'A' }, { id: 'x', title: 'B' }]],
    ['an empty title', [{ id: 'x', title: ' ' }]],
  ])('native: %s falls back to numbered text', async (_label, buttons) => {
    expect(await native({ kind: 'buttons', text: 'Pick', buttons })).toEqual({ text: expect.stringMatching(/^Pick/) })
  })
})

describe('lists', () => {
  const list: OutboundContent = {
    kind: 'list', text: 'Menu', buttonText: 'See', footer: 'Shop',
    sections: [{ title: 'Drinks', rows: [{ id: 'c', title: 'Coffee', description: 'Hot' }] }, { title: 'Food', rows: [{ id: 'p', title: 'Pie' }] }],
  }
  it('native', async () => {
    expect(await native(list)).toEqual({ list: { body: 'Menu', buttonText: 'See', footer: 'Shop', sections: [
      { title: 'Drinks', rows: [{ id: 'c', title: 'Coffee', description: 'Hot' }] }, { title: 'Food', rows: [{ id: 'p', title: 'Pie' }] },
    ] } })
  })
  it('as text keep section titles and descriptions', async () => {
    expect(await toOutbound(list)).toEqual({ text: 'Menu\nDrinks\n1) Coffee — Hot\nFood\n2) Pie\n\nShop' })
  })
  it('native without rows falls back to text', async () => {
    expect(await native({ kind: 'list', text: 'Menu', buttonText: 'See', sections: [] })).toEqual({ text: 'Menu' })
  })
})

describe('cards', () => {
  const card = { kind: 'card', title: 'Pie', body: 'Apple', imageUrl: 'https://cdn.example/p.png', buttons: [{ id: 'buy', title: 'Buy' }] } as const
  const remote = () => ({ resolver: async () => ['93.184.216.34'], fetch: vi.fn(async () => new Response(PNG, { status: 200 })) })

  it('native: image, text and buttons, with the image fetched by the safe downloader', async () => {
    const cfg = remote()
    const out = await toOutbound({ ...card, buttons: [...card.buttons] }, cfg, 'native') as { replyButtons: { header: { image: unknown } } }
    expect(cfg.fetch).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ replyButtons: { body: 'Pie\nApple', buttons: [{ id: 'buy', text: 'Buy' }] } })
    expect(Buffer.isBuffer(out.replyButtons.header.image)).toBe(true)
  })
  it('as text: the image with everything else in its caption', async () => {
    expect(await toOutbound({ ...card, buttons: [...card.buttons] }, remote())).toMatchObject({ image: expect.any(Buffer), caption: 'Pie\nApple\n1) Buy' })
  })
  it('without image or buttons is plain text', async () => {
    expect(await native({ kind: 'card', title: 'Pie', body: 'Apple' })).toEqual({ text: 'Pie\nApple' })
  })
})

describe("sendNative('baileys')", () => {
  const send = (interactive: unknown, remote = {}) => toOutbound({ kind: 'native', provider: 'baileys', payload: { interactive } }, remote)

  it('sends a carousel', async () => {
    expect(await send({ body: 'Today', cards: [{ image: PNG, body: 'Pie', buttons: [{ type: 'reply', id: 'p', title: 'Buy' }] }] })).toEqual({
      interactive: { body: 'Today', carousel: { cards: [{ header: { image: PNG }, body: 'Pie', buttons: [{ type: 'quick_reply', id: 'p', text: 'Buy' }] }] } },
    })
  })
  it('sends call, copy and link buttons', async () => {
    expect(await send({ body: 'Help', buttons: [
      { type: 'call', title: 'Call', phoneNumber: '+573001234567' }, { type: 'copy', title: 'Copy', code: 'XMAS' }, { type: 'url', title: 'Web', url: 'https://a.example' },
    ] })).toEqual({ interactive: { body: 'Help', nativeFlow: { buttons: [
      { type: 'cta_call', text: 'Call', phoneNumber: '+573001234567' }, { type: 'cta_copy', text: 'Copy', code: 'XMAS' }, { type: 'cta_url', text: 'Web', url: 'https://a.example' },
    ] } } })
  })
  it('sends an offer without buttons', async () => {
    expect(await send({ body: 'Sale', offer: { text: '20% off', code: 'XMAS', expiresAt: 1_800_000_000_000 } })).toEqual({
      interactive: { body: 'Sale', nativeFlow: { buttons: [], limitedTimeOffer: { text: '20% off', copyCode: 'XMAS', expirationTime: 1_800_000_000_000 } } },
    })
  })
  it('refuses media on a private host', async () => {
    const fetch = vi.fn()
    expect(await rejected(send({ cards: [{ image: 'http://127.0.0.1/a.png', buttons: [{ type: 'reply', id: 'p', title: 'Buy' }] }] }, { fetch }))).toBeInstanceOf(UnsupportedContentError)
    expect(fetch).not.toHaveBeenCalled()
  })
  it.each([
    ['nothing to show', { body: 'x' }],
    ['replies mixed with links', { buttons: [{ type: 'reply', id: 'a', title: 'A' }, { type: 'url', title: 'W', url: 'https://a.example' }] }],
    ['too many links', { buttons: Array.from({ length: 4 }, () => ({ type: 'url', title: 'W', url: 'https://a.example' })) }],
    ['an unknown button', { buttons: [{ type: 'nope', title: 'W' }] }],
    ['a card without image or video', { cards: [{ body: 'x', buttons: [{ type: 'reply', id: 'a', title: 'A' }] }] }],
    ['cards and buttons together', { cards: [{ image: PNG, buttons: [] }], buttons: [{ type: 'reply', id: 'a', title: 'A' }] }],
    ['a payload of another shape', undefined],
  ])('rejects %s', async (_label, interactive) => {
    expect(await rejected(send(interactive))).toBeInstanceOf(UnsupportedContentError)
  })
  it('rejects a payload for another provider', async () => {
    expect(await rejected(toOutbound({ kind: 'native', provider: 'discord', payload: { interactive: { body: 'x', buttons: replies(1) } } }))).toBeInstanceOf(UnsupportedContentError)
  })
})

describe('taps', () => {
  const tap = (content: object, key: object = {}): Record<string, unknown> => ({ 'messages.upsert': { type: 'notify', messages: [{
    key: { remoteJid: ANA, fromMe: false, id: 'T1', ...key }, message: content, messageTimestamp: 1_760_000_000,
  } as unknown as WAMessage] } })
  const inGroup = { remoteJid: GROUP, participant: ANA }

  it.each([
    ['a reply button', { templateButtonReplyMessage: { selectedId: 'y', selectedDisplayText: 'Yes' } }, 'button', 'y'],
    ['a legacy button', { buttonsResponseMessage: { selectedButtonId: 'y', selectedDisplayText: 'Yes' } }, 'button', 'y'],
    ['a list row', { listResponseMessage: { title: 'Coffee', singleSelectReply: { selectedRowId: 'c' } } }, 'list', 'c'],
    ['a native flow choice', { interactiveResponseMessage: { body: { text: 'Coffee' }, nativeFlowResponseMessage: { name: 'x', paramsJson: '{"id":"c"}' } } }, 'button', 'c'],
  ])('%s arrives as an interaction with its id', async (_label, content, kind, data) => {
    const h = await connect(BaileysProvider, { interactive: 'native' })
    await h.emit(tap(content))
    expect(h.ofKind('message')).toEqual([])
    expect(h.ofKind('interaction')).toMatchObject([{ interaction: { interactionId: 'T1', chatId: ANA, senderId: ANA, isGroup: false, kind, data, timestamp: 1_760_000_000_000 } }])
  })

  it.each([ME_PN, ME_LID])('in a group, a tap on a message of the bot (%s) is an interaction', async (participant) => {
    const h = await connect(BaileysProvider, { interactive: 'native' })
    await h.emit(tap({ templateButtonReplyMessage: { selectedId: 'y', selectedDisplayText: 'Yes', contextInfo: { stanzaId: 'OUT', participant } } }, inGroup))
    expect(h.ofKind('interaction')).toMatchObject([{ interaction: { chatId: GROUP, senderId: ANA, isGroup: true, data: 'y' } }])
  })

  it("in a group, a tap on another bot's buttons stays a message with the visible text", async () => {
    const h = await connect(BaileysProvider, { interactive: 'native' })
    await h.emit(tap({ templateButtonReplyMessage: { selectedId: 'y', selectedDisplayText: 'Yes', contextInfo: { stanzaId: 'OUT', participant: OTHER_BOT } } }, inGroup))
    expect(h.ofKind('interaction')).toEqual([])
    expect(h.ofKind('message')).toMatchObject([{ message: { type: 'buttons', body: 'Yes' } }])
  })

  it('a flow answer without an id is a message with its text, not unknown', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(tap({ interactiveResponseMessage: { body: { text: 'Sent' }, nativeFlowResponseMessage: { name: 'form', paramsJson: 'not json' } } }))
    expect(h.ofKind('message')).toMatchObject([{ message: { type: 'buttons', body: 'Sent' } }])
  })
})

describe('provider', () => {
  it('declares buttons and lists only in native mode, and rejects a wrong value', () => {
    const text = new BaileysProvider()
    const on = new BaileysProvider({ interactive: 'native' })
    expect([text.capabilities.buttons, text.capabilities.lists, on.capabilities.buttons, on.capabilities.lists]).toEqual([false, false, true, true])
    assertCapabilityContract(text)
    assertCapabilityContract(on)
    expect(() => new BaileysProvider({ interactive: 'yes' as never })).toThrow(TypeError)
  })

  it('send() uses the configured mode', async () => {
    const h = await connect(BaileysProvider, { interactive: 'native' })
    await h.provider.send(ANA, { kind: 'buttons', text: 'Sure?', buttons: [{ id: 'y', title: 'Yes' }] })
    expect(h.sock.sendMessage.mock.calls[0]![1]).toHaveProperty('replyButtons')
  })

  it('a tap reaches the handler of a bot with the id of the button', async () => {
    const h = await connect(BaileysProvider, { interactive: 'native' })
    const provider = Object.assign(Object.create(h.provider) as typeof h.provider, { start: async () => {}, stop: async () => {} })
    const bot = new Bot({ provider })
    const got = vi.fn()
    bot.when('buy', async (ctx) => { got(ctx.interaction?.data, ctx.type) })
    await bot.start()
    await h.emit(tapDm('buy'))
    await vi.waitFor(() => expect(got).toHaveBeenCalledWith('buy', 'buttons'))
    await bot.stop()
  })
  const tapDm = (id: string) => ({ 'messages.upsert': { type: 'notify', messages: [{ key: { remoteJid: ANA, fromMe: false, id: 'T9' }, message: { templateButtonReplyMessage: { selectedId: id, selectedDisplayText: 'Buy now' } }, messageTimestamp: Math.floor(Date.now() / 1000) }] } })

  it('sends mentions', async () => {
    const h = await connect(BaileysProvider)
    await h.provider.send(GROUP, { kind: 'text', text: 'Hi @573001111111' }, { mentions: [ANA] })
    expect(h.sock.sendMessage.mock.calls[0]![1]).toEqual({ text: 'Hi @573001111111', mentions: [ANA] })
    await h.provider.send(GROUP, { kind: 'location', lat: 1, lng: 2 }, { mentions: [ANA] })
    expect(h.sock.sendMessage.mock.calls[1]![1]).not.toHaveProperty('mentions')
  })
})

describe('editing a sent message', () => {
  it('sends the new text for the original message and keeps its ref', async () => {
    const h = await connect(BaileysProvider)
    const { ref } = await h.provider.send(ANA, { kind: 'text', text: 'typo' })
    const res = await h.provider.editMessage(ref, { kind: 'text', text: 'fixed' })
    expect(h.sock.sendMessage).toHaveBeenLastCalledWith(ANA, { text: 'fixed', edit: { remoteJid: ANA, fromMe: true, id: 'OUT-1' } })
    expect(res.ref.id).toBe('OUT-1')
  })
  it('works with a ref read back from a store', async () => {
    const h = await connect(BaileysProvider)
    await h.provider.editMessage({ id: 'OLD', chatId: ANA }, { kind: 'text', text: 'fixed' })
    expect(h.sock.sendMessage).toHaveBeenLastCalledWith(ANA, { text: 'fixed', edit: { remoteJid: ANA, fromMe: true, id: 'OLD' } })
  })
  it("rejects other content, someone else's message and a message that was not text", async () => {
    const h = await connect(BaileysProvider)
    const edit = (native: unknown, content: OutboundContent = { kind: 'text', text: 'x' }) => rejected(h.provider.editMessage({ id: 'A', chatId: ANA, native }, content))
    expect(await edit(undefined, { kind: 'image', media: PNG })).toBeInstanceOf(UnsupportedContentError)
    expect(await edit({ key: { remoteJid: ANA, id: 'A', fromMe: false } })).toBeInstanceOf(UnsupportedContentError)
    expect(await edit({ key: { remoteJid: ANA, id: 'A', fromMe: true }, message: { interactiveMessage: {} } })).toBeInstanceOf(UnsupportedContentError)
    expect(h.sock.sendMessage).not.toHaveBeenCalled()
  })
})

describe("Baileys' own message builder", () => {
  it('accepts everything above, without its "recipients may not see this" warning', async () => {
    const { generateWAMessageContent, getBizNodeForMessage } = await import('@whiskeysockets/baileys')
    const warn = vi.fn()
    const logger = { level: 'warn', child: () => logger, trace() {}, debug() {}, info() {}, warn, error() {} }
    const build = async (content: OutboundContent) => {
      const built = await generateWAMessageContent(await native(content), { logger, upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' }) } as never)
      return { built, biz: getBizNodeForMessage(built) }
    }
    const link = { id: 'l', title: 'Web', url: 'https://a.example' }
    const sent: OutboundContent[] = [
      { kind: 'buttons', text: 'Pick', buttons: replies(10) },
      { kind: 'buttons', text: 'Pick', buttons: [link] },
      { kind: 'buttons', text: 'Pick', buttons: [...replies(2), link] },
      { kind: 'list', text: 'Menu', buttonText: 'See', sections: [{ title: 'A', rows: replies(3) }] },
      { kind: 'native', provider: 'baileys', payload: { interactive: { offer: { text: 'Sale', code: 'X' } } } },
      { kind: 'native', provider: 'baileys', payload: { interactive: { buttons: [{ type: 'copy', title: 'Copy', code: 'X' }] } } },
    ]
    for (const content of sent) {
      const { built, biz } = await build(content)
      expect(built.interactiveMessage ?? built.listMessage, content.kind).toBeTruthy()
      expect(biz?.tag, content.kind).toBe('biz')
    }
    expect(warn).not.toHaveBeenCalled()
  })
})
