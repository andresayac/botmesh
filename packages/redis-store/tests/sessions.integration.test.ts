/**
 * RedisSessionStore against a REAL Redis server (skipped unless BOTWA_TEST_REDIS_URL is set,
 * see integration.test.ts). Every key of the run is deleted afterwards.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createClient } from 'redis'
import { RedisStore, migrateToClusterLayout } from '../src/index.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'
import type { NodeRedisClient } from './nodeRedis.js'

const REDIS_URL = process.env.BOTWA_TEST_REDIS_URL
const RUN = `botwa-it-sess:${process.pid}-${randomUUID().slice(0, 8)}`
let seq = 0

describe.skipIf(!REDIS_URL)('RedisSessionStore against a real Redis server', { timeout: 20_000 }, () => {
  let admin: NodeRedisClient
  beforeAll(async () => {
    admin = createClient({ url: REDIS_URL })
    await admin.connect()
  })
  afterAll(async () => {
    if (!admin) return
    const keys = await admin.keys(`${RUN}:*`)
    if (keys.length) await admin.del(keys)
    await admin.quit()
  })

  runSessionStoreConformance('RedisSessionStore (real Redis)', {
    async make() {
      const store = new RedisStore({ url: REDIS_URL, prefix: `${RUN}:${++seq}` })
      await store.start()
      return { store: store.sessions(), teardown: () => store.stop() }
    },
  })

  it('the migration copies a session to another prefix', async () => {
    const [prefix, targetPrefix] = [`${RUN}:from`, `${RUN}:to`]
    const from = new RedisStore({ client: admin, prefix }).sessions()
    await from.write('bot', await from.claim('bot'), new Map([['creds', 'x']]))
    const report = await migrateToClusterLayout({ source: admin, prefix, targetPrefix })
    expect(report.copied.sessions).toBe(1)
    const to = new RedisStore({ client: admin, prefix: targetPrefix, layout: 'cluster' }).sessions()
    expect(await to.read('bot', ['creds'])).toEqual(new Map([['creds', 'x']]))
    expect(await to.claim('bot')).toBe(2)
  })
})
