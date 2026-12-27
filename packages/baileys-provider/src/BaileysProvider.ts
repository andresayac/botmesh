/**
 * BaileysProvider — WhatsApp transport implementing {@link IProvider} v2.
 *
 * Owns the Baileys socket lifecycle (connect, QR/pairing, reconnect), translates
 * every Baileys event into a normalized {@link InboundEvent}, maps outbound
 * {@link OutboundContent} to Baileys content, and resolves LID/PN identity
 * internally so core never sees a WhatsApp concept.
 */

import { basename } from 'node:path'
import { Boom } from '@hapi/boom'
import NodeCache from '@cacheable/node-cache'
import makeWASocket, {
  AuthFileCorruptError,
  type AnyMessageContent,
  type BaileysEventMap,
  type GroupParticipant,
  type WAMessage,
  type proto,
  type WAMessageKey,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  toNumber,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import { toBaileysLogger, type BaileysLogger } from './logger.js'

import type {
  ChatId,
  DisconnectReason,
  IProvider,
  InboundEvent,
  LoggerLike,
  MediaRef,
  MessageRef,
  OutboundContent,
  ProviderCapabilities,
  SendOptions,
  SendResult,
  SerializedMediaRef,
  UserId,
} from '@botmesh/core'
import {
  MediaTooLargeError,
  ProviderError,
  RateLimitedError,
  RecipientUnreachableError,
  UnsupportedContentError,
  PayloadTooLargeError,
  parseDuration,
} from '@botmesh/core'
import { InboundFeed, type SessionStore } from '@botmesh/core/spi'
import { classifyDisconnect, backoffDelay, resolveReconnectPolicy, type ReconnectPolicy } from './reconnect.js'
import { putBounded } from './boundedMap.js'
import { downloadInboundMedia } from './mediaDownload.js'
import type { InboundMediaConfig } from './MediaProcessor.js'
import { assertBrowserConfig, resolveBrowser, type BrowserConfig } from './browser.js'
import { IdentityStore, canonicalKey, type IdentityKey } from './identity.js'
import { normalize, isLidUser, isPnUser } from './jid.js'
import {
  PollTracker, POLL_CACHE_MAX, decryptVote, fromStoredPoll, pollCreationOf, pollUpdateOf, recordVote, tally, toStoredPoll,
  type TrackedPoll,
} from './polls.js'
import { createGroups } from './groups.js'
import type { BaileysAuthState, BaileysGroups, BaileysNativeMessage, BaileysSocket, PollStore } from './types.js'
import { contextInfoOf, editedMessageOf, editProtocolKey, encryptedEditTarget, isStatusPost, isSystemMessage, openedEdit, toInbound, toInteraction } from './toInbound.js'
import { parseBaileysMediaRef, serializeBaileysMediaRef } from './mediaRef.js'
import { isRevoke, statusOfReceipt, statusOfUpdate } from './receipts.js'
import { toCallEvent } from './toCallEvent.js'
import { toOutbound } from './toOutbound.js'
import type { InteractiveMode } from './types.js'
import type { RemoteMediaConfig } from './MediaProcessor.js'
import { RateLimiter, type RateLimitConfig } from './RateLimiter.js'
import {
  assertSessionDirectorySafe,
  removeSessionDirectory,
  resolveSessionDirectory,
} from './sessionPath.js'
import { SessionTakenOverError, StoredSession } from './storedSession.js'

const LID_CACHE_MAX = 2000
const MSG_CACHE_MAX = 2000
/** Longest wait on stop() for the socket to close, and then for the session's last writes. */
const SETTLE_MS = 5_000
/** LID lookups per message for mentioned users (the quoted author is always looked up). */
const MAX_MENTION_LOOKUPS = 64

/** Terminal/file QR rendering options. */
export interface QrConfig {
  terminal?: boolean
  /**
   * Write the QR as a PNG. `true` → `<session>.qr.png` in the CWD; a string sets
   * an explicit output path (recommended — the CWD default is often not writable
   * or not where you expect). Write errors are logged, never thrown.
   */
  file?: boolean | string
  small?: boolean
  handler?: (qr: string) => void | Promise<void>
}

/** Configuration for the WhatsApp (Baileys) transport. */
export interface BaileysProviderConfig {
  /** Name of the session: its folder in `sessionsDir`, or its name in `sessionStore`. Default `'default'`. */
  session?: string
  /** Folder that holds the session folders. Default `'./sessions'`. Not with `sessionStore`. */
  sessionsDir?: string
  /**
   * Keep the session in a database instead of a folder: `store.sessions()` of
   * `@botmesh/postgres-store`, `mysql-store`, `sqlite-store` or `redis-store`. The store must be
   * started before the provider; the bot does it when it is the bot's own `store`.
   *
   * Only one process can use a session. The last one that starts takes it over; the previous one
   * closes its connection and emits `closed` with the reason `sessionTakenOver`.
   *
   * To move an existing folder use {@link importSession}; to encrypt the values,
   * {@link encryptSessionStore}.
   */
  sessionStore?: SessionStore
  /**
   * Browser identity advertised in the WhatsApp Web handshake. Leave it unset
   * (recommended): Baileys >= 7.0.0-rc14 then uses its own default,
   * `Browsers.macOS('Chrome')`. A preset advertises Chrome on that OS. A custom
   * `[os, browserName, osVersion]` tuple is passed through verbatim and logged
   * as a warning: since late July 2026 WhatsApp closes non-standard clients
   * with 428 "Connection Terminated" before the QR.
   */
  browser?: BrowserConfig
  markOnlineOnConnect?: boolean
  syncFullHistory?: boolean
  ignoreNewsletters?: boolean
  ignoreBroadcasts?: boolean
  /**
   * Reconnect after a transient close. `false` never reconnects; `true` (default) uses
   * the default policy; an object tunes it: `{ maxAttempts (10), baseMs (1000), capMs (30000) }`
   * (exponential backoff from `baseMs`, capped at `capMs`, giving up after `maxAttempts`).
   */
  reconnect?: boolean | ReconnectPolicy
  /**
   * Message edits (a user editing a message they sent): `'deliver'` (default) emits them
   * as messages that keep the ORIGINAL `ref.id` with the new text (`isEditedMessage()`
   * tells them apart); `'ignore'` drops them. Only text edits are delivered, and only of a
   * message this process has seen (its message cache), sent in the same chat by the user who
   * sends the edit; any other edit is dropped.
   */
  editedMessages?: 'deliver' | 'ignore'
  /**
   * Delivery and read receipts of the bot's messages (`bot.on('status')`, and `status` of the
   * stored message). `'direct'` (default) reports 1:1 chats; `'all'` adds one event per member
   * and message in groups, which in a big group is a lot; `'off'` reports neither. A send
   * WhatsApp refuses after accepting it is always reported, as `failed`.
   */
  receipts?: 'off' | 'direct' | 'all'
  /**
   * Messages people sent while the bot was disconnected, which WhatsApp hands over on
   * reconnect. `'deliver'` (default) processes them like any other message if they are at most
   * 24 hours old; `{ maxAge }` sets another limit (`'2h'`, or milliseconds) and `'drop'` ignores them.
   */
  offlineMessages?: 'deliver' | 'drop' | { maxAge: number | string }
  /**
   * How `buttons`, `list` and `card` content is sent. `'text'` (default): numbered text.
   * `'native'`: real WhatsApp buttons and lists, and `capabilities.buttons` / `lists` are `true`;
   * what WhatsApp cannot show (more than 10 replies or 3 links) still goes out as numbered text.
   */
  interactive?: InteractiveMode
  qr?: QrConfig
  /**
   * The bot's phone number (international format, e.g. `'+57 300 123 4567'`): log in with
   * a pairing code (entered on the phone under Linked devices → Link with phone number)
   * instead of scanning the QR. The code arrives as the `authPayload` of the
   * `'authenticating'` connection event (`bot.on('qr')`). Only the digits count; an empty or
   * blank string means QR mode; any other value without 6-15 digits throws a `TypeError`.
   */
  pairingPhoneNumber?: string
  /**
   * @deprecated Renamed to {@link BaileysProviderConfig.pairingPhoneNumber} (the value is the
   * bot's phone number, not a code). Same meaning; removal planned for v3. Passing both with
   * different numbers throws a `TypeError`.
   */
  pairingCode?: string
  /**
   * Persistence for polls, so votes cast after a restart can still be
   * decrypted and tallied (vote decryption needs each poll's secret). Without
   * it, only polls seen by the running process are known (a bounded in-memory
   * cache of {@link POLL_CACHE_MAX} polls). See {@link PollStore}.
   */
  pollStore?: PollStore
  /** Anti-ban outbound pacing. */
  rateLimit?: RateLimitConfig
  /**
   * How outbound `{ url }` media is fetched. By default the provider downloads
   * it through `@botmesh/http` (redirects vetted, private hosts refused, 64 MiB
   * cap) instead of letting Baileys follow redirects blindly. See
   * {@link RemoteMediaConfig}.
   */
  remoteMedia?: RemoteMediaConfig
  /** Limits of the media users send, downloaded by `downloadMedia()` / `loadMediaOf()`. */
  inboundMedia?: InboundMediaConfig
  /**
   * Durable inbox (`BotConfig.durability`): which media references may be journaled so a
   * replayed message can still download its media. By default every media message is except
   * view-once media, whose key is never written to a journal; `{ viewOnce: true }` journals
   * those too. Turn journaling off for every media with `durability.inbox.mediaRefs: false`.
   */
  durableMedia?: { viewOnce?: boolean }
  /**
   * @deprecated Pass a `logger` (any `LoggerLike`, e.g. `pino({ level: 'debug' })`) instead.
   * Only sets the level of the default logger (`'debug'` instead of `'error'`) and is ignored
   * when `logger` is set. Removal planned for v3.
   */
  debug?: boolean
  /** Any`LoggerLike` (pino, `console`, your own). Baileys itself receives a `BaileysLogger` adapter (see {@link toBaileysLogger}). */
  logger?: LoggerLike
}

/**
 * The digits of a pairing phone number (E.164: a country code plus subscriber number,
 * at most 15 digits), or `undefined` for QR mode. An empty or blank value (e.g. an
 * unset `WA_PAIRING_NUMBER=` env var) means QR mode, as it always did.
 */
function pairingNumber(value: string | undefined, option: string): string | undefined {
  if (value === undefined || (typeof value === 'string' && value.trim() === '')) return undefined
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : ''
  if (digits.length < 6 || digits.length > 15) {
    throw new TypeError(
      `BaileysProvider: ${option} must be the bot's phone number in international format (country code + number, 6-15 digits), e.g. '+57 300 123 4567'`,
    )
  }
  return digits
}

/**
 * The pairing phone digits from `pairingPhoneNumber` or its deprecated alias `pairingCode`.
 * Both set to different numbers is a configuration mistake and throws.
 */
function resolvePairingPhone(config: BaileysProviderConfig): string | undefined {
  const canonical = pairingNumber(config.pairingPhoneNumber, 'pairingPhoneNumber')
  const legacy = pairingNumber(config.pairingCode, 'pairingCode')
  if (canonical !== undefined && legacy !== undefined && canonical !== legacy) {
    throw new TypeError('BaileysProvider: pairingCode is a deprecated alias of pairingPhoneNumber and names another number; pass only pairingPhoneNumber')
  }
  return canonical ?? legacy
}

/** The error of a session file Baileys cannot read, saying what to do; `undefined` for any other error. */
function corruptSession(err: unknown): Error | undefined {
  if (!(err instanceof AuthFileCorruptError)) return undefined
  const wrapped = new ProviderError(
    `BaileysProvider: the session file ${basename(err.path)} is damaged and has no valid backup copy. ` +
      'Nothing was deleted: restore the session folder from a backup, or remove it to pair the device again.',
  )
  wrapped.cause = err
  return wrapped
}

/** Ids are chosen by the sending client: `fromMe` keeps someone else's message from taking the place of one of the bot's. */
const cacheKey = (k: WAMessageKey) => `${k.remoteJid}:${k.id}${k.fromMe ? ':me' : ''}`

/** One edit waiting for its decrypted text: the edited message plus who edits it. */
const editKey = (k: WAMessageKey, id: string) => `${cacheKey({ ...k, id })}:${k.participant ?? ''}`

/**
 * The Baileys key of a message ref: the native `WAMessage` key when the ref came
 * from this provider, otherwise one rebuilt from the ref (e.g. a ref read back
 * from a store, whose `native` did not survive serialisation).
 */
function keyOfRef(ref: MessageRef, fromMe = false): WAMessageKey {
  const native = ref.native as { key?: WAMessageKey } | undefined
  if (native && typeof native === 'object' && native.key?.id) return native.key
  return { remoteJid: ref.chatId, id: ref.id, fromMe }
}

/**
 * Map a raw error thrown by `sock.sendMessage` to a typed {@link ProviderError},
 * so callers can `catch (e instanceof RateLimitedError)` portably across
 * transports. Unknown errors are wrapped in a generic ProviderError (with the
 * original attached as `cause`) rather than leaking a Baileys/Boom internal.
 */
export function mapSendError(err: unknown, chatId: ChatId): ProviderError {
  if (err instanceof ProviderError) return err
  const boom = err instanceof Boom ? err : undefined
  const status = boom?.output?.statusCode
  const message = err instanceof Error ? err.message : String(err)

  if (status === 429) {
    const retryAfter = Number(boom?.output?.headers?.['retry-after']) * 1000
    return new RateLimitedError(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 1000, message)
  }
  if (status === 413 || /too large|payload.*large|exceeds/i.test(message)) {
    return new PayloadTooLargeError(message)
  }
  if (status === 403 || status === 401 || /forbidden|not-authorized|unauthorized|blocked/i.test(message)) {
    return new RecipientUnreachableError(chatId, message)
  }
  const wrapped = new ProviderError(message || 'Baileys send failed')
  ;(wrapped as { cause?: unknown }).cause = err
  return wrapped
}

/** Content whose text can mention people (`SendOptions.mentions`). */
const MENTION_KINDS = new Set<OutboundContent['kind']>(['text', 'image', 'video', 'document', 'buttons', 'list', 'card'])

/** Encrypted edits waiting for their decrypted text. */
const MAX_ENCRYPTED_EDITS = 200
const GROUP_ADMINS_TTL_MS = 60_000
const MAX_GROUP_ADMINS = 500

/** How old a message received while disconnected may be with `offlineMessages: 'deliver'`. */
const OFFLINE_MAX_AGE_MS = 24 * 60 * 60_000

/** Wait for `work`, at most `ms`. Never rejects. */
async function within(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work.catch(() => undefined), new Promise((resolve) => { timer = setTimeout(resolve, ms) })])
  clearTimeout(timer)
}

