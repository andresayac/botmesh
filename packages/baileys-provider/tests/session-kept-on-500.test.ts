/** A 500 close (TLS failure, `Stream Errored (ack)`…) must never delete a valid session folder. */
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Boom } from '@hapi/boom'
import { BaileysProvider } from '../src/BaileysProvider.js'

const root = mkdtempSync(join(tmpdir(), 'botmesh-500-'))
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }) })

type Internals = { start: () => Promise<void>; onConnectionUpdate(u: unknown): Promise<void> }

function setup() {
  const creds = join(root, 'bot', 'creds.json')
  mkdirSync(join(root, 'bot'), { recursive: true })
  writeFileSync(creds, '{"fake":true}')
  const p = new BaileysProvider({ session: 'bot', sessionsDir: root })
  const reasons: unknown[] = []
  p.onEvent((e) => { if (e.kind === 'connection') reasons.push(e.update.reason) })
  const internals = p as unknown as Internals
  internals.start = vi.fn(async () => {})
  vi.useFakeTimers()
  const close = (statusCode: number, message: string) =>
    internals.onConnectionUpdate({ connection: 'close', lastDisconnect: { error: new Boom(message, { statusCode }) } })
  return { creds, reasons, internals, close }
}

describe('BaileysProvider — session folder on a close', () => {
  it('500 keeps the folder, reports a transient close and reconnects with backoff', async () => {
    const { creds, reasons, internals, close } = setup()
    await close(500, 'Stream Errored (ack)')
    expect(existsSync(creds)).toBe(true)
    expect(reasons).toEqual(['transient'])
    expect(internals.start).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(internals.start).toHaveBeenCalledTimes(1)
  })

  it('401 still deletes it', async () => {
    const { creds, reasons, close } = setup()
    await close(401, 'logged out')
    expect(existsSync(creds)).toBe(false)
    expect(reasons).toEqual(['sessionInvalid'])
  })
})
