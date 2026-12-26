/**
 * Public types of `@botmesh/baileys` that must not pull Baileys' own declarations into
 * the published `.d.ts` of the main entry: the poll persistence contract and the opaque
 * aliases of the transport-native values (messages, socket, auth state).
 *
 * The native values are typed `unknown` on purpose: their shape belongs to the pinned
 * Baileys release candidate and is not covered by semver. Cast them with your own
 * `@whiskeysockets/baileys` import, or use the typed accessors in
 * `@botmesh/baileys/internal` (`socketOf`, `authStateOf`, no semver).
 */

import type { ChatId, MediaSource, UserId } from '@botmesh/core'

/**
 * A Baileys message (`WAMessage` of the installed Baileys release): the `raw` of an inbound
 * message, the `native` of a `MessageRef` and the `raw` of a `SendResult`. Opaque: its
 * fields are not part of the `@botmesh/baileys` API.
 */
export type BaileysNativeMessage = unknown

/**
 * The live Baileys socket (`ReturnType<typeof makeWASocket>`), or what
 * `provider.socket` returns. Opaque: use `socketOf(provider)` from
 * `@botmesh/baileys/internal` for a typed handle (no semver).
 */
export type BaileysSocket = unknown

/**
 * The multi-file auth state Baileys loaded for the session (`provider.auth`). Opaque:
 * use `authStateOf(provider)` from `@botmesh/baileys/internal` for a typed handle.
 */
export type BaileysAuthState = unknown

export interface PollOption {
  name: string
  /** Hex SHA-256 of the option name: what a decrypted vote selects. */
  hash: string
}

/**
 * The JSON-safe record a {@link PollStore} keeps for one poll: what a later
 * process needs to decrypt, bind and tally its votes. No message bodies beyond
 * the poll question and option names.
 */
export interface StoredPoll {
  /** The poll message id (the store key). */
  id: string
  /** The poll message key: its chat and creator, as Baileys delivered it. */
  key: {
    remoteJid: string
    remoteJidAlt?: string
    participant?: string
    participantAlt?: string
    fromMe: boolean
  }
  /** The poll question. */
  name: string
  /** Base64 of the poll's 32-byte messageSecret (the vote decryption key material). */
  secret: string
  /** Option names with their hex SHA-256, in the poll's order. */
  options: PollOption[]
  /** Latest selection per canonical voter id (empty `hashes` = retracted). */
  votes: Array<{ voter: string; hashes: string[]; at: number }>
  /** Poll creation time, unix seconds, when known. */
  timestamp?: number
}

/**
 * Pluggable persistence for polls, so votes cast after a restart can still be
 * decrypted and tallied. Keyed by poll message id. The provider calls `set`
 * when it first sees a poll and after every counted vote, `get` when a vote
 * names a poll missing from its in-memory cache (or a new poll reuses an id),
 * and `delete` when a stored entry is malformed. Retention (TTL, cleanup) is up
 * to the host. A rejecting call is logged and never breaks sends or ingress.
 * The entry holds the poll's secret: keep the store as private as the session.
 */
export interface PollStore {
  get(pollId: string): Promise<StoredPoll | null | undefined>
  set(pollId: string, poll: StoredPoll): Promise<void>
  delete(pollId: string): Promise<void>
}

/** How `buttons`, `list` and `card` content is sent (`BaileysProviderConfig.interactive`). */
export type InteractiveMode = 'text' | 'native'

/** A button of a {@link BaileysInteractive} message. Only `reply` buttons send something back to the bot. */
export type BaileysButton =
  | { type: 'reply'; id: string; title: string }
  | { type: 'url'; title: string; url: string }
  | { type: 'call'; title: string; phoneNumber: string }
  | { type: 'copy'; title: string; code: string }

/** A card of a carousel: an image or a video, its text and its buttons. */
export interface BaileysCarouselCard {
  image?: MediaSource
  video?: MediaSource
  body?: string
  footer?: string
  buttons: BaileysButton[]
}

/**
 * WhatsApp-only interactive content, sent with
 * `ctx.sendNative('baileys', { interactive } satisfies BaileysNativePayload)`. It has either
 * `cards` (a carousel) or `buttons` and/or an `offer`.
 */
