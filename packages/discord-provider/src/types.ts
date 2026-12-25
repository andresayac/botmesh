/**
 * @botmesh/discord — types for the Discord transport (gateway websocket for
 * inbound events + REST for outbound sends).
 */

import type { SecureFetchOptions } from '@botmesh/http'
import type { LoggerLike } from '@botmesh/core'

/* --- Socket seam (injectable for hermetic tests) ------------------------- */

/**
 * Minimal websocket surface the gateway needs. `ws`' WebSocket satisfies it at
 * runtime; tests inject a fake that never opens a real connection.
 */
export interface SocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  /** Hard drop (no close frame) — used to kill zombie connections. Optional. */
  terminate?(): void
  on(event: 'open' | 'message' | 'close' | 'error', listener: (...args: unknown[]) => void): void
  removeAllListeners?(): void
}

/** Builds a socket for a gateway URL. Default: the `ws` package. */
export type SocketFactory = (url: string) => SocketLike

/* --- Provider config ------------------------------------------------------ */

export interface DiscordProviderConfig {
  /** Bot token (Discord Developer Portal → Bot → Reset Token). */
  token: string
  /**
   * Gateway intents bitmask. Default: Guilds | GuildMessages | MessageContent.
   * Add `GatewayIntents.DirectMessages` to receive DMs.
   */
  intents?: number | undefined
  /**
   * Application id, used for interaction followups (`SendOptions.interactionId` and a
   * late `ctx.acknowledge(text)`). When omitted, the id Discord sends on READY or on an
   * interaction is used.
   */
  appId?: string | undefined
  /** The bot's own user id (for `fromMe`); auto-detected from gateway READY when omitted. */
  selfId?: string | undefined
  /**
   * What to do with message edits (`MESSAGE_UPDATE` with `edited_timestamp`):
   *  - `'deliver'` (default): an edit reaches the bot as a message that keeps the
   *    original `ref.id` (mark it with `isEditedMessage(ctx)`); the core dedupe
   *    lets it through because its content changed. Each `edited_timestamp` is
   *    delivered once: pin/unfurl/flag updates of an edited message repeat it
   *    and are dropped (last one remembered for 1000 messages).
   *  - `'ignore'`: edits are dropped.
   */
  editedMessages?: 'deliver' | 'ignore'
  /** Gateway base URL. Default 'wss://gateway.discord.gg'. */
  gatewayUrl?: string | undefined
  /** REST base URL (without version). Default 'https://discord.com/api'. */
  baseUrl?: string | undefined
  /** Same as `baseUrl` (its name before it was shared by every channel). */
  apiUrl?: string | undefined
  /** REST API version. Default 'v10'. */
  apiVersion?: string | undefined
  /** Safe-download policy for Discord CDN URLs. */
  mediaDownload?: Omit<SecureFetchOptions, 'fetch'>
  /**
   * Time allowed for each REST request (send, edit, delete, typing, reactions,
   * interaction callbacks), body included, in ms. A request that takes longer rejects
   * with a `ProviderError` ("timed out"). Default 60 000. File uploads use
   * `uploadTimeoutMs`.
   */
  requestTimeoutMs?: number
  /**
   * Discord fails an interaction (button, select menu, slash command, modal) that is
   * not answered within ~3 s. When no handler calls `ctx.acknowledge()` within this
   * many ms of receiving it, the provider defers it on its own (`DEFERRED_UPDATE_MESSAGE`
   * for components, `DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE` for commands and modals); a
   * later `ctx.acknowledge(text)` then posts `text` as a followup (see `appId`; with no
   * application id known it rejects with `ProviderError` rather than dropping the text).
   * Autocomplete is never auto-acknowledged. Default 2000 (must be below 3000);
   * `false` disables it.
   */
  autoAcknowledgeMs?: number | false
  /**
   * Durable inbox (`BotConfig.durability`): hosts whose attachment URLs are journaled so a
   * replayed message can download its media again. A name also allows its subdomains.
   * Default: the Discord CDNs (`DISCORD_MEDIA_HOSTS`). Plain `http:` URLs are only accepted
   * with `mediaDownload.allowHttp`.
   */
  mediaRefHosts?: string[]
  /** Injectable websocket factory — tests pass a fake; production uses `ws`. */
  socketFactory?: SocketFactory
  /** Base delay between gateway reconnects (ms, exponential backoff on top). Default 500. */
  reconnectDelayMs?: number | undefined
  /**
   * How many messages the provider remembers the bot's own reaction for
   * (bounded LRU, in memory). Discord removes a reaction by emoji, so this is
   * what makes `ctx.react('')` remove it and a new emoji replace the previous
   * one. Default 1000; `0` keeps every reaction (no replace) and makes removal
   * unsupported.
   */
  reactionMemory?: number
  /**
   * Default `allowed_mentions` of every message the provider sends (sends and
   * interaction followups), applied when the payload has none. Default
   * `{ parse: ['users'] }`: a text the bot echoes (a user's message, an AI answer)
   * cannot ping `@everyone`, `@here` or a role, while `<@user>` mentions still
   * notify. `SendOptions.mentions` (`{ users }`), `platformData.allowed_mentions` and
   * `native` payloads override it. Pass `{ parse: ['users', 'roles', 'everyone'] }`
   * for Discord's own default.
   */
  allowedMentions?: DiscordAllowedMentions
  /** Time allowed for a REST request that uploads files, in ms. Default 300 000. */
  uploadTimeoutMs?: number
  /**
   * @deprecated Pass a `logger` (any `LoggerLike`, e.g. `pino({ level: 'debug' })`)
   * instead. Removal planned for v3.
   */
  debug?: boolean
  logger?: LoggerLike | undefined
}

