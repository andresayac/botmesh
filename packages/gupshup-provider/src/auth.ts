/**
 * Authentication of the REST calls: a Customer App Token generated from the app's customer
 * secret (24 h, renewed before it expires), a token the host supplies (e.g. a Universal
 * Token), or the API key Gupshup stops accepting on 2027-03-31.
 */

import { ProviderError } from '@botmesh/core'
import { GupshupApiError } from './errors.js'
import { request, type ProviderHttpOptions } from './http.js'
import type { GupshupProviderConfig } from './types.js'

export interface GupshupAuth {
  headers(): Promise<Record<string, string>>
  /** Gupshup answered 401 to `used`: resolves `true` when other headers are available, so the call can be retried. */
  renew(used: Record<string, string>): Promise<boolean>
}

/** Renewed this long before it expires (or at half its life, if that is shorter). */
const RENEW_BEFORE_MS = 10 * 60_000
/** Assumed life of a token whose `expiresAt` cannot be read (Gupshup documents 24 h). */
const FALLBACK_LIFE_MS = 12 * 3_600_000

const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })

/** Mints Customer App Tokens. Gupshup keeps up to 3 active per app, so one request serves every waiting send. */
class CustomerAppToken implements GupshupAuth {
  private current?: { token: string; renewAt: number }
  private minting?: Promise<string>

  constructor(
    private readonly url: string,
    private readonly secret: string,
    private readonly http: ProviderHttpOptions | undefined,
  ) {}

  async headers(): Promise<Record<string, string>> {
    if (this.current && Date.now() < this.current.renewAt) return bearer(this.current.token)
    return bearer(await this.mint())
  }

  async renew(used: Record<string, string>): Promise<boolean> {
    if (this.current && bearer(this.current.token).Authorization === used.Authorization) this.current = undefined
    return true
  }

  private mint(): Promise<string> {
    this.minting ??= this.fetchToken().finally(() => { this.minting = undefined })
    return this.minting
  }

  private async fetchToken(): Promise<string> {
    const res = await request(this.url, { method: 'POST', headers: { 'X-Customer-Secret': this.secret, Accept: 'application/json' } }, this.http)
    const { token, expiresAt } = res.json
    if (!res.ok || typeof token !== 'string' || token === '') {
      // Never the body: it may carry a token.
      const hint = res.status === 401 || res.status === 403 || res.status === 404
        ? ' (check `appId` and `customerSecret`; a customer secret lasts at most 90 days)' : ''
      throw new GupshupApiError(`Gupshup did not issue an app token: HTTP ${res.status}${hint}`, res.status)
    }
    const now = Date.now()
    const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN
    const life = expiry > now ? expiry - now : FALLBACK_LIFE_MS
    this.current = { token, renewAt: now + Math.max(life / 2, life - RENEW_BEFORE_MS) }
    return token
  }
}

/** A token of the host: a fixed one, or a function asked before every call (it does its own caching). */
class HostToken implements GupshupAuth {
  constructor(private readonly source: string | (() => string | Promise<string>)) {}

  async headers(): Promise<Record<string, string>> {
    const token: unknown = typeof this.source === 'function' ? await this.source() : this.source
    if (typeof token !== 'string' || token === '') throw new ProviderError('GupshupProvider: `token` must return a non-empty string')
    return bearer(token)
  }

  async renew(used: Record<string, string>): Promise<boolean> {
    return typeof this.source === 'function' && (await this.headers()).Authorization !== used.Authorization
  }
}

/** @throws {Error} unless exactly one way to authenticate is configured. */
export function createAuth(config: GupshupProviderConfig, baseUrl: string): GupshupAuth {
  const { apiKey, token, appId, customerSecret } = config
  const given = [apiKey, token, customerSecret].filter(Boolean).length
  if (given === 0) throw new Error('GupshupProvider requires `appId` + `customerSecret`, a `token`, or the deprecated `apiKey`.')
  if (given > 1) throw new Error('GupshupProvider: set only one of `customerSecret`, `token` and `apiKey`.')
  if (customerSecret) {
    if (!appId) throw new Error('GupshupProvider requires `appId` with `customerSecret` (the app id of the Gupshup console).')
    return new CustomerAppToken(`${baseUrl.replace(/\/$/, '')}/wa/app/${encodeURIComponent(appId)}/auth/app-token`, customerSecret, config.http)
  }
  if (token) return new HostToken(token)
  return { headers: async () => ({ apikey: apiKey! }), renew: async () => false }
}
