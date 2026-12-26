/**
 * EmailProvider — email transport for @botmesh/core.
 *
 * Inbound: IMAP IDLE (imapflow, optional peer, loaded lazily) or `ingest(raw)`
 * for RFC 822 bytes pushed by an inbound-mail webhook. Outbound: SMTP
 * (nodemailer, optional peer, loaded lazily).
 *
 * Identity: `senderId` is the normalized From address. Chats: one per email
 * thread (`thread:<root Message-ID>`) or one per correspondent
 * (`threading: 'sender'`). Bounces become `status: 'failed'` events, automated
 * mail (auto-replies, lists, bulk) is dropped before it reaches handlers, and
 * outbound mail is stamped `Auto-Submitted: auto-replied` so the other side's
 * robots stay quiet too.
 *
 * Trust: `From` is NOT authenticated by email itself. Set
 * `requireAuthentication` to accept only mail your MTA verified (DMARC/DKIM).
 * Independently, bounces only act on messages the bot sent, a thread chat
 * belongs to the correspondent who opened it, and a cross-domain `Reply-To`
 * does not redirect replies unless `replyTo: 'always'`.
 *
 * @example
 * ```ts
 * const provider = new EmailProvider({
 *   address: 'soporte@acme.com',
 *   imap: { host: 'imap.gmail.com', user: 'soporte@acme.com', pass: process.env.IMAP_PASS },
 *   smtp: { host: 'smtp.gmail.com', user: 'soporte@acme.com', pass: process.env.SMTP_PASS },
 * })
 * const bot = new Bot({ provider })
 * ```
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import pino from 'pino'
import { secureFetch, SecureHttpError, type SecureFetchOptions } from '@botmesh/http'
import {
  PayloadTooLargeError,
  ProviderError,
  RecipientUnreachableError,
  UnsupportedContentError,
  type ChatId,
  type ConnectionState,
  type DisconnectReason,
  type IProvider,
  type InboundEvent,
  type InboundMessage,
  type LoggerLike,
  type MediaRef,
  type MediaSource,
  type MessageType,
  type OutboundContent,
  type ProviderCapabilities,
  type SendOptions,
  type SendResult,
  type SerializedMediaRef,
  type SubjectRef,
  type UserId,
  type JsonValue,
} from '@botmesh/core'
import { InboundFeed, InboundNotAcceptedError } from '@botmesh/core/spi'
import { domainOf, hasUnsafeAddressChars, looksLikeAddress, normalizeAddress, type EmailAddress } from './address.js'
import { isAuthenticated } from './auth.js'
import { detectBounce } from './bounce.js'
import { composeContent, singleLine, type ResolvedMedia } from './compose.js'
import { tlsReason, toEmailError } from './errors.js'
import { htmlToText } from './html.js'
import { ImapIngress, isAuthError, type ImapMessageMeta } from './imap.js'
import { loadModule } from './loadModule.js'
import { detectAutomated, SenderFloodGuard, type AutomatedReason } from './loop.js'
import { parseEmail, type ParsedAttachment, type ParsedEmail } from './mime.js'
import { stripQuotedReply } from './reply.js'
import { baseSubject, MemoryThreadStore, ThreadTracker, threadOwner, type EmailMailboxCursor } from './threading.js'
import type {
  EmailMediaToken,
  EmailProviderConfig,
  EmailRaw,
  ImapClientLike,
  SmtpMailOptions,
  SmtpSendInfo,
  SmtpTransportLike,
} from './types.js'

const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
const DEFAULT_CACHE_BYTES = 32 * 1024 * 1024
const DEFAULT_FLOOD = { max: 30, windowMs: 3_600_000 }
const DEFAULT_MAX_INBOUND_BYTES = 40 * 1024 * 1024
const MAX_SUPPRESSED = 10_000
/** How far in the future a sender's `Date` header may be (clock skew) before the receive time is used. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000

type ProvisionCallback = (user: string, renew: boolean, callback: (err: Error | null, accessToken?: string, expires?: number) => void) => void

/** nodemailer's token hook. `expires: 1` (the past) makes it ask again at every login. */
function provision(accessToken: () => string | Promise<string>): ProvisionCallback {
  return (_user, _renew, callback) => {
    Promise.resolve().then(accessToken).then(
      (token) => callback(null, token, 1),
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))),
    )
  }
}

/** Why `ingest()` / IMAP processing did not emit a message. */
export type EmailSkipReason = AutomatedReason | 'self' | 'bounce' | 'flood' | 'invalid' | 'too-large' | 'unauthenticated' | 'refused'

/** Result of `EmailProvider.ingest()` — `status` is suitable as an HTTP status. */
export interface EmailIngestResult {
  status: 200 | 400 | 413 | 503
  accepted: boolean
  reason?: EmailSkipReason
}

