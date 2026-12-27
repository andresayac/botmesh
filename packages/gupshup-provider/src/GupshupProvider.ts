/**
 * GupshupProvider — WhatsApp through Gupshup's WhatsApp API (v1 send
 * endpoints, v2 callback format). Webhook-based (pushIngress): register the
 * callback URL in the Gupshup console (v2 payloads) and forward each POST to
 * `ingestRequest()` / `ingest()`.
 *
 * Gupshup does not sign callbacks, so the provider authenticates them with a
 * shared token embedded in the callback URL (or a header), compared in
 * constant time. Gupshup also documents IP allow-listing — do both in prod.
 *
 * @example
 * ```ts
 * const provider = new GupshupProvider({
 *   appId: process.env.GUPSHUP_APP_ID!,
 *   customerSecret: process.env.GUPSHUP_CUSTOMER_SECRET!,
 *   appName: 'MyBotApp',
 *   source: '917834811114',
 *   webhookToken: process.env.GUPSHUP_WEBHOOK_TOKEN!,   // callback: https://bot.example.com/gupshup?token=…
 * })
 * app.post('/gupshup', express.raw({ type: '*\/*' }), async (req, res) => {
 *   res.sendStatus(provider.ingestRequest({ url: req.originalUrl, body: req.body, headers: req.headers }))
 * })
 * ```
 */

import pino from 'pino'
import type { LoggerLike } from '@botmesh/core'
import type {
  ChatId,
  IProvider,
  InboundEvent,
  MediaRef,
  OutboundContent,
  ProviderCapabilities,
  SendOptions,
  SendResult,
  SerializedMediaRef,
  UserId,
} from '@botmesh/core'
import { ProviderError } from '@botmesh/core'
import { InboundFeed, ingestStatus } from '@botmesh/core/spi'
import { fetchTyped, header, rawText, request, retryAfterMs, safeEqual, type HeaderBag } from './http.js'
import { parseInbound } from './parseInbound.js'
import { GupshupIdentity, isBsuid } from './identity.js'
import { toOutbound } from './toOutbound.js'
import { createAuth, type GupshupAuth } from './auth.js'
import { toGupshupError } from './errors.js'
import type { GupshupCallback, GupshupProviderConfig, GupshupSendResponse } from './types.js'

/** Journalable attachment URL: absolute http(s), no credentials, bounded length (the fetch revalidates the host). */
function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.hostname !== ''
  } catch { return false }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface GupshupIngestRequest {
  /** The request URL (absolute, or path + query like express `req.originalUrl`). */
  url: string
  /** Raw body (string/Buffer) or the parsed JSON object. */
  body: unknown
  headers?: HeaderBag
}

export class GupshupProvider implements IProvider<GupshupCallback> {
  readonly id = 'gupshup'
  readonly capabilities: ProviderCapabilities = {
    contentKinds: ['text', 'image', 'video', 'audio', 'voice', 'document', 'sticker', 'location', 'contact', 'buttons', 'list', 'template', 'native'],
    maxTextLength: 4096,
    buttons: true, lists: true, polls: false, reactions: false, edit: false,
    typing: false, presence: false, readReceipts: false, groups: false, templates: true,
    interactionsRequireAck: false, pushIngress: true, streaming: 'none', forms: 'degraded',
    textFormat: 'whatsapp', // WhatsApp markup: *bold* _italic_ ~strike~
  }

  private readonly config: GupshupProviderConfig & { baseUrl: string; webhookTokenHeader: string; webhookTokenParam: string }
  private readonly logger: LoggerLike
  private readonly identity: GupshupIdentity
  private readonly auth: GupshupAuth
  private readonly feed = new InboundFeed<GupshupCallback>({ error: (obj, msg) => this.logger.error(obj, msg) })

  constructor(config: GupshupProviderConfig) {
    const auth = createAuth(config, config.baseUrl ?? 'https://api.gupshup.io')
    if (!config.appName) throw new Error('GupshupProvider requires `appName` (src.name).')
    if (!config.source) throw new Error('GupshupProvider requires `source` (the business WhatsApp number).')
    if (!config.webhookToken && !config.allowUnsignedWebhooks) {
      throw new Error(
        'GupshupProvider requires `webhookToken` to authenticate callbacks (Gupshup does not sign them). ' +
          'For isolated local development only, set `allowUnsignedWebhooks: true` explicitly.',
      )
    }
    if (config.listButtonText !== undefined && (typeof config.listButtonText !== 'string' || config.listButtonText.trim() === '' || [...config.listButtonText].length > 20)) {
      throw new Error('GupshupProvider `listButtonText` must be a non-empty string of at most 20 characters.')
    }
    // `??` per field: an explicit `undefined` (e.g. an unset env var) keeps the default.
    this.config = {
      ...config,
      baseUrl: config.baseUrl ?? 'https://api.gupshup.io',
      webhookTokenHeader: config.webhookTokenHeader ?? 'x-webhook-token',
      webhookTokenParam: config.webhookTokenParam ?? 'token',
    }
    this.auth = auth
    this.identity = new GupshupIdentity(config.identityMap)
    this.logger = config.logger ?? pino({ level: config.debug ? 'debug' : 'error' })
    if (config.apiKey) {
      this.logger.warn('Gupshup stops accepting API keys on 2027-03-31: configure `appId` + `customerSecret`, or `token`, instead of `apiKey`.')
    }
    if (!config.webhookToken) {
      this.logger.warn('GupshupProvider unsigned webhook mode explicitly enabled; never expose this endpoint publicly.')
    }
  }