/**
 * WhatsApp Web transport over Baileys. Native values (`raw`, `ref.native`, `socket`,
 * `auth`) are typed as opaque `unknown` aliases: their shape belongs to the pinned Baileys
 * release candidate, not to this package's API.
 */
export class BaileysProvider implements IProvider<BaileysNativeMessage> {
  readonly id = 'baileys'
  readonly capabilities: ProviderCapabilities
  /**
   * Group administration: members, admins, settings, invite links and join requests.
   * WhatsApp-only, so it is not part of `IProvider`; `@botmesh/moderation` uses it to kick.
   */
  readonly groups: BaileysGroups = createGroups({
    socket: () => {
      if (!this.sock) throw new ProviderError('Provider not connected')
      return this.sock
    },
    acquire: (chatId) => this.rateLimiter.acquire(chatId),
    canonicalId: (jid, alt) => this.canonicalId(jid, alt),
    forms: (...jids) => this.jidCandidates(...jids),
  })

  private readonly config: BaileysProviderConfig
  private readonly offlineMaxAgeMs: number
  private readonly logger: LoggerLike
  /** The logger handed to Baileys (`makeWASocket`, the signal key store, media downloads). */
  private readonly waLogger: BaileysLogger
  private sock: ReturnType<typeof makeWASocket> | null = null
  private readonly encryptedEdits = new Map<string, { message: WAMessage; target: proto.IMessageKey; type: BaileysEventMap['messages.upsert']['type'] }>()
  /** Baileys keeps the count across reconnects and never resets it, so entries must expire. */
  private msgRetryCounterCache = new NodeCache({ stdTTL: 3600, useClones: false })
  private authState: Awaited<ReturnType<typeof useMultiFileAuthState>> | null = null
  private version: [number, number, number] = [0, 0, 0]
  /** The session opened in `config.sessionStore` (never set with a folder). */
  private stored: StoredSession | null = null
  /** Tail of the session openings: two start() calls must claim in the order they were made. */
  private opening: Promise<unknown> = Promise.resolve()
  /** The next start() is an automatic reconnect: it must not claim a session somebody took over. */
  private resuming = false
  private reconnectPending = false
  /** Timer of the scheduled reconnect, cleared by stop() so it never outlives the session. */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private isShuttingDown = false
  private pairingCodeRequested = false
  private lidCache = new Map<string, string>()
  private msgCache = new Map<string, WAMessage>()
  /** Admins of the groups where a deletion had to be checked ({@link adminsOf}). */
  private groupAdmins = new Map<string, { at: number; jids: Promise<string[]> }>()
  /** Polls seen by this process (sent or received), so their votes can be decrypted. */
  private polls = new PollTracker(POLL_CACHE_MAX)
  /** One pending {@link PollStore} read per poll id, shared by concurrent votes. */
  private pollLoads = new Map<string, Promise<TrackedPoll | undefined>>()
  /** Tail of each poll's save chain, so writes reach the store in order. */
  private pollSaves = new Map<string, Promise<void>>()
  private identity = new IdentityStore()
  /** Call id → group JID of group calls in progress (see {@link toCallEvent}). */
  private callGroups = new Map<string, string>()
  private rateLimiter: RateLimiter
  private readonly feed = new InboundFeed<BaileysNativeMessage>({ error: (obj, msg) => this.logger.error(obj, msg) })
  /** Bumped by start()/stop(): a start() that sees it change while awaiting gives up. */
  private generation = 0
  /** Sockets replaced by a newer start(); their late events are ignored. */
  private retired = new WeakSet<object>()
  /** Digits of `config.pairingPhoneNumber` (or its alias `pairingCode`), or undefined for QR mode. */
  private readonly pairingPhone: string | undefined
  /** The validated reconnect policy (`config.reconnect`). */
  private readonly reconnectPolicy: Required<ReconnectPolicy>