/**
 * A Message-ID (without brackets) that is safe and meaningful in `In-Reply-To` / `References`:
 * not the synthetic id of mail that had none, and nothing that could break out of `<...>`.
 * As lenient as inbound parsing, so legacy ids without "@" and quoted local parts still thread.
 */
const isPlainMessageId = (id: string): boolean =>
  id.length > 0 && id.length <= 998 && !id.startsWith('synthetic-') && !/[<>\s\u0000-\u001f\u007f]/.test(id)

const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex').slice(0, 32)

/** The message's Message-ID, or a stable synthetic one derived from its bytes. */
const messageIdOf = (email: ParsedEmail, source: Buffer): string => email.messageId ?? `synthetic-${digestOf(source)}`

/** Attachment cache key: content-addressed, so a reused or forged Message-ID never overwrites another message's bytes. */
const cacheKey = (token: Pick<EmailMediaToken, 'messageId' | 'index' | 'digest'>): string =>
  `${token.messageId}#${token.index}#${token.digest}`

function mediaKind(mimetype: string): MediaRef['kind'] {
  if (mimetype.startsWith('image/')) return 'image'
  if (mimetype.startsWith('video/')) return 'video'
  if (mimetype.startsWith('audio/')) return 'audio'
  return 'document'
}

/**
 * Read a local media file. A missing or unreadable path rejects with
 * `UnsupportedContentError` (the fs error as `cause`), like every channel, never a raw ENOENT.
 */
async function readLocalMedia(path: string, kind: OutboundContent['kind']): Promise<Buffer> {
  try {
    return await readFile(path)
  } catch (err) {
    const code = (err as { code?: string }).code
    const shown = path.length > 80 ? `${path.slice(0, 80)}…` : path
    throw Object.assign(
      new UnsupportedContentError(kind, `Email ${kind}: ${JSON.stringify(shown)} is neither an http(s) URL nor a readable file (${code ?? 'read failed'}). Pass a URL, a Buffer or { buffer }.`),
      { cause: err },
    )
  }
}

export class EmailProvider implements IProvider<EmailRaw> {
  readonly id = 'email'
  readonly capabilities: ProviderCapabilities = {
    contentKinds: ['text', 'image', 'video', 'audio', 'voice', 'document', 'sticker', 'location', 'contact', 'buttons', 'list', 'card', 'native'],
    maxMediaBytes: DEFAULT_MAX_ATTACHMENT_BYTES,
    buttons: false,        // degraded to numbered text
    lists: false,          // degraded to numbered text
    polls: false,
    reactions: false,
    edit: false,
    typing: false,
    presence: false,
    readReceipts: false,
    groups: false,
    templates: false,
    interactionsRequireAck: false,
    pushIngress: false,    // owns its IMAP connection; ingest() is an extra seam
    streaming: 'none',   // no live preview: ctx.stream() sends sentence chunks
    forms: 'degraded', // flow().form() asks field by field
  }

  private readonly config: EmailProviderConfig
  private readonly logger: LoggerLike
  private readonly address: string
  private readonly self: string
  private readonly tracker: ThreadTracker
  private readonly flood?: SenderFloodGuard
  private readonly ignore: ReadonlySet<AutomatedReason>
  private readonly loopProtection: boolean
  private readonly maxAttachmentBytes: number
  private readonly cacheLimit: number
  private readonly maxInboundBytes: number
  private readonly http: SecureFetchOptions
  private readonly feed = new InboundFeed<EmailRaw>({ error: (obj, msg) => this.logger.error(obj, msg) })
  private readonly suppressed = new Set<string>()
  private readonly cache = new Map<string, Buffer>()
  private cacheBytes = 0
  private ingress?: ImapIngress
  private transport?: SmtpTransportLike
  private transportPromise?: Promise<SmtpTransportLike>
  private running = false
  /** Last IMAP UID cursor of this instance, reused by the next start(). */
  private imapCursor?: EmailMailboxCursor