  get connection(): unknown { return null }
  get selfId(): UserId | null { return this.config.selfId ?? this.config.source }

  /* Events ---------------------------------------------------------------- */

  onEvent(listener: (e: InboundEvent<GupshupCallback>) => void | Promise<void>): () => void {
    return this.feed.onEvent(listener)
  }

  /** Emit one event; the promise (if any) settles when the bot accepted it, see `InboundFeed`. */
  private fan(e: InboundEvent<GupshupCallback>): Promise<void> | undefined {
    return this.feed.emit(e)
  }

  /** Emit an event nobody has to accept (connection changes, statuses, votes). */
  private announce(e: InboundEvent<GupshupCallback>): void {
    this.fan(e)?.catch(() => {})
  }

  async start(): Promise<void> {
    this.announce({ kind: 'connection', update: { state: 'ready' } })
  }

  async stop(): Promise<void> {
    this.announce({ kind: 'connection', update: { state: 'closed' } })
  }

  /* Webhook --------------------------------------------------------------- */

  /**
   * Feed a callback POST. The token is read from the query string of
   * `requestUrl` (`webhookTokenParam`) when it carries one, otherwise from the
   * header (`webhookTokenHeader`). `requestUrl` (path + query, or absolute) is
   * what the `@botmesh/server` ingress passes as the third argument, so the
   * documented `?token=` callback URL works there too.
   * Returns the HTTP status, or a promise of it (always `await` it): 200 accepted, 400
   * unreadable, 401 bad token, 503 when the bot did not accept it (stopped, or its store is down).
   */
  ingest(rawEvent: unknown, headers?: HeaderBag, requestUrl?: string): number | Promise<number> {
    const fromUrl = requestUrl !== undefined ? this.queryTokens(requestUrl) : undefined
    const fromHeader = header(headers, this.config.webhookTokenHeader)
    return this.handle(rawEvent, fromUrl ?? (fromHeader !== undefined ? [fromHeader] : []))
  }

  /**
   * Feed a callback POST authenticated by the token in the URL query
   * (`webhookTokenParam`) or, failing that, the token header. Same as
   * `ingest(req.body, req.headers, req.url)`.
   */
  ingestRequest(req: GupshupIngestRequest): number | Promise<number> {
    return this.ingest(req.body, req.headers, req.url)
  }

  /**
   * Candidate values of the token query parameter (first occurrence), or
   * `undefined` when the URL has none. Two readings are accepted: the form
   * decoding (`+` = space, what `URLSearchParams` does) and the plain percent
   * decoding (`+` kept). A base64 secret pasted raw into the callback URL
   * (`?token=ab+cd/ef==`) then still matches, as does the encoded form.
   */
  private queryTokens(url: string): string[] | undefined {
    let search: string
    try {
      search = new URL(url, 'http://callback.local').search
    } catch {
      return undefined
    }
    const name = this.config.webhookTokenParam
    for (const pair of search.slice(1).split('&')) {
      const eq = pair.indexOf('=')
      const rawName = eq === -1 ? pair : pair.slice(0, eq)
      if (formDecode(rawName) !== name) continue
      const rawValue = eq === -1 ? '' : pair.slice(eq + 1)
      const candidates: string[] = []
      for (const v of [formDecode(rawValue), percentDecode(rawValue)]) {
        if (v !== undefined && !candidates.includes(v)) candidates.push(v)
      }
      return candidates
    }
    return undefined
  }

