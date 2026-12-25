/** Deleted messages and contact cards of Evolution webhooks. */
import { describe, expect, it } from 'vitest'
import { WaIdentityStore } from '@botmesh/wa-gateway-kit'
import { parseWebhook } from '../src/parseInbound.js'

const PN = '573001112233@s.whatsapp.net'
const LID = '184523390222111@lid'
const GROUP = '120363041234567890@g.us'
const ctx = () => ({ identity: new WaIdentityStore(), selfId: '573009998877@s.whatsapp.net' })
const deleted = (data: object, c = ctx()) => parseWebhook({ event: 'messages.delete', instance: 'i', data } as never, c)
  .map((e) => (e.kind === 'message-deleted' ? [e.deletion.ref.id, e.deletion.ref.chatId, e.deletion.deletedBy] : e.kind))

describe('messages.delete', () => {
  it('names who deleted it by the identity its messages have', () => {
    const c = ctx()
    c.identity.resolve(LID, PN)
    expect(deleted({ remoteJid: LID, id: 'M', fromMe: false, status: 'DELETED' }, c)).toEqual([['M', PN, PN]])
    expect(deleted({ remoteJid: GROUP, id: 'M', fromMe: false, participant: LID, status: 'DELETED' }, c)).toEqual([['M', GROUP, PN]])
  })

  it('a deletion by the bot account names nobody; the API sends the key inside the stored row', () => {
    expect(deleted({ id: 'row-1', key: { remoteJid: PN, id: 'M', fromMe: true }, status: 'DELETED' })).toEqual([['M', PN, undefined]])
  })

  it('ignores payloads without a message', () => {
    expect(deleted({ status: 'DELETED' })).toEqual([])
    expect(deleted({ id: 'M' })).toEqual([])
  })
})

it('normalizes one contact and a list of them', () => {
  const card = { displayName: 'Ana', vcard: 'FN:Ana\nTEL;waid=573001112233:+57 300 111 2233' }
  const contacts = (message: object) => {
    const [e] = parseWebhook({ event: 'messages.upsert', instance: 'i', data: { key: { remoteJid: PN, id: 'M', fromMe: false }, message, messageTimestamp: 1 } } as never, ctx())
    return e?.kind === 'message' ? [e.message.type, e.message.contacts] : e
  }
  const ana = { name: 'Ana', phones: ['+57 300 111 2233'], userId: PN }
  expect(contacts({ contactMessage: card })).toEqual(['contact', [ana]])
  expect(contacts({ contactsArrayMessage: { displayName: '2', contacts: [card, { displayName: 'Bea' }] } })).toEqual(['contact', [ana, { name: 'Bea', phones: [] }]])
})
