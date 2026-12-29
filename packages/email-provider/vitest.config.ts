import { defineConfig } from 'vitest/config'

/**
 * BOTWA_TEST_NODEMAILER=v10 runs every suite with nodemailer 10.x: `nodemailer` is aliased to
 * the `nodemailer-v10` devDependency for the tests AND the provider's own transport. Without
 * it the suites use the `nodemailer` devDependency (the current major, 11). The package
 * accepts both majors as a peer.
 */
const major = process.env.BOTWA_TEST_NODEMAILER
if (major && major !== 'v10' && major !== 'v11') throw new Error(`BOTWA_TEST_NODEMAILER must be v10 or v11 (got ${major})`)

export default defineConfig({
  resolve: { alias: major === 'v10' ? [{ find: /^nodemailer$/, replacement: 'nodemailer-v10' }] : [] },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 10_000,
  },
})
