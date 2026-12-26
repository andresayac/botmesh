/**
 * Start / stop of one bot as an ordered list of steps, run one operation at a time.
 *
 * Start runs every step's `start()` in order; on failure the inbound gate closes and the
 * `rollback()` of every step already attempted runs in reverse order, preceded by the
 * `rollback()` of never-reached steps that opted in with `alwaysRollback`. Each rollback is
 * isolated: a throwing one is logged and the rest still run. The connection state becomes
 * `'closed'` and the original start error is rethrown.
 *
 * Stop: inbound off + broadcasts cancelled → `'stopping'` emitted → the `stop()` of `quiesce` steps and the
 * `pause()` of the others (reverse order) → optional drain (handlers and conversation steps still
 * running, messages already queued, in-flight sends) → paced sends closed and conversations
 * aborted (checkpoints kept) → the `stop()` of the remaining steps in reverse order (the
 * first error wins and is rethrown at the end).
 *
 * Default steps (see `defaultLifecycleSteps`): `storage` → (`coordination`, only with
 * `BotConfig.coordination`) → `restore` → (`durability`, only with `BotConfig.durability`)
 * → `transport` → `jobs`. A started bot runs every step's `afterStart()` before `'started'`.
 */
import { parseTimerDuration } from '../../utils/timers.js'
import { SPAN_NAMES, TRACE_ATTR } from '../../telemetry/attributes.js'
import type { BotCoordination } from '../../coordination/botCoordination.js'
import type { DurableEngine } from '../../durability/bind.js'
import type { BotKernel } from './kernel.js'

/** Options of `Bot.stop()`. */
export interface LifecycleStopOptions {
  drain?: boolean
  timeout?: string | number
}

export interface LifecycleStep {
  readonly name: string
  start(): Promise<void>
  /**
   * Undo a started (or partly started) step when `start()` fails. Should not throw; if it
   * does, the error is logged and the remaining rollbacks still run.
   */
  rollback?(): Promise<void>
  /**
   * Also run `rollback()` on a failed start when this step's `start()` was never reached.
   * Only for idempotent rollbacks that are safe without a prior start (e.g. stopping a
   * scheduler); never for steps that release something they acquire (leases, fencing).
   */
  readonly alwaysRollback?: boolean
  /** Tear down on `stop()`. May throw: the first error is rethrown once every step stopped. */
  stop?(): Promise<void>
  /** Stopped before the drain (stops producing new work), instead of after it. */
  readonly quiesce?: boolean
  /**
   * Runs once every step started and the bot accepts inbound (state flags set), right
   * before `'started'` is emitted. Synchronous; must not throw.
   */
  afterStart?(): void
  /**
   * For a non-`quiesce` step: stop producing new work before the drain (called in the
   * quiesce phase, in reverse step order); its `stop()` still runs after the drain.
   * Synchronous; must not throw.
   */
  pause?(): void
}

/** Longest `stop()` waits for pending ledger writes (see `BotKernel.ledgerWrites`) before closing the store. */
const LEDGER_SETTLE_MS = 5_000

/**
 * Wait (bounded) for sends still in flight and the after-send hooks and ledger rows of
 * sends the provider already settled: closing the store under them lost the bot's last replies from the message log
 * and reported the store's "closed" error on the 'error' event.
 */
