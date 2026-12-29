import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProviderError, type OutboundContent } from '@botmesh/core'
import { CloudAPIProvider } from '../src/CloudAPIProvider.js'
import type { CloudAPIProviderConfig } from '../src/types.js'
import { UsageTracker } from '../src/pricing.js'

interface Call { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }
interface Answer { status?: number; body?: unknown }

const sent = (id = 'wamid.OUT'): Answer => ({ body: { messages: [{ id }], contacts: [{ input: '573001', wa_id: '573001' }] } })
const graphError = (code: number, status = 400): Answer => ({ status, body: { error: { code, message: `(#${code}) refused` } } })

function mockGraph(responder: (call: Call) => Answer | Promise<Answer>): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url)
    const call: Call = {
      method: init?.method ?? 'GET',
      path: u.pathname.replace('/v26.0/', ''),
      query: u.searchParams,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
    }
    calls.push(call)
    const r = await responder(call)
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, headers: { get: () => null }, json: async () => r.body ?? {} }
  }))
  return calls
}

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const base: CloudAPIProviderConfig = { accessToken: 'TOK', phoneNumberId: 'PNID', verifyToken: 'vt', apiVersion: 'v26.0', allowUnsignedWebhooks: true, logger }
const make = (extra: Partial<CloudAPIProviderConfig> = {}): CloudAPIProvider => {
  const provider = new CloudAPIProvider({ ...base, ...extra })
  logger.warn.mockClear() // the constructor warns about `allowUnsignedWebhooks`
  return provider
}
const template = (name: string, language = 'es'): OutboundContent => ({ kind: 'template', name, language })
/** A Message Templates API answer. */
const list = (rows: Array<[name: string, language: string, category: string]>, after?: string): Answer => ({
  body: {
    data: rows.map(([name, language, category], i) => ({ name, language, category, id: String(i) })),
    ...(after ? { paging: { cursors: { after }, next: 'https://graph.facebook.com/next' } } : {}),
  },
})
const categoryUpdate = (value: Record<string, unknown>, waba = 'WABA') => ({
  object: 'whatsapp_business_account',
  entry: [{ id: waba, time: 1, changes: [{ field: 'template_category_update', value: { message_template_id: 1, ...value } }] }],
})

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('marketingMessages off (default)', () => {
  it('sends every template through /messages, with no lookup and an unchanged body', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ wabaId: 'WABA' })
    const res = await p.send('573001', template('promo'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/messages'])
    expect(calls[0]!.body).toEqual({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: '573001', type: 'template',
      template: { name: 'promo', language: { code: 'es' }, components: [] },
    })
    expect(res.raw).toEqual({ id: 'wamid.OUT' })
  })

  it('does not retry a refused template', async () => {
    const calls = mockGraph(() => graphError(131063))
    await expect(make().send('573001', template('promo'))).rejects.toThrow(/marketingMessages/)
    expect(calls).toHaveLength(1)
  })
})

describe('configuration', () => {
  it('needs a way to know the category', () => {
    expect(() => make({ marketingMessages: true })).toThrow(/wabaId.*categories|categories.*wabaId/)
    expect(() => make({ marketingMessages: {} })).toThrow(TypeError)
    expect(() => make({ marketingMessages: true, wabaId: 'WABA' })).not.toThrow()
    expect(() => make({ marketingMessages: { categories: { promo: 'MARKETING' } } })).not.toThrow()
    expect(() => make({ marketingMessages: false })).not.toThrow()
  })

  it('names a wrong category or cache time', () => {
    expect(() => make({ marketingMessages: { categories: { promo: 'PROMO' as never } } })).toThrow(/promo.*MARKETING/)
    for (const cacheMs of [0, -1, Number.NaN, Infinity]) {
      expect(() => make({ wabaId: 'WABA', marketingMessages: { cacheMs } })).toThrow(/cacheMs/)
    }
  })
})

