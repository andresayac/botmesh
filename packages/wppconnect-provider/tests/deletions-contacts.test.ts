/** Deleted messages and contact cards of WPPConnect webhooks. */
import { describe, expect, it } from 'vitest'
import { WaIdentityStore } from '@botmesh/wa-gateway-kit'
import { parseWebhook } from '../src/parseInbound.js'

const PN = '573001112233@c.us'
const GROUP = '120363041234567890@g.us'
const ctx = () => ({ identity: new WaIdentityStore(), selfId: '573009998877@s.whatsapp.net' })
const deleted = (body: object) => parseWebhook({ event: 'onrevokedmessage', ...body }, ctx())
  .map((e) => (e.kind === 'message-deleted' ? [e.deletion.ref.id, e.deletion.ref.chatId, e.deletion.deletedBy] : e.kind))

describe('onrevokedmessage', () => {
  it('names the deleted message and who deleted it', () => {
    expect(deleted({ from: '573001112233@c.us', id: 'false_573001112233@c.us_B', refId: 'false_573001112233@c.us_A' })).toEqual([['false_573001112233@c.us_A', PN, PN]])
    expect(deleted({ author: '573001112233@c.us', from: GROUP, id: `false_${GROUP}_B_573001112233@c.us`, refId: `false_${GROUP}_A_573001112233@c.us` })).toEqual([[`false_${GROUP}_A_573001112233@c.us`, GROUP, PN]])
  })

  it('from the bot account names nobody; without a message or an author there is no event', () => {
    expect(deleted({ id: 'true_573001112233@c.us_B', refId: 'true_573001112233@c.us_A' })).toEqual([['true_573001112233@c.us_A', PN, undefined]])
    expect(deleted({ id: 'x' })).toEqual([])
    expect(deleted({ id: `false_${GROUP}_B`, refId: `false_${GROUP}_A` })).toEqual([])
  })
})

it('normalizes one contact and a list of them', () => {
  const vcard = 'FN:Ana\nTEL;waid=573001112233:+57 300 111 2233'
  const contacts = (extra: object) => {
    const [e] = parseWebhook({ event: 'onmessage', id: 'false_573001112233@c.us_A', from: '573001112233@c.us', t: 1, ...extra }, ctx())
    return e?.kind === 'message' ? [e.message.type, e.message.contacts] : e
  }
  const ana = { name: 'Ana', phones: ['+57 300 111 2233'], userId: PN }
  expect(contacts({ type: 'vcard', vcardFormattedName: 'Ana', body: vcard })).toEqual(['contact', [ana]])
  expect(contacts({ type: 'multi_vcard', vcardList: [{ displayName: 'Ana', vcard }, { displayName: 'Bea' }] })).toEqual(['contact', [ana, { name: 'Bea', phones: [] }]])
})
