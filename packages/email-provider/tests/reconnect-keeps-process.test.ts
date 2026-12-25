/** While IMAP is down, the reconnect timer is the only thing alive in an email-only bot: it must hold the process. */
import { describe, expect, it } from 'vitest'
import { EmailProvider } from '../src/index.js'
import { FakeImapServer, FakeSmtp } from './support/fakes.js'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
/** Timers that keep the event loop alive (`unref()`ed ones are not listed). */
const liveTimers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length

describe('EmailProvider — IMAP reconnect timer', () => {
  it('keeps the process alive until it reconnects, and stop() releases it', async () => {
    const server = new FakeImapServer()
    const provider = new EmailProvider({
      address: 'bot@acme.test', smtpTransport: new FakeSmtp(), createImapClient: server.createClient,
      reconnect: { baseMs: 60_000, maxMs: 60_000 }, logger: silent,
    })
    await provider.start()
    const before = liveTimers()
    server.current!.drop()
    expect(liveTimers()).toBe(before + 1)
    await provider.stop()
    expect(liveTimers()).toBe(before)
  })
})