describe('category given by the application', () => {
  it('sends marketing templates through /marketing_messages and the rest through /messages', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING', pedido: 'UTILITY', codigo: 'AUTHENTICATION' } } })
    const res = await p.send('573001', template('promo'))
    await p.send('573001', template('pedido'))
    await p.send('573001', template('codigo'))
    await p.send('573001', { kind: 'text', text: 'hola' })
    expect(calls.map((c) => c.path)).toEqual(['PNID/marketing_messages', 'PNID/messages', 'PNID/messages', 'PNID/messages'])
    expect(calls[0]!.body).toEqual({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: '573001', type: 'template',
      template: { name: 'promo', language: { code: 'es' }, components: [] },
    })
    expect(res).toEqual({ ref: { id: 'wamid.OUT', chatId: '573001' }, raw: { id: 'wamid.OUT', endpoint: 'marketing_messages' } })
  })

  it('accepts a function, sync or async, that sees the name and the language', async () => {
    const calls = mockGraph(() => sent())
    const categories = vi.fn(async ({ language }: { name: string; language: string }) => (language === 'es' ? 'MARKETING' as const : 'UTILITY' as const))
    const p = make({ marketingMessages: { categories } })
    await p.send('573001', template('promo', 'es'))
    await p.send('573001', template('promo', 'en_US'))
    expect(categories).toHaveBeenCalledWith({ name: 'promo', language: 'es' })
    expect(calls.map((c) => c.path)).toEqual(['PNID/marketing_messages', 'PNID/messages'])
  })

  it('a function that fails does not lose the message', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ marketingMessages: { categories: () => { throw new Error('db down') } } })
    await p.send('573001', template('promo'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/messages'])
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('maps fallback and activitySharing to the Graph fields, only on /marketing_messages', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING', pedido: 'UTILITY' }, fallback: false, activitySharing: false } })
    await p.send('573001', template('promo'))
    await p.send('573001', template('pedido'))
    expect(calls[0]!.body).toMatchObject({ product_policy: 'STRICT', message_activity_sharing: false })
    expect(calls[1]!.body).not.toHaveProperty('product_policy')
    expect(calls[1]!.body).not.toHaveProperty('message_activity_sharing')
  })

  it('routes a native template payload and addresses a BSUID with `recipient`', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING' } } })
    await p.send('US.13491208655302741918', { kind: 'native', provider: 'meta', payload: { type: 'template', template: { name: 'promo', language: { code: 'es' } } } } as OutboundContent)
    expect(calls[0]).toMatchObject({ path: 'PNID/marketing_messages', body: { recipient: 'US.13491208655302741918' } })
    expect(calls[0]!.body).not.toHaveProperty('to')
  })

  it('routes the template that reopens a closed chat', async () => {
    const calls = mockGraph((c) => (c.body['type'] === 'text' ? graphError(131047) : sent()))
    const p = make({
      marketingMessages: { categories: { vuelve: 'MARKETING' } },
      sessionWindow: { reopenTemplate: { kind: 'template', name: 'vuelve', language: 'es' }, onReopened: 'resolve' },
    })
    await p.send('573001', { kind: 'text', text: 'hola' })
    expect(calls.map((c) => c.path)).toEqual(['PNID/messages', 'PNID/marketing_messages'])
  })
})

