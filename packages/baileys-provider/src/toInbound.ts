/**
 * toInbound — normalize a raw Baileys `WAMessage` into a transport-neutral
 * {@link InboundMessage}. All proto parsing and LID/PN identity canonicalization
 * lives here, INSIDE the provider, so core never sees a WhatsApp concept. The
 * emitted `chatId`/`senderId` are already stable (see {@link IdentityStore}).
 */

import { declaredSize } from './mediaDownload.js'
import { getInteractiveResponse, normalizeMessageContent, toNumber, type WAMessage, type WAMessageKey, type proto } from '@whiskeysockets/baileys'
import { type ChatInfo, type ChatKind, type InboundContact, type InboundInteraction, type InboundLocation, type InboundMessage, type MediaRef, type MessageType, type QuotedRef, type SenderInfo } from '@botmesh/core'
import { toInboundContacts, toInboundLocation } from '@botmesh/core/spi'
import { isPnUser, isLidUser, normalize } from './jid.js'
import { canonicalKey, type IdentityStore } from './identity.js'
import { pollCreationPart } from './polls.js'

const MEDIA_KINDS = new Set<MessageType>(['image', 'video', 'audio', 'voice', 'document', 'sticker'])

type ContextInfo = proto.IContextInfo

/**
 * The reply/mention context of a message, wherever its content type keeps it
 * (`extendedTextMessage`, `imageMessage`, `videoMessage`, `documentMessage`…).
 * Wrapped content (disappearing mode, view once, document with caption) is
 * unwrapped first.
 */
export function contextInfoOf(content: proto.IMessage | null | undefined): ContextInfo | undefined {
  const m = normalizeMessageContent(content)
  if (!m) return undefined
  for (const part of Object.values(m)) {
    if (part && typeof part === 'object' && 'contextInfo' in part) {
      const ctx = (part as { contextInfo?: ContextInfo | null }).contextInfo
      if (ctx) return ctx
    }
  }
  return undefined
}

/**
 * Content parts that are protocol plumbing, never something a person wrote:
 * reactions (they arrive again as `messages.reaction`), deletes, edits and
 * chat settings (`protocolMessage`), sender-key distributions, pins, the
 * `messageContextInfo` that rides along, and the encrypted envelopes Baileys opens and
 * reports on their own (edits, comments, event answers, scheduled messages).
 */
const SYSTEM_PARTS = new Set([
  'protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo',
  'reactionMessage', 'encReactionMessage', 'keepInChatMessage', 'pinInChatMessage',
  'secretEncryptedMessage', 'encCommentMessage', 'encEventResponseMessage', 'pollAddOptionMessage', 'conditionalRevealMessage',
])

/**
 * Whether an upserted stanza is not a user message: no content at all (a
 * placeholder for a message that failed to decrypt, or a group notice stub), or
 * content made only of {@link SYSTEM_PARTS}. Baileys upserts every stanza before
 * processing it, so these must not reach the bot as `type: 'unknown'` messages.
 */
export function isSystemMessage(message: WAMessage): boolean {
  const content = normalizeMessageContent(message.message)
  if (!content) return true
  const parts = Object.entries(content).filter(([, value]) => value !== undefined && value !== null).map(([name]) => name)
  return parts.length === 0 || parts.every((name) => SYSTEM_PARTS.has(name))
}

/**
 * Whether an upserted message is a status: a group status (posted in the group's status, not
 * written in its chat) has the group as `remoteJid`, so only its flags and wrapper tell.
 */
export function isStatusPost(message: WAMessage): boolean {
  return !!(message.statusKind || message.isGroupStatus || message.message?.groupStatusMessage || message.message?.groupStatusMessageV2)
}

/** `proto.Message.ProtocolMessage.Type.MESSAGE_EDIT`. */
const MESSAGE_EDIT = 14

/** `proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT`. */
const ENCRYPTED_MESSAGE_EDIT = 2

/** The message an encrypted text edit names, when `message` is one. Baileys sends the new text apart, in `messages.update`. */
export function encryptedEditTarget(message: WAMessage): proto.IMessageKey | undefined {
  const part = normalizeMessageContent(message.message)?.secretEncryptedMessage
  return part && Number(part.secretEncType) === ENCRYPTED_MESSAGE_EDIT ? part.targetMessageKey ?? undefined : undefined
}

/** `envelope` as the plain edit it stands for, with the decrypted content. */
export function openedEdit(envelope: WAMessage, target: proto.IMessageKey, editedMessage: proto.IMessage): WAMessage {
  return { ...envelope, message: { protocolMessage: { type: MESSAGE_EDIT, key: target, editedMessage } } } as WAMessage
}