  constructor(config: BaileysProviderConfig = {}) {
    this.config = config
    if (config.interactive !== undefined && config.interactive !== 'text' && config.interactive !== 'native') {
      throw new TypeError(`BaileysProvider: interactive must be 'text' or 'native', got ${JSON.stringify(config.interactive)}`)
    }
    const native = config.interactive === 'native'
    this.capabilities = {
      contentKinds: ['text', 'image', 'video', 'audio', 'voice', 'document', 'sticker', 'location', 'contact', 'poll', 'reaction', 'buttons', 'list', 'card', 'native'],
      maxTextLength: 65536,
      buttons: native, lists: native, polls: true, reactions: true, edit: true,
      typing: true, presence: true, readReceipts: true, groups: true, templates: false,
      interactionsRequireAck: false, pushIngress: false,
      exclusiveSession: true, // one WhatsApp Web socket per session: with N replicas only the elected one connects
      streaming: 'none', // no live preview: ctx.stream() sends sentence chunks with typing
      forms: 'degraded', // flow().form() asks field by field
      textFormat: 'whatsapp', // WhatsApp markup: *bold* _italic_ ~strike~
    }
    this.logger = config.logger ?? pino({
      level: config.debug ? 'debug' : 'error',
    })
    this.waLogger = toBaileysLogger(this.logger)
    this.rateLimiter = new RateLimiter(config.rateLimit)
    // Validate eagerly, before any filesystem or network operation.
    resolveSessionDirectory(this.config.sessionsDir, this.config.session)
    if (config.sessionStore !== undefined) {
      if (typeof config.sessionStore?.claim !== 'function' || typeof config.sessionStore.write !== 'function') {
        throw new TypeError('BaileysProvider: sessionStore must be a session store, for example `store.sessions()`')
      }
      if (config.sessionsDir !== undefined) throw new TypeError('BaileysProvider: set either sessionsDir or sessionStore, not both')
    }
    assertBrowserConfig(config.browser)
    this.pairingPhone = resolvePairingPhone(config)
    this.reconnectPolicy = resolveReconnectPolicy(config.reconnect)
    if (config.editedMessages !== undefined && config.editedMessages !== 'deliver' && config.editedMessages !== 'ignore') {
      throw new TypeError(`BaileysProvider: editedMessages must be 'deliver' or 'ignore', got ${JSON.stringify(config.editedMessages)}`)
    }
    if (config.receipts !== undefined && !['off', 'direct', 'all'].includes(config.receipts)) {
      throw new TypeError(`BaileysProvider: receipts must be 'off', 'direct' or 'all', got ${JSON.stringify(config.receipts)}`)
    }
    const offline = config.offlineMessages ?? 'deliver'
    if (offline !== 'deliver' && offline !== 'drop' && (typeof offline !== 'object' || offline === null)) {
      throw new TypeError(`BaileysProvider: offlineMessages must be 'deliver', 'drop' or { maxAge }, got ${JSON.stringify(offline)}`)
    }
    this.offlineMaxAgeMs = offline === 'drop' ? -Infinity : offline === 'deliver' ? OFFLINE_MAX_AGE_MS : parseDuration(offline.maxAge)
    if (Array.isArray(config.browser)) {
      this.logger.warn(
        { browser: config.browser },
        'custom browser tuple overrides the Baileys default (macOS Chrome) handshake; WhatsApp may close the connection with 428 before the QR',
      )
    }
  }

  get connection(): unknown | null { return this.sock }
  /**
   * The bot's canonical id: its normalised PN (`creds.me.id` without the device
   * suffix), the same id its own reactions and votes carry. Core matches
   * `groupMode: 'mentions'` against it, and mentions are canonical too.
   */
  get selfId(): UserId | null {
    return this.self().id || null
  }
  /**
   * The live Baileys socket, or `null` before `start()` and after `stop()`. Opaque
   * (`unknown`): use `socketOf(provider)` from `@botmesh/baileys/internal` for a typed
   * handle. Whatever you do on it bypasses the rate limiter and the error mapping.
   */
  get socket(): BaileysSocket | null { return this.sock }
  /**
   * The auth state Baileys loaded for the session. Opaque (`unknown`): use
   * `authStateOf(provider)` from `@botmesh/baileys/internal` for a typed handle.
   * @throws {Error} before `start()`.
   */
  get auth(): BaileysAuthState {
    if (!this.authState) throw new Error('Provider not started')
    return this.authState
  }

  /** The session's folder. Not used, and never created, with `sessionStore`. */
  get sessionDir(): string {
    return resolveSessionDirectory(this.config.sessionsDir, this.config.session)
  }

  onEvent(listener: (e: InboundEvent<BaileysNativeMessage>) => void | Promise<void>): () => void {
    return this.feed.onEvent(listener)
  }

  /** The last connection state this provider emitted was `'ready'` (presence hints are skipped otherwise). */
  private presenceReady = false

  /** Emit one event. A socket cannot ask for it again, so what the bot refused is its own to retry. */
  private fan(e: InboundEvent<WAMessage>): void {
    if (e.kind === 'connection') this.presenceReady = e.update.state === 'ready'
    this.feed.emit(e as InboundEvent<BaileysNativeMessage>)?.catch(() => {})
  }

  async start(): Promise<void> {
    // A stop() (or a newer start()) while this one awaits makes it stale: it must not build a socket.
    const generation = ++this.generation
    const resume = this.resuming
    this.resuming = false
    this.pairingCodeRequested = false
    this.isShuttingDown = false
    // Never two sockets on one session: WhatsApp would close one of them with 440.
    this.retireSocket('restart').catch(() => {})
    const authState = this.config.sessionStore
      ? await this.loadStoredSession(this.config.sessionStore, resume, generation)
      : await useMultiFileAuthState(assertSessionDirectorySafe(this.config.sessionsDir, this.config.session))
          .catch((err: unknown) => { throw corruptSession(err) ?? err })
    if (!authState || generation !== this.generation) return
    this.authState = authState
    // Never throws: on a network/parse failure Baileys falls back to the WA Web
    // version bundled with the installed release (isLatest: false, error set).
    const versionInfo = await fetchLatestBaileysVersion()
    if (generation !== this.generation) return
    this.version = versionInfo.version
    this.logger.debug({ version: this.version, latest: versionInfo.isLatest, err: versionInfo.error }, 'baileys version')
    await this.buildSocket()
  }

  async stop(): Promise<void> {
    this.presenceReady = false
    this.generation++
    this.cancelReconnect()
    this.isShuttingDown = true
    this.rateLimiter.reset()
    const closed = this.retireSocket('shutdown')
    if (!this.config.sessionStore) return
    // The store may close right after this: let the socket's last writes reach it.
    await within(SETTLE_MS, Promise.all([closed, this.opening]))
    if (this.stored) await within(SETTLE_MS, this.settleStored(this.stored))
  }

  /** The auth state of `sessionStore`, or `null` when this start() must not go on. */
  private async loadStoredSession(store: SessionStore, resume: boolean, generation: number): Promise<StoredSession['auth'] | null> {
    if (resume && this.stored) return (await this.stored.stillOwned()) ? this.stored.auth : null
    return (await this.openStored(store, generation))?.auth ?? null
  }

  /** Claim the session, after any opening still in progress; `null` when a newer start() or stop() made it pointless. */
  private openStored(store: SessionStore, generation: number): Promise<StoredSession | null> {
    const run = this.opening.then(async () => {
      // Let go of it first: if it was taken over meanwhile, that must not cancel this start().
      const previous = this.stored
      this.stored = null
      if (previous) await within(SETTLE_MS, this.settleStored(previous))
      if (generation !== this.generation) return null
      const opened = await StoredSession.open(store, this.config.session ?? 'default', (session) => this.onSessionTakenOver(session))
      if (generation !== this.generation) return null
      this.stored = opened
      return opened
    })
    this.opening = run.catch(() => undefined)
    return run
  }

  private settleStored(session: StoredSession): Promise<void> {
    return session.settle().catch((err: unknown) => {
      if (!(err instanceof SessionTakenOverError)) this.logger.error({ err }, 'the last changes of the session could not be stored')
    })
  }

