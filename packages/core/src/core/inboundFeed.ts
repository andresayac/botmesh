/**
 * Provider side of the inbound event stream (`@botmesh/core/spi`): the listeners of one
 * transport and the acceptance of what it emits.
 *
 * A listener's promise says when the event was **accepted** (journaled, or stored and queued;
 * never "its handlers finished"). A transport confirms a delivery to its platform only after
 * that: a webhook answers 2xx, a poller advances its offset, a mailbox its cursor. When a
 * listener refuses the event ({@link InboundNotAcceptedError}) the transport must leave it
 * unconfirmed, so the platform delivers it again.
 */
import type { InboundEvent, InboundListener } from './provider.js'

/**
 * The bot did not take responsibility for an inbound event: the platform should deliver it again.
 *
 * - `'stopped'`: the bot is not running (or is stopping without a journal to keep the event).
 * - `'failed'`: the event could not be recorded (the store or the journal is down); see `cause`.
 *
 * @category Provider
 */
export class InboundNotAcceptedError extends Error {
  readonly code = 'INBOUND_NOT_ACCEPTED'
  readonly reason: 'stopped' | 'failed'
  constructor(reason: 'stopped' | 'failed', options?: { cause?: unknown }) {
    super(reason === 'stopped' ? 'inbound event not accepted: the bot is not running' : 'inbound event not accepted: it could not be recorded', options)
    this.name = 'InboundNotAcceptedError'
    this.reason = reason
  }
}

/** Matched by name too: a provider may resolve another copy of the core. */
function isRefusal(error: unknown): boolean {
  return error instanceof InboundNotAcceptedError || (error as { name?: unknown } | null)?.name === 'InboundNotAcceptedError'
}

/** What {@link InboundFeed} logs with (pino-compatible). */
export interface InboundFeedLogger {
  error(obj: unknown, msg?: string): void
}

/**
 * The listeners behind a provider's `onEvent`, with error isolation: a listener that throws
 * never affects the others nor the transport.
 *
 * @example
 * ```ts
 * private readonly feed = new InboundFeed<MyRaw>(this.logger)
 * onEvent(listener: InboundListener<MyRaw>) { return this.feed.onEvent(listener) }
 *
 * ingest(body: unknown) {
 *   return ingestStatus(parse(body).map((event) => this.feed.emit(event))) // 200, or 503 when refused
 * }
 * ```
 *
 * @category Provider
 */
export class InboundFeed<TRaw = unknown> {
  private readonly listeners = new Set<InboundListener<TRaw>>()

  constructor(private readonly logger: InboundFeedLogger) {}

  /** Subscribe; returns the unsubscriber. */
  onEvent(listener: InboundListener<TRaw>): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Hand `event` to every listener. `undefined` when none returned a promise (nothing to wait
   * for); otherwise a promise that resolves when all accepted it and rejects with
   * {@link InboundNotAcceptedError} when one refused. Any other listener error is logged and
   * does not count as a refusal. The promise may be ignored safely.
   */
  emit(event: InboundEvent<TRaw>): Promise<void> | undefined {
    let pending: Array<Promise<void>> | undefined
    for (const listener of this.listeners) {
      try {
        const result = listener(event)
        if (typeof (result as PromiseLike<void> | undefined)?.then !== 'function') continue
        ;(pending ??= []).push(Promise.resolve(result).then(undefined, (error: unknown) => {
          if (isRefusal(error)) throw error
          this.failed(error, event)
        }))
      } catch (error) {
        this.failed(error, event)
      }
    }
    if (!pending) return undefined
    const accepted = pending.length === 1 ? pending[0]! : allSettledOrThrow(pending)
    accepted.catch(() => undefined) // a transport that ignores it must not crash the process
    return accepted
  }

  private failed(error: unknown, event: InboundEvent<TRaw>): void {
    this.logger.error({ err: error, eventKind: event.kind }, 'provider event listener failed')
  }
}

/** Wait for every promise, then throw the first rejection, if any. */
async function allSettledOrThrow(pending: ReadonlyArray<Promise<void> | undefined>): Promise<void> {
  const refused = (await Promise.allSettled(pending)).find((r) => r.status === 'rejected')
  if (refused) throw refused.reason
}

/**
 * The HTTP status a webhook answers after emitting its events: `status` (200) once they are all
 * accepted, 503 when any was refused, so the platform delivers the webhook again (events
 * already accepted are recognised by their id). A plain number when there is nothing to wait for.
 *
 * @category Provider
 */
export function ingestStatus(pending: ReadonlyArray<Promise<void> | undefined>, status = 200): number | Promise<number> {
  const waiting = pending.filter((p) => p !== undefined)
  if (waiting.length === 0) return status
  return allSettledOrThrow(waiting).then(() => status, () => 503)
}