/** Discord's `allowed_mentions` object (which mentions in the content notify). */
export interface DiscordAllowedMentions {
  /** Mention kinds parsed from the content. */
  parse?: Array<'users' | 'roles' | 'everyone'>
  /** User ids allowed to be pinged (not together with `parse: ['users']`). */
  users?: string[]
  /** Role ids allowed to be pinged (not together with `parse: ['roles']`). */
  roles?: string[]
  /** Whether a reply pings the author of the replied message. */
  replied_user?: boolean
}

/* --- Gateway protocol ------------------------------------------------------ */

export const GatewayOpcode = {
  Dispatch: 0,
  Heartbeat: 1,
  Identify: 2,
  PresenceUpdate: 3,
  VoiceStateUpdate: 4,
  Resume: 6,
  Reconnect: 7,
  RequestGuildMembers: 8,
  InvalidSession: 9,
  Hello: 10,
  HeartbeatAck: 11,
} as const

export interface GatewayPayload {
  op: number
  d?: unknown
  /** Sequence number (DISPATCH frames). */
  s?: number | null
  /** Event name (DISPATCH frames). */
  t?: string | null
}

/** Privileged intents must also be toggled in the Developer Portal. */
export const GatewayIntents = Object.freeze({
  Guilds: 1 << 0,
  GuildMembers: 1 << 1,
  GuildModeration: 1 << 2,
  GuildEmojisAndStickers: 1 << 3,
  GuildIntegrations: 1 << 4,
  GuildWebhooks: 1 << 5,
  GuildInvites: 1 << 6,
  GuildVoiceStates: 1 << 7,
  GuildPresences: 1 << 8,
  GuildMessages: 1 << 9,
  GuildMessageReactions: 1 << 10,
  GuildMessageTyping: 1 << 11,
  DirectMessages: 1 << 12,
  DirectMessageReactions: 1 << 13,
  DirectMessageTyping: 1 << 14,
  MessageContent: 1 << 15,
  GuildScheduledEvents: 1 << 16,
  AutoModerationConfiguration: 1 << 20,
  AutoModerationExecution: 1 << 21,
  GuildMessagePolls: 1 << 24,
  DirectMessagePolls: 1 << 25,
} as const)