  /** The store refused a write: another process opened the session. Close, and do not fight for it. */
  private onSessionTakenOver(session: StoredSession): void {
    if (this.stored !== session || this.isShuttingDown) return
    this.generation++
    this.cancelReconnect()
    this.retireSocket('session taken over').catch(() => {})
    const message = 'the session was opened by another process'
    this.logger.warn({ session: this.config.session ?? 'default' }, `not reconnecting: ${message}`)
    this.fan({ kind: 'connection', update: { state: 'closed', reason: 'sessionTakenOver', terminal: true, detail: { message } } })
  }

  /**
   * End the current socket (on stop(), or before start() replaces it). Its late
   * events are ignored: Baileys' end() is async, so the close it causes can land
   * after a later start() and must not schedule a reconnect that races the new
   * socket.
   */
  private retireSocket(reason: string): Promise<void> {
    const sock = this.sock
    if (!sock) return Promise.resolve()
    this.retired.add(sock)
    this.sock = null
    // It may throw or reject when the socket is already closed.
    return new Promise<void>((resolve) => { resolve(sock.end(new Error(reason)) as void | Promise<void>) }).catch((err: unknown) => this.logger.debug({ err }, 'closing the socket failed'))
  }

  /**
   * Explicit destructive logout. Unlike {@link stop}, this unlinks the device
   * and removes its session (folder or `sessionStore`), so a new QR/pairing flow will be required.
   */
  async logoutAndDeleteSession(): Promise<void> {
    this.generation++
    this.cancelReconnect()
    this.isShuttingDown = true
    this.rateLimiter.reset()
    const sock = this.sock
    if (sock) {
      // logout() ends the socket without awaiting it: its late 401 close must not
      // wipe the session of a later start().
      this.retired.add(sock)
      try { await sock.logout() }
      finally { this.sock = null }
    }
    if (this.config.sessionStore) {
      const session = this.stored ?? (await this.openStored(this.config.sessionStore, this.generation))
      await session?.wipe()
      this.stored = null
    } else {
      removeSessionDirectory(this.config.sessionsDir, this.config.session)
    }
    this.authState = null
  }

  async send(chatId: ChatId, content: OutboundContent, options?: SendOptions): Promise<SendResult<BaileysNativeMessage>> {
    if (!this.sock) throw new ProviderError('Provider not connected')
    // Everything below rejects through mapSendError, so send() only ever rejects
    // with ProviderError subclasses (rate-limiter timeouts and resets included).
    try {
      const mapped = await toOutbound(content, this.config.remoteMedia, this.config.interactive)
      const waContent = options?.mentions?.length && MENTION_KINDS.has(content.kind) ? { ...mapped, mentions: options.mentions } as AnyMessageContent : mapped
      const waOptions: Record<string, unknown> = {}
      if (options?.quoted?.native) waOptions.quoted = options.quoted.native
      const resolvedJid = await this.resolveJid(chatId)
      await this.rateLimiter.acquire(chatId)
      if (!this.sock) throw new ProviderError('Provider not connected')
      const sent = (await this.sock.sendMessage(resolvedJid, waContent, waOptions)) as WAMessage
      // Serve retry requests (getMessage) and decrypt votes on polls we send.
      if (sent?.key) { this.rememberMessage(sent); await this.rememberPoll(sent) }
      return { ref: { id: sent.key.id ?? '', chatId, native: sent }, raw: sent }
    } catch (err) {
      throw mapSendError(err, chatId)
    }
  }

  /**
   * Replace the text of a message the bot sent. WhatsApp only applies an edit made within about
   * 15 minutes of sending, and does not report one it ignores. Anything but text over a text
   * message rejects with `UnsupportedContentError` (`ctx.edit()` then sends a new message).
   */
  async editMessage(ref: MessageRef, content: OutboundContent): Promise<SendResult<BaileysNativeMessage>> {
    if (content.kind !== 'text') throw new UnsupportedContentError(content.kind, 'Baileys edits text messages only.')
    const key = keyOfRef(ref, true)
    if (!key.fromMe) throw new UnsupportedContentError('text', "WhatsApp only lets the bot edit its own messages.")
    const original = normalizeMessageContent((ref.native as Partial<WAMessage> | undefined)?.message ?? this.msgCache.get(cacheKey(key))?.message)
    if (original && Object.keys(original).some((part) => part !== 'conversation' && part !== 'extendedTextMessage' && part !== 'messageContextInfo')) {
      throw new UnsupportedContentError('text', 'Baileys edits text messages only; this one was not text.')
    }
    if (!this.sock) throw new ProviderError('Provider not connected')
    try {
      await this.rateLimiter.acquire(ref.chatId)
      if (!this.sock) throw new ProviderError('Provider not connected')
      const raw = await this.sock.sendMessage(key.remoteJid ?? ref.chatId, { text: content.text, edit: key })
      return { ref, raw }
    } catch (err) {
      throw mapSendError(err, ref.chatId)
    }
  }

  /**
   * Download inbound media. `ref.token` is the original `WAMessage` (set by the
   * inbound mapper); expired media is re-requested from the sender's phone. Only
   * WhatsApp's media hosts are contacted, within the limits of `inboundMedia`: a larger
   * file rejects with `MediaTooLargeError`.
   */
  async downloadMedia(ref: MediaRef): Promise<Buffer | NodeJS.ReadableStream> {
    const message = ref.token as WAMessage | undefined
    if (!message || typeof message !== 'object' || !message.message) {
      throw new ProviderError('downloadMedia requires the original WAMessage (MediaRef.token from an inbound message)')
    }
    const sock = this.sock
    if (!sock) throw new ProviderError('Provider not connected')
    try {
      return await downloadInboundMedia(message, (m) => sock.updateMediaMessage(m), this.config.inboundMedia)
    } catch (err) {
      if (err instanceof MediaTooLargeError) throw err
      const wrapped = new ProviderError(`Baileys media download failed: ${err instanceof Error ? err.message : String(err)}`)
      ;(wrapped as { cause?: unknown }).cause = err
      throw wrapped
    }
  }

  /**
   * Durable inbox: the media content (no thumbnail, caption or quoted context) and the raw
   * message key, enough to download the media again in another process. `undefined` for
   * view-once media unless `durableMedia.viewOnce` is set.
   */
  serializeMediaRef(ref: MediaRef): SerializedMediaRef | undefined {
    return serializeBaileysMediaRef(ref, { viewOnce: this.config.durableMedia?.viewOnce === true })
  }

  /**
   * The LID of a phone number and the reverse, from what this session learned (and, while
   * connected, WhatsApp's own mapping), for `bot.deleteSubject()` / `exportSubject()`.
   */
  async userAliases(userId: UserId): Promise<UserId[]> {
    const known = this.identity.alias(userId)
    if (known) return [known]
    if (userId.endsWith('@lid')) {
      const pn = await this.getPNForLID(userId)
      return pn ? [pn] : []
    }
    const lid = await this.sock?.signalRepository.lidMapping.getLIDForPN(userId).catch(() => null)
    return lid ? [normalize(lid) || lid] : []
  }

  /**
   * Rebuild the token of a replayed media message: the original `WAMessage` while it is still
   * in this process's message cache, otherwise one holding only the journaled media content.
   * Expired CDN media is re-requested from the sender's phone on download, as for live media.
   * @throws {ProviderError} on an invalid, unknown-version or tampered reference.
   */
  rehydrateMediaRef(stored: SerializedMediaRef, ref: Omit<MediaRef, 'token'>): MediaRef {
    const { key, message } = parseBaileysMediaRef(stored, ref.kind)
    const cached = this.msgCache.get(cacheKey(key))
    return { ...ref, token: cached?.message ? cached : message }
  }

  async markRead(refs: MessageRef[]): Promise<void> {
    // Best-effort: nothing is sent while disconnected (IProvider "PRESENCE WHILE DISCONNECTED").
    if (!this.presenceReady) return
    const keys = refs.map((r) => keyOfRef(r))
    if (keys.length) await this.sock?.readMessages(keys)
  }

  async typing(chatId: ChatId, state: 'typing' | 'recording' | 'paused' = 'typing'): Promise<void> {
    // Best-effort: nothing is sent while disconnected (IProvider "PRESENCE WHILE DISCONNECTED").
    if (!this.presenceReady) return
    const presence = state === 'typing' ? 'composing' : state
    await this.sock?.sendPresenceUpdate(presence, chatId)
  }

  async deleteMessage(ref: MessageRef): Promise<void> {
    if (!this.sock) throw new ProviderError('Provider not connected')
    const key = keyOfRef(ref, true)
    try {
      await this.sock.sendMessage(key.remoteJid ?? ref.chatId, { delete: key })
    } catch (err) {
      throw mapSendError(err, ref.chatId)
    }
  }

  /* Identity resolution (internal) --------------------------------------- */

  private async resolveJid(jid: string): Promise<string> {
    if (!jid.endsWith('@lid')) return jid
    return (await this.getPNForLID(jid)) ?? jid
  }

