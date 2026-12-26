/**
 * RedisSessionStore: a transport's login ({@link SessionStore}) on Redis, for
 * `new BaileysProvider({ sessionStore })`.
 *
 * One hash per session at `{prefix}:session:<name>`, holding the owner token and every
 * record. Each change is one Lua script on that key, so checking the token and writing is one
 * step, in both key layouts and on Redis Cluster. The hash never expires.
 *
 * **The server must keep what it accepts.** A login that loses writes stops working and the
 * device has to be linked again: turn persistence on (`appendonly yes`) and use
 * `maxmemory-policy noeviction`. A failover to a replica can also lose the last writes.
 *
 * Usually obtained from {@link RedisStore.sessions}, which shares the store's client, prefix
 * and key layout; the client's lifecycle stays with whoever opened it.
 *
 * @example
 * ```ts
 * const store = new RedisStore({ url: process.env.REDIS_URL })
 * const provider = new BaileysProvider({ session: 'my-bot', sessionStore: store.sessions() })
 * const bot = new Bot({ provider, store })
 * ```
 */
import type { SessionStore } from '@botmesh/core/spi'
import type { RedisLikeClient } from './RedisStore.js'
import { asRedisLike, resolveLayout, type AnyRedisClient } from './client.js'
import { sessionKeys, type RedisKeyLayout, type SessionKeys } from './layout.js'
import {
  SESSION_CLAIM_SCRIPT, SESSION_CLEAR_SCRIPT, SESSION_KEYS_SCRIPT, SESSION_READ_SCRIPT, SESSION_WRITE_SCRIPT,
} from './sessionScripts.js'

export interface RedisSessionStoreOptions {
  /** A connected node-redis client (or cluster client) or any {@link RedisLikeClient}; the caller owns its lifecycle. */
  client: AnyRedisClient
  /** Key prefix (default `'botwa'`): sessions live at `{prefix}:session:<name>`. */
  prefix?: string
  /** Key layout; default `'cluster'` for a cluster client, else `'legacy'` (see `RedisStoreOptions.layout`). */
  layout?: RedisKeyLayout
}

export class RedisSessionStore implements SessionStore {
  private readonly client: RedisLikeClient
  private readonly names: SessionKeys

  constructor(opts: RedisSessionStoreOptions) {
    this.client = asRedisLike(opts.client)
    this.names = sessionKeys(opts.prefix ?? 'botwa', resolveLayout('RedisSessionStore', { layout: opts.layout, client: opts.client }))
  }

  private run(script: string, session: string, args: string[] = []): Promise<unknown> {
    return this.client.eval(script, { keys: [this.names.session(session)], arguments: args })
  }

  async claim(session: string): Promise<number> {
    return Number(await this.run(SESSION_CLAIM_SCRIPT, session))
  }

  async read(session: string, keys: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    if (keys.length === 0) return out
    const values = (await this.run(SESSION_READ_SCRIPT, session, [...keys])) as unknown[]
    keys.forEach((key, i) => {
      const value = values[i]
      if (value !== null && value !== undefined) out.set(key, String(value))
    })
    return out
  }

  async keys(session: string, prefix: string): Promise<string[]> {
    return ((await this.run(SESSION_KEYS_SCRIPT, session, [prefix])) as unknown[]).map(String)
  }

  async write(session: string, token: number, changes: ReadonlyMap<string, string | null>): Promise<boolean> {
    const removed: string[] = []
    const saved: string[] = []
    for (const [key, value] of changes) {
      if (value === null) removed.push(key)
      else saved.push(key, value)
    }
    return Number(await this.run(SESSION_WRITE_SCRIPT, session, [String(token), String(removed.length), ...removed, ...saved])) === 1
  }

  async clear(session: string, token: number): Promise<boolean> {
    return Number(await this.run(SESSION_CLEAR_SCRIPT, session, [String(token)])) === 1
  }
}