  constructor(config: EmailProviderConfig) {
    this.config = config
    const candidate = config.address
      ?? [config.smtp?.user, config.imap?.user].find((u): u is string => !!u && looksLikeAddress(u))
    if (!candidate || !looksLikeAddress(candidate)) {
      throw new ProviderError('EmailProvider requires `address` (the bot mailbox, e.g. "soporte@acme.com")')
    }
    this.address = candidate.trim()
    this.self = normalizeAddress(candidate)
    this.logger = config.logger ?? pino({ level: config.debug ? 'debug' : 'error' })
    this.tracker = new ThreadTracker({
      store: config.threadStore ?? new MemoryThreadStore(),
      mode: config.threading ?? 'thread',
      replyTo: config.replyTo ?? 'same-domain',
    })
    const lp = config.loopProtection
    this.loopProtection = lp !== false
    this.ignore = new Set(lp ? lp.ignore ?? [] : [])
    const floodOpts = lp === false ? false : (lp?.maxPerSender ?? DEFAULT_FLOOD)
    if (floodOpts) this.flood = new SenderFloodGuard(floodOpts)
    this.maxAttachmentBytes = config.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
    this.capabilities.maxMediaBytes = this.maxAttachmentBytes
    // One live IMAP session per mailbox: two replicas would fetch the same unseen mail
    // (IDLE or polling fight over the UID cursor). `ingest(raw)` without IMAP is a push
    // ingress and can fan out to every replica.
    this.capabilities.exclusiveSession = Boolean(config.imap || config.createImapClient)
    this.cacheLimit = Math.max(0, config.attachmentCacheBytes ?? DEFAULT_CACHE_BYTES)
    this.maxInboundBytes = Math.max(1, config.maxInboundBytes ?? DEFAULT_MAX_INBOUND_BYTES)
    this.http = config.http ?? {}
    this.transport = config.smtpTransport
  }

  get selfId(): UserId | null { return this.self }
  get connection(): unknown { return null }

  /* Events ---------------------------------------------------------------- */

  onEvent(listener: (e: InboundEvent<EmailRaw>) => void | Promise<void>): () => void {
    return this.feed.onEvent(listener)
  }

  /** Emit one event; the promise (if any) settles when the bot accepted it, see `InboundFeed`. */
  private fan(e: InboundEvent<EmailRaw>): Promise<void> | undefined {
    return this.feed.emit(e)
  }

  /** Emit an event nobody has to accept (connection changes, statuses, votes). */
  private announce(e: InboundEvent<EmailRaw>): void {
    this.fan(e)?.catch(() => {})
  }

  private emitConnection(state: ConnectionState, reason?: DisconnectReason, detail?: string): void {
    const update: { state: ConnectionState; reason?: DisconnectReason; detail?: { message: string } } = { state }
    if (reason) update.reason = reason
    if (detail) update.detail = { message: detail }
    this.announce({ kind: 'connection', update })
  }

