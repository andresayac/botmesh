/**
 * TelegramProvider — Telegram Bot API transport for @botmesh/core.
 *
 * Two ingress modes, both supported (pushIngress: true):
 *  - Long-poll (default, `polling: true`): start() loops getUpdates with a
 *    server-side timeout, advancing the update_id offset. stop() aborts it.
 *  - Webhook (`polling: false`): the host POSTs each Update body to `ingest()`.
 *
 * Outbound is plain JSON (or multipart for byte uploads) to
 * `POST {baseUrl}/bot{token}/{method}` — Node global fetch, zero extra deps.
 *
 * @example
 * ```ts
 * const provider = new TelegramProvider({ token: process.env.TG_TOKEN! })
 * const bot = new Bot({ provider })
 * await bot.start()   // long-polls getUpdates
 * ```
 */

import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import pino from 'pino'
import type { LoggerLike } from '@botmesh/core'
import { SecureHttpError, secureFetch } from '@botmesh/http'
import type {
  ChatId,
  ConnectionState,
  DisconnectReason,
  DraftOptions,
  IProvider,
  InboundEvent,
  MediaRef,
  MediaSource,
  MessageRef,
  OutboundContent,
  ProviderCapabilities,
  SendOptions,
  SendResult,
  SerializedMediaRef,
  UserId,
} from '@botmesh/core'
import {
  ProviderError,
  RateLimitedError,
  PayloadTooLargeError,
  RecipientUnreachableError,
  UnsupportedContentError,
} from '@botmesh/core'
import { InboundFeed, ingestStatus } from '@botmesh/core/spi'
import type { TelegramProviderConfig, TelegramResponse, TelegramUpdate, TelegramUser } from './types.js'
import { parsePollAnswer, parseUpdate } from './parseInbound.js'
import { PollTracker } from './polls.js'
import { replyParametersOf, targetOf } from './refs.js'
import { toOutbound, type ResolvedTelegramMedia } from './toOutbound.js'

/** Sleep `ms`, cut short (resolving early, timer cleared) when `signal` aborts. */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })

/** Default per-request timeout (uploads included); long polls get `pollTimeoutMs` + grace. */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
/** Default timeout of a multipart (file upload) request. */
const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000
/** Most draft stop callbacks kept at once (the oldest is dropped beyond it). */
const MAX_DRAFT_STOPS = 1000
/** Extra time a long poll may take beyond its server-side `timeout` before it counts as hung. */
const POLL_GRACE_MAX_MS = 15_000

/** Throw a clear config error unless `value` is undefined or a finite number >= `min`. */
function assertNumber(name: string, value: unknown, min: number): void {
  if (value === undefined) return
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new TypeError(`TelegramProvider: ${name} must be a finite number >= ${min} (got ${String(value)})`)
  }
}

/** Header lookup that works for plain objects (any case) and Fetch `Headers`. */
function headerOf(headers: TelegramWebhookHeaders | undefined, name: string): string | undefined {
  if (!headers) return undefined
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined
  const record = headers as Record<string, string | string[] | undefined>
  let raw = record[name]
  if (raw === undefined) {
    const key = Object.keys(record).find((k) => k.toLowerCase() === name)
    if (key) raw = record[key]
  }
  return Array.isArray(raw) ? raw[0] : raw
}

/** Headers accepted by `ingest()`: a Node-style record (any case) or a Fetch `Headers`. */
export type TelegramWebhookHeaders = Record<string, string | string[] | undefined> | Headers

/** Bot API methods that accept `reply_parameters`. */
const REPLYABLE = new Set([
  'sendMessage', 'sendPhoto', 'sendVideo', 'sendAudio', 'sendVoice',
  'sendDocument', 'sendSticker', 'sendLocation', 'sendVenue', 'sendContact', 'sendPoll',
])

/** How long a draft's stop callback stays registered (drafts are ~30 s previews). */
const DRAFT_STOP_TTL_MS = 10 * 60_000
/** A Telegram `file_id` (base64url); anything else read back from a journal is rejected. */
const TELEGRAM_FILE_ID = /^[A-Za-z0-9_-]{1,512}$/

const MEDIA_KINDS: ReadonlyArray<OutboundContent['kind']> = ['image', 'video', 'audio', 'voice', 'document', 'sticker']

/** 400 descriptions meaning the target chat/user cannot be reached by this bot. */
const UNREACHABLE_400 = /chat not found|user not found|PEER_ID_INVALID|bot was kicked|bot is not a member|have no rights to send|not enough rights to send|group chat was (deactivated|upgraded)/i
/** 400 descriptions meaning the payload (text, caption, file) exceeds a Bot API limit. */
const TOO_LARGE_400 = /too long|too big|entity too large/i

/** Longest 429 `retry_after` honoured, in seconds (24 h, as in `@botmesh/graph-core`). */
const MAX_RETRY_AFTER_SEC = 86_400

/** Telegram's answer to a public-voter (`is_anonymous: false`) poll sent to a channel. */
const PUBLIC_VOTERS_FORBIDDEN = /BROADCAST_PUBLIC_VOTERS_FORBIDDEN|non-anonymous polls can't be sent to channel/i
/** Channels remembered as refusing public-voter polls (oldest evicted first). */
const MAX_ANONYMOUS_POLL_CHATS = 1000

