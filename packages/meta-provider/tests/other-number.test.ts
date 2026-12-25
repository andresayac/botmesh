/** One Meta app delivers the webhooks of all its numbers to the same URL: a provider only handles its own. */
import { describe, expect, it } from 'vitest'
import type { InboundEvent } from '@botmesh/core'
import { CloudAPIProvider } from '../src/CloudAPIProvider.js'
import type { GraphValue } from '../src/parseInbound.js'

const warnings: unknown[] = []
const logger = { debug() {}, info() {}, warn: (o: unknown) => { warnings.push(o) }, error() {} }

function make(phoneNumberId: string | number) {
  const provider = new CloudAPIProvider({ accessToken: 'T', phoneNumberId: phoneNumberId as string, verifyToken: 'v', allowUnsignedWebhooks: true, sessionWindow: {}, logger })
  const events: InboundEvent[] = []
  provider.onEvent((e) => { events.push(e) })
  warnings.length = 0
  return { provider, events }
}

const change = (phoneNumberId: string | undefined, id: string, extra: GraphValue = {}) => ({
  field: 'messages',
  value: {
    messaging_product: 'whatsapp',
    ...(phoneNumberId !== undefined ? { metadata: { display_phone_number: '1', phone_number_id: phoneNumberId } } : {}),
    messages: [{ from: '573001112233', id, timestamp: '1760000000', type: 'text', text: { body: id } }],
    ...extra,
  },
})
const body = (...changes: unknown[]) => ({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes }] })
const bodies = (events: InboundEvent[]) => events.flatMap((e) => (e.kind === 'message' ? [e.message.body] : []))

describe('CloudAPIProvider — webhooks of another number', () => {
  it('handles only the changes of its own phone_number_id and still answers 200', async () => {
    const { provider, events } = make('AAA')
    expect(provider.ingest(body(change('AAA', 'mine'), change('BBB', 'theirs')))).toBe(200)
    expect(bodies(events)).toEqual(['mine'])
  })

  it('does not open its session window for a message sent to another number', async () => {
    const { provider } = make('AAA')
    provider.ingest(body(change('BBB', 'theirs')))
    expect(await provider.sessionWindow!.state('573001112233')).not.toBe('open')
  })

  it('ignores the statuses of another number', () => {
    const { provider, events } = make('AAA')
    provider.ingest(body(change('BBB', 'x', { messages: [], statuses: [{ id: 'wamid.S', recipient_id: '573001112233', timestamp: '1760000000', status: 'delivered' }] })))
    expect(events).toEqual([])
  })

  it('warns once per foreign number', () => {
    const { provider } = make('AAA')
    provider.ingest(body(change('BBB', '1'), change('BBB', '2')))
    provider.ingest(body(change('BBB', '3')))
    expect(warnings).toHaveLength(1)
  })

  it('accepts a numeric phoneNumberId and changes without metadata', () => {
    const { provider, events } = make(106540352242922)
    provider.ingest(body(change('106540352242922', 'a'), change(undefined, 'b')))
    expect(bodies(events)).toEqual(['a', 'b'])
  })
})
