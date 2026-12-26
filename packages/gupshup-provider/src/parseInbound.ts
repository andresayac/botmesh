/**
 * Gupshup v2 callback → normalized `InboundEvent`s.
 *
 *  - `message` → `message` (text, image, video, audio, file, sticker,
 *    location, contact), `interaction` (quick-reply / button / list replies),
 *    or `reaction`.
 *  - `message-event` → `status` (`sent` / `delivered` / `read` / `failed`;
 *    `enqueued` and `deleted` are bookkeeping and dropped).
 *  - `user-event`, `billing-event`, … → ignored.
 *
 * IDENTITY: `chatId` = `senderId` = the customer's number as Gupshup reports
 * it (`sender.phone`, falling back to `source`): digits with country code, no
 * `+`. That is also the `destination` the send API expects, so a reply goes to
 * exactly the id that came in. A user with a username may arrive without a phone,
 * named by a business-scoped id (BSUID): see `identity.ts`.
 *
 * MESSAGE IDS: inbound refs carry the WhatsApp message id (`payload.id`).
 * Outbound refs carry the Gupshup message id (`messageId` from the send API =
 * `gsId` in callbacks), so status events and replies-to-our-messages are keyed
 * by `gsId` when present.
 */

import { toInboundContacts, toInboundLocation } from '@botmesh/core/spi'
import type { InboundContact, InboundEvent, InboundLocation, MediaRef, MessageType } from '@botmesh/core'
import type { GupshupCallback, GupshupEventPayload, GupshupMessagePayload } from './types.js'

