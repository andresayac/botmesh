/** Gupshup stops accepting API keys on 2027-03-31: app tokens and host tokens replace them. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GupshupProvider } from '../src/GupshupProvider.js'
import type { GupshupProviderConfig } from '../src/types.js'
import { fakeHttp, type Call, type FakeResponse } from './support.js'

const SECRET = 'customer-secret-value'
const HOUR = 3_600_000
const isMint = (c: Call) => c.url.endsWith('/auth/app-token')

function make(config: Partial<GupshupProviderConfig>, responder?: (c: Call) => FakeResponse | undefined) {
  let minted = 0
  const { calls, http } = fakeHttp((c) => responder?.(c) ?? (isMint(c)
    ? { json: { token: `cat-${++minted}`, expiresAt: new Date(Date.now() + 24 * HOUR).toISOString() } }
    : { json: { status: 'submitted', messageId: 'm1' } }))
  const warnings: string[] = []
  const logger = { debug() {}, info() {}, error() {}, warn: (a: unknown, b?: string) => { warnings.push(b ?? String(a)) } }
  const provider = new GupshupProvider({ appName: 'App', source: '917834811114', webhookToken: 't', http, logger, ...config })
  const send = () => provider.send('573001112233', { kind: 'text', text: 'hola' })
  return { provider, calls, warnings, send, auths: () => calls.filter((c) => !isMint(c)).map((c) => c.headers.get('authorization')) }
}
const cat = { appId: 'app 1', customerSecret: SECRET }
afterEach(() => { vi.useRealTimers() })

describe('Gupshup authentication', () => {
  it('generates one app token for concurrent sends and reuses it', async () => {
    const { calls, send, auths, warnings } = make(cat)
    await Promise.all([send(), send(), send()])
    await send()
    const mints = calls.filter(isMint)
    expect(mints).toHaveLength(1)
    expect(mints[0]).toMatchObject({ method: 'POST', url: 'https://api.gupshup.io/wa/app/app%201/auth/app-token' })
    expect(mints[0]!.headers.get('x-customer-secret')).toBe(SECRET)
    expect(auths()).toEqual(Array(4).fill('Bearer cat-1'))
    expect(calls.some((c) => c.headers.get('apikey') !== null)).toBe(false)
    expect(calls.filter((c) => !isMint(c)).some((c) => c.headers.get('x-customer-secret') !== null)).toBe(false)
    expect(warnings).toEqual([])
  })

  it('renews it before it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { send, auths } = make(cat)
    await send()
    vi.setSystemTime(Date.now() + 23 * HOUR)
    await send()
    vi.setSystemTime(Date.now() + 55 * 60_000)
    await send()
    expect(auths()).toEqual(['Bearer cat-1', 'Bearer cat-1', 'Bearer cat-2'])
  })

  it('retries once with a new token after a 401, and only once', async () => {
    const refuseFirst = make(cat, (c) => (c.headers.get('authorization') === 'Bearer cat-1' ? { status: 401, json: { message: 'Authentication Failed' } } : undefined))
    await Promise.all([refuseFirst.send(), refuseFirst.send()])
    expect(refuseFirst.calls.filter(isMint)).toHaveLength(2)
    const refuseAll = make(cat, (c) => (isMint(c) ? undefined : { status: 401, json: { message: 'Authentication Failed' } }))
    await expect(refuseAll.send()).rejects.toMatchObject({ name: 'GupshupApiError', status: 401 })
    expect(refuseAll.auths()).toHaveLength(2)
  })

  it('explains a refused secret without showing it, and tries again on the next send', async () => {
    let refuse = true
    const { send } = make(cat, (c) => (isMint(c) && refuse ? { status: 401, json: { message: `bad ${SECRET}` } } : undefined))
    const error = await send().catch((e: Error) => e) as Error
    expect(error.message).toMatch(/customerSecret.*90 days/)
    expect(error.message).not.toContain(SECRET)
    refuse = false
    await send()
  })

  it('works when expiresAt is missing', async () => {
    const { send, calls } = make(cat, (c) => (isMint(c) ? { json: { token: 'x' } } : undefined))
    await send(); await send()
    expect(calls.filter(isMint)).toHaveLength(1)
  })

  it('takes a token or a function, asked again after a 401', async () => {
    const fixed = make({ token: 'ut' })
    await fixed.send()
    expect(fixed.auths()).toEqual(['Bearer ut'])
    let n = 0
    const fn = make({ token: async () => `ut-${++n}` }, (c) => (c.headers.get('authorization') === 'Bearer ut-1' ? { status: 401, json: {} } : undefined))
    await fn.send()
    expect(fn.auths()[0]).toBe('Bearer ut-1')
    expect(fn.auths()).toHaveLength(2)
    const stale = make({ token: () => 'same' }, () => ({ status: 401, json: {} }))
    await expect(stale.send()).rejects.toMatchObject({ status: 401 })
    expect(stale.auths()).toHaveLength(1)
    await expect(make({ token: () => '' }).send()).rejects.toThrow(/non-empty/)
  })

  it('an apiKey still works, with a warning', async () => {
    const { send, calls, warnings } = make({ apiKey: 'k' })
    await send()
    expect(calls[0]!.headers.get('apikey')).toBe('k')
    expect(warnings.filter((w) => /2027-03-31/.test(w))).toHaveLength(1)
  })

  it('needs exactly one way to authenticate', () => {
    expect(() => make({})).toThrow(/customerSecret/)
    expect(() => make({ customerSecret: SECRET })).toThrow(/appId/)
    expect(() => make({ apiKey: 'k', token: 't' })).toThrow(/only one/)
  })
})