/** Translate a Bot API error envelope into a typed provider error. */
export function toTelegramError(chatId: ChatId, errorCode: number | undefined, description: string | undefined, retryAfterSec?: number): ProviderError {
  const desc = description ?? `Telegram error ${errorCode ?? 'unknown'}`
  if (errorCode === 429) {
    // Clamp: a missing/invalid value waits 1 s; a huge one would overflow setTimeout (it fires at once).
    const sec = typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec >= 0 ? Math.min(retryAfterSec, MAX_RETRY_AFTER_SEC) : 1
    return new RateLimitedError(sec * 1000, desc)
  }
  if (errorCode === 403) return new RecipientUnreachableError(chatId, desc)
  if (errorCode === 413 || (errorCode === 400 && TOO_LARGE_400.test(desc))) return new PayloadTooLargeError(desc)
  if (errorCode === 400 && UNREACHABLE_400.test(desc)) return new RecipientUnreachableError(chatId, desc)
  if (errorCode === 401) return new ProviderError(`Unauthorized — check the bot token (${desc})`)
  // The Bot API answers 404 for a malformed token (and a wrong `baseUrl` path does too).
  if (errorCode === 404) return new ProviderError(`${desc} — check the bot token and baseUrl`)
  return new ProviderError(desc)
}

/**
 * @deprecated Use {@link toTelegramError} (channel-prefixed like every provider's error
 * mapper). Removal planned for v3.
 */
export const toProviderError: typeof toTelegramError = toTelegramError

export class TelegramProvider implements IProvider<unknown> {
  readonly id = 'telegram'
  readonly capabilities: ProviderCapabilities = {
    contentKinds: ['text', 'image', 'video', 'audio', 'voice', 'document', 'sticker', 'location', 'contact', 'poll', 'reaction', 'buttons', 'list', 'card', 'native'],
    maxTextLength: 4096,
    buttons: true,
    lists: false,          // no native list control — degrades to an inline keyboard
    polls: true,           // sendPoll is native
    reactions: true,       // setMessageReaction
    edit: true,            // editMessageText
    typing: true,          // sendChatAction
    presence: false,
    readReceipts: false,   // bots get no read receipts
    groups: true,
    templates: false,
    interactionsRequireAck: false, // answerCallbackQuery stops the spinner; no hard deadline
    pushIngress: true,     // supports webhook; also owns a long-poll loop
    exclusiveSession: true, // long polling: two getUpdates loops conflict (set to false in webhook mode, see constructor)
    streaming: 'draft',    // sendMessageDraft (private chats); edits elsewhere
    forms: 'degraded', // flow().form() asks field by field
    textFormat: 'plain', // sent without parse_mode: Markdown would show literally
  }

  private readonly config: Required<Pick<TelegramProviderConfig, 'token' | 'baseUrl' | 'polling' | 'pollTimeout' | 'errorBackoffMs' | 'maxBackoffMs' | 'pollIdleMs' | 'requestTimeoutMs' | 'uploadTimeoutMs'>> & Pick<TelegramProviderConfig, 'mediaDownload'>
  /** Aborted by stop(): cuts the in-flight long poll and every poll-loop sleep. */
  private lifecycle?: AbortController
  private readonly webhookSecret?: string
  /** Whether `edited_message` updates reach the bot (`editedMessages` config). */
  private readonly deliverEdits: boolean
  /** Whether polls are sent anonymous (`anonymousPolls`): their votes never reach the bot. */
  private readonly anonymousPolls: boolean
  /** Chats (channels) that refused a non-anonymous poll; bounded, oldest evicted first. */
  private readonly anonymousPollChats = new Set<ChatId>()
  /** Polls this process sent, so `poll_answer` updates can be tallied. */
  private readonly polls = new PollTracker()
  /** Consecutive getUpdates failures — drives the exponential backoff; reset on success. */
  private pollErrors = 0
  private readonly logger: LoggerLike
  private readonly feed = new InboundFeed({ error: (obj, msg) => this.logger.error(obj, msg) })
  private _selfId: string | null = null
  /** The bot's @username (no @): config `username` or getMe; recognises /cmd@username in groups. */
  private username?: string
  private running = false
  private stopped = false
  private readyEmitted = false
  private offset?: number
  private pollPromise?: Promise<void>
  private pollAbort?: AbortController
  /** `${chatId}:${draftId}` → stop callback registered by sendDraft (can_stop). */
  private readonly draftStops = new Map<string, { onStop: () => void; at: number }>()

