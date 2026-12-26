/**
 * Process signals: `stopOnSignals(bot)` stops the bot in order when the process is told to
 * terminate. Opt-in — the core never touches `process` by itself.
 */

import type { LoggerLike } from '../core/provider.js'
import { parseDuration } from '../utils/timers.js'

/**
 * Options of {@link stopOnSignals}.
 *
 * @category Operations
 */
export interface StopOnSignalsOptions {
  /** How long `bot.stop({ drain: true })` waits for the work in progress. Default `'15s'`. */
  timeout?: number | string
  /** Signals to react to. Default `['SIGINT', 'SIGTERM']`. */
  signals?: NodeJS.Signals[]
  /** Runs once the bot stopped and before the process exits: close an HTTP server, a database pool… */
  cleanup?: () => void | Promise<void>
}

/** Time given to `stop()` and `cleanup` on top of the drain before the exit is forced. */
const FORCE_EXIT_MARGIN_MS = 10_000

/**
 * Stop `bot` in order on `SIGINT`/`SIGTERM`, then exit: `docker stop`, systemd, Kubernetes and
 * Ctrl-C let it finish the replies in progress instead of cutting them. A second signal, or a
 * stop that takes 10 s more than `timeout`, exits at once with code 1. Give the platform's own
 * grace period (`stop_grace_period`, `TimeoutStopSec`…) more time than that.
 *
 * @returns a function that removes the handlers.
 * @example
 * ```ts
 * stopOnSignals(bot)
 * await bot.start()
 * ```
 * @category Operations
 */
export function stopOnSignals(
  bot: { stop(options: { drain: true; timeout: number }): Promise<void>; logger: LoggerLike },
  options: StopOnSignalsOptions = {},
): () => void {
  const timeout = parseDuration(options.timeout ?? '15s')
  const signals = options.signals ?? ['SIGINT', 'SIGTERM']
  let stopping = false
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    bot.logger.info({ signal }, 'shutting down')
    const force = setTimeout(() => {
      bot.logger.error({ signal }, 'shutdown did not finish in time; exiting')
      process.exit(1)
    }, timeout + FORCE_EXIT_MARGIN_MS)
    force.unref()
    let code = 0
    for (const step of [() => bot.stop({ drain: true, timeout }), () => options.cleanup?.()]) {
      try {
        await step()
      } catch (err) {
        code = 1
        bot.logger.error({ err }, 'shutdown step failed')
      }
    }
    process.exit(code)
  }
  const handler = (signal: NodeJS.Signals): void => {
    if (stopping) return process.exit(1)
    stopping = true
    shutdown(signal).catch(() => process.exit(1))
  }
  for (const signal of signals) process.on(signal, handler)
  return () => { for (const signal of signals) process.off(signal, handler) }
}