  private handle(rawEvent: unknown, tokens: readonly string[]): number | Promise<number> {
    const expected = this.config.webhookToken
    // Every candidate is compared (no short-circuit) so timing does not reveal which reading matched.
    if (expected && !tokens.reduce((ok, t) => safeEqual(t, expected) || ok, false)) {
      this.logger.warn('Gupshup callback rejected: missing or invalid webhook token')
      return 401
    }
    let body: unknown = rawEvent
    const raw = rawText(rawEvent)
    if (raw !== undefined) {
      if (raw.trim() === '') return 200 // Gupshup's URL-validation ping
      try { body = JSON.parse(raw) } catch { return 400 }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 400
    const callback = body as GupshupCallback
    const events = parseInbound(callback, Date.now, (phone, bsuid) => {
      const id = this.identity.resolve(phone, bsuid)
      if (!id && callback.type === 'message') {
        const messageId = (callback.payload as { id?: unknown } | undefined)?.id
        this.logger.warn({ messageId }, 'Gupshup message with no sender (neither phone nor user id); dropped')
      }
      return id
    })
    return ingestStatus(events.map((event) => this.fan(event)))
  }

  /* Outbound -------------------------------------------------------------- */

  async send(chatId: ChatId, content: OutboundContent, options?: SendOptions): Promise<SendResult<GupshupCallback>> {
    if (options?.quoted) this.logger.debug('Gupshup v1 send API has no reply context; ignoring options.quoted')
    const out = toOutbound(content, this.config.listButtonText !== undefined ? { listButtonText: this.config.listButtonText } : {})
    const form = new URLSearchParams()
    form.append('channel', 'whatsapp')
    form.append('source', this.config.source)
    form.append(isBsuid(chatId) ? 'userId' : 'destination', chatId)
    form.append('src.name', this.config.appName)
    let path: string
    if (out.endpoint === 'template') {
      path = '/wa/api/v1/template/msg'
      form.append('template', JSON.stringify(out.template))
    } else {
      path = '/wa/api/v1/msg'
      form.append('message', JSON.stringify(out.message))
    }
    for (const [key, value] of Object.entries(options?.platformData ?? {})) {
      if (value !== undefined && value !== null) form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
    }

    const post = (credentials: Record<string, string>) => request(`${this.config.baseUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { ...credentials, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    }, this.config.http)
    const credentials = await this.auth.headers()
    let res = await post(credentials)
    // A refused token means nothing was sent: once, with a new one.
    if (res.status === 401 && (await this.auth.renew(credentials))) res = await post(await this.auth.headers())
    const sent = res.json as GupshupSendResponse
    if (!res.ok || sent.status === 'error' || !sent.messageId) {
      const detail = typeof sent.message === 'string' ? sent.message : res.body.toString('utf8').slice(0, 200) || undefined
      throw toGupshupError(res.status, detail, chatId, retryAfterMs(res.headers))
    }
    return { ref: { id: sent.messageId, chatId, native: { gsId: sent.messageId } }, raw: res.json as GupshupCallback }
  }

  /* Capability-gated actions ---------------------------------------------- */

  /** The other ids known for a person (phone number and BSUID), for `bot.deleteSubject()` / `exportSubject()`. */
  userAliases(userId: UserId): UserId[] {
    return this.identity.aliasesOf(userId)
  }

  /**
   * Durable media: Gupshup hands a hosted attachment URL, journaled only while it is an
   * http(s) URL of a sane length (the download revalidates the host through the HTTP
   * client). The URL may expire server-side before a replay; the provider then rejects
   * with its usual download error and the core reports `MediaUnavailableError`.
   */
  serializeMediaRef(ref: MediaRef): SerializedMediaRef | undefined {
    const token = ref.token
    const url = typeof token === 'string' ? token : (token as { url?: unknown } | undefined)?.url
    return typeof url === 'string' && isHttpUrl(url) ? { v: 1, data: { url } } : undefined
  }

  /** Rebuild a journaled attachment URL. @throws {ProviderError} on an invalid or unknown-version value. */
  rehydrateMediaRef(stored: SerializedMediaRef, ref: Omit<MediaRef, 'token'>): MediaRef {
    const data = stored?.v === 1 && isRecord(stored.data) ? stored.data : undefined
    const url = data?.url
    if (typeof url !== 'string' || !isHttpUrl(url)) throw new ProviderError('Invalid Gupshup media reference')
    return { ...ref, token: { url } }
  }

  /** Download inbound media from its (expiring) Gupshup file-manager URL through secureFetch. */
  async downloadMedia(ref: MediaRef): Promise<Buffer> {
    const token = ref.token as { url?: unknown } | string | undefined
    const url = typeof token === 'string' ? token : typeof token?.url === 'string' ? token.url : undefined
    if (!url) throw new ProviderError('downloadMedia requires the Gupshup media URL (MediaRef.token.url)')
    const { response, body } = await fetchTyped(url, { ...this.config.http, method: 'GET' })
    if (!response.ok) throw new ProviderError(`Gupshup media download failed: HTTP ${response.status}`)
    return body
  }

  /** Quick replies / list replies need no acknowledgement — no-op. */
  async acknowledgeInteraction(_interactionId: string, _opts?: { text?: string; defer?: boolean }): Promise<void> {}
}

/** `application/x-www-form-urlencoded` decoding of one query component (`+` = space). */
function formDecode(raw: string): string | undefined {
  return percentDecode(raw.replace(/\+/g, ' '))
}

/** Percent decoding only (`+` kept); `undefined` on a malformed escape. */
function percentDecode(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}
