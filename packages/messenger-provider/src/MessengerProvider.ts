/**
 * MessengerProvider — Facebook Messenger (Meta Graph Send API) transport for
 * @botmesh/core. Webhook-based (pushIngress): there is no socket. The host
 * receives the webhook, verifies it with `verifyChallenge` (GET) and forwards
 * the POST body to `ingest()`. Outbound goes to `POST /{page-id}/messages`.
 *
 * @example
 * ```ts
 * const provider = new MessengerProvider({
 *   accessToken: process.env.MESSENGER_TOKEN!,
 *   verifyToken: 'my-verify-secret',
 *   appSecret: process.env.META_APP_SECRET,   // verifies X-Hub-Signature-256
 * })
 * const bot = new Bot({ provider })
 * // Host wires the webhook:
 * //   app.get('/webhook',  (q) => res.send(provider.verifyChallenge(q)))
 * //   app.post('/webhook', (body, headers) => provider.ingest(body, headers))
 * ```
 */

import pino from 'pino'
import type { LoggerLike } from '@botmesh/core'
import type {
  ChatId,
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
import { ProviderError, UnsupportedContentError } from '@botmesh/core'
import { InboundFeed, ingestStatus } from '@botmesh/core/spi'
import {
  toGraphError,
  graphRequest,
  verifyChallenge,
  checkGraphSignature,
  tryParseGraphBody,
  META_MEDIA_HOSTS,
  serializeUrlMediaRef,
  rehydrateUrlMediaRef,
  type GraphError,
  type ChallengeQuery,
  DEFAULT_GRAPH_API_VERSION,
} from '@botmesh/graph-core'
import { isAllowedHostUrl, secureFetch } from '@botmesh/http'
import type { MessengerProviderConfig, MessengerSendResponse } from './types.js'
import { captionMessages, toOutboundMessages } from './toOutbound.js'
import { parseInbound, type PageWebhookBody } from './parseInbound.js'

/**
 * Translate a Graph error into a typed provider error. Thin wrapper over the
 * shared {@link toGraphError} of `@botmesh/graph-core`, the single source of the
 * Messenger Platform window/recipient codes. `chatId` (the PSID the call
 * targeted) is carried on window/unreachable errors.
 */
export function toMessengerError(err: GraphError, retryAfterMs?: number, chatId: ChatId = ''): ProviderError {
  return toGraphError(err, { retryAfterMs, chatId })
}

const MESSAGING_TYPES = ['RESPONSE', 'UPDATE', 'MESSAGE_TAG'] as const
const NOTIFICATION_TYPES = ['REGULAR', 'SILENT_PUSH', 'NO_PUSH'] as const

export class MessengerProvider implements IProvider<unknown> {
  readonly id = 'messenger'
  readonly capabilities: ProviderCapabilities = {
    contentKinds: ['text', 'image', 'video', 'audio', 'voice', 'document', 'buttons', 'list', 'card', 'native'],
    maxTextLength: 2000, // Send API `text` limit
    // reactions: false — Messenger has no Send API for reactions (inbound only).
    buttons: true, lists: true, polls: false, reactions: false, edit: false,
    typing: true, presence: false, readReceipts: true, groups: false, templates: false,
    interactionsRequireAck: false, pushIngress: true,
    streaming: 'none', // no live preview: ctx.stream() sends sentence chunks with typing
    forms: 'degraded', // flow().form() asks field by field
    textFormat: 'plain', // no text markup: Markdown would show literally
  }

  private readonly config: Required<Pick<MessengerProviderConfig, 'apiVersion' | 'graphUrl' | 'pageId'>> & MessengerProviderConfig
  private readonly logger: LoggerLike
  private readonly feed = new InboundFeed({ error: (obj, msg) => this.logger.error(obj, msg) })

  constructor(config: MessengerProviderConfig) {
    if (typeof config.accessToken !== 'string' || config.accessToken.trim() === '') {
      throw new Error('MessengerProvider requires `accessToken` (a Page access token with pages_messaging); got an empty value — is the env var set?')
    }
    if (typeof config.verifyToken !== 'string' || config.verifyToken === '') {
      throw new Error('MessengerProvider requires `verifyToken` (the webhook verify token you set in Meta); without it the GET handshake always fails.')
    }
    if (config.requestTimeoutMs !== undefined && !(typeof config.requestTimeoutMs === 'number' && Number.isFinite(config.requestTimeoutMs) && config.requestTimeoutMs > 0)) {
      throw new TypeError('MessengerProvider: `requestTimeoutMs` must be a positive number of milliseconds')
    }
    this.config = { apiVersion: DEFAULT_GRAPH_API_VERSION, graphUrl: 'https://graph.facebook.com', pageId: 'me', ...config }
    this.logger = config.logger ?? pino({ level: config.debug ? 'debug' : 'error' })
    if (config.mediaRefHosts !== undefined &&
      (!Array.isArray(config.mediaRefHosts) || config.mediaRefHosts.some((h) => typeof h !== 'string' || h.trim() === ''))) {
      throw new TypeError('MessengerProvider: mediaRefHosts must be an array of host names')
    }
    if (!this.config.appSecret && !this.config.allowUnsignedWebhooks) {
      throw new Error(
        'MessengerProvider requires `appSecret` to authenticate webhook POSTs. ' +
          'For isolated local development only, set `allowUnsignedWebhooks: true` explicitly.',
      )
    }
    if (!this.config.appSecret) {
      this.logger.warn(
        'MessengerProvider unsigned webhook mode explicitly enabled; never expose this endpoint publicly.',
      )
    }
  }

  get connection(): unknown { return null }
  get selfId(): UserId | null { return this.config.selfId ?? null }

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

  /** Set by `stop()`, cleared by `start()`: a stopped provider refuses webhooks with 503 so Meta redelivers them. */
  private stopped = false

  /** No socket to open — the transport is webhook-driven. */
  async start(): Promise<void> {
    this.stopped = false
    this.announce({ kind: 'connection', update: { state: 'ready' } })
    this.logger.debug('MessengerProvider ready — wire your webhook to ingest()')
  }
  async stop(): Promise<void> {
    this.stopped = true
    this.presenceReady = false
    this.announce({ kind: 'connection', update: { state: 'closed' } })
  }

  /* Webhook --------------------------------------------------------------- */

  /** Validate the webhook GET handshake; returns the challenge to echo (or null → 403). */
  verifyChallenge(query: ChallengeQuery): string | null {
    return verifyChallenge(query, this.config.verifyToken)
  }

  /**
   * Feed an inbound webhook POST. When `appSecret` is configured, the body is
   * verified against `X-Hub-Signature-256` first (forged bodies → 403).
   * Normalized events are emitted via onEvent. Pass the RAW body so the
   * signature computes over exactly what Meta signed. A body that is not a
   * JSON object answers 400 instead of throwing; a stopped provider, or a bot that could not
   * accept the events (its store is down), answers 503. May return a promise: always `await` it.
   */
  ingest(body: unknown, headers?: Record<string, string | string[] | undefined>): number | Promise<number> {
    // Stopped: nothing may reach the bot. 503 makes Meta redeliver after a restart.
    if (this.stopped) return 503
    const sig = checkGraphSignature({ body, headers, appSecret: this.config.appSecret, logger: this.logger })
    if (!sig.ok) return sig.status
    const parsed = tryParseGraphBody<PageWebhookBody>(body)
    if (!parsed.ok) {
      this.logger.warn('webhook rejected: body is not a JSON object')
      return parsed.status
    }
    return ingestStatus(parseInbound(parsed.body, this.config.selfId).map((event) => this.fan(event)))
  }

  /* Outbound -------------------------------------------------------------- */

  private url(path: string): string {
    return `${this.config.graphUrl.replace(/\/$/, '')}/${encodeURIComponent(this.config.apiVersion)}/${encodeURIComponent(this.config.pageId)}/${path}`
  }

  /** POST to /{page-id}/messages — the single Send API endpoint for everything. */
  private async postMessages(
    payload: Record<string, unknown>,
    chatId: ChatId = '',
    contentKind?: OutboundContent['kind'],
  ): Promise<MessengerSendResponse> {
    return graphRequest<MessengerSendResponse>(this.url('messages'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, {
      chatId,
      ...(contentKind !== undefined ? { contentKind } : {}),
      ...(this.config.requestTimeoutMs !== undefined ? { timeoutMs: this.config.requestTimeoutMs } : {}),
    })
  }

  /**
   * Messenger's Send API only references media by public URL — buffer/path/
   * stream sources would need a chunked upload, which this provider doesn't
   * implement. Host the file and pass a URL (string or `{ url }`).
   */
  private resolveMediaUrl(source: MediaSource, kind: OutboundContent['kind']): string {
    if (typeof source === 'string') {
      if (/^https?:\/\//i.test(source)) return source
    } else if ('url' in source) {
      return source.url
    } else if ('native' in source) {
      if (typeof source.native === 'string' && source.native.startsWith('http')) return source.native
      if (source.native && typeof source.native === 'object' && 'url' in source.native) {
        return (source.native as { url: string }).url
      }
    }
    throw new UnsupportedContentError(
      kind,
      `Messenger needs a public URL (or upload the media first) — got a non-URL MediaSource for '${kind}'. Host the file and pass its URL.`,
    )
  }

  /**
   * Delivery fields of a send from `options.platformData`: `messaging_type`
   * (`'RESPONSE'` by default), `tag` (a message tag; sets `messaging_type: 'MESSAGE_TAG'`
   * when no type is given), `notification_type` and `persona_id`. Other keys are ignored,
   * so `platformData` can never change the recipient or the message.
   */
  private deliveryFields(platformData: Record<string, unknown> | undefined): Record<string, string> {
    const pd = platformData ?? {}
    const read = (key: string, allowed?: readonly string[]): string | undefined => {
      const value = pd[key]
      if (value === undefined) return undefined
      if (typeof value !== 'string' || value === '' || (allowed && !allowed.includes(value))) {
        const expected = allowed ? `one of ${allowed.map((a) => `'${a}'`).join(', ')}` : 'a non-empty string'
        throw new TypeError(`MessengerProvider: platformData.${key} must be ${expected}; got ${JSON.stringify(value)}`)
      }
      return value
    }
    const tag = read('tag')
    const messagingType = read('messaging_type', MESSAGING_TYPES) ?? (tag ? 'MESSAGE_TAG' : 'RESPONSE')
    if (messagingType === 'MESSAGE_TAG' && !tag) {
      throw new TypeError("MessengerProvider: platformData.messaging_type 'MESSAGE_TAG' needs platformData.tag (e.g. 'HUMAN_AGENT')")
    }
    const notification = read('notification_type', NOTIFICATION_TYPES)
    const persona = read('persona_id')
    return {
      messaging_type: messagingType,
      ...(tag ? { tag } : {}),
      ...(notification ? { notification_type: notification } : {}),
      ...(persona ? { persona_id: persona } : {}),
    }
  }

  /**
   * Send content to a PSID. `options.platformData` sets the delivery fields
   * (`messaging_type`, `tag`, `notification_type`, `persona_id`), e.g.
   * `{ tag: 'HUMAN_AGENT' }` to answer after the 24-hour window with an approved tag.
   */
  async send(chatId: ChatId, content: OutboundContent, options?: SendOptions): Promise<SendResult<unknown>> {
    const delivery = this.deliveryFields(options?.platformData)
    if (options?.quoted) {
      // Messenger has no first-class reply/quote on the Send API — documented no-op.
      this.logger.debug('Messenger Send API has no reply/quote context; ignoring options.quoted')
    }
    const needsMedia = (['image', 'video', 'audio', 'voice', 'document', 'sticker'] as const).includes(content.kind as never)
    const mediaUrl = needsMedia ? this.resolveMediaUrl((content as { media: MediaSource }).media, content.kind) : undefined
    // Usually one message; a long card is split so no text is cut (see toOutboundMessages).
    let body: MessengerSendResponse = {}
    for (const message of toOutboundMessages(content, mediaUrl)) {
      body = await this.postMessages({ recipient: { id: chatId }, ...delivery, message }, chatId, content.kind)
    }
    for (const message of captionMessages(content)) {
      try {
        await this.postMessages({ recipient: { id: chatId }, ...delivery, message }, chatId, content.kind)
      } catch (err) {
        // The attachment is out: failing the send would make a retry deliver it twice.
        const e = err as { name?: unknown; code?: unknown }
        this.logger.warn({ errorName: e?.name, code: e?.code, contentKind: content.kind }, 'messenger: the caption of an attachment could not be sent')
        break
      }
    }
    return { ref: { id: body.message_id ?? '', chatId }, raw: body }
  }

  /* Capability-gated actions ---------------------------------------------- */

  /** Download inbound media — `ref.token` is the attachment URL itself. */
  async downloadMedia(ref: MediaRef): Promise<Buffer> {
    const url = ref.token
    if (typeof url !== 'string' || !url) throw new ProviderError('downloadMedia requires the attachment URL (MediaRef.token)')
    const { response: res, body } = await secureFetch(url, this.config.mediaDownload)
    if (!res.ok) throw new ProviderError(`Media download failed: HTTP ${res.status}`)
    return body
  }

  /**
   * Durable inbox: the attachment URL (`{ url }`), only on a Meta CDN host (or `mediaRefHosts`).
   * No credentials are stored. Meta attachment URLs are signed and expire: a replay long after
   * the message arrived fails with the usual download error.
   */
  serializeMediaRef(ref: MediaRef): SerializedMediaRef | undefined {
    return serializeUrlMediaRef(ref, this.mediaUrlAllowed)
  }

  /** Rebuild a journaled attachment URL. @throws {ProviderError} on an invalid, foreign or unknown-version value. */
  rehydrateMediaRef(stored: SerializedMediaRef, ref: Omit<MediaRef, 'token'>): MediaRef {
    return rehydrateUrlMediaRef(stored, ref, this.mediaUrlAllowed, 'Messenger')
  }

  private readonly mediaUrlAllowed = (url: string): boolean => isAllowedHostUrl(url, {
    hosts: this.config.mediaRefHosts ?? META_MEDIA_HOSTS,
    allowHttp: this.config.mediaDownload?.allowHttp === true,
  })

  /** Mark conversations as seen (sender_action 'mark_seen' per chat). */
  async markRead(refs: MessageRef[]): Promise<void> {
    // Best-effort: nothing is sent while disconnected (IProvider "PRESENCE WHILE DISCONNECTED").
    if (!this.presenceReady) return
    const seen = new Set<ChatId>()
    for (const r of refs) {
      if (!r.chatId || seen.has(r.chatId)) continue
      seen.add(r.chatId)
      await this.postMessages({ recipient: { id: r.chatId }, sender_action: 'mark_seen' }, r.chatId)
    }
  }

  /** Typing indicator (sender_action 'typing_on' / 'typing_off'). */
  async typing(chatId: ChatId, state?: 'typing' | 'recording' | 'paused', _options?: { threadId?: string }): Promise<void> {
    // Best-effort: nothing is sent while disconnected (IProvider "PRESENCE WHILE DISCONNECTED").
    if (!this.presenceReady) return
    const action = state === 'paused' ? 'typing_off' : 'typing_on'
    await this.postMessages({ recipient: { id: chatId }, sender_action: action }, chatId)
  }

  /** Messenger postbacks/quick replies need no acknowledgement — no-op. */
  async acknowledgeInteraction(_interactionId: string, _opts?: { text?: string; defer?: boolean }): Promise<void> {}
}