/** Default: Guilds | GuildMessages | MessageContent (what a text bot needs in servers). */
export const DEFAULT_INTENTS =
  GatewayIntents.Guilds | GatewayIntents.GuildMessages | GatewayIntents.MessageContent

/** Close codes that mean "do not reconnect" (bad credentials / configuration). */
export const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])
/** Close codes that invalidate the session (reconnect with a fresh IDENTIFY). */
export const FRESH_SESSION_CODES = new Set([4007, 4009])

/* --- Discord REST / gateway payload shapes (subset we read) --------------- */

export interface DiscordUser {
  id: string
  username?: string
  global_name?: string | null
  bot?: boolean
  discriminator?: string
}

export interface DiscordAttachment {
  id: string
  filename: string
  content_type?: string
  size?: number
  url: string
  proxy_url?: string
}

export interface DiscordMessagePayload {
  id: string
  channel_id: string
  guild_id?: string
  author: DiscordUser
  member?: { nick?: string | null }
  content?: string
  /** ISO 8601 timestamp. */
  timestamp?: string
  /** ISO 8601 time of the last edit; `null` / absent when never edited. */
  edited_timestamp?: string | null
  mentions?: DiscordUser[]
  attachments?: DiscordAttachment[]
  /** `type`: 0 DEFAULT (a reply), 1 FORWARD (the content lives in `message_snapshots`). */
  message_reference?: { type?: number; message_id?: string; channel_id?: string; guild_id?: string }
  referenced_message?: DiscordMessagePayload | null
  /** Forwarded copies (only on a FORWARD `message_reference`); a partial message each. */
  message_snapshots?: Array<{ message?: { content?: string; attachments?: DiscordAttachment[] } }>
  /** Stickers sent with the message (`format_type`: 1 PNG, 2 APNG, 3 LOTTIE, 4 GIF). */
  sticker_items?: Array<{ id?: string; name?: string; format_type?: number }>
  /** A native poll; the message `content` is empty. */
  poll?: { question?: { text?: string } }
  webhook_id?: string
  /** Message type: 0 DEFAULT, 19 REPLY; the rest are system messages (joins, pins, boosts…). */
  type?: number
}

export const InteractionType = {
  Ping: 1,
  ApplicationCommand: 2,
  MessageComponent: 3,
  ModalSubmit: 4,
  ApplicationCommandAutocomplete: 5,
} as const

export const ComponentType = {
  ActionRow: 1,
  Button: 2,
  StringSelect: 3,
  TextInput: 4,
  UserSelect: 5,
  RoleSelect: 6,
  MentionableSelect: 7,
  ChannelSelect: 8,
} as const

export interface DiscordInteractionData {
  id?: string
  /** Command name (application commands). */
  name?: string
  type?: number
  custom_id?: string
  component_type?: number
  /** Selected values (select menus). */
  values?: string[]
  options?: Array<{ name?: string; type?: number; value?: unknown }>
}

export interface DiscordInteractionPayload {
  id: string
  application_id?: string
  type: number
  token: string
  channel_id?: string
  /** Partial channel object (newer payloads); `id` mirrors `channel_id`. */
  channel?: { id?: string }
  guild_id?: string
  /** Present in guilds. */
  member?: { user: DiscordUser; nick?: string | null }
  /** Present in DMs. */
  user?: DiscordUser
  data?: DiscordInteractionData
  /** The message a component interaction was triggered from. */
  message?: { id: string }
}

/* --- REST shapes ------------------------------------------------------------ */

export interface DiscordApiErrorBody {
  message?: string
  code?: number
  /** Seconds (float) — present on 429. */
  retry_after?: number
}

export interface DiscordMessageResponse {
  id?: string
  channel_id?: string
}