  constructor(config: TelegramProviderConfig) {
    if (typeof config?.token !== 'string' || config.token.trim() === '') {
      throw new TypeError(
        'TelegramProvider: `token` is required — the bot token @BotFather gave you (e.g. token: process.env.TELEGRAM_TOKEN). ' +
          `Got ${config?.token === undefined ? 'undefined (is the environment variable set?)' : 'an empty value'}.`,
      )
    }
    const baseUrl = (config.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
    let parsed: URL | undefined
    try { parsed = new URL(baseUrl) } catch { parsed = undefined }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
      throw new TypeError(
        `TelegramProvider: baseUrl must be an absolute http(s) URL such as 'https://api.telegram.org' (got ${JSON.stringify(config.baseUrl)})`,
      )
    }
    assertNumber('pollTimeout', config.pollTimeout, 0)
    assertNumber('pollTimeoutMs', config.pollTimeoutMs, 0)
    if (config.pollTimeout !== undefined && config.pollTimeoutMs !== undefined && config.pollTimeout * 1000 !== config.pollTimeoutMs) {
      throw new TypeError('TelegramProvider: set `pollTimeoutMs` only (`pollTimeout`, in seconds, is its deprecated alias), not both with different values')
    }
    assertNumber('errorBackoffMs', config.errorBackoffMs, 0)
    assertNumber('maxBackoffMs', config.maxBackoffMs, 0)
    assertNumber('pollIdleMs', config.pollIdleMs, 0)
    assertNumber('requestTimeoutMs', config.requestTimeoutMs, 1)
    assertNumber('uploadTimeoutMs', config.uploadTimeoutMs, 1)
    const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.config = {
      token: config.token,
      baseUrl,
      requestTimeoutMs,
      uploadTimeoutMs: config.uploadTimeoutMs ?? Math.max(DEFAULT_UPLOAD_TIMEOUT_MS, requestTimeoutMs),
      polling: config.polling ?? true,
      // getUpdates takes whole seconds.
      pollTimeout: config.pollTimeoutMs !== undefined ? Math.ceil(config.pollTimeoutMs / 1000) : config.pollTimeout ?? 30,
      errorBackoffMs: config.errorBackoffMs ?? 1000,
      maxBackoffMs: config.maxBackoffMs ?? 60_000,
      pollIdleMs: config.pollIdleMs ?? 250,
      mediaDownload: config.mediaDownload,
    }
    if (config.selfId) this._selfId = config.selfId
    if (typeof config.username === 'string' && config.username.trim()) this.username = config.username.trim().replace(/^@/, '')
    // Webhook mode: every replica can take updates the host forwards; only polling is exclusive.
    this.capabilities.exclusiveSession = this.config.polling
    this.webhookSecret = config.webhookSecret
    const edits = config.editedMessages ?? 'deliver'
    if (edits !== 'deliver' && edits !== 'ignore') {
      throw new Error(`TelegramProvider: editedMessages must be 'deliver' or 'ignore' (got ${JSON.stringify(edits)})`)
    }
    this.deliverEdits = edits === 'deliver'
    if (config.anonymousPolls !== undefined && typeof config.anonymousPolls !== 'boolean') {
      throw new TypeError(`TelegramProvider: anonymousPolls must be a boolean (got ${JSON.stringify(config.anonymousPolls)})`)
    }
    this.anonymousPolls = config.anonymousPolls ?? false
    this.logger = config.logger ?? pino({ level: config.debug ? 'debug' : 'error' })
    if (config.polling === false && !config.webhookSecret && !config.allowUnsignedWebhooks) {
      throw new Error(
        'TelegramProvider webhook mode requires `webhookSecret`. ' +
          'For isolated local development only, set `allowUnsignedWebhooks: true` explicitly.',
      )
    }
    if (config.polling === false && !config.webhookSecret) {
      this.logger.warn(
        'TelegramProvider unsigned webhook mode explicitly enabled; never expose this endpoint publicly.',
      )
    }
  }

  /** Timing-safe compare of the incoming secret-token header against the configured secret. */
  private secretMatches(headers?: TelegramWebhookHeaders): boolean {
    if (!this.webhookSecret) return true
    const presented = headerOf(headers, 'x-telegram-bot-api-secret-token')
    if (!presented) return false
    const a = Buffer.from(presented)
    const b = Buffer.from(this.webhookSecret)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  get connection(): unknown { return null }
  get selfId(): UserId | null { return this._selfId }

  /* Events ---------------------------------------------------------------- */

  onEvent(listener: (e: InboundEvent) => void | Promise<void>): () => void {
    return this.feed.onEvent(listener)
  }
  /** The last connection state this provider emitted was `'ready'` (presence hints are skipped otherwise). */
  private presenceReady = false

  /** Emit one event; the promise (if any) settles when the bot accepted it, see `InboundFeed`. */
  private fan(e: InboundEvent): Promise<void> | undefined {
    if (e.kind === 'connection') this.presenceReady = e.update.state === 'ready'
    return this.feed.emit(e)
  }

  /** Emit an event nobody has to accept (connection changes, statuses, votes). */
  private announce(e: InboundEvent): void {
    this.fan(e)?.catch(() => {})
  }
  private emitConnection(state: ConnectionState, reason?: DisconnectReason, detail?: string, terminal = false): void {
    this.announce({ kind: 'connection', update: { state, reason, ...(terminal ? { terminal } : {}), detail: detail ? { message: detail } : undefined } })
  }

  /* Lifecycle -------------------------------------------------------------- */

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.stopped = false
    this.lifecycle = new AbortController()
    // A restart (stop() → start()) must announce `ready` again on the first batch.
    this.readyEmitted = false
    this.pollErrors = 0
    this.emitConnection('connecting')
    const lifecycle = this.lifecycle
    if (this._selfId == null) {
      try {
        const me = await this.callApi<TelegramUser>('getMe', {}, { signal: lifecycle.signal })
        this._selfId = String(me.id)
        if (!this.username && typeof me.username === 'string') this.username = me.username
        this.logger.debug(`getMe ok: @${me.username ?? me.id}`)
      } catch (err) {
        // stop() during getMe: the start was cancelled, not failed (stop() already said 'closed').
        if (lifecycle.signal.aborted) return
        this.running = false
        const detail = err instanceof Error ? err.message : String(err)
        this.emitConnection('closed', /unauthorized/i.test(detail) ? 'sessionInvalid' : 'transient', detail)
        throw err
      }
    }
    // stop() ran while getMe was in flight: do not come up after 'closed'.
    if (lifecycle.signal.aborted) return
    if (this.config.polling) {
      // Fire-and-forget: start() resolves once the poll loop is underway;
      // the first successful getUpdates batch emits `ready`.
      this.pollPromise = this.pollLoop()
    } else {
      this.emitConnection('ready')
      this.logger.debug('TelegramProvider ready (webhook mode) — POST Updates to ingest()')
    }
  }

