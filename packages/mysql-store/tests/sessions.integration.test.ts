/**
 * MysqlSessionStore against a REAL MySQL server (opt-in: skipped unless
 * BOTWA_TEST_MYSQL_URL is set; see integration.test.ts for the docker command).
 * Every store gets its own random table prefix; all of them are dropped afterwards.
 */
import { randomBytes } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createPool, type Pool } from 'mysql2/promise'
import { MysqlSessionStore, MysqlStore } from '../src/index.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

const URL = process.env.BOTWA_TEST_MYSQL_URL?.trim() ?? ''
if (URL) vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 })

describe.skipIf(!URL)('MysqlSessionStore: real MySQL', () => {
  const run = `itx${randomBytes(4).toString('hex')}_`
  let n = 0
  const pool = URL ? createPool({ uri: URL, connectionLimit: 10 }) : (undefined as unknown as Pool)
  const prefixes: string[] = []
  const freshPrefix = () => {
    const p = `${run}${n++}_`
    prefixes.push(p)
    return p
  }
  afterAll(async () => {
    for (const p of prefixes) {
      for (const t of ['session_owners', 'session_records', 'messages', 'chats', 'contacts', 'checkpoints', 'conversations', 'cursors', 'user_data']) {
        await pool.query(`DROP TABLE IF EXISTS \`${p}${t}\``)
      }
    }
    await pool.end()
  })

  runSessionStoreConformance('MysqlSessionStore (real)', {
    async make() {
      const store = new MysqlSessionStore({ pool, tablePrefix: freshPrefix() })
      await store.start()
      return { store, teardown: async () => {} }
    },
  })

  it('a write that waits behind a claim on another connection is refused', async () => {
    const store = new MysqlSessionStore({ pool, tablePrefix: freshPrefix() })
    await store.start()
    const token = await store.claim('bot')
    const other = await pool.getConnection()
    await other.query('START TRANSACTION')
    await other.query(`UPDATE \`${store.ownersTable}\` SET token = token + 1 WHERE session = 'bot'`)
    let settled = false
    const write = store.write('bot', token, new Map([['creds', 'stale']])).finally(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(settled).toBe(false)
    await other.query('COMMIT')
    other.release()
    expect(await write).toBe(false)
    expect(await store.keys('bot', '')).toEqual([])
  })

  it('an error never carries the statement, which holds the session keys', async () => {
    const store = new MysqlSessionStore({ pool, tablePrefix: freshPrefix() })
    await store.start()
    const token = await store.claim('bot')
    await pool.query(`DROP TABLE \`${store.recordsTable}\``)
    for (const call of [() => store.write('bot', token, new Map([['creds', 'TOP-SECRET']])), () => store.read('bot', ['session:573001112233'])]) {
      const err = await call().then(() => undefined, (e: unknown) => e)
      expect(err).toMatchObject({ code: 'ER_NO_SUCH_TABLE' })
      expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toMatch(/TOP-SECRET|573001112233/)
    }
  })

  it('MysqlStore#sessions() works once the store is started', async () => {
    const store = new MysqlStore({ url: URL, tablePrefix: freshPrefix() })
    await store.start()
    await store.sessions().start()
    expect(await store.sessions().claim('bot')).toBe(1)
    await store.stop()
  })
})
