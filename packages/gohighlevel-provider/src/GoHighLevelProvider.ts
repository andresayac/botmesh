/**
 * GoHighLevelProvider — HighLevel (LeadConnector) Conversations API transport.
 * Webhook-based (pushIngress): subscribe the app/location to the
 * `InboundMessage` webhook, forward each POST (RAW body + headers) to
 * `ingest()`. Replies go out with `POST /conversations/messages` on the same
 * channel (SMS, WhatsApp, Email, FB, IG, Live chat…) the contact last used.
 *
 * @example
 * ```ts
 * const provider = new GoHighLevelProvider({
 *   accessToken: process.env.GHL_TOKEN!,      // Private Integration Token
 *   locationId: process.env.GHL_LOCATION_ID!,
 * })
 * app.post('/ghl/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
 *   res.sendStatus(await provider.ingest(req.body, req.headers))
 * })
 * ```
 */

import { createPublicKey, type KeyObject } from 'node:crypto'
import pino from 'pino'
import type { LoggerLike } from '@botmesh/core'
import type {
  ChatId,
  IProvider,
  InboundEvent,
  MediaRef,
  MessageRef,
  OutboundContent,
  ProviderCapabilities,
  SendOptions,
  SendResult,
  SerializedMediaRef,
  TextFormat,
  UserId,
} from '@botmesh/core'
import { ProviderError } from '@botmesh/core'
import { InboundFeed, ingestStatus } from '@botmesh/core/spi'
import { BoundedMap, fetchTyped, header, request, retryAfterMs, type HeaderBag } from './http.js'
import { canonicalChannel, parseInbound } from './parseInbound.js'
import { GHL_WEBHOOK_PUBLIC_KEY, verifyGhlSignature } from './signature.js'
import { toOutbound } from './toOutbound.js'
import { toGhlError } from './errors.js'

/** Journalable attachment URL: absolute http(s), no credentials, bounded length (the fetch revalidates the host). */
function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.hostname !== ''
  } catch { return false }
}
import type { GhlChannel, GhlErrorBody, GhlSendResponse, GhlWebhookBody, GoHighLevelProviderConfig } from './types.js'

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')
}

/**
 * The trimmed access token. Refuses a non-string, blank or `Bearer `-prefixed
 * value, and one that is not a valid HTTP header value (fetch would otherwise
 * reject every request with an error that quotes the token).
 */
function validToken(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('GoHighLevelProvider requires `accessToken` (a Private Integration Token or location OAuth access token, as a string).')
  }
  const token = value.trim()
  if (/^bearer\s/i.test(token)) {
    throw new Error('GoHighLevelProvider: pass `accessToken` without the "Bearer " prefix; the provider adds it.')
  }
  // Visible ASCII only: what a Private Integration Token / OAuth JWT is made of.
  if (!/^[!-~]+$/.test(token)) {
    throw new Error('GoHighLevelProvider: `accessToken` contains spaces, line breaks or non-ASCII characters; copy the token again (its value is not shown here).')
  }
  return token
}

function isHttpBase(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname !== ''
  } catch {
    return false
  }
}

