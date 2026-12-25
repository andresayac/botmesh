/** Contact cards of the Cloud API. */
import { expect, it } from 'vitest'
import type { InboundEvent } from '@botmesh/core'
import { parseInbound } from '../src/parseInbound.js'

it('normalizes shared contacts', () => {
  const events = parseInbound({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: 'P' }, contacts: [{ wa_id: '573', profile: { name: 'Leo' } }],
    messages: [{ from: '573', id: 'wamid.1', timestamp: '1', type: 'contacts', contacts: [
      { name: { formatted_name: 'Ana' }, phones: [{ phone: '+57 300', wa_id: '57300' }, { phone: '+57 1' }] }, { name: { formatted_name: 'Bea' } },
    ] }],
  } }] }] } as never)
  const e = events.find((x: InboundEvent) => x.kind === 'message')
  expect(e?.kind === 'message' && [e.message.body, e.message.contacts]).toEqual(['Ana, Bea', [{ name: 'Ana', phones: ['+57 300', '+57 1'], userId: '57300' }, { name: 'Bea', phones: [] }]])
})