/** The MESSAGE_EDIT protocol message of `message` (bare or in an `editedMessage` wrapper). */
function editProtocolOf(message: WAMessage | null | undefined): proto.Message.IProtocolMessage | undefined {
  let content = normalizeMessageContent(message?.message)
  // `editedMessage: { message: { protocolMessage } }` (FutureProof wrapper), if not unwrapped above.
  const wrapped = (content as { editedMessage?: { message?: proto.IMessage | null } | null } | undefined)?.editedMessage?.message
  if (wrapped) content = normalizeMessageContent(wrapped)
  const pm = content?.protocolMessage
  return pm && pm.type === MESSAGE_EDIT ? pm : undefined
}

/** The key an edit names (the sender's claim about the original message), if `message` is an edit. */
export function editProtocolKey(message: WAMessage | null | undefined): proto.IMessageKey | undefined {
  return editProtocolOf(message)?.key ?? undefined
}

/**
 * The edited version of `message` when it is an edit (a `protocolMessage` of type
 * MESSAGE_EDIT, bare or inside an `editedMessage` wrapper) that names the message it
 * edits: a `WAMessage` with the ORIGINAL message id and the new content. `undefined`
 * for anything else.
 */
export function editedMessageOf(message: WAMessage | null | undefined): WAMessage | undefined {
  const pm = editProtocolOf(message)
  if (!pm?.editedMessage) return undefined
  const originalId = pm.key?.id
  if (typeof originalId !== 'string' || originalId === '' || !message?.key) return undefined
  return { ...message, key: { ...message.key, id: originalId }, message: pm.editedMessage } as WAMessage
}

/** Plain text of a (quoted) message: its text, or the caption of its media. */
function textOf(content: proto.IMessage | null | undefined): string {
  const m = normalizeMessageContent(content)
  if (!m) return ''
  return (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    m.documentMessage?.caption ??
    ''
  )
}

/**
 * Epoch ms from a `number | Long | null` protobuf timestamp (WhatsApp sends epoch
 * seconds). The receive time when it is absent or invalid, so `timestamp` is never `0`.
 */
function timestampOf(value: WAMessage['messageTimestamp']): number {
  const n = value === null || value === undefined ? NaN : Number(toNumber(value))
  const ms = Math.round(n * 1000)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : Date.now()
}