describe('category read from Meta', () => {
  const lookups = (calls: Call[]) => calls.filter((c) => c.path === 'WABA/message_templates')
  const sends = (calls: Call[]) => calls.filter((c) => c.method === 'POST').map((c) => c.path)

  it('looks a template up once, by its exact name and language', async () => {
    const calls = mockGraph((c) => (c.method === 'GET'
      ? list([['promo_vip', 'es', 'UTILITY'], ['promo', 'en_US', 'UTILITY'], ['promo', 'es', 'MARKETING']])
      : sent()))
    const p = make({ wabaId: 'WABA', marketingMessages: true })
    await p.send('573001', template('promo'))
    await p.send('573002', template('promo'))
    await p.send('573002', template('promo', 'en_US'))
    expect(lookups(calls)).toHaveLength(1)
    expect(Object.fromEntries(lookups(calls)[0]!.query)).toMatchObject({ name: 'promo', fields: 'name,language,category' })
    expect(sends(calls)).toEqual(['PNID/marketing_messages', 'PNID/marketing_messages', 'PNID/messages'])
  })

  it('shares one lookup between concurrent sends', async () => {
    const calls = mockGraph(async (c) => {
      if (c.method !== 'GET') return sent()
      await new Promise((r) => setTimeout(r, 5))
      return list([['promo', 'es', 'MARKETING']])
    })
    const p = make({ wabaId: 'WABA', marketingMessages: true })
    await Promise.all(Array.from({ length: 20 }, (_, i) => p.send(`57300${i}`, template('promo'))))
    expect(lookups(calls)).toHaveLength(1)
    expect(new Set(sends(calls))).toEqual(new Set(['PNID/marketing_messages']))
  })

  it('follows the pages until it finds the template', async () => {
    const calls = mockGraph((c) => {
      if (c.method !== 'GET') return sent()
      return c.query.get('after') === 'P2' ? list([['promo', 'es', 'MARKETING']]) : list([['promo_1', 'es', 'UTILITY']], 'P2')
    })
    await make({ wabaId: 'WABA', marketingMessages: true }).send('573001', template('promo'))
    expect(lookups(calls)).toHaveLength(2)
    expect(sends(calls)).toEqual(['PNID/marketing_messages'])
  })

  it('stops following pages at a limit', async () => {
    const calls = mockGraph((c) => (c.method === 'GET' ? list([['otra', 'es', 'UTILITY']], 'MORE') : sent()))
    await make({ wabaId: 'WABA', marketingMessages: true }).send('573001', template('promo'))
    expect(lookups(calls).length).toBeLessThanOrEqual(10)
    expect(sends(calls)).toEqual(['PNID/messages'])
  })

  it('stops following pages after 10 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })
    let page = 0
    const calls = mockGraph((c) => {
      if (c.method !== 'GET') return sent()
      vi.setSystemTime(Date.now() + 6_000)
      return list([['otra', 'es', 'UTILITY']], `P${++page}`)
    })
    await make({ wabaId: 'WABA', marketingMessages: true }).send('573001', template('promo'))
    expect(lookups(calls)).toHaveLength(2)
    expect(sends(calls)).toEqual(['PNID/messages'])
  })

  it('uses the category it read, without a warning, when a later page fails', async () => {
    const calls = mockGraph((c) => {
      if (c.method !== 'GET') return sent()
      return c.query.get('after') === 'P2' ? graphError(4, 400) : list([['promo', 'es', 'MARKETING']], 'P2')
    })
    await make({ wabaId: 'WABA', marketingMessages: true }).send('573001', template('promo'))
    expect(sends(calls)).toEqual(['PNID/marketing_messages'])
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('reads the category again after cacheMs, and keeps the last one if Meta does not answer', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })
    let answer: Answer = list([['promo', 'es', 'UTILITY']])
    const calls = mockGraph((c) => (c.method === 'GET' ? answer : sent()))
    const p = make({ wabaId: 'WABA', marketingMessages: { cacheMs: 60_000 } })
    await p.send('573001', template('promo'))
    answer = list([['promo', 'es', 'MARKETING']])
    await p.send('573001', template('promo'))
    vi.setSystemTime(Date.now() + 60_001)
    await p.send('573001', template('promo'))
    vi.setSystemTime(Date.now() + 60_001)
    answer = graphError(200, 403)
    await p.send('573001', template('promo'))
    expect(sends(calls)).toEqual(['PNID/messages', 'PNID/messages', 'PNID/marketing_messages', 'PNID/marketing_messages'])
  })

  it('sends through /messages when the lookup fails, and does not ask again for every message', async () => {
    const calls = mockGraph((c) => (c.method === 'GET' ? graphError(200, 403) : sent()))
    const p = make({ wabaId: 'WABA', marketingMessages: true })
    for (let i = 0; i < 5; i++) await p.send('573001', template('promo'))
    expect(lookups(calls)).toHaveLength(1)
    expect(sends(calls)).toEqual(Array(5).fill('PNID/messages'))
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('TOK')
  })

  it('asks Meta only for the templates that `categories` does not cover', async () => {
    const calls = mockGraph((c) => (c.method === 'GET' ? list([['otra', 'es', 'MARKETING']]) : sent()))
    const p = make({ wabaId: 'WABA', marketingMessages: { categories: { promo: 'MARKETING' } } })
    await p.send('573001', template('promo'))
    expect(lookups(calls)).toHaveLength(0)
    await p.send('573001', template('otra'))
    expect(lookups(calls)).toHaveLength(1)
    expect(sends(calls)).toEqual(['PNID/marketing_messages', 'PNID/marketing_messages'])
  })
})

