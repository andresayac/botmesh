/**
 * Shared normalizer for {@link InboundContact} — providers call it while mapping an inbound
 * contact card, so every channel yields the same shape. Reads vCards too.
 */

import type { InboundContact, UserId } from './provider.js'

/**
 * Raw fields a provider read from its transport payload (any of them may be missing or junk).
 *
 * @category Provider
 */
export interface InboundContactInput {
  name?: unknown
  /** One phone or a list of them. */
  phones?: unknown
  /** The contact's id on this transport, when it has one there. */
  userId?: unknown
  /** A vCard: fills the name and the phones the other fields do not give. */
  vcard?: unknown
  /** Builds `userId` from the WhatsApp id of the vCard (`TEL;waid=…`). */
  userIdOf?: (waId: string) => UserId
}

const MAX_CONTACTS = 100
const MAX_PHONES = 20
const MAX_VCARD_CHARS = 64 * 1024

/**
 * Build the normalized {@link InboundContact}s of a message, or `undefined` when none has a
 * name, a phone or an id. Phones keep the format the transport gave them.
 *
 * @example
 * ```ts
 * const contacts = toInboundContacts([{ name: c.first_name, phones: c.phone_number, userId: c.user_id }])
 * ```
 *
 * @category Provider
 */
export function toInboundContacts(inputs: ReadonlyArray<InboundContactInput | null | undefined>): InboundContact[] | undefined {
  const contacts: InboundContact[] = []
  for (const input of inputs.slice(0, MAX_CONTACTS)) {
    if (!input) continue
    const card = typeof input.vcard === 'string' ? readVcard(input.vcard) : undefined
    const given = (Array.isArray(input.phones) ? input.phones : [input.phones]).map(text).filter((p) => p !== undefined)
    const phones = [...new Set(given.length > 0 ? given : card?.phones ?? [])].slice(0, MAX_PHONES)
    const name = text(input.name) ?? card?.name
    const userId = text(input.userId) ?? (card?.waId !== undefined ? input.userIdOf?.(card.waId) : undefined)
    if (name === undefined && phones.length === 0 && userId === undefined) continue
    contacts.push({ ...(name !== undefined ? { name } : {}), phones, ...(userId !== undefined ? { userId } : {}) })
  }
  return contacts.length > 0 ? contacts : undefined
}

function text(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** `FN` (else `N`), every `TEL` and the first `waid` parameter of a vCard. */
function readVcard(vcard: string): { name?: string; phones: string[]; waId?: string } {
  let formatted: string | undefined
  let structured: string | undefined
  let waId: string | undefined
  const phones: string[] = []
  // A line that starts with a space continues the previous one (RFC 6350, 3.2).
  for (const line of vcard.slice(0, MAX_VCARD_CHARS).replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const [rawName = '', ...params] = line.slice(0, colon).split(';')
    // `item1.TEL`: the group prefix is not part of the property name.
    const property = rawName.slice(rawName.lastIndexOf('.') + 1).toUpperCase()
    const value = unescapeValue(line.slice(colon + 1)).trim()
    if (property === 'FN') formatted ??= text(value)
    else if (property === 'N') structured ??= text(line.slice(colon + 1).split(';').slice(0, 2).reverse().map(unescapeValue).join(' '))
    else if (property === 'TEL') {
      const waid = params.find((p) => p.toLowerCase().startsWith('waid='))?.slice(5).replace(/\D/g, '')
      if (waid) waId ??= waid
      const phone = text(value.replace(/^tel:/i, '')) ?? (waid ? `+${waid}` : undefined)
      if (phone !== undefined && phones.length < MAX_PHONES) phones.push(phone)
    }
  }
  const name = formatted ?? structured
  return { ...(name !== undefined ? { name } : {}), phones, ...(waId !== undefined ? { waId } : {}) }
}

function unescapeValue(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_, c: string) => (c === 'n' || c === 'N' ? ' ' : c))
}