export interface BaileysInteractive {
  title?: string
  body?: string
  footer?: string
  image?: MediaSource
  video?: MediaSource
  /** Up to 10 `reply` buttons, or up to 3 of the other types; WhatsApp Web refuses a mix. */
  buttons?: BaileysButton[]
  /** An offer card: a tap copies `code`, or opens `url` when there is no code. */
  offer?: { text: string; code?: string; url?: string; expiresAt?: number | Date }
  cards?: BaileysCarouselCard[]
}

/** The payload of `ctx.sendNative('baileys', payload)`. */
export interface BaileysNativePayload {
  interactive: BaileysInteractive
}

/** A member of a {@link BaileysGroupInfo}. `userId` is the same id their messages carry. */
export interface BaileysGroupMember {
  userId: UserId
  /** `'owner'` is WhatsApp's superadmin, the group's creator. */
  role: 'owner' | 'admin' | 'member'
}

/** What WhatsApp reports about a group. */
export interface BaileysGroupInfo {
  chatId: ChatId
  subject: string
  description?: string
  createdBy?: UserId
  /** Epoch milliseconds. */
  createdAt?: number
  size: number
  /** May be empty for a group the bot is not in (`inviteInfo()`). */
  members: BaileysGroupMember[]
  onlyAdminsSend: boolean
  onlyAdminsEdit: boolean
  membersCanAdd: boolean
  approveJoins: boolean
}

/** Settings of `provider.groups.setSettings()`; the ones left out do not change. */
export interface BaileysGroupSettings {
  onlyAdminsSend?: boolean
  /** Only admins can change the name, description and picture. */
  onlyAdminsEdit?: boolean
  membersCanAdd?: boolean
  /** New members wait for an admin's approval. */
  approveJoins?: boolean
  disappearing?: 'off' | '24h' | '7d' | '90d'
}

/** What happened to one person in a member operation. */
export interface GroupMemberResult {
  userId: UserId
  ok: boolean
  /**
   * WhatsApp's code when it refused, if it gave one. `403` on an add: their privacy settings do
   * not allow it, send them the invite link. `404`: not in the group, or no pending request.
   */
  code?: number
}

/** A person waiting to be let into a group. */
export interface GroupJoinRequest {
  userId: UserId
  /** Epoch milliseconds. */
  requestedAt?: number
}

/**
 * Group administration (`provider.groups`). Most changes need the bot to be an admin. An
 * operation WhatsApp refuses as a whole rejects with `GroupRequestError`; one it refuses for
 * some people resolves, with `ok: false` for them. Changes go through the rate limiter.
 */
export interface BaileysGroups {
  info(chatId: ChatId): Promise<BaileysGroupInfo>
  /** Every group the bot is in. */
  list(): Promise<BaileysGroupInfo[]>
  /** Admins, the owner included. */
  getAdmins(chatId: ChatId): Promise<UserId[]>
  /** People whose privacy settings refuse the add are left out: compare `members`. */
  create(subject: string, userIds: UserId[]): Promise<BaileysGroupInfo>
  leave(chatId: ChatId): Promise<void>
  setSubject(chatId: ChatId, subject: string): Promise<void>
  /** An empty string removes the description. */
  setDescription(chatId: ChatId, description: string): Promise<void>
  /** One request per setting, in order: an error can leave the first ones applied. */
  setSettings(chatId: ChatId, settings: BaileysGroupSettings): Promise<void>
  addParticipants(chatId: ChatId, userIds: UserId[]): Promise<GroupMemberResult[]>
  removeParticipants(chatId: ChatId, userIds: UserId[]): Promise<GroupMemberResult[]>
  promote(chatId: ChatId, userIds: UserId[]): Promise<GroupMemberResult[]>
  demote(chatId: ChatId, userIds: UserId[]): Promise<GroupMemberResult[]>
  inviteLink(chatId: ChatId): Promise<string>
  /** Cancel the current invite link and return the new one. */
  revokeInviteLink(chatId: ChatId): Promise<string>
  /** Look at a group before joining it. Takes a link or its code. */
  inviteInfo(link: string): Promise<BaileysGroupInfo>
  /** Join by link or code. If the group approves its members, the bot is not in until an admin accepts. */
  join(link: string): Promise<ChatId | undefined>
  joinRequests(chatId: ChatId): Promise<GroupJoinRequest[]>
  approveJoin(chatId: ChatId, userIds: UserId[]): Promise<GroupMemberResult[]>
  rejectJoin(chatId: ChatId, userIds: UserId[]): Promise<GroupMemberResult[]>
}
