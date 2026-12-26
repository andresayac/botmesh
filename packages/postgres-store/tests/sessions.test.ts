/**
 * PostgresSessionStore against the shared conformance suite, on an in-memory pool that knows
 * exactly its statements (any other one is rejected). The real SQL runs in
 * sessions.integration.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { PostgresSessionStore, PostgresStore } from '../src/index.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

class FakeSessionPool {
  owners?: Map<string, number>
  records?: Map<string, Map<string, string>>
  failCreate: string[] = []

  async query(text: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    await Promise.resolve()
    const reply = (rows: unknown[]) => ({ rows, rowCount: rows.length })
    if (text.startsWith('CREATE TABLE IF NOT EXISTS')) {
      const code = this.failCreate.shift()
      if (code) throw Object.assign(new Error('catalog race'), { code })
      if (/session_owners \(session TEXT PRIMARY KEY, token BIGINT NOT NULL\)$/.test(text)) this.owners ??= new Map()
      else if (/session_records \(session TEXT NOT NULL, key TEXT COLLATE "C" NOT NULL, value TEXT NOT NULL, PRIMARY KEY \(session, key\)\)$/.test(text)) this.records ??= new Map()
      else throw new Error(`unexpected DDL: ${text}`)
      return reply([])
    }
    if (!this.owners || !this.records) throw Object.assign(new Error('relation does not exist'), { code: '42P01' })
    const session = String(values[0])
    const rows = this.records.get(session) ?? new Map<string, string>()
    if (text.startsWith('INSERT INTO') && text.endsWith('RETURNING token')) {
      this.owners.set(session, (this.owners.get(session) ?? 0) + 1)
      return reply([{ token: String(this.owners.get(session)) }])
    }
    if (text.startsWith('SELECT key, value')) return reply([...rows].filter(([key]) => (values[1] as string[]).includes(key)).map(([key, value]) => ({ key, value })))
    if (text.startsWith('SELECT key FROM')) {
      const prefix = String(values[1]).slice(0, -1).replace(/\\(.)/g, '$1')
      return reply([...rows.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })))
    }
    if (text.startsWith('WITH owner AS')) {
      if (this.owners.get(session) !== values[1]) return reply([{ owned: '0' }])
      this.records.set(session, rows)
      if (values.length === 2) rows.clear()
      else {
        for (const key of values[2] as string[]) rows.delete(key)
        ;(values[3] as string[]).forEach((key, i) => rows.set(key, (values[4] as string[])[i]!))
      }
      return reply([{ owned: '1' }])
    }
    throw new Error(`unexpected statement: ${text}`)
  }
}

runSessionStoreConformance('PostgresSessionStore', {
  async make() {
    const store = new PostgresSessionStore({ pool: new FakeSessionPool() })
    await store.start()
    return { store, teardown: async () => {} }
  },
})

describe('PostgresSessionStore', () => {
  it('retries the catalog race of two processes creating the tables at once', async () => {
    const pool = new FakeSessionPool()
    pool.failCreate = ['23505', '42P07']
    const store = new PostgresSessionStore({ pool })
    await store.start()
    expect(await store.claim('bot')).toBe(1)
  })

  it('checks its options', () => {
    expect(() => new PostgresSessionStore({ pool: new FakeSessionPool(), tablePrefix: 'a; DROP' })).toThrow(/invalid tablePrefix/)
    expect(() => new PostgresSessionStore({ pool: {} as never })).toThrow(/must be a pg Pool/)
  })

  it('PostgresStore#sessions() is one instance on the store prefix', () => {
    const store = new PostgresStore({ pool: new FakeSessionPool() as never, tablePrefix: 'shop_' })
    expect(store.sessions()).toBe(store.sessions())
    expect(store.sessions().ownersTable).toBe('shop_session_owners')
    expect(store.sessions().recordsTable).toBe('shop_session_records')
  })
})