  async stop(): Promise<void> {
    this.presenceReady = false
    this.stopped = true
    this.running = false
    this.lifecycle?.abort()
    this.pollAbort?.abort()
    if (this.pollPromise) {
      await this.pollPromise.catch(() => undefined)
      this.pollPromise = undefined
    }
    this.emitConnection('closed')
  }

  /**
   * Long-poll loop: getUpdates?offset=N&timeout=T, advancing offset past every
   * update_id. Errors back off (429 honors retry_after; 409 conflict means
   * another instance polls the same token → sessionTakenOver, stop; 401 means
   * the token was revoked → sessionInvalid, stop).
   */
  private async pollLoop(): Promise<void> {
    const allowedUpdates = this.deliverEdits
      ? ['message', 'edited_message', 'callback_query', 'poll_answer', 'stopped_message_generation']
      : ['message', 'callback_query', 'poll_answer', 'stopped_message_generation']
    const stopSignal = this.lifecycle?.signal
    while (!this.stopped) {
      this.pollAbort = new AbortController()
      // The first round does not long-poll (timeout 0): it proves the token and
      // the polling slot (no 409) right away, so `ready` is not held back for a
      // whole idle `pollTimeout`.
      const timeout = this.readyEmitted ? this.config.pollTimeout : 0
      try {
        const updates = await this.callApi<TelegramUpdate[]>('getUpdates', {
          ...(this.offset != null ? { offset: this.offset } : {}),
          timeout,
          allowed_updates: allowedUpdates,
        }, {
          signal: this.pollAbort.signal,
          // A half-open connection would otherwise hang the loop forever.
          timeoutMs: timeout * 1000 + Math.min(this.config.requestTimeoutMs, POLL_GRACE_MAX_MS),
        })
        this.pollErrors = 0 // a successful round resets the backoff ramp
        const batch = Array.isArray(updates) ? updates : []
        const accepted: Array<{ next: number; pending: Promise<void> | undefined }> = []
        for (const u of batch) {
          // A null / non-object entry (buggy or hostile server, proxy) is skipped:
          // throwing here would fail the whole round and re-poll the same batch forever.
          if (!u || typeof u !== 'object') continue
          const pending = this.handleDraftStopped(u) ? undefined : this.dispatchUpdate(u)
          if (typeof u.update_id === 'number' && Number.isSafeInteger(u.update_id)) accepted.push({ next: u.update_id + 1, pending })
        }
        if (!this.readyEmitted) {
          this.readyEmitted = true
          this.emitConnection('ready')
        }
        // The next offset confirms everything before it: stop at the first update the bot refused.
        if (!(await this.confirm(accepted, stopSignal))) {
          if (this.stopped) break
          const delay = Math.min(this.config.errorBackoffMs * 2 ** this.refusals, this.config.maxBackoffMs)
          this.refusals++
          this.logger.warn(`the bot did not accept an update; asking Telegram for it again in ${delay}ms`)
          await sleep(delay, stopSignal)
          continue
        }
        this.refusals = 0
        // Empty batch: the server already waited `timeout` seconds; a small
        // client-side pause also guards against hot loops on mocked/odd servers.
        if (!batch.length) await sleep(this.config.pollIdleMs, stopSignal)
      } catch (err) {
        if (this.stopped) break
        if (err instanceof RateLimitedError) {
          this.logger.warn(`getUpdates rate limited; retrying in ${err.retryAfterMs}ms`)
          await sleep(err.retryAfterMs, stopSignal)
          continue
        }
        const detail = err instanceof Error ? err.message : String(err)
        if (/conflict|terminated by other getUpdates|\(409\)/i.test(detail)) {
          if (/webhook is active/i.test(detail)) {
            this.logger.error('getUpdates conflicts with an active webhook: call deleteWebhook, or use `polling: false` and ingest()')
          }
          this.running = false
          this.emitConnection('closed', 'sessionTakenOver', detail, true)
          break
        }
        // A revoked / wrong token never recovers by retrying: stop and surface it.
        if (/unauthorized/i.test(detail)) {
          this.running = false
          this.emitConnection('closed', 'sessionInvalid', detail, true)
          break
        }
        // Exponential backoff with a ceiling so a sustained network outage
        // doesn't hammer getUpdates every second forever.
        const delay = Math.min(this.config.errorBackoffMs * 2 ** this.pollErrors, this.config.maxBackoffMs)
        this.pollErrors++
        this.logger.warn(`getUpdates failed (${detail}); retrying in ${delay}ms (attempt ${this.pollErrors})`)
        await sleep(delay, stopSignal)
      }
    }
  }

  /** Rounds in a row with an update the bot refused (backoff ramp). */
  private refusals = 0

  /**
   * Advance the offset past the updates the bot accepted, in order. `false` when one was
   * refused (or stop() cut the wait): it and the ones after it stay unconfirmed, so Telegram
   * delivers them again and the bot recognises those it already has.
   */
  private async confirm(updates: ReadonlyArray<{ next: number; pending: Promise<void> | undefined }>, stop: AbortSignal | undefined): Promise<boolean> {
    for (const { next, pending } of updates) {
      if (pending && !(await acceptedBefore(stop, pending))) return false
      this.offset = next
    }
    return true
  }

  /* Webhook --------------------------------------------------------------- */

