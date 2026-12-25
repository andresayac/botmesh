// Run with: pnpm test:scripts
// The same option has the same name in every package (table in AGENTS.md). Older names stay as
// aliases only where they already were.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..', '..')

/** Name that is not used for an option → the one to use, and the packages that keep it as an alias. */
const RETIRED = {
  apiUrl: { use: 'baseUrl', keptBy: ['discord-provider'] },
  apiBaseUrl: { use: 'baseUrl', keptBy: ['twilio-provider', 'dialogflow'] },
  baseURL: { use: 'baseUrl', keptBy: [] },
  graphUrl: { use: 'baseUrl', keptBy: ['meta-provider', 'messenger-provider', 'instagram-provider'] },
  connectionString: { use: 'url', keptBy: ['postgres-store'] },
  uri: { use: 'url', keptBy: ['mysql-store'] },
}

/** Members named `name` of the exported option interfaces (`…Options`, `…Config`) of a source. */
export function optionMembers(source, name) {
  const blocks = source.match(/export interface \w*(?:Options|Config)\b[^{]*\{[\s\S]*?\n\}/g) ?? []
  return blocks.filter((b) => new RegExp(`^  (?:readonly )?${name}\\??:`, 'm').test(b)).map((b) => /interface (\w+)/.exec(b)[1])
}

test('optionMembers finds members of option interfaces only', () => {
  const source = 'export interface AOptions {\n  apiUrl?: string\n}\nexport interface Row {\n  apiUrl: string\n}\n'
  assert.deepEqual(optionMembers(source, 'apiUrl'), ['AOptions'])
  assert.deepEqual(optionMembers(source, 'baseUrl'), [])
})

test('options use the shared names', () => {
  const offenders = []
  for (const pkg of readdirSync(join(root, 'packages'))) {
    const src = join(root, 'packages', pkg, 'src')
    if (!existsSync(src)) continue
    for (const file of readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(join(src, file), 'utf8').replaceAll('\r\n', '\n')
      for (const [name, { use, keptBy }] of Object.entries(RETIRED)) {
        if (keptBy.includes(pkg)) continue
        for (const owner of optionMembers(source, name)) offenders.push(`${pkg}/src/${file}: ${owner}.${name} → ${use}`)
      }
    }
  }
  assert.deepEqual(offenders, [])
})
