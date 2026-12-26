/** Receipts of the bot's messages, deletions for everyone and contact cards. */
import { describe, it, expect, vi } from 'vitest'
import { ME, ME_PN, connect, fakeMakeWASocket } from './support/harness.js'

vi.mock('@whiskeysockets/baileys', async (original) => {
  const real = await original<typeof import('@whiskeysockets/baileys')>()
  return { ...real, default: fakeMakeWASocket, makeWASocket: fakeMakeWASocket }
})
const { BaileysProvider } = await import('../src/BaileysProvider.js')

const PN = '573001112233@s.whatsapp.net'
const LID = '184523390222111@lid'
const OTHER = '573009990000@s.whatsapp.net'
const OTHER_LID = '199999999999999@lid'
const GROUP = '120363041234567890@g.us'
const update = (key: object, u: object) => ({ 'messages.update': [{ key, update: u }] })
const sent = (remoteJid: string, status: number, extra: object = {}) => update({ remoteJid, id: 'OUT', fromMe: true }, { status, messageTimestamp: 1760700000, ...extra })

describe('receipts', () => {
  it('reports the 1:1 receipts of the bot under one chat id, however WhatsApp addresses it', async () => {
    const h = await connect(BaileysProvider)
    h.sock.lidMap.set(LID, '573001112233:0@s.whatsapp.net')
    await h.emit(sent(PN, 2))
    await h.emit(sent(LID, 3))
    await h.emit(sent(LID, 4))
    await h.emit(update({ remoteJid: PN, id: 'IN', fromMe: false }, { status: 4 }))
    expect(h.ofKind('status').map((e) => [e.status.ref.chatId, e.status.status, e.status.recipient, e.status.timestamp])).toEqual([
      [PN, 'sent', PN, 1760700000_000], [PN, 'delivered', PN, 1760700000_000], [PN, 'read', PN, 1760700000_000],
    ])
  })

  it("'off' still reports a refused send, with its code", async () => {
    const h = await connect(BaileysProvider, { receipts: 'off' })
    await h.emit(sent(PN, 3))
    await h.emit(sent(PN, 0, { messageStubParameters: ['463', 'restricted'] }))
    expect(h.ofKind('status').map((e) => e.status)).toEqual([expect.objectContaining({ status: 'failed', error: { code: '463', message: 'restricted' } })])
  })

  it("reports each group member only with 'all'", async () => {
    const event = { 'message-receipt.update': [
      { key: { remoteJid: GROUP, id: 'OUT', fromMe: true }, receipt: { userJid: LID, receiptTimestamp: 1760700000 } },
      { key: { remoteJid: GROUP, id: 'OUT', fromMe: true }, receipt: { userJid: PN, readTimestamp: 1760700001 } },
    ] }
    const quiet = await connect(BaileysProvider)
    await quiet.emit(event)
    expect(quiet.events).toEqual([])
    const h = await connect(BaileysProvider, { receipts: 'all' })
    h.sock.lidMap.set(LID, PN)
    await h.emit(event)
    expect(h.ofKind('status').map((e) => [e.status.ref.chatId, e.status.recipient, e.status.status])).toEqual([[GROUP, PN, 'delivered'], [GROUP, PN, 'read']])
  })

  it('rejects an unknown value', () => {
    expect(() => new BaileysProvider({ session: 's', receipts: 'yes' as never })).toThrow(/receipts/)
  })
})

describe('deletions for everyone', () => {
  const revoke = (key: object) => update({ fromMe: false, id: 'M1', ...key }, { message: null, messageStubType: 1, key: { id: 'REVOKE' } })
  const groupMessage = (participant: string) => ({ 'messages.upsert': { type: 'notify', messages: [
    { key: { remoteJid: GROUP, participant, id: 'M1', fromMe: false }, message: { conversation: 'hola' }, messageTimestamp: 1760700000 },
  ] } })
  const deletions = (h: Awaited<ReturnType<typeof connect>>) => h.ofKind('message-deleted').map(({ deletion: { ref, deletedBy, byAdmin } }) => ({ id: ref.id, chatId: ref.chatId, deletedBy, byAdmin }))

  it('in a private chat, by its author, from either identity', async () => {
    const h = await connect(BaileysProvider)
    h.sock.lidMap.set(LID, PN)
    await h.emit(revoke({ remoteJid: LID }))
    await h.emit(revoke({ remoteJid: PN }))
    expect(deletions(h)).toEqual([{ id: 'M1', chatId: PN, deletedBy: PN }, { id: 'M1', chatId: PN, deletedBy: PN }])
  })

  it('from the bot account itself, without naming anyone', async () => {
    const h = await connect(BaileysProvider)
    await h.emit(revoke({ remoteJid: PN, fromMe: true }))
    expect(deletions(h)).toEqual([{ id: 'M1', chatId: PN }])
  })

  it('in a group: the author needs no check, an admin is vouched for, another member is not', async () => {
    const h = await connect(BaileysProvider)
    const groupMetadata = vi.fn(async () => ({ participants: [{ id: OTHER_LID, phoneNumber: OTHER, admin: 'admin' }, { id: LID, phoneNumber: PN, admin: null }, { id: ME.lid, admin: 'superadmin' }] }))
    Object.assign(h.sock, { groupMetadata })
    h.sock.lidMap.set(LID, PN)
    await h.emit(groupMessage(LID))
    await h.emit(revoke({ remoteJid: GROUP, participant: PN }))
    expect(groupMetadata).not.toHaveBeenCalled()
    await h.emit(revoke({ remoteJid: GROUP, participant: OTHER }))
    await h.emit(revoke({ remoteJid: GROUP, participant: '573005550000@s.whatsapp.net' }))
    expect(groupMetadata).toHaveBeenCalledTimes(1)
    expect(deletions(h)).toEqual([
      { id: 'M1', chatId: GROUP, deletedBy: PN },
      { id: 'M1', chatId: GROUP, deletedBy: OTHER, byAdmin: true },
      { id: 'M1', chatId: GROUP, deletedBy: '573005550000@s.whatsapp.net' },
    ])
    expect(ME_PN).toBeTruthy()
  })

  it('vouches for nobody when the group cannot be read', async () => {
    const h = await connect(BaileysProvider)
    Object.assign(h.sock, { groupMetadata: vi.fn(async () => { throw new Error('offline') }) })
    await h.emit(revoke({ remoteJid: GROUP, participant: OTHER }))
    expect(deletions(h)).toEqual([{ id: 'M1', chatId: GROUP, deletedBy: OTHER }])
  })
})

it('normalizes contact cards', async () => {
  const h = await connect(BaileysProvider)
  const card = { displayName: 'Ana', vcard: 'BEGIN:VCARD\nFN:Ana\nTEL;type=CELL;waid=573001112233:+57 300 111 2233\nEND:VCARD' }
  const msg = (id: string, message: object) => ({ key: { remoteJid: PN, id, fromMe: false }, message, messageTimestamp: 1760700000 })
  await h.emit({ 'messages.upsert': { type: 'notify', messages: [
    msg('A', { contactMessage: card }), msg('B', { contactsArrayMessage: { displayName: '2 contactos', contacts: [card, { displayName: 'Bea' }] } }),
  ] } })
  const ana = { name: 'Ana', phones: ['+57 300 111 2233'], userId: PN }
  expect(h.ofKind('message').map((e) => [e.message.type, e.message.contacts])).toEqual([['contact', [ana]], ['contact', [ana, { name: 'Bea', phones: [] }]]])
})