/** Parse a configured PEM key, naming the option when it is not one. */
function pemKey(option: 'publicKey' | 'legacyPublicKey', pem: string): KeyObject {
  try {
    return createPublicKey(pem)
  } catch (err) {
    throw new Error(
      `GoHighLevelProvider: \`${option}\` is not a valid PEM public key (-----BEGIN PUBLIC KEY-----…): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Channels (lower-cased {@link GhlChannel}) that render no text markup. */
const PLAIN_CHANNELS = new Set(['sms', 'email', 'fb', 'ig', 'live_chat', 'gmb', 'custom'])

export class GoHighLevelProvider implements IProvider<GhlWebhookBody> {
  readonly id = 'gohighlevel'
  readonly capabilities: ProviderCapabilities = {
    contentKinds: ['text', 'image', 'video', 'audio', 'voice', 'document', 'buttons', 'list', 'template', 'native'],
    buttons: false, lists: false, polls: false, reactions: false, edit: false,
    typing: false, presence: false, readReceipts: true, groups: false, templates: true,
    interactionsRequireAck: false, pushIngress: true, streaming: 'none', forms: 'degraded',
  }

  private readonly config: GoHighLevelProviderConfig & { apiVersion: string; baseUrl: string; defaultChannel: GhlChannel }
  private readonly logger: LoggerLike
  private readonly feed = new InboundFeed<GhlWebhookBody>({ error: (obj, msg) => this.logger.error(obj, msg) })
  /** contactId → channel of the contact's last inbound message. */
  private readonly channels = new BoundedMap<ChatId, GhlChannel>()
  private readonly publicKey: readonly KeyObject[]
  /** The first bad signature is logged as an error: the default logger hides warnings, and a rotated key stops the whole channel. */
  private badSignatureSeen = false
  private readonly legacyPublicKey: KeyObject | undefined

  constructor(config: GoHighLevelProviderConfig) {
    const accessToken = validToken(config.accessToken)
    if (typeof config.locationId !== 'string' || !config.locationId.trim()) {
      throw new Error('GoHighLevelProvider requires `locationId` (the sub-account id, a non-empty string).')
    }
    const baseUrl = config.baseUrl ?? 'https://services.leadconnectorhq.com'
    if (!isHttpBase(baseUrl)) {
      throw new Error(`GoHighLevelProvider: \`baseUrl\` must be an absolute http(s) URL such as https://services.leadconnectorhq.com; check the scheme and host.`)
    }
    // `??` per field: an explicit `undefined` (e.g. an unset env var) keeps the default.
    this.config = {
      ...config,
      accessToken,
      locationId: config.locationId.trim(),
      apiVersion: config.apiVersion ?? '2021-04-15',
      baseUrl,
      defaultChannel: canonicalChannel(config.defaultChannel ?? 'SMS'),
    }
    // Parsed once (and validated at construction, not on the first webhook).
    const publicKeys = config.publicKey ?? GHL_WEBHOOK_PUBLIC_KEY
    this.publicKey = (typeof publicKeys === 'string' ? [publicKeys] : publicKeys).map((pem) => pemKey('publicKey', pem))
    if (this.publicKey.length === 0) throw new Error('GoHighLevelProvider: `publicKey` must hold at least one PEM public key.')
    this.legacyPublicKey = config.legacyPublicKey ? pemKey('legacyPublicKey', config.legacyPublicKey) : undefined
    this.logger = config.logger ?? pino({ level: config.debug ? 'debug' : 'error' })
    if (config.allowUnsignedWebhooks) {
      this.logger.warn('GoHighLevelProvider unsigned webhook mode explicitly enabled; never expose this endpoint publicly.')
    }
  }

  get connection(): unknown { return null }
  get selfId(): UserId | null { return this.config.selfId ?? null }

  /* Events ---------------------------------------------------------------- */

  onEvent(listener: (e: InboundEvent<GhlWebhookBody>) => void | Promise<void>): () => void {
    return this.feed.onEvent(listener)
  }

  /** The last connection state this provider emitted was `'ready'` (presence hints are skipped otherwise). */
  private presenceReady = false

  /** Emit one event; the promise (if any) settles when the bot accepted it, see `InboundFeed`. */
  private fan(e: InboundEvent<GhlWebhookBody>): Promise<void> | undefined {
    if (e.kind === 'connection') this.presenceReady = e.update.state === 'ready'
    return this.feed.emit(e)
  }

  /** Emit an event nobody has to accept (connection changes, statuses, votes). */
  private announce(e: InboundEvent<GhlWebhookBody>): void {
    this.fan(e)?.catch(() => {})
  }

  async start(): Promise<void> {
    this.announce({ kind: 'connection', update: { state: 'ready' } })
  }

  async stop(): Promise<void> {
    this.presenceReady = false
    this.announce({ kind: 'connection', update: { state: 'closed' } })
  }

  /* Webhook --------------------------------------------------------------- */

  /**
   * Feed a webhook POST. Pass the RAW body (Buffer/string): the Ed25519
   * `X-GHL-Signature` is verified over those exact bytes. Returns the HTTP
   * status to answer, or a promise of it (always `await` it): 200 accepted (also for
   * ignored event types / other locations), 400 unreadable, 401 missing/invalid
   * signature, 503 when the bot did not accept it (stopped, or its store is down).
   */
  ingest(rawEvent: unknown, headers?: HeaderBag): number | Promise<number> {
    let raw: Buffer | undefined
    if (Buffer.isBuffer(rawEvent)) raw = rawEvent
    else if (rawEvent instanceof Uint8Array) raw = Buffer.from(rawEvent)
    else if (typeof rawEvent === 'string') raw = Buffer.from(rawEvent, 'utf8')

    if (!this.config.allowUnsignedWebhooks) {
      if (!raw) {
        this.logger.error('HighLevel webhook rejected: signature checks need the RAW body (got a parsed object)')
        return 400
      }
      const result = verifyGhlSignature({
        rawBody: raw,
        ...(header(headers, 'x-ghl-signature') !== undefined ? { ghlSignature: header(headers, 'x-ghl-signature') as string } : {}),
        ...(header(headers, 'x-wh-signature') !== undefined ? { legacySignature: header(headers, 'x-wh-signature') as string } : {}),
        publicKey: this.publicKey,
        ...(this.legacyPublicKey ? { legacyPublicKey: this.legacyPublicKey } : {}),
      })
      if (!result.ok) {
        if (result.reason === 'invalid X-GHL-Signature' && !this.badSignatureSeen) {
          this.badSignatureSeen = true
          this.logger.error({ reason: result.reason }, 'HighLevel webhook rejected: the signature does not match. If every webhook fails, HighLevel may have rotated its key (set `publicKey`) or the body is not the raw one')
        } else {
          this.logger.warn({ reason: result.reason }, 'HighLevel webhook rejected')
        }
        return 401
      }
    }

    let body: unknown = rawEvent
    if (raw) {
      try { body = JSON.parse(raw.toString('utf8')) } catch { return 400 }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 400
    const event = body as GhlWebhookBody
    // HighLevel signs every app's webhooks with the same platform key: a body
    // without (or with another) locationId may have been signed for someone else.
    if (event.locationId !== this.config.locationId) {
      this.logger.debug({ locationId: event.locationId }, 'HighLevel webhook for another (or no) location ignored')
      return 200
    }
    const parsed = parseInbound(event)
    if (parsed.channel) this.channels.set(parsed.channel.contactId, parsed.channel.channel)
    return ingestStatus(parsed.events.map((e) => this.fan(e)))
  }

  /* Outbound -------------------------------------------------------------- */

  private headers(json: boolean): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.accessToken}`,
      Version: this.config.apiVersion,
      Accept: 'application/json',
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    }
  }

  private url(path: string): string {
    return `${this.config.baseUrl.replace(/\/$/, '')}${path}`
  }

  /**
   * Text markup of a contact's chat: that of the channel a reply goes out on
   * (the contact's last inbound channel, else `defaultChannel`). WhatsApp renders
   * `*bold*` / `_italic_`; SMS, Email, FB, IG, Live chat, GMB and custom (SMS)
   * providers show Markdown literally → `'plain'`. An unknown channel → undefined.
   * A per-send `platformData.type` override is not visible here.
   */
  textFormatFor(chatId: ChatId): TextFormat | undefined {
    const channel = (this.channels.get(chatId) ?? this.config.defaultChannel).toLowerCase()
    if (channel === 'whatsapp') return 'whatsapp'
    return PLAIN_CHANNELS.has(channel) ? 'plain' : undefined
  }

  /**
   * Send to a contact (`chatId` = contactId). The channel is, in order:
   * `options.platformData.type`, the contact's last inbound channel, then
   * `defaultChannel`. Other `platformData` fields (subject, fromNumber,
   * conversationProviderId, …) are passed through to the API body.
   */
  async send(chatId: ChatId, content: OutboundContent, options?: SendOptions): Promise<SendResult<GhlWebhookBody>> {
    const fields = toOutbound(content)
    const extra = { ...(options?.platformData ?? {}) }
    const type = (typeof extra['type'] === 'string' && extra['type'] ? canonicalChannel(extra['type']) : undefined) ?? this.channels.get(chatId) ?? this.config.defaultChannel
    delete extra['type']
    const payload: Record<string, unknown> = { type, contactId: chatId, ...fields, ...extra }
    if (options?.quoted?.id) payload['replyMessageId'] = options.quoted.id
    if (type === 'Email' && payload['html'] === undefined && typeof payload['message'] === 'string') {
      payload['html'] = escapeHtml(payload['message'])
    }

    const res = await request(this.url('/conversations/messages'), {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify(payload),
    }, this.config.http)
    if (!res.ok) throw toGhlError(res.status, res.json as GhlErrorBody, chatId, retryAfterMs(res.headers))
    const sent = res.json as GhlSendResponse
    const messageId = sent.messageId ?? sent.messageIds?.[0] ?? ''
    return {
      ref: { id: messageId, chatId, native: { messageId, conversationId: sent.conversationId, channel: type } },
      raw: res.json as GhlWebhookBody,
    }
  }

  /* Capability-gated actions ---------------------------------------------- */

  /** Download an inbound attachment (public HighLevel/CDN URL) through secureFetch. */
  /**
   * Durable media: the HighLevel attachment URL (signed, no credentials of ours) is
   * journaled when it is an http(s) URL of a sane length; the download revalidates the
   * host through `secureFetch`.
   */
  serializeMediaRef(ref: MediaRef): SerializedMediaRef | undefined {
    const token = ref.token
    const url = typeof token === 'string' ? token : (token as { url?: unknown } | undefined)?.url
    return typeof url === 'string' && isHttpUrl(url) ? { v: 1, data: { url } } : undefined
  }

  /** Rebuild a journaled attachment URL. @throws {ProviderError} on an invalid or unknown-version value. */
  rehydrateMediaRef(stored: SerializedMediaRef, ref: Omit<MediaRef, 'token'>): MediaRef {
    const data = stored?.v === 1 && typeof stored.data === 'object' && stored.data !== null && !Array.isArray(stored.data)
      ? stored.data as { url?: unknown }
      : undefined
    const url = data?.url
    if (typeof url !== 'string' || !isHttpUrl(url)) throw new ProviderError('Invalid HighLevel media reference')
    return { ...ref, token: { url } }
  }

  async downloadMedia(ref: MediaRef): Promise<Buffer> {
    const token = ref.token as { url?: unknown } | string | undefined
    const url = typeof token === 'string' ? token : typeof token?.url === 'string' ? token.url : undefined
    if (!url) throw new ProviderError('downloadMedia requires the attachment URL (MediaRef.token.url)')
    const { response, body } = await fetchTyped(url, { ...this.config.http, method: 'GET' })
    if (!response.ok) throw new ProviderError(`HighLevel media download failed: HTTP ${response.status}`)
    return body
  }

  /**
   * Mark the conversations of these messages as read in HighLevel
   * (`PUT /conversations/{id}` with `unreadCount: 0`). Refs without a known
   * conversation id (`ref.native.conversationId`) are skipped.
   */
  async markRead(refs: MessageRef[]): Promise<void> {
    // Best-effort: nothing is sent while disconnected (IProvider "PRESENCE WHILE DISCONNECTED").
    if (!this.presenceReady) return
    const seen = new Set<string>()
    for (const ref of refs) {
      const native = ref.native as { conversationId?: unknown } | undefined
      const conversationId = typeof native?.conversationId === 'string' ? native.conversationId : undefined
      if (!conversationId || seen.has(conversationId)) continue
      seen.add(conversationId)
      const res = await request(this.url(`/conversations/${encodeURIComponent(conversationId)}`), {
        method: 'PUT',
        headers: this.headers(true),
        body: JSON.stringify({ locationId: this.config.locationId, unreadCount: 0 }),
      }, this.config.http)
      if (!res.ok) throw toGhlError(res.status, res.json as GhlErrorBody, ref.chatId, retryAfterMs(res.headers))
    }
  }

  /** HighLevel has no interaction acknowledgement — no-op. */
  async acknowledgeInteraction(_interactionId: string, _opts?: { text?: string; defer?: boolean }): Promise<void> {}
}
