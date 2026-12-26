/**
 * MysqlSessionStore against the shared conformance suite, on an in-memory pool that knows
 * exactly its statements (any other one is rejected). The real SQL runs in
 * sessions.integration.test.ts.
 */
import { describe, expect, it } from 'vitest'
import type { MysqlConnectionLike, MysqlQueryResult } from '../src/MysqlStore.js'
import { MysqlSessionStore, MysqlStore } from '../src/index.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

type State = { owners: Map<string, number>; records: Map<string, Map<string, string>> }
const copy = (s: State): State => ({ owners: new Map(s.owners), records: new Map([...s.records].map(([k, v]) => [k, new Map(v)])) })

/** One transaction at a time, on a copy that COMMIT publishes: enough for row locks and rollbacks. */
class FakeSessionPool {
  state: State = { owners: new Map(), records: new Map() }
  open = 0
  destroyed = 0
  /** Errors thrown by the next statements that match. */
  failures: Array<{ match: RegExp; error: Error }> = []
  private tail: Promise<void> = Promise.resolve()

  async query(sql: string, params: readonly unknown[] = []): Promise<MysqlQueryResult> {
    await Promise.resolve()
    return this.run(this.state, sql, params)
  }

  async getConnection(): Promise<MysqlConnectionLike> {
    this.open++
    let tx: State | undefined
    let unlock: (() => void) | undefined
    const finish = () => { tx = undefined; unlock?.(); unlock = undefined }
    return {
      query: async (sql: string, params: readonly unknown[] = []) => {
        await Promise.resolve()
        if (sql === 'START TRANSACTION') {
          const before = this.tail
          this.tail = new Promise((resolve) => { unlock = resolve })
          await before
          tx = copy(this.state)
          return [[], undefined]
        }
        if (sql === 'ROLLBACK') { this.fail(sql); finish(); return [[], undefined] }
        if (!tx) throw new Error(`outside a transaction: ${sql}`)
        if (sql === 'COMMIT') { this.fail(sql); this.state = tx; finish(); return [[], undefined] }
        return this.run(tx, sql, params)
      },
      release: () => { this.open-- },
      destroy: () => { this.open--; this.destroyed++; finish() },
    } as MysqlConnectionLike
  }

  private fail(sql: string): void {
    const i = this.failures.findIndex((f) => f.match.test(sql))
    if (i >= 0) throw this.failures.splice(i, 1)[0]!.error
  }

  private run(state: State, sql: string, params: readonly unknown[]): MysqlQueryResult {
    this.fail(sql)
    const rows = (list: Array<Record<string, unknown>>): MysqlQueryResult => [list, undefined]
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS')) return rows([])
    const session = String(params[0])
    const records = state.records.get(session) ?? new Map<string, string>()
    const bytes = (value: string) => Buffer.from(value, 'utf8')
    if (/^INSERT INTO `\w*session_owners`/.test(sql)) { state.owners.set(session, (state.owners.get(session) ?? 0) + 1); return rows([]) }
    if (/^SELECT token FROM `\w*session_owners` WHERE session = \? FOR UPDATE$/.test(sql)) return rows(state.owners.has(session) ? [{ token: state.owners.get(session) }] : [])
    if (sql.startsWith('SELECT record_key, value')) return rows([...records].filter(([key]) => params.slice(1).includes(key)).map(([key, value]) => ({ record_key: bytes(key), value })))
    if (sql.startsWith('SELECT record_key FROM')) {
      const [from, before] = [bytes(String(params[1])), params[2] as Buffer]
      return rows([...records.keys()].filter((key) => Buffer.compare(bytes(key), from) >= 0 && Buffer.compare(bytes(key), before) < 0).map((key) => ({ record_key: bytes(key) })))
    }
    if (/^DELETE FROM `\w*session_records` WHERE session = \?$/.test(sql)) { state.records.delete(session); return rows([]) }
    if (/^DELETE FROM `\w*session_records` WHERE session = \? AND record_key IN/.test(sql)) { for (const key of params.slice(1)) records.delete(String(key)); return rows([]) }
    if (/^INSERT INTO `\w*session_records`/.test(sql)) {
      state.records.set(session, records)
      for (let i = 0; i < params.length; i += 3) records.set(String(params[i + 1]), String(params[i + 2]))
      return rows([])
    }
    throw new Error(`unexpected statement: ${sql}`)
  }
}

runSessionStoreConformance('MysqlSessionStore', {
  async make() {
    const pool = new FakeSessionPool()
    const store = new MysqlSessionStore({ pool })
    await store.start()
    return { store, teardown: async () => { expect(pool.open).toBe(0) } }
  },
})

describe('MysqlSessionStore', () => {
  const deadlock = () => Object.assign(new Error('Deadlock found'), { errno: 1213 })

  it('runs a write again after a deadlock', async () => {
    const pool = new FakeSessionPool()
    const store = new MysqlSessionStore({ pool })
    const token = await store.claim('bot')
    pool.failures = [{ match: /^INSERT INTO `session_records`/, error: deadlock() }]
    expect(await store.write('bot', token, new Map([['creds', 'x']]))).toBe(true)
    expect(await store.read('bot', ['creds'])).toEqual(new Map([['creds', 'x']]))
  })

  it('a failed write changes nothing, and a connection that cannot roll back is not reused', async () => {
    const pool = new FakeSessionPool()
    const store = new MysqlSessionStore({ pool })
    const token = await store.claim('bot')
    await store.write('bot', token, new Map([['creds', 'x'], ['a', '1']]))
    pool.failures = [{ match: /^INSERT INTO `session_records`/, error: new Error('gone') }, { match: /^ROLLBACK$/, error: new Error('gone too') }]
    await expect(store.write('bot', token, new Map([['a', null], ['creds', 'y']]))).rejects.toThrow('gone')
    expect(pool.destroyed).toBe(1)
    expect(pool.open).toBe(0)
    expect(await store.read('bot', ['creds', 'a'])).toEqual(new Map([['creds', 'x'], ['a', '1']]))
  })

  it('checks its options and the length of names', async () => {
    expect(() => new MysqlSessionStore({ pool: new FakeSessionPool(), tablePrefix: 'a-b' })).toThrow(/invalid tablePrefix/)
    expect(() => new MysqlSessionStore({ pool: new FakeSessionPool(), tablePrefix: 'x'.repeat(50) })).toThrow(RangeError)
    expect(() => new MysqlSessionStore({ pool: {} as never })).toThrow(/mysql2/)
    const store = new MysqlSessionStore({ pool: new FakeSessionPool() })
    await expect(store.claim('x'.repeat(513))).rejects.toThrow(/session name/)
    await expect(store.write('bot', 1, new Map([['k'.repeat(1025), 'v']]))).rejects.toThrow(/record key/)
  })

  it('MysqlStore#sessions() is one instance on the store prefix', () => {
    const store = new MysqlStore({ pool: new FakeSessionPool() as never, tablePrefix: 'shop_' })
    expect(store.sessions()).toBe(store.sessions())
    expect(store.sessions().recordsTable).toBe('shop_session_records')
  })
})