describe('a send refused for using the wrong endpoint', () => {
  it('131063 on /messages: resends once through /marketing_messages and remembers it', async () => {
    const calls = mockGraph((c) => (c.path.endsWith('/messages') ? graphError(131063) : sent()))
    const p = make({ marketingMessages: { categories: { promo: 'UTILITY' } } })
    expect((await p.send('573001', template('promo'))).ref.id).toBe('wamid.OUT')
    await p.send('573002', template('promo'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/messages', 'PNID/marketing_messages', 'PNID/marketing_messages'])
  })

  it.each([134100, 131055])('%i on /marketing_messages: resends once through /messages and remembers it', async (code) => {
    const calls = mockGraph((c) => (c.path.endsWith('/marketing_messages') ? graphError(code) : sent()))
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING' }, fallback: false } })
    const res = await p.send('573001', template('promo'))
    await p.send('573002', template('promo'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/marketing_messages', 'PNID/messages', 'PNID/messages'])
    expect(calls[1]!.body).not.toHaveProperty('product_policy')
    expect(res.raw).toEqual({ id: 'wamid.OUT' })
  })

  it('never goes back and forth', async () => {
    const calls = mockGraph((c) => graphError(c.path.endsWith('/marketing_messages') ? 134100 : 131063))
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING' } } })
    await expect(p.send('573001', template('promo'))).rejects.toThrow(ProviderError)
    expect(calls).toHaveLength(2)
  })

  it('131063 on /marketing_messages (account not onboarded, fallback refused) is reported, not resent', async () => {
    const calls = mockGraph(() => graphError(131063))
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING' } } })
    await expect(p.send('573001', template('promo'))).rejects.toThrow(/131063/)
    expect(calls).toHaveLength(1)
  })

  it.each([131049, 131050, 134101, 134102, 130429])('%i is not an endpoint problem: no second send', async (code) => {
    const calls = mockGraph(() => graphError(code))
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING' } } })
    await expect(p.send('573001', template('promo'))).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('a request with no answer is not repeated: it may have been delivered', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('socket hang up') })
    vi.stubGlobal('fetch', fetch)
    const p = make({ marketingMessages: { categories: { promo: 'MARKETING' } } })
    await expect(p.send('573001', template('promo'))).rejects.toThrow(ProviderError)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('template_category_update webhook', () => {
  const done = { message_template_name: 'promo', message_template_language: 'es', previous_category: 'UTILITY', new_category: 'MARKETING' }

  it('applies a completed change, over what the application said', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ marketingMessages: { categories: { promo: 'UTILITY' } } })
    await p.send('573001', template('promo'))
    expect(await p.ingest(categoryUpdate(done))).toBe(200)
    await p.send('573001', template('promo'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/messages', 'PNID/marketing_messages'])
  })

  it('matches `en-US` in the webhook with `en_US` in the send', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ marketingMessages: { categories: {} } })
    await p.ingest(categoryUpdate({ ...done, message_template_language: 'en-US' }))
    await p.send('573001', template('promo', 'en_US'))
    await p.send('573001', template('promo', 'es'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/marketing_messages', 'PNID/messages'])
  })

  it('ignores the notice of a change that has not happened yet', async () => {
    const calls = mockGraph(() => sent())
    const p = make({ marketingMessages: { categories: { promo: 'UTILITY' } } })
    await p.ingest(categoryUpdate({ message_template_name: 'promo', message_template_language: 'es', new_category: 'UTILITY', correct_category: 'MARKETING', category_update_timestamp: 1746169200 }))
    await p.send('573001', template('promo'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/messages'])
  })

  it('ignores another business account and malformed payloads', async () => {
    const calls = mockGraph((c) => (c.method === 'GET' ? list([['promo', 'es', 'UTILITY']]) : sent()))
    const p = make({ wabaId: 'WABA', marketingMessages: true })
    await p.ingest(categoryUpdate(done, 'OTHER'))
    for (const value of [{}, { ...done, message_template_name: 5 }, { ...done, new_category: null }, { ...done, message_template_language: undefined }]) {
      expect(await p.ingest(categoryUpdate(value))).toBe(200)
    }
    await p.send('573001', template('promo'))
    expect(calls.at(-1)!.path).toBe('PNID/messages')
  })

  it('is ignored when marketingMessages is off', async () => {
    const calls = mockGraph(() => sent())
    const p = make()
    expect(await p.ingest(categoryUpdate(done))).toBe(200)
    await p.send('573001', template('promo'))
    expect(calls.map((c) => c.path)).toEqual(['PNID/messages'])
  })
})

describe('cost of messages sent through the Marketing Messages API', () => {
  const pricing = { billable: true, pricingModel: 'PMP', category: 'marketing_lite' }

  it('uses the `marketing` rate unless `marketing_lite` has its own', () => {
    const one = new UsageTracker({ rates: { marketing: 0.05 } })
    one.record('A', 'm1', pricing)
    expect(one.totals()).toMatchObject({ estimatedCost: 0.05, byCategory: { marketing_lite: { messages: 1 } } })
    const two = new UsageTracker({ rates: { marketing: 0.05, marketing_lite: 0.04 } })
    two.record('A', 'm1', pricing)
    expect(two.totals().estimatedCost).toBe(0.04)
  })
})
