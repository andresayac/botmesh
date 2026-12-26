/**
 * Acceptance of inbound messages and interactions: what the bot's `onEvent` listener promises
 * the provider (see `../inboundFeed.ts`), the shared outcome of repeated deliveries, and the
 * retries of an event the store or the journal refused.
 */
import { inboundDedupeKey } from '../dedupe.js'
import { InboundNotAcceptedError } from '../inboundFeed.js'
import type { InboundEvent } from '../types.js'
import type { BotKernel } from './kernel.js'

/** Waits between the retries of a refused event; then it is given up (and counted). */
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000]
/** Refused events waiting for a retry at once (a long outage must not fill the memory). */
const MAX_RETRYING = 1_000
/** Longest an event waits for `start()` to finish: a provider awaiting it inside its own `start()` never deadlocks. */
const HOLD_MAX_MS = 30_000

/** One event's acceptance; the first of `accept` / `refuse` wins. */
export class Acceptance {
  readonly promise: Promise<void>
  private settle!: { accept: () => void; refuse: (error: InboundNotAcceptedError) => void }
  private decided = false
  /** Why the event was refused, once it was. */
  refusal?: InboundNotAcceptedError

  constructor() {
    this.promise = new Promise<void>((accept, refuse) => { this.settle = { accept, refuse } })
    this.promise.catch(() => undefined) // providers may ignore it
  }

  accept(): void {
    if (this.decided) return
    this.decided = true
    this.settle.accept()
  }

  refuse(reason: 'stopped' | 'failed', cause?: unknown): void {
    if (this.decided) return
    this.decided = true
    this.refusal = new InboundNotAcceptedError(reason, cause === undefined ? undefined : { cause })
    this.settle.refuse(this.refusal)
  }

  /** Take the outcome of another delivery of the same event. */
  follow(other: Promise<void>): Promise<void> {
    return other.then(() => this.accept(), (error: InboundNotAcceptedError) => {
      if (this.decided) return
      this.decided = true
      this.settle.refuse(error)
    })
  }
}

/** The events being accepted right now, and the ones waiting for a retry. */
export class AcceptanceTracker {
  private readonly pending = new Map<string, Promise<void>>()
  private retrying = 0
  private warnedStopped = false

  constructor(private readonly k: BotKernel) {}

  /** Remember `acceptance` while it is undecided, so a second delivery can follow it. */
  track(event: InboundEvent, acceptance: Acceptance): void {
    const key = idOf(event)
    if (key === undefined || this.pending.has(key)) return
    this.pending.set(key, acceptance.promise)
    const forget = (): void => { this.pending.delete(key) }
    acceptance.promise.then(forget, forget)
  }

  /** The undecided first delivery of `event`, if any. */
  first(event: InboundEvent): Promise<void> | undefined {
    const key = idOf(event)
    return key === undefined ? undefined : this.pending.get(key)
  }

  /** The bot is not running: refuse, count, and say so once per stop. */
  refuseStopped(acceptance: Acceptance): void {
    acceptance.refuse('stopped')
    this.k.counters.stoppedDropped()
    if (this.warnedStopped) return
    this.warnedStopped = true
    this.k.logger.warn('inbound messages are arriving while the bot is not running: they are refused, and only channels that deliver again will bring them back')
  }

  /** `true` once `start()` finished; `false` when it failed or took too long. */
  async whenStarted(starting: Promise<boolean>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        starting,
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), HOLD_MAX_MS) }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  started(): void { this.warnedStopped = false }

  /**
   * Try a refused event again later: not every platform delivers twice. Only an event the
   * deduper can recognise, so a redelivery and the retry never run it twice.
   */
  retry(event: InboundEvent, attempt: number, again: (attempt: number) => void): void {
    const delay = RETRY_DELAYS_MS[attempt]
    if (delay === undefined || !this.k.inboundDedupe || inboundDedupeKey(event) === undefined || this.retrying >= MAX_RETRYING) {
      this.k.counters.failedDropped()
      return
    }
    this.retrying++
    const timer = setTimeout(() => {
      this.retrying--
      if (this.k.state.acceptingInbound) again(attempt + 1)
      else this.k.counters.failedDropped()
    }, delay)
    timer.unref?.()
  }
}

function idOf(event: InboundEvent): string | undefined {
  const id = inboundDedupeKey(event)
  return id && `${id.key}|${id.fingerprint}`
}