  /**
   * Resolve a LID to its phone-number JID, or `undefined` when no mapping is
   * known (e.g. a username-only contact). The mapping store answers with a
   * device-qualified JID (`<user>:<device>@s.whatsapp.net`); it is normalised to
   * the user JID so the cache, the identity store and outbound sends agree.
   */
  async getPNForLID(lid: string): Promise<string | undefined> {
    const cached = this.lidCache.get(lid)
    if (cached) return cached
    const raw = await this.sock?.signalRepository.lidMapping.getPNForLID(lid).catch(() => null)
    const pn = raw ? normalize(raw) : undefined
    if (pn) { this.cacheLid(lid, pn); this.identity.observe(lid, pn) }
    return pn
  }

  private cacheLid(a: string, b: string): void { putBounded(this.lidCache, a, b, LID_CACHE_MAX) }

  private cacheLidMapping(update: unknown): void {
    if (!update || typeof update !== 'object') return
    const pairs = Array.isArray(update) ? update : [update]
    for (const entry of pairs) {
      if (entry && typeof entry === 'object' && 'lid' in entry && 'pn' in entry) {
        const { lid, pn } = entry as { lid?: string; pn?: string }
        if (lid && pn) { this.cacheLid(lid, pn); this.identity.observe(lid, pn) }
      }
    }
  }

  private rememberMessage(m: WAMessage): void {
    if (!m.key?.id) return
    this.msgCache.set(cacheKey(m.key), m)
    if (this.msgCache.size > MSG_CACHE_MAX) {
      const oldest = this.msgCache.keys().next()
      if (!oldest.done) this.msgCache.delete(oldest.value)
    }
  }

  // ---------------------------------------------------------------------------

  private async buildSocket(): Promise<void> {
    if (!this.authState) throw new Error('auth state missing — call start() first')
    // Omit the key entirely when unset: makeWASocket spreads our config over its
    // defaults, so `browser: undefined` would erase Baileys' default identity.
    const browser = resolveBrowser(this.config.browser)

    const make = (makeWASocket as unknown as { default?: typeof makeWASocket }).default ?? makeWASocket
    const sock = make({
      version: this.version,
      logger: this.waLogger,
      auth: { creds: this.authState.state.creds, keys: makeCacheableSignalKeyStore(this.authState.state.keys, this.waLogger) },
      ...(browser ? { browser } : {}),
      msgRetryCounterCache: this.msgRetryCounterCache as unknown as undefined,
      generateHighQualityLinkPreview: true,
      markOnlineOnConnect: this.config.markOnlineOnConnect ?? false,
      syncFullHistory: this.config.syncFullHistory ?? false,
      // By origin: a retry (`fromMe: true`) must only ever get one of the bot's own messages.
      getMessage: async (key: WAMessageKey) => this.msgCache.get(cacheKey(key))?.message ?? undefined,
    }) as ReturnType<typeof makeWASocket>
    this.sock = sock

    sock.ev.process(async (events) => {
      if (this.retired.has(sock)) return
      await this.handleEvents(events)
    })
  }

  /**
   * Translate one batch of Baileys events. Every user/chat id emitted here goes
   * through the same LID/PN canonicalisation as messages ({@link canonicalKey} /
   * {@link IdentityStore.resolve}), whatever the event kind.
   */
  private async handleEvents(events: Partial<BaileysEventMap>): Promise<void> {
    // Each event kind is isolated: one that fails (e.g. a malformed payload) is
    // logged and never drops the rest of the batch.
    const step = async (eventKind: string, run: () => unknown): Promise<void> => {
      try {
        await run()
      } catch (err) {
        this.logger.error({ err, eventKind }, 'failed to handle a Baileys event')
      }
    }
    const e = events
    if (e['connection.update']) await step('connection.update', () => this.onConnectionUpdate(e['connection.update']!))
    if (e['creds.update']) await step('creds.update', () => this.authState?.saveCreds())
    // Learn new LID↔PN pairs first so the rest of the batch canonicalises with them.
    if (e['lid-mapping.update']) await step('lid-mapping.update', () => this.cacheLidMapping(e['lid-mapping.update']))

    if (e['messages.upsert']) await step('messages.upsert', () => this.onMessagesUpsert(e['messages.upsert']!))
    // Votes are decrypted from their upsert (see polls.ts), not taken from `messages.update`.
    if (e['messages.reaction']) await step('messages.reaction', () => this.onReactions(e['messages.reaction']!))
    if (e['messages.update']) await step('messages.update', () => this.onMessagesUpdate(e['messages.update']!))
    if (e['message-receipt.update']) await step('message-receipt.update', () => this.onGroupReceipts(e['message-receipt.update']!))
    if (e['call']) await step('call', () => this.onCalls(e['call']!))
    if (e['group-participants.update']) await step('group-participants.update', () => this.onGroupParticipants(e['group-participants.update']!))
    if (e['group.join-request']) await step('group.join-request', () => this.onJoinRequest(e['group.join-request']!))
    if (e['presence.update']) await step('presence.update', () => this.onPresence(e['presence.update']!))
  }

  /** `jid` is the chat itself (`remoteJid`), never `remoteJidAlt`: on a status or a broadcast list that one names the sender. */
  private acceptsChat(jid: string): boolean {
    if (jid === 'status@broadcast') return false
    if ((this.config.ignoreBroadcasts ?? true) && jid.endsWith('@broadcast')) return false
    if ((this.config.ignoreNewsletters ?? true) && jid.endsWith('@newsletter')) return false
    return true
  }

  private async onMessagesUpsert({ messages, type }: BaileysEventMap['messages.upsert']): Promise<void> {
    // Learn the bot's own LID↔PN pair so mentions of its LID canonicalise to selfId.
    this.self()
    for (const message of messages) {
      // One malformed message is logged and skipped; the rest of the batch still arrives.
      try {
        await this.onUpsertedMessage(message, type)
      } catch (err) {
        this.logger.error({ err, eventKind: 'messages.upsert' }, 'failed to handle an upserted message')
      }
    }
  }

  private async onUpsertedMessage(message: WAMessage, type: BaileysEventMap['messages.upsert']['type']): Promise<void> {
    const jid = message.key?.remoteJid ?? message.key?.remoteJidAlt ?? ''
    const accepted = this.acceptsChat(jid) && !isStatusPost(message)
    // Cache upserts, `append` included (Baileys emits the bot's own sends and
    // offline deliveries as `append`): getMessage() retries and poll vote
    // decryption both need them. Only messages from chats the bot listens to,
    // plus its own wherever they are, take a slot in these bounded caches, so
    // a flood from ignored chats (status, broadcasts, newsletters) cannot
    // evict the ones that matter.
    if (accepted || message.key?.fromMe) {
      this.rememberMessage(message)
      const target = accepted ? encryptedEditTarget(message) : undefined
      // Before any await: its decrypted text can come in the next batch.
      if (target?.id) {
        this.encryptedEdits.set(editKey(message.key, target.id), { message, target, type })
        if (this.encryptedEdits.size > MAX_ENCRYPTED_EDITS) this.encryptedEdits.delete(this.encryptedEdits.keys().next().value!)
      }
      await this.rememberPoll(message)
    }
    if (!accepted) return
    // An encrypted vote is a poll-vote event, never a message.
    if (pollUpdateOf(message)) { await this.onPollVote(message); return }
    if (message.key?.fromMe) return
    // `append` is what arrived while the session was offline (the bot's own sends left above).
    if (type !== 'notify' && !this.acceptsOffline(message)) return
    // A text edit: delivered as the original message (same ref.id) with the new text.
    const edited = editedMessageOf(message)
    if (edited) {
      if (this.config.editedMessages === 'ignore') return
      await this.seedIdentity(message.key)
      if (!this.isAuthenticEdit(message, edited.key.id!)) {
        this.logger.debug({ editedId: edited.key.id }, 'edit of a message this sender did not send in this chat (or one this process has not seen); dropped')
        return
      }
      const inbound = toInbound(edited, this.identity)
      if (inbound.type !== 'text' || !inbound.ref.id) return
      this.fan({ kind: 'message', message: { ...inbound, raw: message, ref: { ...inbound.ref, native: edited } } })
      return
    }
    // Reactions, deletes, edits, stubs: not user messages (reactions arrive as `messages.reaction`).
    if (isSystemMessage(message)) return
    // Seed identity from the authoritative mapping for bare-LID keys.
    await this.seedIdentity(message.key)
    await this.seedQuotedIdentity(message)
    const inbound = toInbound(message, this.identity)
    const interaction = toInteraction(message, inbound, (jid) => this.identity.canonical(normalize(jid)) === this.self().id)
    this.fan(interaction ? { kind: 'interaction', interaction } : { kind: 'message', message: inbound })
  }

  private acceptsOffline(message: WAMessage): boolean {
    const sentAt = toNumber(message.messageTimestamp) * 1000
    if (!sentAt || Date.now() - sentAt <= this.offlineMaxAgeMs) return true
    this.logger.debug({ messageId: message.key?.id }, 'message received while offline is older than offlineMessages allows; dropped')
    return false
  }

