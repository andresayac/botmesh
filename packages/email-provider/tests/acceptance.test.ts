/** A mail is marked read (and the cursor passes it) only once the bot accepted it. */
import { afterEach, describe, expect, it } from 'vitest'
import { Bot, MemoryDurability } from '@botmesh/core'
import { EmailProvider } from '../src/index.js'
import { email, FakeImapServer, FakeSmtp, waitFor } from './support/fakes.js'

const silent = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, fatal() {}, child() { return silent } } as never
const mail = (id: string, body = 'hola') => email(['From: ana@example.com', 'To: bot@acme.test', 'Subject: Hi', `Message-ID: <${id}>`], body)

let bot: Bot | undefined
afterEach(async () => { await bot?.stop(); bot = undefined })

function make(imap = true) {
  const server = new FakeImapServer()
  const provider = new EmailProvider({
    address: 'bot@acme.test', smtpTransport: new FakeSmtp(), logger: silent, reconnect: { baseMs: 1, maxMs: 5 },
    ...(imap ? { createImapClient: server.createClient } : {}),
  })
  const b = bot = new Bot({ provider, logger: silent, durability: { journal: new MemoryDurability() } })
  const seen: string[] = []
  b.onMessage((ctx) => { seen.push(ctx.ref.id) })
  b.on('error', () => {})
  return { server, provider, bot: b, seen }
}

describe('email acceptance', () => {
  it('keeps a mail unread while the journal is down, however long, then delivers it once and in order', async () => {
    const { server, bot, seen } = make()
    await bot.start()
    const inbox = bot.durability!.inbox
    const append = inbox.append.bind(inbox)
    let failures = 12 // more than the attempts a broken mail gets
    inbox.append = async (...args) => { if (failures-- > 0) throw new Error('journal down'); return append(...args) }
    server.deliver(mail('a@x'))
    server.deliver(mail('b@x'))
    await waitFor(() => failures < 6)
    expect(server.messages.map((m) => m.seen)).toEqual([false, false])
    await waitFor(() => server.messages.every((m) => m.seen))
    await waitFor(() => seen.length === 2)
    expect(seen[0]).toContain('a@x')
    expect(seen[1]).toContain('b@x')
  })

  it('ingest() answers 503 when the bot did not accept it, and 200 when delivered again', async () => {
    const { provider, bot, seen } = make(false)
    expect(await provider.ingest(mail('a@x'))).toEqual({ status: 503, accepted: false, reason: 'refused' })
    await bot.start()
    expect(await provider.ingest(mail('a@x'))).toEqual({ status: 200, accepted: true })
    await waitFor(() => seen.length === 1)
  })
})
