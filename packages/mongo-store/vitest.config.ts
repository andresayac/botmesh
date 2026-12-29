import { defineConfig } from 'vitest/config'

/**
 * BOTWA_TEST_MONGO_DRIVER=v8 runs every suite with the mongodb 8.x driver: `mongodb` is
 * aliased to the `mongodb-v8` devDependency for the tests AND the store's own client.
 * Without it the suites use the `mongodb` devDependency (7.x), which runs on every Node
 * version the package supports; mongodb 8 needs Node 22.24 or later. The package accepts
 * both majors as a peer.
 */
const major = process.env.BOTWA_TEST_MONGO_DRIVER
if (major && major !== 'v7' && major !== 'v8') throw new Error(`BOTWA_TEST_MONGO_DRIVER must be v7 or v8 (got ${major})`)

export default defineConfig({
  resolve: { alias: major === 'v8' ? [{ find: /^mongodb$/, replacement: 'mongodb-v8' }] : [] },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 10_000,
  },
})