  private async onPollVote(message: WAMessage): Promise<void> {
    const update = pollUpdateOf(message)
    const creationKey = update?.pollCreationMessageKey
    const pollId = creationKey?.id ?? undefined
    const poll = update && pollId ? this.polls.get(pollId) ?? await this.loadPoll(pollId) : undefined
    if (!update || !creationKey || !poll) {
      // Typically a poll sent before a restart (no pollStore), or evicted from the bounded cache.
      this.logger.debug({ pollId }, 'poll vote for a poll this process has not seen; cannot decrypt it')
      return
    }

    const key = message.key
    const pollKey = poll.message.key as IdentityKey
    for (const k of [key, pollKey, creationKey]) await this.seedIdentity(k)
    const self = this.self()
    const { chatId, senderId, isGroup, rawParticipant } = canonicalKey(key, this.identity, message.participant)

    // The vote names its poll by id only, its key derivation does not cover the
    // chat, and every member knows a poll's id and secret. Bind it to the
    // tracked poll's own key: Baileys rewrites the creation key's remoteJid to
    // the vote's chat, so that key cannot vouch for the chat.
    if (!this.overlaps(this.jidCandidates(pollKey.remoteJid, pollKey.remoteJidAlt), this.jidCandidates(key.remoteJid, key.remoteJidAlt))) {
      this.logger.debug({ pollId }, 'poll vote from another chat than its poll; dropped')
      return
    }
    const creators = this.creatorForms(pollKey)
    const claimed = this.creatorForms(creationKey)
    if (!this.overlaps(creators, claimed)) {
      // Another poll reusing the id (ids are chosen by the sending client).
      this.logger.debug({ pollId }, 'poll vote names another creator than its poll; dropped')
      return
    }
    if (key.id && this.polls.hasVote(poll, key.id)) {
      this.logger.debug({ pollId }, 'poll vote already counted (redelivered); dropped')
      return
    }

    const voters = key.fromMe
      ? self.jids
      : isGroup
        ? this.jidCandidates(rawParticipant, key.participantAlt)
        : this.jidCandidates(key.remoteJid, key.remoteJidAlt)
    // Same person, so the creation key's forms are safe extra candidates.
    const decrypted = decryptVote(update.vote, poll, [...new Set([...creators, ...claimed])], voters)
    if (!decrypted) {
      this.logger.warn({ pollId }, 'failed to decrypt poll vote')
      return
    }

    const voterId = key.fromMe ? self.id : senderId
    const at = toNumber(update.senderTimestampMs) || toNumber(message.messageTimestamp) * 1000 || Date.now()
    if (!recordVote(poll, voterId, decrypted.hashes, at, (id) => this.identity.canonical(id))) return
    if (key.id) this.polls.markVote(poll, key.id)
    this.polls.touch(poll)
    await this.savePoll(poll)
    this.fan({
      kind: 'poll-vote',
      vote: { ref: { id: poll.id, chatId, native: poll.message }, senderId: voterId, options: tally(poll) },
    })
  }

  /* Poll cache + optional persistence ----------------------------------- */

  /**
   * Track a poll creation message so its votes can be decrypted, persisting it
   * when a {@link PollStore} is configured. A poll id already in the store keeps
   * the stored poll: like the in-memory cache, a later poll reusing an id (ids
   * are chosen by the sending client) never replaces the first one.
   */
  private async rememberPoll(message: WAMessage): Promise<void> {
    const id = message.key?.id
    if (!id || this.polls.get(id) || !pollCreationOf(message)?.secret?.length) return
    const store = this.config.pollStore
    if (!store) { this.polls.remember(message); return }
    let stored: TrackedPoll | undefined
    try {
      stored = await this.loadPoll(id, true)
    } catch {
      // The store is unreachable: track in memory only, never overwrite blindly.
      this.polls.remember(message)
      return
    }
    if (stored) return
    const tracked = this.polls.track(message)
    if (tracked?.isNew) await this.savePoll(tracked.poll)
  }

  /**
   * Load a poll from the {@link PollStore} into the in-memory cache. A
   * malformed entry is deleted. Store failures are logged and read as a miss,
   * unless `rethrow` is set.
   */
  private async loadPoll(id: string, rethrow = false): Promise<TrackedPoll | undefined> {
    if (!this.config.pollStore) return undefined
    // Concurrent votes (separate upsert batches run in parallel) share one read,
    // so they all record on the same object and no vote is lost.
    let pending = this.pollLoads.get(id)
    if (!pending) {
      pending = this.readPoll(id).finally(() => this.pollLoads.delete(id))
      this.pollLoads.set(id, pending)
    }
    try {
      return await pending
    } catch (err) {
      if (rethrow) throw err
      return undefined
    }
  }

  private async readPoll(id: string): Promise<TrackedPoll | undefined> {
    const store = this.config.pollStore!
    let raw: unknown
    try {
      raw = await store.get(id)
    } catch (err) {
      this.logger.warn({ err, pollId: id }, 'poll store get failed')
      throw err
    }
    // A poll tracked while the read was pending (e.g. its own send) wins.
    const cached = this.polls.get(id)
    if (cached) return cached
    if (raw === undefined || raw === null) return undefined
    const poll = fromStoredPoll(id, raw)
    if (!poll) {
      this.logger.warn({ pollId: id }, 'poll store entry is malformed; deleting it')
      await store.delete(id).catch((err: unknown) => this.logger.warn({ err, pollId: id }, 'poll store delete failed'))
      return undefined
    }
    this.polls.adopt(poll)
    return poll
  }

  /**
   * Persist a poll (creation or new tally). Saves of one poll run one after
   * another and each serialises the poll when it runs, so the last write always
   * holds the latest tally. Failures are logged, never thrown.
   */
  private async savePoll(poll: TrackedPoll): Promise<void> {
    const store = this.config.pollStore
    if (!store) return
    const write = async (): Promise<void> => {
      try {
        await store.set(poll.id, toStoredPoll(poll))
      } catch (err) {
        this.logger.warn({ err, pollId: poll.id }, 'poll store set failed')
      }
    }
    const next = (this.pollSaves.get(poll.id) ?? Promise.resolve()).then(write)
    this.pollSaves.set(poll.id, next)
    try {
      await next
    } finally {
      if (this.pollSaves.get(poll.id) === next) this.pollSaves.delete(poll.id)
    }
  }

  private async onReactions(reactions: BaileysEventMap['messages.reaction']): Promise<void> {
    for (const { key, reaction } of reactions) {
      // `key` is the REACTED-TO message; `reaction.key` is the reactor's own key.
      const reactorKey = (reaction.key ?? undefined) as (IdentityKey & { id?: string | null }) | undefined
      // Same chat filter as messages: statuses, broadcast lists, channels.
      const chat = reactorKey?.remoteJid ?? key.remoteJid ?? ''
      if (!this.acceptsChat(chat)) continue
      if (reactorKey) await this.seedIdentity(reactorKey)
      const { chatId, senderId } = canonicalKey(reactorKey ?? { remoteJid: key.remoteJid }, this.identity)
      this.fan({
        kind: 'reaction',
        reaction: {
          ref: { id: typeof key.id === 'string' ? key.id : '', chatId, native: key },
          emoji: reaction.text ?? '',
          senderId: reactorKey?.fromMe ? this.self().id : senderId,
          removed: !reaction.text,
        },
      })
    }
  }

  /** Receipts of the bot's 1:1 messages, sends WhatsApp refused, and deletions for everyone. */
  private async onMessagesUpdate(updates: BaileysEventMap['messages.update']): Promise<void> {
    for (const { key, update } of updates) {
      const id = key.id
      if (!id || !this.acceptsChat(key.remoteJid ?? '')) continue
      const editedContent = update.message?.editedMessage?.message
      if (isRevoke(update)) {
        await this.onRevoke(key, id)
        continue
      }
      if (editedContent) {
        // Plain edits were delivered from their own upsert; only encrypted ones wait here.
        const pending = this.encryptedEdits.get(editKey(key, id))
        if (!pending) continue
        this.encryptedEdits.delete(editKey(key, id))
        await this.onUpsertedMessage(openedEdit(pending.message, pending.target, editedContent), pending.type)
        continue
      }
      const reported = key.fromMe ? statusOfUpdate(update) : undefined
      if (!reported || (this.config.receipts === 'off' && reported.status !== 'failed')) continue
      await this.seedIdentity(key)
      const { chatId, isGroup } = canonicalKey(key, this.identity)
      this.fan({ kind: 'status', status: { ref: { id, chatId, native: key }, ...reported, ...(isGroup ? {} : { recipient: chatId }) } })
    }
  }

  /** Per-member receipts of the bot's group messages (`receipts: 'all'`). */
  private async onGroupReceipts(receipts: BaileysEventMap['message-receipt.update']): Promise<void> {
    if (this.config.receipts !== 'all') return
    for (const { key, receipt } of receipts) {
      const reported = key.id && key.fromMe && this.acceptsChat(key.remoteJid ?? '') ? statusOfReceipt(receipt) : undefined
      if (!reported) continue
      const chatId = await this.canonicalId(key.remoteJid)
      const recipient = await this.canonicalId(receipt.userJid)
      this.fan({ kind: 'status', status: { ref: { id: key.id!, chatId, native: key }, ...reported, ...(recipient ? { recipient } : {}) } })
    }
  }