  /**
   * Feed one raw Update (object or JSON string) from the host's webhook route.
   * Returns the HTTP status the host should answer with, or a promise of it (always `await`
   * it): 200 once the bot accepted it, 401 when the secret-token header is missing/wrong, 400
   * unparseable, 503 when it was not accepted (the bot is stopped, or its store is down) —
   * Telegram retries non-200s.
   */
  ingest(rawEvent: unknown, headers?: TelegramWebhookHeaders): number | Promise<number> {
    // Stopped: nothing may reach the bot. 503 makes Telegram redeliver after a restart.
    if (this.stopped) return 503
    if (!this.secretMatches(headers)) {
      this.logger.warn('ingest: rejected Update with missing/invalid X-Telegram-Bot-Api-Secret-Token')
      return 401
    }
    let update: TelegramUpdate
    try {
      // Raw bytes (a Buffer / Uint8Array, e.g. from @botmesh/server) are UTF-8 JSON too.
      const text = typeof rawEvent === 'string'
        ? rawEvent
        : rawEvent instanceof Uint8Array ? Buffer.from(rawEvent.buffer, rawEvent.byteOffset, rawEvent.byteLength).toString('utf8') : undefined
      update = text !== undefined ? JSON.parse(text) : (rawEvent as TelegramUpdate)
    } catch {
      this.logger.warn('ingest: body is not valid JSON')
      return 400
    }
    if (!update || typeof update !== 'object' || typeof update.update_id !== 'number') return 400
    if (this.handleDraftStopped(update)) return 200
    // A payload the normalizer cannot handle would fail the same way on every
    // retry: it is logged and acknowledged (200) instead of thrown at the host.
    return ingestStatus([this.dispatchUpdate(update)])
  }

  /** Normalize one Update and emit it; `edited_message` is dropped under `editedMessages: 'ignore'`. */
  private dispatchUpdate(update: TelegramUpdate): Promise<void> | undefined {
    if (!update || typeof update !== 'object') return undefined
    if (!this.deliverEdits && update.edited_message && !update.message) return undefined
    if (update.poll_answer !== undefined) { this.dispatchPollAnswer(update); return undefined }
    let ev: InboundEvent | undefined
    try {
      ev = parseUpdate(update, this._selfId ?? undefined, this.username)
    } catch (err) {
      // Never log the payload (it carries message text / personal data).
      this.logger.error({ err, updateId: update.update_id }, 'TelegramProvider: could not normalize an Update; it was skipped')
      return undefined
    }
    return ev ? this.fan(ev) : undefined
  }

  /** Tally a `poll_answer` against the poll this process sent and emit it as a poll vote. */
  private dispatchPollAnswer(update: TelegramUpdate): void {
    const answer = parsePollAnswer(update)
    if (!answer) return
    const vote = this.polls.record(answer.pollId, answer.voterId, answer.optionIds)
    if (!vote) {
      // Typically a poll sent before a restart, or evicted from the bounded cache.
      this.logger.debug({ pollId: answer.pollId }, 'poll answer for a poll this process has not sent; dropped')
      return
    }
    this.announce({ kind: 'poll-vote', vote })
  }

  /* Outbound -------------------------------------------------------------- */

