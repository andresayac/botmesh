/**
 * MemorySessionStore: the reference {@link SessionStore}, for tests. Everything is lost when
 * the process ends, so a bot that used it would have to log in again on every start.
 */

import type { SessionStore } from '../store/SessionStore.js'

/** In-memory {@link SessionStore}. Several providers can share one instance, like replicas share a database. */
export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, { token: number; records: Map<string, string> }>()

  private entry(session: string): { token: number; records: Map<string, string> } {
    let entry = this.sessions.get(session)
    if (!entry) this.sessions.set(session, (entry = { token: 0, records: new Map() }))
    return entry
  }

  async claim(session: string): Promise<number> {
    return ++this.entry(session).token
  }

  async read(session: string, keys: readonly string[]): Promise<Map<string, string>> {
    const records = this.sessions.get(session)?.records
    const out = new Map<string, string>()
    for (const key of keys) {
      const value = records?.get(key)
      if (value !== undefined) out.set(key, value)
    }
    return out
  }

  async keys(session: string, prefix: string): Promise<string[]> {
    return [...(this.sessions.get(session)?.records.keys() ?? [])].filter((key) => key.startsWith(prefix))
  }

  async write(session: string, token: number, changes: ReadonlyMap<string, string | null>): Promise<boolean> {
    const entry = this.sessions.get(session)
    if (!entry || entry.token !== token) return false
    for (const [key, value] of changes) {
      if (value === null) entry.records.delete(key)
      else entry.records.set(key, value)
    }
    return true
  }

  async clear(session: string, token: number): Promise<boolean> {
    const entry = this.sessions.get(session)
    if (!entry || entry.token !== token) return false
    entry.records.clear()
    return true
  }
}
