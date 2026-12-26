/** Durable tasks cut short by stop(), forgotten by another replica, and cron slots in a repeated hour. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Bot } from '../src/core/Bot.js'
import { MemoryScheduleStore } from '../src/scheduler/ScheduleStore.js'
import { Scheduler } from '../src/scheduler/Scheduler.js'
import { cronNextRun } from '../src/scheduler/cron.js'
import { MockProvider } from '../src/testing/MockProvider.js'
import type { ScheduledRun } from '../src/core/types.js'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const once = { id: 'reminder', missed: 'run-once' } as const

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe('durable task cut short by stop()', () => {
  async function stopMidRun(handler: (run: ScheduledRun) => Promise<void>, options: { id: string; missed?: 'run-once' | 'skip' } = once) {
    const store = new MemoryScheduleStore()
    const keys: string[] = []
    // `tickMs` is also how late a slot may start before it counts as missed.
    const make = (tickMs: number) => {
      const s = new Scheduler({ store, tickMs })
      s.delay(20, options, async (run) => { keys.push(run.occurrenceKey); await handler(run) })
      return s
    }
    const first = make(1000)
    await first.start()
    await vi.waitFor(() => expect(keys).toHaveLength(1))
    await first.stop()
    const second = make(20)
    await second.start()
    await sleep(150)
    await second.stop()
    return { keys, row: (await store.list())[0]! }
  }

  it.each(['run-once', 'skip'] as const)('runs again, as the same occurrence, when the handler failed because of it (missed: %s)', async (missed) => {
    let calls = 0
    const { keys, row } = await stopMidRun(async () => {
      if (++calls > 1) return
      await sleep(50)
      throw new Error('bot is not running')
    }, { id: 'reminder', missed })
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
    expect(row).toMatchObject({ nextRunAt: null, lastStatus: 'ok' })
  })

  it('runs again when the handler returned early on run.signal', async () => {
    const { keys } = await stopMidRun(async (run) => {
      for (let i = 0; i < 10 && !run.signal.aborted; i++) await sleep(10)
    })
    expect(keys).toHaveLength(2)
  })

  it('stop() waits for a handler that finishes, and does not repeat it', async () => {
    const { keys, row } = await stopMidRun(() => sleep(80))
    expect(keys).toHaveLength(1)
    expect(row).toMatchObject({ nextRunAt: null, lastStatus: 'ok' })
  })

  it('the bot lets the running task send its message before the transport stops', async () => {
    const provider = new MockProvider()
    const bot = new Bot({ provider, scheduler: { store: new MemoryScheduleStore() } })
    let started = false
    let failure: unknown
    bot.delay(10, once, async () => {
      started = true
      await sleep(60)
      await bot.send('c1', { kind: 'text', text: 'reminder' }).catch((e: unknown) => { failure = e; throw e })
    })
    await bot.start()
    await vi.waitFor(() => expect(started).toBe(true))
    await bot.stop()
    expect(failure).toBeUndefined()
  })
})

describe('a timer that fires before the clock reaches the slot', () => {
  it('runs the task on time instead of leaving it to the next poll', async () => {
    let behind = 0
    const store = new MemoryScheduleStore()
    const claimDue = store.claimDue.bind(store)
    // The clock catches up while the early claim is being refused.
    store.claimDue = async (...args) => { const claim = await claimDue(...args); behind = 0; return claim }
    const s = new Scheduler({ store, tickMs: 60_000, now: () => Date.now() - behind })
    let runs = 0
    s.delay(40, once, async () => { runs++ })
    await s.start()
    behind = 15
    await vi.waitFor(() => expect(runs).toBe(1))
    await s.stop()
  })
})

describe('forgetTask() with several replicas', () => {
  it.each([1, 2, 3])('a one-shot task forgotten by its handler runs once (%i replicas)', async (replicas) => {
    const store = new MemoryScheduleStore()
    let runs = 0
    const all = Array.from({ length: replicas }, () => {
      const s = new Scheduler({ store, tickMs: 10 })
      s.delay(30, once, async (run) => { runs++; await s.forget(run.taskId) })
      return s
    })
    await Promise.all(all.map((s) => s.start()))
    await sleep(300)
    await Promise.all(all.map((s) => s.stop()))
    expect(runs).toBe(1)
  })
})

describe('cron without timeZone in the repeated hour of autumn', () => {
  it.each(['*/5 * * * *', '30 2 * * *', '0 2 * * *'])('%s never goes back in time', (expr) => {
    vi.stubEnv('TZ', 'Europe/Madrid')
    let at = new Date('2026-10-24T23:00:00Z')
    const seen: string[] = []
    while (at.getTime() < Date.parse('2026-10-25T03:00:00Z')) {
      const next = cronNextRun(expr, new Date(at.getTime() + 50))!
      expect(next.getTime()).toBeGreaterThan(at.getTime())
      seen.push(next.toISOString())
      at = next
    }
    // A fixed-hour slot runs once that night, like with an explicit zone.
    if (expr !== '*/5 * * * *') expect(seen.filter((s) => s < '2026-10-25T03:00')).toHaveLength(1)
  })
})
