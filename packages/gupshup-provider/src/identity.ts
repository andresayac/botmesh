/**
 * identity — WhatsApp usernames / business-scoped user ids (BSUID). A user with a username may
 * arrive with a phone, a BSUID or both. `GupshupIdentity` keeps one id per person: the first
 * one the bot saw, preferring the phone.
 */

/** Learned BSUID → phone links; plug one in to keep phone-based ids across restarts. */
export interface GupshupIdentityMap {
  get(bsuid: string): string | undefined
  /** Called when a callback carries both. Must not throw; write to your database in the background. */
  set(bsuid: string, phone: string): void
}

const MAX_ENTRIES = 10_000
const BSUID_RE = /^[A-Za-z]{2}(?:\.[A-Za-z0-9]{1,128}){1,3}$/

/** Whether `id` is a business-scoped user id (`CO.13491208655302741918`) and not a phone number. */
export function isBsuid(id: string): boolean {
  return BSUID_RE.test(id)
}

export class GupshupIdentity {
  /** Phone or BSUID → the id already emitted for that person (least recently used evicted). */
  private readonly pins = new Map<string, string>()

  constructor(private readonly map?: GupshupIdentityMap) {}

  /** The canonical id of a party, or `undefined` when the callback names nobody. */
  resolve(phone: string | undefined, bsuid: string | undefined): string | undefined {
    if (!bsuid) return phone && (this.pins.get(phone) ?? phone)
    if (phone && this.map?.get(bsuid) !== phone) this.map?.set(bsuid, phone)
    const id = (phone && this.pins.get(phone)) ?? this.pins.get(bsuid) ?? phone ?? this.map?.get(bsuid) ?? bsuid
    this.pin(bsuid, id)
    if (phone) this.pin(phone, id)
    return id
  }

  /** The other ids known for a person (phone and BSUID). */
  aliasesOf(userId: string): string[] {
    const stored = isBsuid(userId) ? this.map?.get(userId) : undefined
    const canonical = this.pins.get(userId) ?? stored ?? userId
    const aliases = new Set([canonical, ...(stored ? [stored] : [])])
    for (const [key, id] of this.pins) if (id === canonical) aliases.add(key)
    aliases.delete(userId)
    return [...aliases]
  }

  private pin(key: string, id: string): void {
    this.pins.delete(key)
    this.pins.set(key, id)
    if (this.pins.size > MAX_ENTRIES) this.pins.delete(this.pins.keys().next().value!)
  }
}