async function settleLedgerWrites(k: BotKernel): Promise<void> {
  if (k.ledgerWrites.size === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled([...k.ledgerWrites]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, LEDGER_SETTLE_MS) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** How often the drain looks again at a conversation step that is still running. */
const DRAIN_POLL_MS = 10

/**
 * Wait, up to `timeout` ms, until nothing the bot already accepted is in progress: events being
 * handled (a handler preparing its reply, messages queued behind it), conversations running a
 * step, and sends in flight. A conversation waiting for the user's next message does not count.
 */
async function drain(k: BotKernel, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout
  for (;;) {
    const work = [...k.inflightEvents, ...k.inflightSends]
    const stepping = k.runtime.hasRunning()
    if (work.length === 0 && !stepping) return
    const left = deadline - Date.now()
    if (left <= 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const wake = new Promise<void>((resolve) => { timer = setTimeout(resolve, work.length === 0 ? Math.min(DRAIN_POLL_MS, left) : left) })
    // The deadline timer must not keep the process alive once everything drained.
    try { await (work.length === 0 ? wake : Promise.race([Promise.allSettled(work), wake])) }
    finally { if (timer) clearTimeout(timer) }
  }
}

/** Start order: storage → [coordination] → restore → [durability] → transport → jobs (bracketed: opt-in). */
export function defaultLifecycleSteps(k: BotKernel): LifecycleStep[] {
  return [
    {
      name: 'storage',
      start: () => k.store.start(),
      rollback: guardedRollback(k, 'store start rollback failed', () => k.store.stop()),
      // The ledger rows of in-flight and just-settled sends land before the store closes.
      stop: async () => { await settleLedgerWrites(k); await k.store.stop() },
    },
    // Multi-replica coordination (`BotConfig.coordination`) only: the coordinator starts
    // right after the store and stops right before it (after the transport).
    ...(k.coordination ? [coordinationStep(k.coordination, k)] : []),
    {
      name: 'restore',
      start: async () => {
        k.runtime.open()
        await k.runtime.loadDormant()
        await k.handoffs.load()   // never rejects: restore failures go to 'error'
        // A handed-off chat must not resume a checkpoint loadDormant() just brought back:
        // the handoff may predate start() (or have happened while stopped), or its clear
        // failed / never ran before a crash.
        for (const { chatId } of k.handoffs.list()) k.runtime.abortChat(chatId)
      },
      // No stop(): the runtime is closed by the lifecycle itself, right after the drain and
      // before the transport stops (see Lifecycle.stopOnce).
    },
    // Durable inbox/outbox (`BotConfig.durability`) only: recovers unfinished records once
    // the conversations are restored, before the transport delivers new events.
    ...(k.durable ? [durabilityStep(k.durable, k)] : []),
    {
      name: 'transport',
      // With coordination, the transport is started only on the elected replica (or shared).
      // Sends are accepted from here on (a 'ready' listener may send while it connects).
      start: () => { k.state.sendsOpen = true; return k.coordination ? k.coordination.startProvider() : k.provider.start() },
      rollback: guardedRollback(k, 'provider start rollback failed', () => {
        k.state.sendsOpen = false
        return k.coordination ? k.coordination.stopProvider() : k.provider.stop()
      }),
      stop: () => { k.state.sendsOpen = false; return k.coordination ? k.coordination.stopProvider() : k.provider.stop() },
    },
    {
      name: 'jobs',
      start: async () => {
        const restoring = k.scheduler.start(k.logger.child({ module: 'scheduler' }))
        if (restoring) await restoring   // only with durable tasks: restores their schedules
      },
      // stop() returns a promise only with a scheduler lease (never rejects): it is released
      // before the store (and the coordinator) close.
      rollback: async () => { await k.scheduler.stop() },
      stop: async () => { await k.scheduler.stop() },
      quiesce: true,
      // Keeps the old unconditional scheduler.stop() on a failed start (idempotent).
      alwaysRollback: true,
    },
  ]
}

/**
 * A step rollback that never throws: a failure of `undo` (sync or async) is logged as
 * `message` and swallowed, so the remaining rollbacks still run.
 */
function guardedRollback(k: BotKernel, message: string, undo: () => Promise<void>): () => Promise<void> {
  return async () => {
    try { await undo() }
    catch (rollbackError) { k.logger.error({ err: rollbackError }, message) }
  }
}

/** The `coordination` step: the multi-replica coordinator (heartbeat, turns, leadership). */
function coordinationStep(coordination: BotCoordination, k: BotKernel): LifecycleStep {
  return {
    name: 'coordination',
    start: () => coordination.start(),
    // Only when its start() was attempted (it releases leases): no alwaysRollback.
    rollback: guardedRollback(k, 'coordination start rollback failed', () => coordination.stop()),
    stop: () => coordination.stop(),
  }
}

/**
 * The `durability` step: `recover()` on start (after `restore`, before `transport`);
 * `resume()` (replay + sweeper) once the bot accepts inbound; `pause()` before the drain;
 * `stop()` after the transport (in-flight sends stay journaled until then).
 */
function durabilityStep(durable: DurableEngine, k: BotKernel): LifecycleStep {
  const stopDurable = guardedRollback(k, 'durability start rollback failed', () => durable.stop())
  return {
    name: 'durability',
    start: () => durable.recover(),
    afterStart: () => { durable.resume() },
    pause: () => { durable.pause() },
    rollback: async () => { durable.pause(); await stopDurable() },
    stop: () => durable.stop(),
  }
}

export class Lifecycle {
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly k: BotKernel,
    private readonly steps: LifecycleStep[],
    private readonly onAccepting: () => void = () => {},
  ) {}

  start(): Promise<void> {
    return this.enqueue(() => this.startOnce())
  }

  stop(opts?: LifecycleStopOptions): Promise<void> {
    return this.enqueue(() => this.stopOnce(opts))
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.queue.then(operation, operation)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async startOnce(): Promise<void> {
    const { state } = this.k
    if (state.isStarted) return
    const attempted: LifecycleStep[] = []
    // What the transport delivers before the last step ends waits for it (see acceptance.ts).
    let accepting!: (started: boolean) => void
    state.starting = new Promise<boolean>((resolve) => { accepting = resolve })
    try {
      for (const step of this.steps) {
        attempted.push(step)
        await this.runStep('start', step, () => step.start())
      }
      if (state.lifecycleAbort.signal.aborted) state.lifecycleAbort = new AbortController()
      if (state.sendsAbort.signal.aborted) state.sendsAbort = new AbortController()
      state.isStarted = true
      state.acceptingInbound = true
      state.pacedSendsOpen = true
      for (const step of this.steps) step.afterStart?.()
      state.starting = undefined
      this.onAccepting()
      accepting(true)
      this.k.counters.markStarted()
      this.k.events.emit('started')
    } catch (error) {
      state.acceptingInbound = false
      state.starting = undefined
      accepting(false)
      const undo = [...attempted].reverse()
      // Never-reached steps that opted in (idempotent rollbacks, e.g. the scheduler) first.
      for (const step of this.steps) if (step.alwaysRollback && !attempted.includes(step)) undo.unshift(step)
      for (const step of undo) {
        if (!step.rollback) continue
        try { await this.runStep('rollback', step, () => step.rollback!()) }
        catch (rollbackError) { this.k.logger.error({ err: rollbackError, step: step.name }, 'start rollback failed') }
      }
      state.connState = 'closed'
      throw error
    }
  }

  private async stopOnce(opts?: LifecycleStopOptions): Promise<void> {
    const { state } = this.k
    // Validate before tearing anything down, so a bad duration leaves the bot running.
    const drainTimeout = parseTimerDuration(opts?.timeout ?? 10_000, 'stop() timeout')
    if (!state.isStarted) return
    state.acceptingInbound = false
    state.draining = opts?.drain === true
    // Running broadcasts start no new send from here on; their in-flight sends are
    // in `inflightSends`, so `drain` still waits for them.
    state.lifecycleAbort.abort()
    // Plugins cancel long work (model calls…): now, or at the end of the drain (`signal`).
    try { this.k.events.emit('stopping', { drain: state.draining, signal: state.sendsAbort.signal }) } catch (error) { this.k.events.error({ error }) }
    const reversed = [...this.steps].reverse()
    let stopError: unknown
    const stopStep = async (step: LifecycleStep) => {
      if (!step.stop) return
      try { await this.runStep('stop', step, () => step.stop!()) }
      catch (error) { stopError ??= error }
    }
    for (const step of reversed) {
      if (step.quiesce) await stopStep(step)
      else step.pause?.()
    }
    if (state.draining) await drain(this.k, drainTimeout)
    state.draining = false
    state.pacedSendsOpen = false
    state.sendsAbort.abort()
    // Abort every conversation (checkpoints kept) and refuse new ones until start().
    this.k.runtime.close()
    for (const step of reversed) if (!step.quiesce) await stopStep(step)
    state.isStarted = false
    state.connState = 'closed'
    state.connReported = false
    this.k.counters.markStopped()
    this.k.events.emit('stopped')
    if (stopError) throw stopError
  }

  /**
   * Run one lifecycle step under a `bot.lifecycle` span (connect latency of the transport,
   * store/durability startup and shutdown, rollbacks). Without tracing the step runs
   * unwrapped, exactly as before.
   */
  private runStep<T>(phase: 'start' | 'stop' | 'rollback', step: LifecycleStep, fn: () => Promise<T>): Promise<T> {
    const tracing = this.k.tracing
    if (!tracing) return fn()
    return tracing.trace(SPAN_NAMES.lifecycle, {
      attributes: {
        [TRACE_ATTR.botId]: this.k.namespace.botId,
        [TRACE_ATTR.providerId]: this.k.provider.id,
        [TRACE_ATTR.lifecycleStep]: step.name,
        [TRACE_ATTR.lifecyclePhase]: phase,
      },
    }, () => fn())
  }
}