  /* Lifecycle -------------------------------------------------------------- */

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.emitConnection('connecting')
    try {
      if (this.config.smtp?.verify) {
        const transport = await this.getTransport()
        await transport.verify?.()
      }
      if (this.config.imap || this.config.createImapClient) {
        const mailbox = this.config.imap?.mailbox ?? 'INBOX'
        // The UID cursor survives stop()/start(), and a restart when the thread store keeps it.
        const store = this.tracker.store
        const cursorKey = `${this.self}/${mailbox}`
        let resumeFrom = this.imapCursor
        if (!resumeFrom && store.getMailboxCursor) {
          try {
            resumeFrom = await store.getMailboxCursor(cursorKey)
          } catch (err) {
            this.logger.warn({ err }, 'imap cursor could not be loaded; using processExisting')
          }
        }
        this.ingress = new ImapIngress({
          createClient: () => this.createImapClient(),
          mailbox,
          resumeFrom,
          onCursor: async (cursor) => {
            this.imapCursor = cursor
            await store.setMailboxCursor?.(cursorKey, cursor)
          },
          markSeen: this.config.markSeen ?? true,
          processExisting: this.config.processExisting ?? 'unseen',
          maxMessageBytes: this.maxInboundBytes,
          onMessage: async (source, meta) => { await this.handleRaw(source, meta) },
          onState: (state, reason, detail) => {
            if (reason === 'sessionInvalid') this.running = false // no more retries: start() must work again
            this.emitConnection(state, reason, detail)
          },
          retryAuth: typeof this.config.imap?.accessToken === 'function',
          logger: this.logger,
          reconnectBaseMs: this.config.reconnect?.baseMs ?? 1000,
          reconnectMaxMs: this.config.reconnect?.maxMs ?? 60_000,
        })
        await this.ingress.start() // emits `ready` once the mailbox is selected
      } else {
        this.emitConnection('ready')
      }
    } catch (err) {
      this.running = false
      this.ingress = undefined
      const detail = err instanceof Error ? err.message : String(err)
      this.emitConnection('closed', isAuthError(err) ? 'sessionInvalid' : 'transient', detail)
      if (err instanceof ProviderError) throw err
      throw new ProviderError(this.startErrorMessage(err, detail))
    }
  }

  /** An actionable message for a failed IMAP connect / select. */
  private startErrorMessage(err: unknown, detail: string): string {
    if (isAuthError(err)) return `IMAP authentication failed: ${detail}`
    const imap = this.config.imap
    const tls = tlsReason(err)
    if (tls) {
      const where = imap ? ` with ${imap.host}:${imap.port ?? 993}` : ''
      return `IMAP ${tls}${where}: the port probably expects plain text or STARTTLS; set imap.secure: false (implicit TLS is port 993)`
    }
    const e = (typeof err === 'object' && err !== null ? err : {}) as { responseText?: unknown; mailboxMissing?: unknown }
    const server = typeof e.responseText === 'string' && e.responseText ? e.responseText : undefined
    if (e.mailboxMissing === true) {
      return `IMAP mailbox "${imap?.mailbox ?? 'INBOX'}" cannot be selected${server ? ` (${server})` : ''}: check imap.mailbox`
    }
    return `Email provider failed to start: ${detail}${server && !detail.includes(server) ? ` (${server})` : ''}`
  }

  async stop(): Promise<void> {
    const wasRunning = this.running
    this.running = false
    await this.ingress?.stop()
    this.ingress = undefined
    // Close only a transport built from `smtp`, and forget it: a closed nodemailer pool
    // queues mail forever, so the next send after start() builds a fresh one. An
    // injected `smtpTransport` belongs to the caller and stays open.
    if (this.transport && this.transport !== this.config.smtpTransport) {
      const owned = this.transport
      this.transport = undefined
      this.transportPromise = undefined
      try { owned.close?.() } catch { /* ignore */ }
    }
    if (wasRunning) this.emitConnection('closed')
  }

  private async createImapClient(): Promise<ImapClientLike> {
    if (this.config.createImapClient) return this.config.createImapClient()
    const imap = this.config.imap!
    const mod = await loadModule<{ ImapFlow: new (opts: Record<string, unknown>) => ImapClientLike }>('imapflow', 'IMAP inbound')
    const port = imap.port ?? 993
    const accessToken = typeof imap.accessToken === 'function' ? await imap.accessToken() : imap.accessToken
    return new mod.ImapFlow({
      host: imap.host,
      port,
      secure: imap.secure ?? port !== 143,
      auth: accessToken ? { user: imap.user, accessToken } : { user: imap.user, pass: imap.pass },
      logger: false,
      // imapflow re-enters IDLE only after this much inactivity (default 15 s): new mail would wait that long.
      autoIdleDelay: 1000,
      ...imap.options,
    })
  }

  private getTransport(): Promise<SmtpTransportLike> {
    this.transport ??= this.config.smtpTransport
    if (this.transport) return Promise.resolve(this.transport)
    if (!this.config.smtp) {
      return Promise.reject(new ProviderError('EmailProvider cannot send: configure `smtp` (or pass `smtpTransport`)'))
    }
    this.transportPromise ??= (async () => {
      const smtp = this.config.smtp!
      const mod = await loadModule<{ default?: { createTransport(o: Record<string, unknown>): SmtpTransportLike }; createTransport?(o: Record<string, unknown>): SmtpTransportLike }>('nodemailer', 'SMTP outbound')
      const create = mod.default?.createTransport ?? mod.createTransport
      if (!create) throw new ProviderError('nodemailer.createTransport not found')
      const port = smtp.port ?? 465
      const { accessToken } = smtp
      const auth = accessToken
        ? { type: 'OAuth2', user: smtp.user, ...(typeof accessToken === 'function' ? { provisionCallback: provision(accessToken) } : { accessToken }) }
        : smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined
      this.transport = create({ host: smtp.host, port, secure: smtp.secure ?? port === 465, auth, ...smtp.options })
      return this.transport
    })()
    this.transportPromise.catch(() => { this.transportPromise = undefined })
    return this.transportPromise
  }

  /* Inbound ---------------------------------------------------------------- */

  /**
   * Push a raw RFC 822 message (Buffer / string / Uint8Array) — for inbound-mail
   * webhooks (SES, Mailgun "raw MIME", Postfix pipe) or tests. Resolves once the
   * message was classified and the bot accepted it (it never waits for the handlers);
   * `status: 503` with `reason: 'refused'` when it could not (stopped, or its store is
   * down): the sender must deliver it again.
   */
  async ingest(rawEvent: unknown): Promise<EmailIngestResult> {
    let source: Buffer
    if (typeof rawEvent === 'string') source = Buffer.from(rawEvent, 'utf8')
    else if (rawEvent instanceof Uint8Array) source = Buffer.from(rawEvent)
    else return { status: 400, accepted: false, reason: 'invalid' }
    if (source.length > this.maxInboundBytes) return { status: 413, accepted: false, reason: 'too-large' }
    let reason: EmailSkipReason | undefined
    try {
      reason = await this.handleRaw(source)
    } catch (err) {
      if (err instanceof InboundNotAcceptedError) return { status: 503, accepted: false, reason: 'refused' }
      throw err
    }
    return reason ? { status: 200, accepted: false, reason } : { status: 200, accepted: true }
  }

  /** Classify and emit one raw email. Returns the skip reason, or undefined when a message was emitted. */
  private async handleRaw(source: Buffer, meta?: ImapMessageMeta): Promise<EmailSkipReason | undefined> {
    let email: ParsedEmail
    try {
      email = parseEmail(source)
    } catch (err) {
      this.logger.warn({ err, uid: meta?.uid }, 'unparseable email skipped')
      return 'invalid'
    }
    const sender = email.from ? normalizeAddress(email.from.address) : undefined
    if (sender && sender === this.self) {
      this.logger.debug({ uid: meta?.uid }, 'own email skipped')
      return 'self'
    }

    const bounce = detectBounce(email)
    if (bounce) {
      await this.handleBounce(bounce)
      return 'bounce'
    }

    const auth = this.config.requireAuthentication
    if (auth && !isAuthenticated(email, auth.authservId)) {
      this.logger.debug({ uid: meta?.uid }, 'unauthenticated email skipped')
      return 'unauthenticated'
    }

    if (this.loopProtection) {
      const automated = detectAutomated(email)
      if (automated && !this.ignore.has(automated)) {
        this.logger.debug({ uid: meta?.uid, reason: automated }, 'automated email skipped')
        return automated
      }
    }
    if (!sender) return 'invalid'
    if (this.flood && !this.flood.allow(sender)) {
      this.logger.warn({ uid: meta?.uid }, 'sender exceeded the inbound rate cap; email skipped (loop protection)')
      return 'flood'
    }

    const messageId = messageIdOf(email, source)
    let chatId: ChatId
    try {
      chatId = await this.tracker.resolveInbound(email, sender, messageId)
    } catch (err) {
      this.flood?.refund(sender) // it is retried: count it once
      throw err
    }
    try {
      await this.fan({ kind: 'message', message: this.toInbound(email, messageId, chatId, sender, meta) })
    } catch (err) {
      this.flood?.refund(sender) // delivered again: count it once
      throw err
    }
    return undefined
  }

  private toInbound(email: ParsedEmail, messageId: string, chatId: ChatId, sender: string, meta?: ImapMessageMeta): InboundMessage<EmailRaw> {
    const attachments: MediaRef[] = email.attachments.map((a, index) => {
      const token: EmailMediaToken = { messageId, index, digest: digestOf(a.content) }
      if (meta?.uid !== undefined) token.uid = meta.uid
      if (meta?.uidValidity !== undefined) token.uidValidity = meta.uidValidity
      this.cachePut(cacheKey(token), a.content)
      return { kind: mediaKind(a.mimetype), mimetype: a.mimetype, filename: a.filename, size: a.size, token }
    })
    const primaryIndex = email.attachments.findIndex((a: ParsedAttachment) => !a.inline)
    const media = primaryIndex === -1 ? undefined : attachments[primaryIndex]

    const fullText = email.text ?? (email.html ? htmlToText(email.html) : '')
    const stripped = this.config.stripQuotes === false ? fullText.trim() : stripQuotedReply(fullText)
    const body = stripped || (media ? '' : email.subject)
    const type: MessageType = media ? media.kind : 'text'
    // Epoch ms: the Date header, else the IMAP INTERNALDATE, else the receive time (never 0 or NaN).
    // The Date header is written by the sender: one in the future (a wrong clock or a forgery)
    // falls back to the receive time, so it cannot reorder the chat's history.
    const now = Date.now()
    const timestamp = [email.date?.getTime(), meta?.internalDate?.getTime()]
      .find((t) => t !== undefined && Number.isFinite(t) && t > 0 && t <= now + MAX_CLOCK_SKEW_MS) ?? now
    const subject = baseSubject(email.subject)

    const headers: Record<string, string[]> = {}
    for (const [k, v] of email.headers) headers[k] = [...v]
    const raw: EmailRaw = {
      messageId: email.messageId,
      inReplyTo: email.inReplyTo,
      references: email.references,
      subject: email.subject,
      from: email.from,
      to: email.to,
      cc: email.cc,
      replyTo: email.replyTo,
      date: email.date?.toISOString(),
      text: email.text ?? (email.html ? fullText : undefined),
      html: email.html,
      attachments,
      headers,
      uid: meta?.uid,
      mailbox: meta?.mailbox,
    }
    const message: InboundMessage<EmailRaw> = {
      ref: { id: messageId, chatId },
      chat: {
        id: chatId,
        kind: 'dm',
        name: subject || undefined,
        isGroup: false,
        isBroadcast: false,
        platformData: { subject },
      },
      senderInfo: {
        id: sender,
        displayName: email.from?.name,
        username: email.from?.address,
      },
      from: chatId,
      sender,
      chatId,
      senderId: sender,
      isGroup: false,
      isBroadcast: false,
      fromMe: false,
      type,
      body,
      timestamp,
      mentions: [],
      raw,
    }
    if (media) message.media = media
    if (email.inReplyTo) message.quoted = { ref: { id: email.inReplyTo, chatId } }
    return message
  }

  /**
   * Act on a bounce only when it reports a message the bot sent, for that
   * message's recipient (and legacy bounces only from MAILER-DAEMON /
   * postmaster). Anything else is a forgery or noise and is dropped silently.
   */
  private async handleBounce(bounce: NonNullable<ReturnType<typeof detectBounce>>): Promise<void> {
    const original = bounce.originalMessageId
    const chatId = original ? await this.tracker.outboundChat(original) : undefined
    const thread = chatId ? await this.tracker.store.getThread(chatId) : undefined
    if (!original || !chatId || !thread || (bounce.format === 'legacy' && !bounce.systemSender)) {
      this.logger.debug({ format: bounce.format }, 'bounce for a message the bot did not send ignored')
      return
    }
    const recipients = new Set([normalizeAddress(thread.counterpart.address), threadOwner(thread)])
    for (const r of bounce.recipients) {
      if (!recipients.has(r.address)) continue
      if (r.permanent && (this.config.suppressBounced ?? true)) this.suppress(r.address)
      if (r.action !== 'failed' && !r.permanent) continue // delayed / relayed: informational only
      const error: { code?: string; message?: string } = {}
      if (r.status) error.code = r.status
      if (r.diagnostic) error.message = r.diagnostic
      this.announce({
        kind: 'status',
        status: {
          ref: { id: original, chatId },
          status: 'failed',
          recipient: r.address,
          error,
          timestamp: Date.now(),
        },
      })
    }
    this.logger.debug({ recipients: bounce.recipients.length }, 'bounce processed')
  }

  private suppress(address: string): void {
    this.suppressed.delete(address)
    this.suppressed.add(address)
    while (this.suppressed.size > MAX_SUPPRESSED) {
      const oldest = this.suppressed.values().next().value
      if (oldest === undefined) break
      this.suppressed.delete(oldest)
    }
  }

  /* Suppression ------------------------------------------------------------ */

  /** True when `address` hard-bounced and sends to it are refused. */
  isSuppressed(address: string): boolean {
    return this.suppressed.has(normalizeAddress(address))
  }

  /** Allow sending to a previously bounced address again. */
  unsuppress(address: string): void {
    this.suppressed.delete(normalizeAddress(address))
  }

  /** Addresses currently suppressed after a hard bounce (normalized). */
  suppressedAddresses(): string[] {
    return [...this.suppressed]
  }

  /* Media ------------------------------------------------------------------ */

  private cachePut(key: string, content: Buffer): void {
    const previous = this.cache.get(key)
    if (previous) {
      this.cache.delete(key)
      this.cacheBytes -= previous.length
    }
    if (content.length > this.cacheLimit) return
    this.cache.set(key, content)
    this.cacheBytes += content.length
    while (this.cacheBytes > this.cacheLimit) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cacheBytes -= this.cache.get(oldest)?.length ?? 0
      this.cache.delete(oldest)
    }
  }

  /**
   * Durable media: the attachment is located by Message-ID + index + digest (plus the IMAP
   * UID and UIDVALIDITY when known), all JSON and credential-free; a replay refetches it
   * from the mailbox while the UID still holds the same bytes.
   */
  serializeMediaRef(ref: MediaRef): SerializedMediaRef | undefined {
    const token = ref.token as Partial<EmailMediaToken> | undefined
    if (!token || typeof token.messageId !== 'string' || token.messageId === '' || token.messageId.length > 998) return undefined
    if (!Number.isInteger(token.index) || (token.index as number) < 0) return undefined
    if (typeof token.digest !== 'string' || !/^[0-9a-f]{8,128}$/i.test(token.digest)) return undefined
    const index = token.index as number
    const data: Record<string, JsonValue> = { messageId: token.messageId, index, digest: token.digest }
    if (Number.isInteger(token.uid) && (token.uid as number) >= 0) data.uid = token.uid as number
    if (typeof token.uidValidity === 'string' && token.uidValidity !== '' && token.uidValidity.length <= 64) data.uidValidity = token.uidValidity
    return { v: 1, data }
  }

  /** Forget the threads of a person: their address, subject and Message-ID chain (`bot.deleteSubject()`). */
  async eraseSubject({ ids, chatIds }: SubjectRef): Promise<number> {
    const { store } = this.tracker
    let erased = 0
    for (const chatId of new Set([...chatIds, ...ids])) {
      if (store.deleteThread) {
        if (await store.deleteThread(chatId)) erased++
      } else if (await store.getThread(chatId)) {
        throw new Error('the configured threadStore has no deleteThread(): this thread was not erased')
      }
    }
    return erased
  }

  /** Rebuild a journaled attachment reference. @throws {ProviderError} on an invalid or unknown-version value. */
  rehydrateMediaRef(stored: SerializedMediaRef, ref: Omit<MediaRef, 'token'>): MediaRef {
    const data = stored?.v === 1 && typeof stored.data === 'object' && stored.data !== null && !Array.isArray(stored.data)
      ? stored.data as Record<string, unknown>
      : undefined
    const messageId = data?.messageId
    const index = data?.index
    const digest = data?.digest
    if (typeof messageId !== 'string' || messageId === '' || messageId.length > 998) throw new ProviderError('Invalid email media reference')
    if (!Number.isInteger(index) || (index as number) < 0) throw new ProviderError('Invalid email media reference')
    if (typeof digest !== 'string' || !/^[0-9a-f]{8,128}$/i.test(digest)) throw new ProviderError('Invalid email media reference')
    const token: EmailMediaToken = { messageId, index: index as number, digest }
    if (Number.isInteger(data!.uid) && (data!.uid as number) >= 0) token.uid = data!.uid as number
    if (typeof data!.uidValidity === 'string' && data!.uidValidity !== '' && data!.uidValidity.length <= 64) token.uidValidity = data!.uidValidity
    return { ...ref, token }
  }

  async downloadMedia(ref: MediaRef): Promise<Buffer> {
    const token = ref.token as Partial<EmailMediaToken> | undefined
    if (!token || typeof token.messageId !== 'string' || typeof token.index !== 'number') {
      throw new ProviderError('Not an EmailProvider media reference')
    }
    if (typeof token.digest !== 'string') throw new ProviderError('Not an EmailProvider media reference')
    const cached = this.cache.get(cacheKey({ messageId: token.messageId, index: token.index, digest: token.digest }))
    if (cached) return cached
    if (typeof token.uid === 'number' && this.ingress) {
      // The UID must still hold the same message: same UIDVALIDITY, same Message-ID, same bytes.
      const validity = typeof token.uidValidity === 'string' ? token.uidValidity : undefined
      const source = await this.ingress.fetchSource(token.uid, validity)
      if (source) {
        const parsed = parseEmail(source)
        const attachment = parsed.attachments[token.index]
        if (attachment && messageIdOf(parsed, source) === token.messageId && digestOf(attachment.content) === token.digest) {
          return attachment.content
        }
      }
    }
    throw new ProviderError('Email attachment is no longer available (evicted from cache and not refetchable)')
  }

  private async resolveMedia(source: MediaSource, kind: OutboundContent['kind']): Promise<ResolvedMedia> {
    if (typeof source === 'string') {
      if (/^https?:\/\//i.test(source)) return this.fetchUrl(source, kind)
      return { content: await readLocalMedia(source, kind), filename: basename(source) }
    }
    if (Buffer.isBuffer(source)) return { content: source }
    if ('url' in source) return this.fetchUrl(source.url, kind)
    if ('buffer' in source) return { content: source.buffer }
    if ('path' in source) return { content: await readLocalMedia(source.path, kind), filename: basename(source.path) }
    if ('stream' in source) {
      const chunks: Buffer[] = []
      let total = 0
      for await (const c of source.stream as AsyncIterable<Buffer | string>) {
        const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c)
        total += chunk.length
        if (total > this.maxAttachmentBytes) throw new PayloadTooLargeError(`Attachment exceeds ${this.maxAttachmentBytes} bytes`)
        chunks.push(chunk)
      }
      return { content: Buffer.concat(chunks) }
    }
    throw new UnsupportedContentError(kind, 'EmailProvider does not support native media sources')
  }

  private async fetchUrl(url: string, kind: OutboundContent['kind']): Promise<ResolvedMedia> {
    try {
      const { response, body, url: finalUrl } = await secureFetch(url, { maxBytes: this.maxAttachmentBytes, ...this.http })
      if (!response.ok) throw new ProviderError(`Fetching ${kind} attachment failed: HTTP ${response.status}`)
      const last = finalUrl.pathname.split('/').filter(Boolean).pop()
      let filename: string | undefined
      try { filename = last ? decodeURIComponent(last) : undefined } catch { filename = last }
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || undefined
      return { content: body, filename, contentType }
    } catch (err) {
      if (err instanceof SecureHttpError && err.code === 'RESPONSE_TOO_LARGE') throw new PayloadTooLargeError(err.message)
      if (err instanceof ProviderError) throw err
      throw new ProviderError(`Fetching ${kind} attachment failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /* Outbound --------------------------------------------------------------- */

  async send(chatId: ChatId, content: OutboundContent, options?: SendOptions): Promise<SendResult<EmailRaw>> {
    const thread = await this.tracker.store.getThread(chatId)
    let to: EmailAddress
    if (thread) to = thread.counterpart
    else if (looksLikeAddress(chatId)) to = { address: chatId.trim() }
    else if (!chatId.startsWith('thread:') && chatId.includes('@')) {
      throw new RecipientUnreachableError(chatId, `"${singleLine(chatId).slice(0, 200)}" is not a valid single email address (user@domain.tld); send to one address (use native cc/bcc for more recipients)`)
    }
    else throw new RecipientUnreachableError(chatId, `Unknown email thread "${singleLine(chatId).slice(0, 200)}" (thread state lost or never seen; persist it with threadStore: cursorThreadStore(store))`)
    // A stored counterpart comes from a thread store (maybe a custom or tampered one): never hand
    // whitespace or control characters to the SMTP envelope.
    if (typeof to?.address !== 'string' || !to.address.includes('@') || hasUnsafeAddressChars(to.address.trim())) {
      throw new RecipientUnreachableError(chatId, 'The thread recipient is not a single plain email address')
    }
    if (this.suppressed.has(normalizeAddress(to.address))) {
      throw new RecipientUnreachableError(chatId, 'Recipient address hard-bounced; call unsuppress() to retry')
    }

    const composed = await composeContent(content, (src, kind) => this.resolveMedia(src, kind))
    const attachments = composed.attachments
    const total = attachments.reduce((n, a) => n + a.content.length, 0)
    if (total > this.maxAttachmentBytes) {
      throw new PayloadTooLargeError(`Attachments total ${total} bytes; limit is ${this.maxAttachmentBytes}`)
    }

    const pd = options?.platformData ?? {}
    // Inbound subjects/names are RFC 2047-decoded and may carry CR/LF: never let them reach a header raw.
    const subject = singleLine((typeof pd.subject === 'string' && pd.subject)
      || composed.overrides.subject
      || (thread?.subject ? `Re: ${thread.subject}` : this.config.defaultSubject ?? '(no subject)'))
    const id = `${randomUUID()}@${domainOf(this.address) ?? 'botmesh.local'}`
    // Only real Message-IDs go into threading headers: not the synthetic id of mail that had
    // none, and not an arbitrary quoted id handed in by the application.
    const quotedId = options?.quoted?.id
    const inReplyTo = [quotedId, thread?.lastMessageId].find((v): v is string => typeof v === 'string' && isPlainMessageId(v))
    const refs = (thread?.references ?? []).filter(isPlainMessageId)
    if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo)

    // Native headers never override the provider's own (protected names are dropped in composeContent).
    const headers: Record<string, string> = { ...composed.overrides.headers }
    if (this.config.autoSubmitted !== false) {
      headers['Auto-Submitted'] = this.config.autoSubmitted ?? 'auto-replied'
      headers['X-Auto-Response-Suppress'] = 'All'
    }

    const mail: SmtpMailOptions = {
      from: this.config.fromName ? { name: singleLine(this.config.fromName), address: this.address } : { address: this.address },
      to: to.name ? { name: singleLine(to.name), address: to.address } : { address: to.address },
      subject,
      text: composed.overrides.text ?? composed.text,
      messageId: `<${id}>`,
      headers,
    }
    const html = (typeof pd.html === 'string' ? pd.html : undefined) ?? composed.overrides.html ?? composed.html
    if (html) mail.html = html
    if (attachments.length) mail.attachments = attachments
    if (inReplyTo) mail.inReplyTo = `<${inReplyTo}>`
    if (refs.length) mail.references = refs.map((r) => `<${r}>`)
    if (composed.overrides.cc) mail.cc = composed.overrides.cc
    if (composed.overrides.bcc) mail.bcc = composed.overrides.bcc

    const transport = await this.getTransport()
    let info: SmtpSendInfo
    try {
      info = await transport.sendMail(mail)
    } catch (err) {
      const tls = tlsReason(err)
      if (tls) {
        const smtp = this.config.smtp
        const where = smtp ? ` with ${smtp.host}:${smtp.port ?? 465}` : ''
        throw new ProviderError(`SMTP ${tls}${where}: the port probably expects plain text or STARTTLS; set smtp.secure: false (implicit TLS is port 465)`)
      }
      throw toEmailError(err, chatId)
    }
    if (info.rejected?.length && !info.accepted?.length) {
      throw new RecipientUnreachableError(chatId, `SMTP server rejected the recipient${info.response ? `: ${info.response}` : ''}`)
    }
    try {
      await this.tracker.recordOutbound(chatId, id, thread ? undefined : { counterpart: to, subject: baseSubject(subject) })
    } catch (err) {
      // The email is out: rejecting would make the caller (or the durable outbox) send it twice.
      this.logger.error({ err }, 'email sent, but its thread state could not be saved; a reply may open a new thread')
    }
    return { ref: { id, chatId } }
  }
}
