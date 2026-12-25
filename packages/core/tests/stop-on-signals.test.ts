import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopOnSignals } from '../src/index.js'

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never
const flush = () => new Promise((r) => setTimeout(r, 5))
let off: (() => void) | undefined
afterEach(() => { off?.(); vi.restoreAllMocks() })

// Call the handler this module added instead of raising a real signal in the test runner.
function setup(stop: () => Promise<void>, options = {}) {
  const before = new Set(process.listeners('SIGTERM'))
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  const stopSpy = vi.fn(stop)
  off = stopOnSignals({ stop: stopSpy, logger }, options)
  const handler = process.listeners('SIGTERM').find((l) => !before.has(l))!
  return { exit, stop: stopSpy, signal: () => (handler as (s: string) => void)('SIGTERM') }
}

describe('stopOnSignals', () => {
  it('drains, runs the cleanup and exits 0', async () => {
    const order: string[] = []
    const t = setup(async () => { order.push('stop') }, { timeout: '3s', cleanup: () => { order.push('cleanup') } })
    t.signal()
    await flush()
    expect(t.stop).toHaveBeenCalledWith({ drain: true, timeout: 3000 })
    expect(order).toEqual(['stop', 'cleanup'])
    expect(t.exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  it('still runs the cleanup when stop() fails, and exits 1', async () => {
    const cleanup = vi.fn()
    const t = setup(async () => { throw new Error('boom') }, { cleanup })
    t.signal()
    await flush()
    expect(cleanup).toHaveBeenCalled()
    expect(t.exit).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('a second signal exits at once', async () => {
    const t = setup(() => new Promise(() => {}))
    t.signal()
    expect(t.exit).not.toHaveBeenCalled()
    t.signal()
    expect(t.exit).toHaveBeenCalledWith(1)
    expect(t.stop).toHaveBeenCalledTimes(1)
  })

  it('the returned function removes the handlers', () => {
    const before = [process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')]
    stopOnSignals(new EventEmitter() as never)()
    expect([process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')]).toEqual(before)
  })
})