  /**
   * A message deleted for everyone. `key` names the deleted message by id, with the chat and the
   * participant of whoever deleted it. WhatsApp leaves it to clients to check they may: core
   * accepts the author, and this provider vouches for group admins.
   */
  private async onRevoke(key: WAMessageKey, id: string): Promise<void> {
    await this.seedIdentity(key)
    const { chatId, senderId, isGroup, rawParticipant } = canonicalKey(key, this.identity)
    const ref = { id, chatId, native: key }
    if (key.fromMe) {
      this.fan({ kind: 'message-deleted', deletion: { ref, timestamp: Date.now() } })
      return
    }
    const revoker = this.jidCandidates(rawParticipant, (key as IdentityKey).participantAlt, senderId)
    const byAdmin = isGroup && !this.overlaps(this.cachedAuthor(key, id), revoker) && (await this.adminsOf(chatId)).some((jid) => revoker.includes(jid))
    this.fan({ kind: 'message-deleted', deletion: { ref, deletedBy: senderId, ...(byAdmin ? { byAdmin } : {}), timestamp: Date.now() } })
  }

  /** JID forms of who wrote a group message this process has seen (empty when it has not). */
  private cachedAuthor(key: WAMessageKey, id: string): string[] {
    const chat = { remoteJid: normalize(key.remoteJid ?? ''), id }
    if (this.msgCache.has(cacheKey({ ...chat, fromMe: true }))) return this.self().jids
    const cached = this.msgCache.get(cacheKey(chat))
    if (!cached?.key) return []
    return this.jidCandidates(cached.key.participant, (cached.key as IdentityKey).participantAlt, cached.participant)
  }

  /** JID forms of a group's admins, asked at most once a minute per group; empty when WhatsApp does not answer. */
  private async adminsOf(groupId: string): Promise<string[]> {
    const known = this.groupAdmins.get(groupId)
    if (known && Date.now() - known.at < GROUP_ADMINS_TTL_MS) return known.jids
    const jids = Promise.resolve(this.sock?.groupMetadata(groupId)).then(
      (meta) => (meta?.participants ?? []).filter((p) => p.admin).flatMap((p) => this.jidCandidates(p.id, p.phoneNumber, p.lid)),
      (err: unknown) => {
        this.logger.debug({ err }, 'could not read the admins of a group to check a deletion')
        return []
      },
    )
    if (this.groupAdmins.size >= MAX_GROUP_ADMINS) this.groupAdmins.clear()
    this.groupAdmins.set(groupId, { at: Date.now(), jids })
    return jids
  }

  private async onCalls(calls: BaileysEventMap['call']): Promise<void> {
    for (const call of calls) {
      // `callerPn` is an attribute the caller's client can choose (GHSA-gr39-hf76-ppfv): never
      // learn from it nor use it as an identity. The mapping store knows the real one.
      const from = await this.canonicalId(call.from)
      const groupId = call.groupJid ? await this.canonicalId(call.groupJid) : undefined
      this.fan({ kind: 'call', event: toCallEvent(call, from, groupId, this.callGroups) })
    }
  }

  private async onGroupParticipants(e: BaileysEventMap['group-participants.update']): Promise<void> {
    const participants: UserId[] = []
    // Baileys 7 sends participant objects ({ id, phoneNumber?, lid? }); accept bare JIDs too.
    for (const p of (e.participants ?? []) as Array<GroupParticipant | string>) {
      const id = typeof p === 'string'
        ? await this.canonicalId(p)
        : await this.canonicalId(p?.id, p?.phoneNumber ?? p?.lid)
      if (id) participants.push(id)
    }
    const actor = e.author || e.authorPn ? await this.canonicalId(e.author, e.authorPn) : ''
    if (e.action === 'promote' || e.action === 'demote') this.groupAdmins.delete(e.id)
    this.fan({
      kind: 'group',
      event: {
        chatId: await this.canonicalId(e.id),
        action: e.action === 'modify' ? 'update' : e.action,
        participants,
        actor: actor || undefined,
      },
    })
  }

  /** Someone asks to enter a group that approves its members. A withdrawn or answered request is not reported. */
  private async onJoinRequest(e: BaileysEventMap['group.join-request']): Promise<void> {
    if (e.action !== 'created') return
    const requester = await this.canonicalId(e.participant, e.participantPn)
    if (!requester) return
    const actor = e.author || e.authorPn ? await this.canonicalId(e.author, e.authorPn) : ''
    this.fan({ kind: 'group', event: { chatId: await this.canonicalId(e.id), action: 'join-request', participants: [requester], actor: actor || undefined } })
  }

  private async onPresence(p: BaileysEventMap['presence.update']): Promise<void> {
    const presences: Record<UserId, { lastKnownPresence?: string; lastSeen?: number }> = {}
    for (const [jid, presence] of Object.entries(p.presences ?? {})) {
      presences[await this.canonicalId(jid)] = presence
    }
    this.fan({ kind: 'presence', event: { chatId: await this.canonicalId(p.id), presences } })
  }

  /* Identity helpers for events ------------------------------------------ */

  private async seedIdentity(key: IdentityKey): Promise<void> {
    const candidates = [key.remoteJid, key.participant]
    for (const jid of candidates) {
      if (!jid || !jid.endsWith('@lid') || this.identity.knowsPnFor(jid)) continue
      await this.getPNForLID(jid).catch(() => undefined)
    }
  }

  /**
   * Look up the PN of bare-LID users a message quotes or mentions, so
   * `quoted.senderId` and `mentions` canonicalise like the sender does.
   */
  private async seedQuotedIdentity(message: WAMessage): Promise<void> {
    const ctx = contextInfoOf(message.message)
    if (!ctx) return
    // Bounded: a mention-everyone message can name hundreds of members.
    const jids = [ctx.participant, ...(ctx.mentionedJid ?? []).slice(0, MAX_MENTION_LOOKUPS)]
    for (const jid of jids) {
      const lid = jid ? normalize(jid) : ''
      if (!isLidUser(lid) || this.identity.knowsPnFor(lid)) continue
      await this.getPNForLID(lid).catch(() => undefined)
    }
  }

  /**
   * Canonical id for a bare JID from a non-message event. `alt` is the twin the
   * event carries (PN or LID); without a PN twin, a LID is first looked up in
   * the signal mapping store, as for message keys.
   */
  private async canonicalId(jid?: string | null, alt?: string | null): Promise<string> {
    const lid = jid ? normalize(jid) : ''
    if (isLidUser(lid) && !(alt && isPnUser(alt)) && !this.identity.knowsPnFor(lid)) {
      await this.getPNForLID(lid).catch(() => undefined)
    }
    return this.identity.resolve(jid, alt)
  }

  /** The bot's own canonical id and the JID forms (LID, PN) it signs with. */
  private self(): { id: UserId; jids: string[] } {
    const me = this.authState?.state?.creds?.me
    const pn = me?.id ? normalize(me.id) : ''
    const lid = me?.lid ? normalize(me.lid) : ''
    if (pn && lid) this.identity.observe(lid, pn)
    return { id: pn || lid, jids: [lid, pn].filter(Boolean) }
  }

  /** Normalised JIDs plus their learned twins, deduplicated, in order. */
  private jidCandidates(...jids: Array<string | null | undefined>): string[] {
    const out = new Set<string>()
    for (const jid of jids) {
      const n = jid ? normalize(jid) : ''
      if (!n) continue
      out.add(n)
      const twin = this.identity.alias(n)
      if (twin) out.add(twin)
    }
    return [...out]
  }

  /**
   * The JID forms of a poll's creator per a message key: the bot (both forms)
   * for its own polls, otherwise the group participant or the DM partner, with
   * learned twins. Works for the poll's own key and for a vote's
   * `pollCreationMessageKey` (which Baileys rewrites to our perspective:
   * `fromMe` when the bot created it, the voter as participant when unset).
   */
  private creatorForms(key: IdentityKey): string[] {
    if (key.fromMe) return this.self().jids
    return (key.remoteJid ?? '').endsWith('@g.us')
      ? this.jidCandidates(key.participant, key.participantAlt)
      : this.jidCandidates(key.remoteJid, key.remoteJidAlt)
  }