  private async resolveMedia(source: MediaSource, kind: OutboundContent['kind'], filename?: string): Promise<ResolvedTelegramMedia> {
    const readLocal = async (path: string): Promise<Buffer> => {
      try {
        return await readFile(path)
      } catch (err) {
        const code = (err as { code?: string }).code
        const shown = path.length > 80 ? `${path.slice(0, 80)}…` : path
        throw Object.assign(
          new UnsupportedContentError(
            kind,
            `Telegram ${kind}: ${JSON.stringify(shown)} is neither an http(s) URL nor a readable file (${code ?? 'read failed'}). ` +
              "To reuse a Telegram file_id pass { native: '<file_id>' }; for bytes pass a Buffer or { buffer }.",
          ),
          { cause: err },
        )
      }
    }
    if (typeof source === 'string') {
      if (/^https?:\/\//i.test(source)) return { value: source }
      return { buffer: await readLocal(source), filename: filename ?? basename(source) }
    }
    if (Buffer.isBuffer(source)) return { buffer: source, filename }
    if (source == null || typeof source !== 'object') throw new UnsupportedContentError(kind, `Telegram ${kind}: unsupported MediaSource`)
    if ('url' in source) return { value: source.url }
    if ('buffer' in source) return { buffer: source.buffer, filename }
    if ('path' in source) return { buffer: await readLocal(source.path), filename: filename ?? basename(source.path) }
    if ('stream' in source) {
      const chunks: Buffer[] = []
      for await (const c of source.stream as AsyncIterable<Buffer | string>) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      return { buffer: Buffer.concat(chunks), filename }
    }
    if ('native' in source) {
      // Telegram reuse-by-file_id: { native: 'AgACAgEAAx...' }
      if (typeof source.native === 'string') return { value: source.native }
      throw new UnsupportedContentError(kind, 'Telegram native MediaSource must be a file_id string')
    }
    throw new UnsupportedContentError(kind, 'Unsupported MediaSource for Telegram')
  }

  async send(chatId: ChatId, content: OutboundContent, options?: SendOptions): Promise<SendResult<unknown>> {
    const needsMedia = MEDIA_KINDS.includes(content.kind)
    const media = needsMedia
      ? await this.resolveMedia((content as { media: MediaSource }).media, content.kind, content.kind === 'document' ? (content as { filename?: string }).filename : undefined)
      : undefined
    const out = toOutbound(content, media)
    const params: Record<string, unknown> = { chat_id: chatId, ...out.params }
    // Reactions, the only other content, take no topic.
    if (out.method.startsWith('send')) Object.assign(params, threadParams(options?.threadId))
    if (options?.quoted && REPLYABLE.has(out.method)) {
      // Inline-mode messages and synthetic refs cannot be replied to: send unquoted.
      const reply = replyParametersOf(options.quoted)
      if (reply) params.reply_parameters = reply
    }
    // Non-anonymous by default so votes arrive as poll_answer updates (anonymousPolls: true opts out).
    // Channels refuse public-voter polls: such a chat is remembered and gets anonymous ones.
    const explicitAnonymity = options?.platformData !== undefined && Object.hasOwn(options.platformData, 'is_anonymous')
    const publicVotersByDefault = content.kind === 'poll' && !this.anonymousPolls && !explicitAnonymity && !this.anonymousPollChats.has(chatId)
    if (publicVotersByDefault) params.is_anonymous = false
    if (options?.platformData) Object.assign(params, options.platformData)
    let result: unknown
    try {
      result = await this.callApi(out.method, params, { media, mediaField: out.mediaField })
    } catch (err) {
      if (!(publicVotersByDefault && err instanceof ProviderError && PUBLIC_VOTERS_FORBIDDEN.test(err.message))) throw err
      this.rememberAnonymousPollChat(chatId)
      this.logger.debug({ chatId }, 'Telegram: chat refuses non-anonymous polls (channel); sent as anonymous, its votes will not reach the bot')
      delete params.is_anonymous
      result = await this.callApi(out.method, params, { media, mediaField: out.mediaField })
    }
    if (content.kind === 'poll') this.polls.remember(result, chatId)
    // setMessageReaction answers `true`: the meaningful ref is the reacted-to message.
    if (content.kind === 'reaction' && (typeof result !== 'object' || result === null)) {
      return { ref: content.target, raw: result }
    }
    return { ref: this.refFromResult(result, chatId), raw: result }
  }

  private rememberAnonymousPollChat(chatId: ChatId): void {
    if (this.anonymousPollChats.size >= MAX_ANONYMOUS_POLL_CHATS) {
      const oldest = this.anonymousPollChats.values().next().value
      if (oldest !== undefined) this.anonymousPollChats.delete(oldest)
    }
    this.anonymousPollChats.add(chatId)
  }

  private refFromResult(result: unknown, chatId: ChatId): MessageRef {
    const msg = result as { message_id?: number; chat?: { id?: number } } | undefined
    if (msg && typeof msg.message_id === 'number') {
      const cid = msg.chat?.id != null ? String(msg.chat.id) : chatId
      return { id: String(msg.message_id), chatId: cid, native: { chat_id: msg.chat?.id ?? chatId, message_id: msg.message_id } }
    }
    return { id: '', chatId, native: result }
  }

  /** Remove the bot token from a string (request URLs embed it). */
  private redact(text: string): string {
    return text.split(this.config.token).join('<token>')
  }

  /**
   * A transport failure (DNS, TLS, reset, bad URL) as a ProviderError. Node's
   * fetch errors can quote the request URL, which embeds the token: message and
   * cause are rebuilt with the token redacted.
   */
  private networkError(method: string, err: unknown): ProviderError {
    const e = err as { message?: unknown; name?: unknown; code?: unknown; cause?: { message?: unknown; code?: unknown } }
    const detail = this.redact(String(e?.message ?? err))
    const inner = e?.cause && typeof e.cause === 'object'
      ? `: ${this.redact(String(e.cause.message ?? ''))}${typeof e.cause.code === 'string' ? ` (${e.cause.code})` : ''}`
      : ''
    const cause = Object.assign(new Error(`${detail}${inner}`), {
      name: typeof e?.name === 'string' ? e.name : 'Error',
      ...(typeof e?.code === 'string' ? { code: e.code } : typeof e?.cause?.code === 'string' ? { code: e.cause.code } : {}),
    })
    const wrapped = new ProviderError(`Telegram API request failed (${method}): ${detail}${inner}`)
    ;(wrapped as { cause?: unknown }).cause = cause
    return wrapped
  }

  /** POST {baseUrl}/bot{token}/{method} — JSON, or multipart when a buffer upload is required. */
  private async callApi<T>(method: string, params: Record<string, unknown> = {}, opts?: { media?: ResolvedTelegramMedia; mediaField?: string; signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
    const url = `${this.config.baseUrl}/bot${this.config.token}/${method}`
    let init: RequestInit
    if (opts?.mediaField && opts.media?.buffer) {
      const form = new FormData()
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined) continue
        if (k === opts.mediaField) {
          form.append(k, new Blob([new Uint8Array(opts.media.buffer)], { type: 'application/octet-stream' }), opts.media.filename ?? 'file')
        } else if (typeof v === 'object') {
          form.append(k, JSON.stringify(v))
        } else {
          form.append(k, String(v))
        }
      }
      init = { method: 'POST', body: form }
    } else {
      init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) }
    }
    // Every request is bounded: a hung connection must not stall a send (or the
    // poll loop) forever. The caller's signal (stop()) still aborts it first.
    const upload = init.body instanceof FormData
    const timeoutMs = opts?.timeoutMs ?? (upload ? this.config.uploadTimeoutMs : this.config.requestTimeoutMs)
    const timer = new AbortController()
    const timeout = setTimeout(() => timer.abort(), timeoutMs)
    init.signal = opts?.signal ? AbortSignal.any([opts.signal, timer.signal]) : timer.signal
    let res: Response
    let body: TelegramResponse<T>
    try {
      res = await fetch(url, init)
      body = (await res.json().catch((err: unknown) => {
        if (timer.signal.aborted || opts?.signal?.aborted) throw err
        return {}
      })) as TelegramResponse<T>
    } catch (err) {
      if (opts?.signal?.aborted) throw err // stop(): the caller handles its own abort
      if (timer.signal.aborted) {
        throw new ProviderError(`Telegram API request timed out after ${timeoutMs}ms (${method}); raise ${upload ? 'uploadTimeoutMs' : 'requestTimeoutMs'}`)
      }
      throw this.networkError(method, err)
    } finally {
      clearTimeout(timeout)
    }
    if (!body || typeof body !== 'object') body = { ok: false }
    if (!body.ok) {
      const chatId = typeof params.chat_id === 'string' ? params.chat_id : String(params.chat_id ?? '')
      throw toTelegramError(chatId, body.error_code ?? res.status, body.description, body.parameters?.retry_after)
    }
    return body.result as T
  }

  /* Capability-gated actions ---------------------------------------------- */

  /**
   * Durable inbox: the `file_id` (bot-scoped; it stays valid for this bot token). No credentials
   * are stored: the token is added again at download time.
   */
  serializeMediaRef(ref: MediaRef): SerializedMediaRef | undefined {
    return typeof ref.token === 'string' && TELEGRAM_FILE_ID.test(ref.token) ? { v: 1, data: ref.token } : undefined
  }

  /** Rebuild a journaled `file_id`. @throws {ProviderError} on an invalid or unknown-version value. */
  rehydrateMediaRef(stored: SerializedMediaRef, ref: Omit<MediaRef, 'token'>): MediaRef {
    if (stored?.v !== 1 || typeof stored.data !== 'string' || !TELEGRAM_FILE_ID.test(stored.data)) {
      throw new ProviderError('Invalid Telegram media reference')
    }
    return { ...ref, token: stored.data }
  }

  /** getFile → file_path → GET {baseUrl}/file/bot{token}/{file_path} → bytes. */
  async downloadMedia(ref: MediaRef): Promise<Buffer> {
    const fileId = typeof ref.token === 'string' ? ref.token : undefined
    if (!fileId) throw new ProviderError('downloadMedia requires a Telegram file_id (MediaRef.token)')
    const info = await this.callApi<{ file_path?: string }>('getFile', { file_id: fileId })
    if (!info.file_path) throw new ProviderError(`getFile returned no file_path for ${fileId}`)
    if (/^(\/|[a-z]:[\\/])/i.test(info.file_path)) {
      // A self-hosted Bot API server started with --local answers with a path on
      // ITS disk, which is not served over HTTP.
      throw new ProviderError(
        'getFile returned a local file path: the self-hosted Bot API server runs with --local, which does not serve ' +
          'files over HTTP. Run it without --local, or read the file from the server disk yourself.',
      )
    }
    const url = `${this.config.baseUrl}/file/bot${this.config.token}/${info.file_path}`
    let res: Response
    let body: Buffer
    try {
      ;({ response: res, body } = await secureFetch(url, this.config.mediaDownload))
    } catch (err) {
      throw downloadError(err)
    }
    if (!res.ok) throw new ProviderError(`Media download failed: HTTP ${res.status}`)
    return body
  }

  /** answerCallbackQuery — stops the client spinner / shows optional text. */
  async acknowledgeInteraction(interactionId: string, opts?: { text?: string; defer?: boolean }): Promise<void> {
    await this.callApi('answerCallbackQuery', {
      callback_query_id: interactionId,
      ...(opts?.text ? { text: opts.text } : {}),
    })
  }

  // No markRead(): bots get no read receipts on Telegram (capabilities.readReceipts false).

  /** sendChatAction: typing / record_voice. 'paused' has no Bot API primitive. */
  async typing(chatId: ChatId, state: 'typing' | 'recording' | 'paused' = 'typing', options?: { threadId?: string }): Promise<void> {
    // Best-effort: nothing is sent while disconnected (IProvider "PRESENCE WHILE DISCONNECTED").
    if (!this.presenceReady) return
    if (state === 'paused') return
    await this.callApi('sendChatAction', { chat_id: chatId, action: state === 'recording' ? 'record_voice' : 'typing', ...forumThread(options?.threadId) })
  }

  /** deleteMessage — regular messages only (inline-mode and ephemeral messages are not deletable by id). */
  async deleteMessage(ref: MessageRef): Promise<void> {
    const t = targetOf(ref)
    if (t.kind !== 'message') {
      throw new ProviderError(`TelegramProvider.deleteMessage cannot delete ${t.kind === 'none' ? 'a ref without message_id' : `an ${t.kind} message`}`)
    }
    await this.callApi('deleteMessage', { chat_id: t.chat_id, message_id: t.message_id })
  }

  /**
   * editMessageText — text only; other kinds must throw per the edit capability.
   * Inline-mode messages (refs from an inline callback_query) are edited by
   * `inline_message_id`; the Bot API then answers `true` instead of a Message.
   */
  async editMessage(ref: MessageRef, content: OutboundContent): Promise<SendResult<unknown>> {
    if (content.kind !== 'text') throw new UnsupportedContentError(content.kind, 'TelegramProvider.editMessage supports text only (editMessageText)')
    const t = targetOf(ref)
    let target: Record<string, unknown>
    if (t.kind === 'inline') target = { inline_message_id: t.inline_message_id }
    else if (t.kind === 'message') target = { chat_id: t.chat_id, message_id: t.message_id }
    else throw new UnsupportedContentError(content.kind, `TelegramProvider.editMessage cannot edit ${t.kind === 'none' ? 'a ref without message_id' : 'an ephemeral message'}`)
    try {
      const result = await this.callApi('editMessageText', { ...target, text: content.text })
      return { ref, raw: result }
    } catch (err) {
      // Re-sending identical text is a no-op, not a failure (common while streaming).
      if (err instanceof ProviderError && /message is not modified/i.test(err.message)) return { ref }
      throw err
    }
  }

  /* Streaming --------------------------------------------------------------- */

  /**
   * sendMessageDraft (Bot API 9.5+; empty text 10.0+; can_stop/keep_on_stop 10.3+):
   * show/update an ephemeral preview of a message being generated. Private chats
   * only — elsewhere Telegram rejects and `ctx.stream()` falls back to edits. The
   * final text must still be sent with `send()`. With `canStop` + `onStop`, a
   * `stopped_message_generation` update for this draft calls `onStop` once.
   */
  async sendDraft(chatId: ChatId, draftId: number, text: string, opts?: DraftOptions): Promise<void> {
    this.pruneDraftStops()
    if (opts?.onStop) {
      const key = `${chatId}:${draftId}`
      this.draftStops.delete(key)
      this.draftStops.set(key, { onStop: opts.onStop, at: Date.now() })
      // Bounded even within the TTL: a burst of drafts drops the oldest callbacks.
      while (this.draftStops.size > MAX_DRAFT_STOPS) {
        const oldest = this.draftStops.keys().next()
        if (oldest.done) break
        this.draftStops.delete(oldest.value)
      }
    }
    await this.callApi('sendMessageDraft', {
      chat_id: chatId,
      draft_id: draftId,
      text,
      ...forumThread(opts?.threadId),
      ...(opts?.canStop ? { can_stop: true } : {}),
      ...(opts?.keepOnStop ? { keep_on_stop: true } : {}),
      ...(opts?.platformData ?? {}),
    })
  }

  /** Route a `stopped_message_generation` update to its draft's stop callback. */
  private handleDraftStopped(update: TelegramUpdate): boolean {
    if (!update || typeof update !== 'object') return false
    const stopped = update.stopped_message_generation as { chat?: { id?: number | string }; draft_id?: number } | undefined
    if (!stopped || typeof stopped !== 'object') return false
    const key = `${stopped.chat?.id ?? ''}:${stopped.draft_id ?? ''}`
    const entry = this.draftStops.get(key)
    if (entry) {
      this.draftStops.delete(key)
      try { entry.onStop() } catch (err) { this.logger.error({ err }, 'draft onStop callback failed') }
    }
    return true
  }

  private pruneDraftStops(): void {
    const cutoff = Date.now() - DRAFT_STOP_TTL_MS
    for (const [k, v] of this.draftStops) if (v.at < cutoff) this.draftStops.delete(k)
  }
}

