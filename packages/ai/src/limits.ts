/**
 * Limits of the autoresponder: every answer is a paid model call that a stranger can trigger,
 * so each user gets a quota, a message a size, and the whole bot (optionally) a daily budget.
 * The counters live in this process: a restart, or another replica, starts its own.
 */

import { parseDuration } from '@botmesh/core'
import type { AILimits, AIProvider, GenerateInput } from './types.js'

export const DEFAULT_LIMITS = Object.freeze({
  perUser: Object.freeze({ max: 30, window: '10m' }),
  maxInputChars: 8_000,
  maxHistoryChars: 40_000,
})

/** Users remembered at once (the least recent are forgotten first). */
const MAX_USERS = 10_000
const DAY_MS = 86_400_000

export type LimitReason = 'budget' | 'rate' | 'tooLong'

/** `notify` is false when the user was already told: stay silent. */
export interface LimitVerdict { reason: LimitReason; notify: boolean }

interface UserEntry { hits: number[]; rateNotified: boolean; budgetDay?: number }

export class AutoreplyLimits {
  readonly maxHistoryChars: number | undefined
  private readonly max: number
  private readonly windowMs: number
  private readonly maxInputChars: number
  private readonly dailyTokens: number
  private readonly users = new Map<string, UserEntry>()
  private day = 0
  private tokens = 0

  constructor(limits: AILimits | false | undefined, private readonly now: () => number = Date.now) {
    const cfg = limits === false ? { perUser: false as const, maxInputChars: Infinity, maxHistoryChars: Infinity } : { ...limits }
    const perUser = cfg.perUser ?? DEFAULT_LIMITS.perUser
    this.max = perUser ? perUser.max : Infinity
    this.windowMs = perUser ? parseDuration(perUser.window) : 0
    this.maxInputChars = cfg.maxInputChars ?? DEFAULT_LIMITS.maxInputChars
    this.maxHistoryChars = cfg.maxHistoryChars ?? DEFAULT_LIMITS.maxHistoryChars
    this.dailyTokens = ('dailyTokens' in cfg ? cfg.dailyTokens : undefined) ?? Infinity
  }

  /** Tokens spent today (UTC). */
  get spentToday(): number {
    this.rollDay()
    return this.tokens
  }

  /** Count one message of `user`: why it must not reach the model, or `undefined` to go on. */
  check(user: string, text: string): LimitVerdict | undefined {
    const now = this.now()
    const entry = this.users.get(user) ?? { hits: [], rateNotified: false }
    this.users.delete(user) // re-insert: the Map order doubles as LRU
    this.users.set(user, entry)
    if (this.users.size > MAX_USERS) this.users.delete(this.users.keys().next().value!)

    if (this.spentToday >= this.dailyTokens) {
      const notify = entry.budgetDay !== this.day
      entry.budgetDay = this.day
      return { reason: 'budget', notify }
    }
    if (this.max !== Infinity) {
      entry.hits = entry.hits.filter((t) => t > now - this.windowMs)
      if (entry.hits.length >= this.max) {
        const notify = !entry.rateNotified
        entry.rateNotified = true
        return { reason: 'rate', notify }
      }
      entry.hits.push(now)
      entry.rateNotified = false
    }
    // Counted above, so pasting long texts over and over runs into the quota too.
    return text.length > this.maxInputChars ? { reason: 'tooLong', notify: true } : undefined
  }

  /** `provider`, counting the tokens of every call (tools, memory and `ctx.tools.ai` included) against the budget. */
  meter(provider: AIProvider): AIProvider {
    if (this.dailyTokens === Infinity) return provider
    const add = (n: number): void => { this.rollDay(); this.tokens += n }
    return {
      name: provider.name,
      generate: async (input) => {
        const result = await provider.generate(input)
        add(tokensOf(result.usage) || estimate(input, result.text.length))
        return result
      },
      stream: (input) => metered(provider, input, add),
    }
  }

  private rollDay(): void {
    const today = Math.floor(this.now() / DAY_MS)
    if (today === this.day) return
    this.day = today
    this.tokens = 0
  }
}

async function* metered(provider: AIProvider, input: GenerateInput, add: (tokens: number) => void): AsyncGenerator<string, void, undefined> {
  let chars = 0
  let reported = 0
  try {
    for await (const chunk of provider.stream({
      ...input,
      onStreamEnd: (info) => { reported = tokensOf(info.usage); input.onStreamEnd?.(info) },
    })) {
      chars += chunk.length
      yield chunk
    }
  } finally {
    add(reported || estimate(input, chars)) // a stream cut short was paid too
  }
}

const tokensOf = (usage: { input: number; output: number } | undefined): number => (usage ? usage.input + usage.output : 0)

/** For providers that report no usage: about 4 characters per token. */
function estimate(input: GenerateInput, outputChars: number): number {
  return Math.ceil(((input.system?.length ?? 0) + JSON.stringify(input.messages).length + outputChars) / 4)
}
