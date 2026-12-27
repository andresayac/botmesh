/** Meta may deliver to a `wa_id` other than the number the host wrote: the chat must not split in two. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InboundEvent } from '@botmesh/core'
import { CloudAPIProvider } from '../src/CloudAPIProvider.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

afterEach(() => { vi.unstubAllGlobals() })

function make(waId: unknown) {
  const sent: Array<Record<string, unknown>> = []
  // The provider takes no `fetch` option: replace the global one so nothing reaches the network.
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    sent.push(body)
    return Response.json({ messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: waId }], messages: [{ id: `wamid.${sent.length}` }] })
  })
  const provider = new CloudAPIProvider({ accessToken: 'T', phoneNumberId: 'PNID', verifyToken: 'v', allowUnsignedWebhooks: true, sessionWindow: {}, logger })
  const events: InboundEvent[] = []
  provider.onEvent((e) => { events.push(e) })
  return { provider, events, sent }
}
const now = () => String(Math.floor(Date.now() / 1000))
const hook = (value: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: 'PNID' }, ...value } }] }],
})
const reply = (from: string, id = 'in1') => hook({ messages: [{ from, id, timestamp: now(), type: 'text', text: { body: 'hola' } }] })
const chats = (events: InboundEvent[]) => events.map((e) => (e.kind === 'message' ? e.message.chatId : e.kind === 'status' ? e.status.ref.chatId : undefined))
const hello = { kind: 'template', name: 'hi', language: 'es' } as never

describe('CloudAPIProvider — wa_id other than the number used', () => {
  it.each([
    ['525512345678', '5215512345678'],
    ['+573001112233', '573001112233'],
  ])('sent to %s: receipts and replies of %s keep that chat', async (input, waId) => {
    const { provider, events } = make(waId)
    expect((await provider.send(input, hello)).ref.chatId).toBe(input)
    provider.ingest(hook({ statuses: [{ id: 'wamid.1', recipient_id: waId, timestamp: now(), status: 'delivered' }] }) as never)
    provider.ingest(reply(waId) as never)
    expect(chats(events)).toEqual([input, input])
    expect(await provider.sessionWindow!.state(input)).toBe('open')
  })

  it('keeps the id already used for a person who wrote first', async () => {
    const { provider, events } = make('5215512345678')
    provider.ingest(reply('5215512345678') as never)
    await provider.send('525512345678', hello)
    provider.ingest(reply('5215512345678', 'in2') as never)
    expect(chats(events)).toEqual(['5215512345678', '5215512345678'])
  })

  it('ignores a missing or malformed wa_id', async () => {
    for (const waId of [undefined, 42, '', 'a b']) {
      const { provider, events } = make(waId)
      await provider.send('573001112233', hello)
      provider.ingest(reply('573001112233') as never)
      expect(chats(events)).toEqual(['573001112233'])
    }
  })
})