/**
 * Map a `secureFetch` failure of a file download to a typed provider error (the
 * original as `cause`). Messages never include the URL, which carries the bot
 * token; a policy refusal names the `mediaDownload` option that lifts it.
 */
function downloadError(err: unknown): ProviderError {
  const detail = err instanceof Error ? err.message : String(err)
  let wrapped: ProviderError
  if (err instanceof SecureHttpError && err.code === 'RESPONSE_TOO_LARGE') {
    wrapped = new PayloadTooLargeError(`Media download too large: ${detail} (raise mediaDownload.maxBytes)`)
  } else if (err instanceof SecureHttpError && (err.code === 'UNSAFE_URL' || err.code === 'UNSAFE_HOST')) {
    wrapped = new ProviderError(
      `Media download refused: ${detail}. For a self-hosted Bot API server on plain HTTP or a private network, ` +
        'set mediaDownload.allowHttp / mediaDownload.allowPrivateHosts.',
    )
  } else {
    wrapped = new ProviderError(`Media download failed: ${detail}`)
  }
  ;(wrapped as { cause?: unknown }).cause = err
  return wrapped
}

/** The Bot API parameter that sends to a `threadId` of this provider (see `threadOf` in parseInbound.ts). */
function threadParams(threadId: string | undefined): Record<string, number> {
  if (threadId === undefined) return {}
  const m = /^(dm:)?(\d+)$/.exec(threadId)
  if (!m) throw new ProviderError(`Telegram: ${JSON.stringify(threadId)} is not a topic id: pass the threadId of a message, or a message_thread_id as a string`)
  return { [m[1] ? 'direct_messages_topic_id' : 'message_thread_id']: Number(m[2]) }
}

/** Same for sendChatAction and sendMessageDraft, which know no direct messages topics. */
function forumThread(threadId: string | undefined): Record<string, number> {
  return threadId?.startsWith('dm:') ? {} : threadParams(threadId)
}

/** Did the bot accept the update? `false` when it refused it, or when `stop` aborts first. */
function acceptedBefore(stop: AbortSignal | undefined, pending: Promise<void>): Promise<boolean> {
  return new Promise((resolve) => {
    const onStop = (): void => resolve(false)
    if (stop?.aborted) return onStop()
    stop?.addEventListener('abort', onStop, { once: true })
    const settle = (ok: boolean) => (): void => { stop?.removeEventListener('abort', onStop); resolve(ok) }
    pending.then(settle(true), settle(false))
  })
}