  /**
   * Whether an edit stanza may rewrite the message it names. The protocol key is
   * chosen by the sending client, so it is only a claim: the edit must name this
   * chat and the original must be a message this process has seen in this chat,
   * sent by the same user who sends the edit (never one of the bot's own). An edit
   * of another participant's message, of a message from another chat or of an
   * original that is no longer cached is dropped, as WhatsApp clients do.
   */
  private isAuthenticEdit(message: WAMessage, originalId: string): boolean {
    const key = message.key as IdentityKey
    const pm = editProtocolKey(message)
    const chat = this.jidCandidates(key.remoteJid, key.remoteJidAlt)
    const isGroup = (key.remoteJid ?? '').endsWith('@g.us')
    const named = this.jidCandidates(pm?.remoteJid, (pm as IdentityKey | undefined)?.remoteJidAlt)
    // A 1:1 edit names the chat from the sender's side (the bot) or from ours (the sender).
    if (!this.overlaps(named, isGroup ? chat : [...chat, ...this.self().jids])) return false
    const sender = isGroup ? this.jidCandidates(key.participant, key.participantAlt, message.participant) : chat
    for (const jid of chat) {
      if (this.msgCache.has(cacheKey({ remoteJid: jid, id: originalId, fromMe: true }))) return false
      const cached = this.msgCache.get(cacheKey({ remoteJid: jid, id: originalId }))
      if (!cached?.key) continue
      const author = isGroup
        ? this.jidCandidates(cached.key.participant, (cached.key as IdentityKey).participantAlt, cached.participant)
        : this.jidCandidates(cached.key.remoteJid, (cached.key as IdentityKey).remoteJidAlt)
      return this.overlaps(author, sender)
    }
    return false
  }

  /** Whether two JID-form lists name the same user or chat. */
  private overlaps(a: string[], b: string[]): boolean {
    return a.some((jid) => b.includes(jid))
  }

  private mapReason(statusCode?: number): DisconnectReason {
    const action = classifyDisconnect(statusCode)
    return action === 'wipe' ? 'sessionInvalid'
      : action === 'stop' ? 'sessionTakenOver'
        : 'transient'
  }

  private async onConnectionUpdate(u: {
    connection?: string
    lastDisconnect?: { error?: unknown }
    qr?: string
    isNewLogin?: boolean
    isOnline?: boolean
  }): Promise<void> {
    const { connection, lastDisconnect, qr } = u

    if (qr) {
      this.fan({ kind: 'connection', update: { state: 'authenticating', authPayload: qr } })
      this.renderQr(qr)
      if (this.pairingPhone && !this.authState?.state?.creds?.registered && !this.pairingCodeRequested && this.sock) {
        this.pairingCodeRequested = true
        try {
          const code = await this.sock.requestPairingCode(this.pairingPhone)
          this.fan({ kind: 'connection', update: { state: 'authenticating', authPayload: code } })
        } catch (error) { this.logger.warn({ err: error }, 'pairing code request failed — falling back to QR') }
      }
    }

    if (connection === 'connecting') this.fan({ kind: 'connection', update: { state: 'connecting' } })

    if (connection === 'open') {
      this.reconnectAttempts = 0
      this.fan({ kind: 'connection', update: { state: 'ready' } })
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode
      const message = (lastDisconnect?.error as Boom)?.message
      const reason = this.mapReason(statusCode)
      const action = classifyDisconnect(statusCode)
      const terminal = !this.isShuttingDown && !this.reconnectPending && (this.config.reconnect === false || action === 'stop')
      this.fan({ kind: 'connection', update: { state: 'closed', reason, ...(terminal ? { terminal } : {}), detail: { code: statusCode, message } } })

      if (this.config.reconnect === false || this.isShuttingDown || this.reconnectPending) return

      if (action === 'wipe') {
        this.logger.warn({ statusCode, detail: message }, 'session invalid — wiping')
        if (this.stored) {
          const generation = this.generation
          try {
            await this.stored.wipe()
          } catch (err) {
            if (err instanceof SessionTakenOverError || generation !== this.generation) return
            // The database did not answer. Reconnecting gets the same close, which wipes again.
            this.logger.error({ err }, 'could not delete the invalid session; trying again')
            this.reconnectWithBackoff(statusCode, message)
            return
          }
          if (generation !== this.generation) return
          this.reconnectAttempts = 0
          this.scheduleReconnect(0)
          return
        }
        try {
          removeSessionDirectory(this.config.sessionsDir, this.config.session)
        } catch (error) {
          this.logger.error({ err: error, statusCode }, 'refusing to wipe an unsafe session path')
          this.fan({ kind: 'connection', update: { state: 'closed', terminal: true, detail: new Error('unsafe session path') } })
          return
        }
        this.reconnectAttempts = 0
        this.scheduleReconnect(0)
        return
      }
      if (action === 'stop') {
        this.logger.warn({ statusCode, detail: message }, 'not reconnecting: session taken over (conflict) or forbidden.')
        return
      }
      if (action === 'reconnect-now') { this.scheduleReconnect(0); return }
      this.reconnectWithBackoff(statusCode, message)
    }
  }

  /** Reconnect after a growing delay, or give up once the attempts of the policy are used. */
  private reconnectWithBackoff(statusCode: number | undefined, message: string | undefined): void {
    if (this.reconnectAttempts >= this.reconnectPolicy.maxAttempts) {
      this.logger.error({ statusCode, detail: message, attempts: this.reconnectAttempts }, `giving up after ${this.reconnectPolicy.maxAttempts} reconnect attempts`)
      this.fan({ kind: 'connection', update: { state: 'closed', reason: 'transient', terminal: true, detail: { code: statusCode, message: 'reconnect exhausted' } } })
      return
    }
    const delay = backoffDelay(this.reconnectAttempts, this.reconnectPolicy.baseMs, this.reconnectPolicy.capMs)
    this.reconnectAttempts++
    this.logger.warn({ statusCode, detail: message, attempt: this.reconnectAttempts, delayMs: delay }, 'connection closed — reconnecting with backoff')
    this.scheduleReconnect(delay)
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectPending || this.isShuttingDown) return
    this.reconnectPending = true
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.reconnectPending = false
      if (this.isShuttingDown) return
      this.resuming = true
      void this.start().catch((error) => this.onReconnectStartFailed(error))
    }, delayMs)
  }

  /** Drop a scheduled reconnect, so a later start() does not race a stale timer into a second socket. */
  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.reconnectPending = false
  }

  /**
   * A `start()` invoked from a scheduled reconnect rejected BEFORE a socket was
   * built (e.g. `fetchLatestBaileysVersion()` hit a network blip, or the auth
   * state failed to load). No socket means no future `connection: 'close'` event
   * will ever fire to drive the retry — so if we merely logged here the provider
   * would stay dead permanently. We must reschedule the retry ourselves, with
   * backoff, until the cap is reached.
   */
  private onReconnectStartFailed(error: unknown): void {
    if (this.isShuttingDown) return
    if (error instanceof Error && error.cause instanceof AuthFileCorruptError) {
      // Trying again reads the same file. The folder is kept: it may be recoverable.
      this.logger.error({ err: error }, 'giving up: the session cannot be read')
      this.fan({ kind: 'connection', update: { state: 'closed', reason: 'unknown', terminal: true, detail: { message: error.message } } })
      return
    }
    if (this.reconnectAttempts >= this.reconnectPolicy.maxAttempts) {
      this.logger.error(
        { err: error, attempts: this.reconnectAttempts },
        `giving up: start() failed ${this.reconnectPolicy.maxAttempts} times during reconnect`,
      )
      this.fan({ kind: 'connection', update: { state: 'closed', reason: 'transient', terminal: true, detail: { message: 'reconnect exhausted' } } })
      return
    }
    const delay = backoffDelay(this.reconnectAttempts, this.reconnectPolicy.baseMs, this.reconnectPolicy.capMs)
    this.reconnectAttempts++
    this.logger.warn({ err: error, attempt: this.reconnectAttempts, delayMs: delay }, 'reconnect start() failed — retrying with backoff')
    this.scheduleReconnect(delay)
  }

  private renderQr(qr: string): void {
    const cfg = this.config.qr ?? { terminal: true, small: true }
    if (cfg.terminal) {
      import('qrcode-terminal').then((mod) => {
        const cjs = mod as unknown as { default?: typeof mod }
        const qrmod = cjs.default ?? mod
        qrmod.generate(qr, { small: cfg.small ?? true }, (output: string) => process.stdout.write(`${output}\n`))
      }).catch((err) => this.logger.warn({ err }, 'failed to render QR in terminal'))
    }
    if (cfg.file) {
      const file = typeof cfg.file === 'string' ? cfg.file : `${this.config.session ?? 'default'}.qr.png`
      void (async () => {
        try {
          const [{ image }, { createWriteStream }] = await Promise.all([import('qr-image'), import('fs')])
          // Hook error/finish on BOTH ends of the pipe so an async write failure
          // (bad path, no permission, disk full) is surfaced instead of crashing
          // the process with an unhandled 'error' event.
          await new Promise<void>((resolve, reject) => {
            const src = image(qr, { type: 'png' })
            const out = createWriteStream(file)
            src.on('error', reject)
            out.on('error', reject)
            out.on('finish', () => resolve())
            src.pipe(out)
          })
        } catch (err) { this.logger.warn({ err }, `failed to write QR image to ${file}`) }
      })().catch(() => {})
    }
    if (cfg.handler) {
      // A failing handler (sync throw or rejection) is logged; it must never crash the process.
      const failed = (err: unknown) => this.logger.warn({ err }, 'qr.handler failed')
      try { void Promise.resolve(cfg.handler(qr)).catch(failed) } catch (err) { failed(err) }
    }
  }
}
