/** Hostile mail, forged authentication results, and failures the channel must survive without losing or repeating mail. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Bot, MemoryDurability } from '@botmesh/core'
import type { InboundEvent } from '@botmesh/core'
import { EmailProvider, MemoryThreadStore, type EmailProviderConfig } from '../src/index.js'
import { isAuthenticated } from '../src/auth.js'
import { isAuthError } from '../src/imap.js'
import { parseEmail } from '../src/mime.js'
import { email, FakeImapServer, FakeSmtp, waitFor } from './support/fakes.js'

const created: Array<{ auth?: Record<string, unknown> }> = []
vi.mock('nodemailer', () => ({ default: { createTransport: (o: { auth?: Record<string, unknown> }) => { created.push(o); return new FakeSmtp() } } }))
const imapAuth: unknown[] = []
const imapServer = { current: undefined as FakeImapServer | undefined }
vi.mock('imapflow', () => ({
  ImapFlow: class { constructor(o: { auth: unknown }) { imapAuth.push(o.auth); return imapServer.current!.createClient() } },
}))

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const mail = (id: string, extra: string[] = []) => email(['From: ana@example.com', 'To: bot@acme.test', 'Subject: Hi', `Message-ID: <${id}>`, ...extra])

let current: EmailProvider | undefined
afterEach(async () => { await current?.stop(); current = undefined })

function setup(overrides: Partial<EmailProviderConfig> = {}) {
  const server = new FakeImapServer()
  const smtp = new FakeSmtp()
  const provider = new EmailProvider({
    address: 'bot@acme.test', createImapClient: server.createClient, smtpTransport: smtp, logger: silent, reconnect: { baseMs: 1, maxMs: 5 }, ...overrides,
  })
  current = provider
  const events: InboundEvent[] = []
  provider.onEvent((e) => { events.push(e) })
  const ids = () => events.flatMap((e) => e.kind === 'message' ? [e.message.ref.id] : [])
  const closed = () => events.flatMap((e) => e.kind === 'connection' && e.update.state === 'closed' ? [e.update.reason] : [])
  return { server, smtp, provider, ids, closed }
}

class FlakyStore extends MemoryThreadStore {
  failures = 0
  override setThread(...args: Parameters<MemoryThreadStore['setThread']>): ReturnType<MemoryThreadStore['setThread']> {
    if (this.failures > 0) { this.failures--; throw new Error('store down') }
    return super.setThread(...args)
  }
}

describe('hostile MIME', () => {
  const head = 'From: ana@example.com\r\nMessage-ID: <h@x>\r\n'

  it('rejects millions of empty parts quickly, before allocating them', async () => {
    const raw = Buffer.from(`${head}Content-Type: multipart/mixed; boundary=a\n\n${'--a\n'.repeat(5_000_000)}`)
    const before = process.memoryUsage().heapUsed
    expect(() => parseEmail(raw)).toThrow(/1000 MIME parts/)
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(200 * 2 ** 20)
    await expect(setup().provider.ingest(raw)).resolves.toMatchObject({ accepted: false, reason: 'invalid' })
  })

  it('counts the parts of nested multiparts together', () => {
    const inner = (b: string) => `--a\nContent-Type: multipart/mixed; boundary=${b}\n\n${`--${b}\n\nx\n`.repeat(600)}`
    expect(() => parseEmail(`${head}Content-Type: multipart/mixed; boundary=a\n\n${inner('b')}${inner('c')}`)).toThrow(/MIME parts/)
  })

  it('rejects a flood of headers and accepts a normal message with many parts', () => {
    expect(() => parseEmail(`${head}${Array.from({ length: 20_000 }, (_, i) => `X-${i}: 1`).join('\n')}\n\nhi`)).toThrow(/header lines/)
    const parts = Array.from({ length: 200 }, (_, i) => `--a\nContent-Type: image/png; name=${i}.png\n\nx\n`).join('')
    expect(parseEmail(`${head}Content-Type: multipart/mixed; boundary=a\n\n${parts}--a--`).attachments).toHaveLength(200)
  })

  it('still names an attached message after its subject', () => {
    const raw = `${head}Content-Type: multipart/mixed; boundary=a\n\n--a\nContent-Type: message/rfc822\n\nSubject: Inner\n\nbody\n--a--`
    expect(parseEmail(raw).attachments[0]!.filename).toBe('Inner.eml')
  })
})

describe('requireAuthentication', () => {
  const check = (results: string[], from = 'From: ceo@victim.com') =>
    isAuthenticated(parseEmail([from, ...results.map((r) => `Authentication-Results: ${r}`), '', 'x'].join('\r\n')), 'mx.acme.test')

  it.each([
    ['a quoted local part with dkim=pass', 'mx.acme.test; spf=pass smtp.mailfrom="x; dkim=pass header.d=victim.com y"@attacker.com; dkim=none; dmarc=fail header.from=victim.com'],
    ['the same without a dmarc verdict', 'mx.acme.test; spf=pass smtp.mailfrom="x; dkim=pass header.d=victim.com y"@attacker.com; dkim=none'],
    ['a quoted address with escaped quotes', 'mx.acme.test; spf=pass smtp.mailfrom="\\"x; dmarc=pass header.from=victim.com y\\"@attacker.com"'],
    ['a comment that never closes', 'mx.acme.test; dkim=pass header.d=victim.com (; dmarc=fail'],
    ['a quote that never closes', 'mx.acme.test; dkim=pass header.d=victim.com; spf=pass smtp.mailfrom="x'],
    ['a TLD as signing domain', 'mx.acme.test; dkim=pass header.d=com'],
    ['dmarc=pass without header.from', 'mx.acme.test; dmarc=pass'],
    ['dkim=pass overruled by dmarc=fail', 'mx.acme.test; dkim=pass header.d=victim.com; dmarc=fail header.from=victim.com'],
  ])('rejects %s', (_name, value) => { expect(check([value])).toBe(false) })

  it('rejects more than one From address', () => {
    const ok = 'mx.acme.test; dmarc=pass header.from=victim.com'
    expect(check([ok])).toBe(true)
    expect(check([ok], 'From: ceo@victim.com, x@attacker.com')).toBe(false)
    expect(check([ok], 'From: ceo@victim.com\r\nFrom: x@attacker.com')).toBe(false)
  })

  it('accepts real headers, also split across milters', () => {
    expect(check(['mx.acme.test 1; dkim=pass (2048-bit key; unprotected) header.d=victim.com header.i="@victim.com"; spf=pass smtp.mailfrom=victim.com'])).toBe(true)
    expect(check(['mx.acme.test; dmarc=pass (p=reject dis=none) header.from=victim.com', 'mx.acme.test; dkim=none'])).toBe(true)
  })
})

describe('IMAP login refused', () => {
  const refused = (code?: string, text = '') => Object.assign(new Error('Command failed'), { authenticationFailed: true, serverResponseCode: code, responseText: text })

  it('tells temporary refusals from wrong credentials', () => {
    expect(isAuthError(refused('AUTHENTICATIONFAILED', 'Invalid credentials'))).toBe(true)
    expect(isAuthError(refused())).toBe(true)
    expect(isAuthError(refused('UNAVAILABLE'))).toBe(false)
    expect(isAuthError(refused('LIMIT'))).toBe(false)
    expect(isAuthError(refused('ALERT', 'Too many simultaneous connections'))).toBe(false)
  })

  it('keeps reconnecting after a temporary refusal', async () => {
    const t = setup()
    await t.provider.start()
    t.server.connectError = refused('UNAVAILABLE')
    t.server.current!.drop()
    await waitFor(() => !!t.server.current)
    t.server.deliver(mail('after@x'))
    await waitFor(() => t.ids().includes('after@x'))
    expect(t.closed()).not.toContain('sessionInvalid')
  })

  it('can be started again after wrong credentials', async () => {
    const t = setup()
    await t.provider.start()
    t.server.connectError = refused('AUTHENTICATIONFAILED')
    t.server.current!.drop()
    await waitFor(() => t.closed().includes('sessionInvalid'))
    await t.provider.start()
    t.server.deliver(mail('again@x'))
    await waitFor(() => t.ids().includes('again@x'))
  })
})

describe('thread store failures', () => {
  it('retries an inbound message instead of losing it', async () => {
    const store = new FlakyStore()
    const t = setup({ threadStore: store })
    store.failures = 3
    for (const id of ['a@x', 'b@x']) t.server.add(mail(id))
    await t.provider.start()
    await waitFor(() => t.ids().length === 2)
    expect(t.ids()).toEqual(['a@x', 'b@x'])
    await waitFor(() => t.server.messages.every((m) => m.seen))
  })

  it('leaves a message unread when it never succeeds, and goes on with the next', async () => {
    const store = new FlakyStore()
    const t = setup({ threadStore: store })
    store.failures = 8
    for (const id of ['bad@x', 'good@x']) t.server.add(mail(id))
    await t.provider.start()
    await waitFor(() => t.server.messages[1]!.seen)
    expect(t.ids()).toEqual(['good@x'])
    expect(t.server.messages[0]!.seen).toBe(false)
  })

  it('stop() does not wait for the retries, and the next run delivers the message', async () => {
    const store = new FlakyStore()
    const t = setup({ threadStore: store, reconnect: { baseMs: 30_000 } })
    store.failures = 1
    t.server.add(mail('a@x'))
    await t.provider.start()
    await waitFor(() => store.failures === 0)
    await t.provider.stop()
    expect(t.ids()).toEqual([])
    await t.provider.start()
    await waitFor(() => t.ids().includes('a@x'))
  })

  it('does not report (or repeat) a send that SMTP accepted', async () => {
    const store = new FlakyStore()
    const t = setup({ threadStore: store, createImapClient: undefined })
    const bot = new Bot({ provider: t.provider, durability: { backend: new MemoryDurability(), instanceId: 'r1', pollMs: 10 }, logger: silent as never })
    await bot.start()
    store.failures = 1
    await bot.send('ana@example.com', 'hello')
    await new Promise((r) => setTimeout(r, 100))
    expect(t.smtp.sent).toHaveLength(1)
    await bot.stop()
  })
})

describe('OAuth2 tokens that expire', () => {
  it('asks for a token on every IMAP connection and SMTP login', async () => {
    const server = new FakeImapServer()
    imapServer.current = server
    let n = 0
    const accessToken = () => `token-${++n}`
    const t = setup({
      createImapClient: undefined, smtpTransport: undefined,
      imap: { host: 'imap.x', user: 'bot@acme.test', accessToken }, smtp: { host: 'smtp.x', user: 'bot@acme.test', accessToken },
    })
    await t.provider.start()
    server.connectError = Object.assign(new Error('Command failed'), { authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED' })
    server.current!.drop()
    await waitFor(() => imapAuth.length === 3 && !!server.current)
    expect(imapAuth).toEqual([1, 2, 3].map((i) => ({ user: 'bot@acme.test', accessToken: `token-${i}` })))

    await t.provider.send('ana@example.com', { kind: 'text', text: 'hi' })
    const { provisionCallback } = created.at(-1)!.auth as { provisionCallback: (u: string, r: boolean, cb: (e: Error | null, t?: string, x?: number) => void) => void }
    const got = await new Promise((resolve) => provisionCallback('u', false, (err, token, expires) => resolve([err, token, expires! < Date.now()])))
    expect(got).toEqual([null, 'token-4', true])
  })
})
