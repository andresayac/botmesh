/** Users with a WhatsApp username: Gupshup may name them only by their BSUID. */
import { describe, expect, it, vi } from 'vitest'
import { GupshupProvider, type GupshupProviderConfig } from '../src/index.js'

const BSUID = 'CO.13491208655302741918'
const PHONE = '573001112233'
let n = 0
const message = (sender: Record<string, unknown>) => ({
  app: 'a', timestamp: 1_760_000_000_000, version: 2, type: 'message',
  payload: { id: `wamid.${++n}`, type: 'text', payload: { text: 'hola' }, sender },
})

function make(config: Partial<GupshupProviderConfig> = {}) {
  const sent: URLSearchParams[] = []
  const warn = vi.fn()
  const fetch = (async (_url: unknown, init: { body: string }) => {
    sent.push(new URLSearchParams(init.body))
    return new Response(JSON.stringify({ status: 'submitted', messageId: 'm1' }), { status: 202 })
  }) as never
  const provider = new GupshupProvider({
    apiKey: 'k', appName: 'a', source: '15550000000', allowUnsignedWebhooks: true, http: { fetch },
    logger: { debug() {}, info() {}, warn, error() {} } as never, ...config,
  })
  const events: Array<Record<string, any>> = []
  provider.onEvent((e) => { events.push(e as never) })
  const senders = () => events.map((e) => e.message.senderId as string)
  return { provider, events, senders, sent, warn }
}

describe('Gupshup users without a phone', () => {
  it.each(['user_id', 'userId'])('delivers a message that only carries %s, and answers with userId', async (field) => {
    const t = make()
    expect(await t.provider.ingest(message({ [field]: BSUID, username: 'ana' }))).toBe(200)
    expect(t.events[0]!.message).toMatchObject({ chatId: BSUID, senderId: BSUID, senderInfo: { platformData: { bsuid: BSUID, username: 'ana' } } })
    await t.provider.send(BSUID, { kind: 'text', text: 'hola' })
    expect(t.sent[0]!.get('userId')).toBe(BSUID)
    expect(t.sent[0]!.has('destination')).toBe(false)
  })

  it('keeps one id per person whichever form arrives first', async () => {
    const a = make()
    for (const s of [{ phone: PHONE, user_id: BSUID }, { user_id: BSUID }, { phone: PHONE }]) await a.provider.ingest(message(s))
    expect(a.senders()).toEqual([PHONE, PHONE, PHONE])
    const b = make()
    for (const s of [{ user_id: BSUID }, { phone: PHONE, user_id: BSUID }, { phone: PHONE }]) await b.provider.ingest(message(s))
    expect(b.senders()).toEqual([BSUID, BSUID, BSUID])
  })

  it('remembers the phone through identityMap after a restart', async () => {
    const identityMap = new Map<string, string>()
    await make({ identityMap }).provider.ingest(message({ phone: PHONE, user_id: BSUID }))
    const after = make({ identityMap })
    await after.provider.ingest(message({ user_id: BSUID }))
    expect(after.senders()).toEqual([PHONE])
  })

  it('userAliases() links the phone and the BSUID both ways', async () => {
    const t = make()
    await t.provider.ingest(message({ phone: PHONE, user_id: BSUID }))
    expect(t.provider.userAliases(PHONE)).toEqual([BSUID])
    expect(t.provider.userAliases(BSUID)).toEqual([PHONE])
    expect(t.provider.userAliases('573009999999')).toEqual([])
  })

  it('names the recipient of a status that only carries userId', async () => {
    const t = make()
    await t.provider.ingest({ type: 'message-event', payload: { gsId: 'g1', type: 'delivered', userId: BSUID } })
    expect(t.events[0]!.status).toMatchObject({ recipient: BSUID, ref: { id: 'g1', chatId: BSUID } })
  })

  it('warns when a message names nobody', async () => {
    const t = make()
    expect(await t.provider.ingest(message({ name: 'Ana' }))).toBe(200)
    expect(t.events).toEqual([])
    expect(t.warn).toHaveBeenCalledWith(expect.objectContaining({ messageId: expect.stringContaining('wamid.') }), expect.stringContaining('no sender'))
  })
})
