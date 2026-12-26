/**
 * PostgresSessionStore against a REAL PostgreSQL server (opt-in: skipped unless
 * BOTWA_TEST_POSTGRES_URL is set; see integration.test.ts for the docker command).
 * Every store gets its own random table prefix; all of them are dropped afterwards.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { PostgresSessionStore, PostgresStore } from '../src/index.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

const URL = process.env.BOTWA_TEST_POSTGRES_URL

describe.skipIf(!URL)('PostgresSessionStore: real PostgreSQL', () => {
  const run = `itx${randomBytes(4).toString('hex')}_`
  let n = 0
  const pools: pg.Pool[] = []
  const newPool = () => {
    const pool = new pg.Pool({ connectionString: URL, max: 10, application_name: 'botwa-sessions-it' })
    pool.on('error', () => {})
    pools.push(pool)
    return pool
  }
  const pool = URL ? newPool() : (undefined as unknown as pg.Pool)
  const prefixes: string[] = []
  const freshPrefix = () => {
    const p = `${run}${n++}_`
    prefixes.push(p)
    return p
  }
  afterAll(async () => {
    for (const p of prefixes) {
      for (const t of ['session_owners', 'session_records', 'messages', 'chats', 'contacts', 'checkpoints', 'conversations', 'cursors', 'user_data']) {
        await pool.query(`DROP TABLE IF EXISTS ${p}${t}`)
      }
    }
    for (const p of pools) await p.end()
  })

  runSessionStoreConformance('PostgresSessionStore (real)', {
    async make() {
      const store = new PostgresSessionStore({ pool, tablePrefix: freshPrefix() })
      await store.start()
      return { store, teardown: async () => {} }
    },
  })

  it('processes that start together all create the tables', async () => {
    const tablePrefix = freshPrefix()
    await Promise.all(Array.from({ length: 6 }, () => new PostgresSessionStore({ pool, tablePrefix }).start()))
  })

  it('a write that waits behind a claim on another connection is refused', async () => {
    const tablePrefix = freshPrefix()
    const store = new PostgresSessionStore({ pool, tablePrefix })
    await store.start()
    const token = await store.claim('bot')
    const other = await newPool().connect()
    await other.query('BEGIN')
    await other.query(`UPDATE ${store.ownersTable} SET token = token + 1 WHERE session = 'bot'`)
    let settled = false
    const write = store.write('bot', token, new Map([['creds', 'stale']])).finally(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(settled).toBe(false)
    await other.query('COMMIT')
    other.release()
    expect(await write).toBe(false)
    expect(await store.keys('bot', '')).toEqual([])
  })

  it('PostgresStore#sessions() works once the store is started', async () => {
    const store = new PostgresStore({ url: URL, tablePrefix: freshPrefix() })
    await store.start()
    await store.sessions().start()
    expect(await store.sessions().claim('bot')).toBe(1)
    await store.stop()
  })
})
