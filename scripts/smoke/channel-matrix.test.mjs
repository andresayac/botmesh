// Run with: pnpm test:scripts (after pnpm build: it reads the compiled providers).
// The tables of docs/guide/channels.md and docs/es/guide/canales.md say what the providers declare.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const root = join(import.meta.dirname, '..', '..')
const silent = { debug() {}, info() {}, warn() {}, error() {} }

/** Row name in the tables → package directory, class and the smallest valid options. */
const PROVIDERS = {
  Baileys: ['baileys-provider', 'BaileysProvider', { session: 'docs' }],
  'Cloud API (`meta`)': ['meta-provider', 'CloudAPIProvider', { accessToken: 'x', phoneNumberId: '1', verifyToken: 'v' }],
  Evolution: ['evolution-provider', 'EvolutionProvider', { baseUrl: 'http://127.0.0.1:1', apiKey: 'x', instance: 'i' }],
  WPPConnect: ['wppconnect-provider', 'WPPConnectProvider', { baseUrl: 'http://127.0.0.1:1', session: 's', secretKey: 'k' }],
  Twilio: ['twilio-provider', 'TwilioProvider', { accountSid: `AC${'0'.repeat(32)}`, authToken: 'x', whatsappFrom: 'whatsapp:+14155238886', webhookUrl: 'https://x.example/t' }],
  Gupshup: ['gupshup-provider', 'GupshupProvider', { token: 't', appName: 'a', source: '1', webhookToken: 'w' }],
  HighLevel: ['gohighlevel-provider', 'GoHighLevelProvider', { accessToken: 'x', locationId: 'l' }],
  Messenger: ['messenger-provider', 'MessengerProvider', { accessToken: 'x', verifyToken: 'v' }],
  Instagram: ['instagram-provider', 'InstagramProvider', { accessToken: 'x', verifyToken: 'v' }],
  Telegram: ['telegram-provider', 'TelegramProvider', { token: '1:x' }],
  Discord: ['discord-provider', 'DiscordProvider', { token: 'x' }],
  Email: ['email-provider', 'EmailProvider', { address: 'a@x.example', smtp: { host: 'x' } }],
  TikTok: ['tiktok-provider', 'TikTokProvider', { accessToken: 'x', businessId: 'b', appSecret: 's', selfUniqueIdentifier: 'u' }],
}
const STREAM = { chunks: 'none', fragmentos: 'none', draft: 'draft', borrador: 'draft', edit: 'edit', edición: 'edit' }

const accepts = (kind) => (p) => p.capabilities.contentKinds.includes(kind)
/** Columns by position: what "yes" (any cell that is not "no…") must mean in the provider. */
const TABLES = [
  { columns: [null, null, (p) => p.capabilities.polls, (p) => p.capabilities.reactions, (p) => p.capabilities.edit, (p) => typeof p.deleteMessage === 'function', (p) => p.capabilities.templates, null] },
  { columns: [null, accepts('sticker'), accepts('location'), accepts('contact'), accepts('card'), null] },
  { columns: [(p) => p.capabilities.typing, (p) => p.capabilities.readReceipts, (p) => p.capabilities.groups, null] },
]

/** The Markdown tables of a page whose first column names providers, as rows of cells. */
export function providerTables(markdown) {
  return [...markdown.replaceAll('\r\n', '\n').matchAll(/\| Provider \|.*\n\| ---.*\n((?:\|.*\n)+)/g)]
    .map((m) => m[1].trim().split('\n').map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim())))
}
const no = (cell) => /^no\b/.test(cell)

const built = new Map()
for (const [name, [dir, cls, options]] of Object.entries(PROVIDERS)) {
  const lib = await import(pathToFileURL(join(root, 'packages', dir, 'lib', 'index.js')).href)
  built.set(name, new lib[cls]({ ...options, allowUnsignedWebhooks: true, logger: silent }))
}

for (const page of ['docs/guide/channels.md', 'docs/es/guide/canales.md']) {
  const [send, content, inbound, presence, production] = providerTables(readFileSync(join(root, page), 'utf8'))

  test(`${page}: the capability tables match the providers`, () => {
    const wrong = []
    for (const [i, table] of [send, content, presence].entries()) {
      assert.deepEqual(table.map((row) => row[0]).sort(), Object.keys(PROVIDERS).sort())
      for (const [name, ...cells] of table) {
        TABLES[i].columns.forEach((check, c) => {
          if (check && Boolean(check(built.get(name))) === no(cells[c])) wrong.push(`${name}, table ${i + 1}, column ${c + 1}: "${cells[c]}"`)
        })
      }
    }
    for (const [name, buttons, lists] of send) {
      if (name === 'Baileys') continue // numbered text unless `interactive: 'native'`
      const { capabilities } = built.get(name)
      if (capabilities.buttons === no(buttons)) wrong.push(`${name}: buttons "${buttons}"`)
      if (capabilities.lists === no(lists)) wrong.push(`${name}: lists "${lists}"`)
    }
    for (const row of presence) {
      if (STREAM[row.at(-1)] !== (built.get(row[0]).capabilities.streaming ?? 'none')) wrong.push(`${row[0]}: ctx.stream "${row.at(-1)}"`)
    }
    assert.deepEqual(wrong, [])
    assert.equal(inbound.length, Object.keys(PROVIDERS).length)
  })

  test(`${page}: the text limits match the providers`, () => {
    for (const [names, replicas, , limit] of production) {
      for (const name of names.split(', ')) {
        const { maxTextLength, exclusiveSession } = built.get(name).capabilities
        const shown = /^\d/.test(limit) ? Number(/^\d+(?:[ ,\u00a0]\d{3})*/.exec(limit)[0].replace(/\D/g, '')) : undefined
        assert.equal(shown, maxTextLength, `${name}: "${limit}"`)
        if (name !== 'Email') assert.equal(/one|una/.test(replicas), Boolean(exclusiveSession), `${name}: "${replicas}"`)
      }
    }
  })
}