function str(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

const MEDIA_TYPES: Record<string, MediaRef['kind']> = {
  image: 'image', video: 'video', audio: 'audio', file: 'document', document: 'document', sticker: 'sticker',
}

const INTERACTIVE_TYPES = new Set(['quick_reply', 'button_reply', 'list_reply'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const STATUS_MAP: Record<string, 'sent' | 'delivered' | 'read' | 'failed'> = {
  sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed',
}

/**
 * Epoch ms of the callback time (Gupshup sends ms; epoch seconds are converted); the
 * receive time when it is missing or invalid.
 */
function epochMs(value: unknown, now: () => number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return now()
  const ms = Math.round(value < 1e12 ? value * 1000 : value)
  return Number.isSafeInteger(ms) ? ms : now()
}

/** Maps a phone and/or BSUID to the id the bot knows that person by. */
export type ResolveParty = (phone: string | undefined, bsuid: string | undefined) => string | undefined

export function parseInbound(
  body: GupshupCallback,
  now: () => number = Date.now,
  resolve: ResolveParty = (phone, bsuid) => phone ?? bsuid,
): InboundEvent<GupshupCallback>[] {
  if (!isRecord(body)) return []
  const timestamp = epochMs(body.timestamp, now)

  if (body.type === 'message-event') {
    const ev = (body.payload ?? {}) as GupshupEventPayload
    const status = STATUS_MAP[String(ev.type ?? '')]
    const id = str(ev.gsId) ?? str(ev.id)
    if (!status || !id) return []
    const recipient = resolve(str(ev.destination), str(ev.userId) ?? str(ev.user_id))
    const inner = isRecord(ev.payload) ? ev.payload : {}
    const code = typeof inner['code'] === 'number' && Number.isFinite(inner['code']) ? inner['code'] : undefined
    const reason = typeof inner['reason'] === 'string' ? inner['reason'] : undefined
    return [{
      kind: 'status',
      status: {
        ref: { id, chatId: recipient ?? '', native: { gsId: ev.gsId, id: ev.id } },
        status,
        ...(recipient ? { recipient } : {}),
        ...(status === 'failed' ? { error: { ...(code !== undefined ? { code } : {}), ...(reason ? { message: reason } : {}) } } : {}),
        timestamp,
      },
    }]
  }

  if (body.type !== 'message') return []
  const msg = (body.payload ?? {}) as GupshupMessagePayload
  const bsuid = str(msg.sender?.user_id) ?? str(msg.sender?.userId)
  const from = resolve(str(msg.sender?.phone) ?? str(msg.source), bsuid)
  const id = str(msg.id) ?? ''
  if (!from) return []
  const inner = msg.payload ?? {}
  const type = String(msg.type ?? '')
  const chat = { id: from, kind: 'dm' as const, isGroup: false, isBroadcast: false, platformData: { app: body.app } }
  const senderName = str(msg.sender?.name)
  const senderInfo = {
    id: from,
    ...(senderName ? { displayName: senderName } : {}),
    platformData: {
      ...(bsuid ? { bsuid } : {}),
      ...(msg.sender?.username ? { username: msg.sender.username } : {}),
      ...(msg.sender?.country_code ? { countryCode: msg.sender.country_code } : {}),
      ...(msg.sender?.dial_code ? { dialCode: msg.sender.dial_code } : {}),
    },
  }
  const ref = { id, chatId: from, native: { id: msg.id } }
  const base = { from, sender: from, chatId: from, senderId: from, isGroup: false }

  if (type === 'reaction') {
    const target = str(inner['gsId']) ?? str(inner['id'])
    if (!target) return []
    const emoji = str(inner['emoji']) ?? ''
    return [{ kind: 'reaction', reaction: { ref: { id: target, chatId: from }, emoji, senderId: from, ...(emoji ? {} : { removed: true }) } }]
  }

  const isButtonText = type === 'text' && inner['type'] === 'button'
  if (INTERACTIVE_TYPES.has(type) || isButtonText) {
    const data =
      str(inner['postbackText']) ?? str(inner['payload']) ?? str(inner['id']) ?? str(inner['reply']) ?? str(inner['title']) ?? str(inner['text']) ?? ''
    return [{
      kind: 'interaction',
      interaction: {
        interactionId: id,
        ref,
        chat,
        senderInfo,
        ...base,
        kind: type === 'list_reply' ? 'list' : 'button',
        data,
        timestamp,
        raw: body,
      },
    }]
  }

  let messageType: MessageType = 'unknown'
  let text = ''
  let media: MediaRef | undefined
  let location: InboundLocation | undefined
  let contacts: InboundContact[] | undefined
  const mediaKind = MEDIA_TYPES[type]
  if (type === 'text') {
    messageType = 'text'
    text = str(inner['text']) ?? ''
  } else if (mediaKind) {
    messageType = mediaKind
    text = str(inner['caption']) ?? ''
    const url = str(inner['url'])
    const mimetype = str(inner['contentType']) ?? str(inner['content-type'])
    const filename = str(inner['name'])
    if (url) {
      media = {
        kind: mediaKind,
        ...(mimetype ? { mimetype } : {}),
        ...(filename ? { filename } : {}),
        token: { url, ...(typeof inner['urlExpiry'] === 'number' ? { expiresAt: inner['urlExpiry'] } : {}) },
      }
    }
  } else if (type === 'location') {
    messageType = 'location'
    text = [str(inner['name']), str(inner['address'])].filter(Boolean).join(', ')
    // Gupshup sends the coordinates as strings ('19.1453658').
    location = toInboundLocation({ latitude: inner['latitude'], longitude: inner['longitude'], name: inner['name'], address: inner['address'] })
  } else if (type === 'contact') {
    messageType = 'contact'
    const cards: unknown[] = Array.isArray(inner['contacts']) ? inner['contacts'] : []
    contacts = toInboundContacts(cards.map((c) => {
      if (!isRecord(c)) return undefined
      const phones = (Array.isArray(c['phones']) ? c['phones'] : []).filter(isRecord)
      return {
        name: isRecord(c['name']) ? c['name']['formatted_name'] : undefined,
        phones: phones.map((p) => p['phone']),
        userId: phones.map((p) => str(p['wa_id'])).find(Boolean),
      }
    }))
    text = cards
      .map((c) => (isRecord(c) && isRecord(c['name']) ? str(c['name']['formatted_name']) : undefined))
      .filter(Boolean)
      .join(', ')
  }

  const quotedId = str(msg.context?.gsId) ?? str(msg.context?.id)
  return [{
    kind: 'message',
    message: {
      ref,
      chat,
      senderInfo,
      ...base,
      isBroadcast: false,
      fromMe: false,
      type: messageType,
      body: text,
      timestamp,
      mentions: [],
      ...(quotedId ? { quoted: { ref: { id: quotedId, chatId: from, native: msg.context } } } : {}),
      ...(media ? { media } : {}),
      ...(location ? { location } : {}),
      ...(contacts ? { contacts } : {}),
      raw: body,
    },
  }]
}
