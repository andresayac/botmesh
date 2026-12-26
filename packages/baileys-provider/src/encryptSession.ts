/**
 * Encryption at rest for a session store: a wrapper that encrypts each value before it
 * reaches the database (AES-256-GCM, a random nonce per value).
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { SessionStore } from '@botmesh/core/spi'

const ALGORITHM = 'aes-256-gcm'
const PREFIX = 'enc1:'
const NONCE_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32

function keyBytes(key: Uint8Array | string): Buffer {
  const bytes = typeof key === 'string' ? Buffer.from(key, /^[0-9a-f]{64}$/i.test(key) ? 'hex' : 'base64') : Buffer.from(key ?? [])
  if (bytes.length !== KEY_BYTES) {
    throw new TypeError(`encryptSessionStore: the key must be ${KEY_BYTES} bytes (as bytes, base64 or hexadecimal), for example from \`openssl rand -base64 32\``)
  }
  return bytes
}

/**
 * Encrypt what `store` keeps. The database then holds no usable credentials without `key`.
 *
 * Each value is tied to its session and record name, so a value moved to another place is
 * rejected. Record names are NOT encrypted, and they contain phone numbers and WhatsApp ids of
 * contacts. A store written with encryption can only be read with the same key: if the key is
 * lost or changed, the device has to be linked again.
 *
 * @param key 32 random bytes, as a `Uint8Array`, base64 or hexadecimal. Keep it outside the database.
 *
 * @example
 * ```ts
 * const sessionStore = encryptSessionStore(store.sessions(), process.env.SESSION_KEY!)
 * const provider = new BaileysProvider({ session: 'my-bot', sessionStore })
 * ```
 */
export function encryptSessionStore(store: SessionStore, key: Uint8Array | string): SessionStore {
  const secret = keyBytes(key)
  const context = (session: string, name: string): Buffer => Buffer.from(JSON.stringify([session, name]), 'utf8')

  const seal = (session: string, name: string, value: string): string => {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv(ALGORITHM, secret, nonce, { authTagLength: TAG_BYTES }).setAAD(context(session, name))
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64')
  }

  const open = (session: string, name: string, stored: string): string => {
    if (!stored.startsWith(PREFIX)) {
      throw new Error(`encryptSessionStore: the session "${session}" was stored without encryption. Nothing was changed`)
    }
    const bytes = Buffer.from(stored.slice(PREFIX.length), 'base64')
    try {
      const decipher = createDecipheriv(ALGORITHM, secret, bytes.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
        .setAAD(context(session, name))
        .setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
      return Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
    } catch {
      throw new Error(`encryptSessionStore: the session "${session}" cannot be decrypted (another key, or damaged data). Nothing was changed`)
    }
  }

  return {
    start: async () => { await store.start?.() },
    claim: (session) => store.claim(session),
    keys: (session, prefix) => store.keys(session, prefix),
    clear: (session, token) => store.clear(session, token),
    async read(session, keys) {
      const out = new Map<string, string>()
      for (const [name, stored] of await store.read(session, keys)) out.set(name, open(session, name, stored))
      return out
    },
    write(session, token, changes) {
      const sealed = new Map<string, string | null>()
      for (const [name, value] of changes) sealed.set(name, value === null ? null : seal(session, name, value))
      return store.write(session, token, sealed)
    },
  }
}
