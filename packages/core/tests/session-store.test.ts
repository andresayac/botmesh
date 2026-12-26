/** The reference SessionStore against the suite every backend runs. */
import { MemorySessionStore } from '../src/testing/index.js'
import { runSessionStoreConformance } from '../../../test-utils/session-store-conformance.js'

runSessionStoreConformance('MemorySessionStore', {
  async make() { return { store: new MemorySessionStore(), teardown: async () => {} } },
})
