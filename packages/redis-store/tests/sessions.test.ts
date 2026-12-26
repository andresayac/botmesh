/** RedisSessionStore against the shared conformance suite (in-memory fakes, both key layouts). */
import { describe, expect, it } from 'vitest'
import { RedisSessionStore, RedisStore, inspectKeyspace, migrateToClusterLayout } from '../src/index.js'
import { FakeRedisClient } from './fakeRedis.js'
import { ClusterFakeRedisClient, ScanningLayoutFakeRedisClient } from './fakeClusterRedis.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

runSessionStoreConformance('RedisSessionStore', {
  async make() {
    const store = new RedisStore({ client: new FakeRedisClient() })
    await store.start()
    return { store: store.sessions(), teardown: () => store.stop() }
  },
})

runSessionStoreConformance('RedisSessionStore (cluster fake)', {
  async make() { return { store: new RedisSessionStore({ client: new ClusterFakeRedisClient() }), teardown: async () => {} } },
})

describe('RedisStore#sessions()', () => {
  it('is one instance, on one key per session under the store prefix', async () => {
    const client = new FakeRedisClient()
    const store = new RedisStore({ client, prefix: 'shop' })
    expect(store.sessions()).toBe(store.sessions())
    const token = await store.sessions().claim('my:bot')
    await store.sessions().write('my:bot', token, new Map([['creds', 'x'], ['session:a', 'y']]))
    expect(await client.keys('*')).toEqual(['shop:session:my%3Abot'])
  })

  it('a migration to another server carries the login, and its token never goes backwards', async () => {
    const source = new ScanningLayoutFakeRedisClient()
    const from = new RedisSessionStore({ client: source })
    const token = await from.claim('bot')
    await from.write('bot', token, new Map([['creds', 'x']]))
    const target = new ClusterFakeRedisClient()
    const to = new RedisSessionStore({ client: target })
    const report = await migrateToClusterLayout({ source, target })
    expect(report.copied.sessions).toBe(1)
    expect(await to.read('bot', ['creds'])).toEqual(new Map([['creds', 'x']]))
    expect((await inspectKeyspace({ client: target })).cluster.sessions).toBe(1)
    await to.claim('bot')
    const last = await to.claim('bot')
    expect((await migrateToClusterLayout({ source, target })).skippedExisting.sessions).toBe(1)
    await migrateToClusterLayout({ source, target, overwrite: true })
    expect(await to.write('bot', last, new Map())).toBe(true)
  })

  it('a migration in place leaves it alone: both layouts use the same key', async () => {
    const client = new ScanningLayoutFakeRedisClient()
    const store = new RedisSessionStore({ client })
    await store.write('bot', await store.claim('bot'), new Map([['creds', 'x']]))
    await migrateToClusterLayout({ source: client, deleteSource: true })
    expect(await new RedisSessionStore({ client, layout: 'cluster' }).read('bot', ['creds'])).toEqual(new Map([['creds', 'x']]))
  })
})