export function toInbound(message: WAMessage, identity: IdentityStore): InboundMessage<WAMessage> {
  const key = (message.key ?? { remoteJid: '', fromMe: false }) as WAMessageKey

  // Learn LID↔PN pairings this key exposes, then canonicalize to stable PN ids.
  const { chatId: from, senderId: sender, isGroup: isGroupRaw, rawParticipant } =
    canonicalKey(key, identity, message.participant)

  const isGroup = from.endsWith('@g.us')
  const isBroadcast = from === 'status@broadcast' || from.endsWith('@broadcast')
  const kind: ChatKind = isGroup ? 'group' : isBroadcast ? 'broadcast' : from.endsWith('@newsletter') ? 'channel' : 'dm'

  const rawIdentity = (isGroupRaw ? rawParticipant : key.remoteJid) ?? ''
  const senderInfo: SenderInfo = {
    id: sender,
    displayName: message.pushName ?? undefined,
    platformData: {
      phoneNumber: isPnUser(sender) ? sender : undefined,
      lid: isLidUser(rawIdentity) ? rawIdentity : undefined,
    },
  }
  const chat: ChatInfo = { id: from, kind, isGroup, isBroadcast }

  let body = ''
  let type: MessageType = 'unknown'
  let location: InboundLocation | undefined
  let contacts: InboundContact[] | undefined
  // Unwrap disappearing-mode, view-once and document-with-caption envelopes.
  const m: proto.IMessage = normalizeMessageContent(message.message) ?? {}

  if (m.conversation || m.extendedTextMessage?.text) {
    body = (m.conversation ?? m.extendedTextMessage?.text ?? '').toString()
    type = 'text'
  } else if (m.imageMessage) { type = 'image'; body = m.imageMessage.caption ?? '' }
  else if (m.videoMessage) { type = 'video'; body = m.videoMessage.caption ?? '' }
  else if (m.audioMessage) { type = m.audioMessage.ptt ? 'voice' : 'audio' }
  else if (m.stickerMessage) { type = 'sticker' }
  else if (m.documentMessage) { type = 'document'; body = m.documentMessage.caption ?? '' }
  else if (m.locationMessage) {
    type = 'location'
    const l = m.locationMessage
    body = l.name ?? l.address ?? ''
    location = toInboundLocation({ latitude: l.degreesLatitude, longitude: l.degreesLongitude, name: l.name, address: l.address })
  }
  else if (m.liveLocationMessage) {
    type = 'location'
    const l = m.liveLocationMessage
    body = l.caption ?? ''
    location = toInboundLocation({ latitude: l.degreesLatitude, longitude: l.degreesLongitude, live: true })
  }
  else if (m.contactMessage || m.contactsArrayMessage) {
    type = 'contact'
    body = m.contactMessage?.displayName ?? m.contactsArrayMessage?.displayName ?? ''
    const cards = m.contactMessage ? [m.contactMessage] : m.contactsArrayMessage?.contacts ?? []
    contacts = toInboundContacts(cards.map((c) => ({ name: c.displayName, vcard: c.vcard, userIdOf: (waId) => `${waId}@s.whatsapp.net` })))
  }
  else if (pollCreationPart(m)) {
    type = 'poll'
    body = pollCreationPart(m)?.name ?? ''
  }
  // An encrypted vote. BaileysProvider decrypts these into `poll-vote` events and
  // never routes them here; kept for direct callers of this low-level mapper.
  else if (m.pollUpdateMessage) { type = 'poll' }
  else if (m.buttonsResponseMessage) { type = 'buttons'; body = m.buttonsResponseMessage.selectedDisplayText ?? '' }
  else if (m.templateButtonReplyMessage) { type = 'buttons'; body = m.templateButtonReplyMessage.selectedDisplayText ?? '' }
  else if (m.listResponseMessage) { type = 'list'; body = m.listResponseMessage.title ?? '' }
  else if (m.interactiveResponseMessage) { type = 'buttons'; body = m.interactiveResponseMessage.body?.text ?? '' }

  let media: MediaRef | undefined
  if (MEDIA_KINDS.has(type)) {
    const part = (m as Record<string, { mimetype?: string | null; fileName?: string | null; fileLength?: unknown } | null | undefined>)[`${type === 'voice' ? 'audio' : type}Message`]
    media = { kind: type as MediaRef['kind'], mimetype: part?.mimetype ?? undefined, filename: part?.fileName ?? undefined, token: message }
    const size = declaredSize(part)
    if (size !== undefined) media.size = size
  }

  const qc = contextInfoOf(m)
  // Every user id below is canonical like `senderId`: a LID-addressed group
  // quotes and mentions LIDs, so a known LID (the bot's own included) maps to
  // its PN and matches selfId, and device suffixes are stripped.
  const canonicalUser = (jid: string) => identity.canonical(normalize(jid) || jid)
  const quotedAuthor = qc?.participant ?? undefined
  let quoted: QuotedRef | undefined
  if (qc?.quotedMessage) {
    quoted = {
      body: textOf(qc.quotedMessage),
      senderId: quotedAuthor ? canonicalUser(quotedAuthor) : undefined,
    }
    if (qc.stanzaId) {
      // WAMessage-shaped, so `send(…, { quoted: quoted.ref })` threads the reply.
      const native = {
        key: { remoteJid: key.remoteJid, id: qc.stanzaId, fromMe: false, ...(quotedAuthor ? { participant: quotedAuthor } : {}) },
        message: qc.quotedMessage,
      }
      quoted.ref = { id: qc.stanzaId, chatId: from, native }
    }
  }
  const mentions = (qc?.mentionedJid ?? []).map(canonicalUser)

  return {
    ref: { id: typeof key.id === 'string' ? key.id : '', chatId: from, native: message },
    chat,
    senderInfo,
    from,
    sender,
    chatId: from,
    senderId: sender,
    isGroup,
    isBroadcast,
    fromMe: !!key.fromMe,
    type,
    // Protobuf guarantees strings; a malformed payload must still not leak a non-string body.
    body: typeof body === 'string' ? body : '',
    timestamp: timestampOf(message.messageTimestamp),
    mentions,
    quoted,
    media,
    ...(location ? { location } : {}),
    ...(contacts ? { contacts } : {}),
    raw: message,
  }
}

/**
 * The interaction of a tap on one of the bot's own buttons or list rows, with the id the bot gave
 * it. `undefined` for anything else: an answer without an id, or, in a group, a tap on a message
 * that is not known to be the bot's (`isSelf`), since another bot can use the same ids.
 */
export function toInteraction(message: WAMessage, inbound: InboundMessage<WAMessage>, isSelf: (jid: string) => boolean): InboundInteraction<WAMessage> | undefined {
  const tap = getInteractiveResponse(message)
  if (!tap?.id) return undefined
  if (inbound.isGroup && !(tap.quotedParticipant && isSelf(tap.quotedParticipant))) return undefined
  const { ref, chat, senderInfo, from, sender, chatId, senderId, isGroup, timestamp, raw } = inbound
  return { interactionId: ref.id, ref, chat, senderInfo, from, sender, chatId, senderId, isGroup, kind: tap.type === 'list' ? 'list' : 'button', data: tap.id, timestamp, raw }
}
