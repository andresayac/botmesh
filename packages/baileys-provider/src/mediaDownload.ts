/**
 * Download of inbound media.
 *
 * `url`, `directPath` and `fileLength` are written by the sender, so Baileys' own
 * `downloadMediaMessage` would fetch any address they choose, for as long and as large as the
 * other end likes. This module only talks to WhatsApp's media hosts, through `@botmesh/http`
 * (every hop vetted, size and time capped), and checks the MAC before decrypting.
 */

import { createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto'
import { extractMessageContent, getContentType, getMediaKeys, toNumber, type MediaType, type WAMessage } from '@whiskeysockets/baileys'
import { MediaTooLargeError } from '@botmesh/core'
import { fetchBuffer, isAllowedHostUrl, SecureHttpError, type HostResolver } from '@botmesh/http'

/** How the provider downloads the media users send. */
export interface InboundMediaConfig {
  /** Largest file accepted, in bytes (it is held in memory). Default 100 MiB. */
  maxBytes?: number
  /** Time allowed for the whole download, a re-upload request included. Default 2 minutes. */
  timeoutMs?: number
  /** DNS resolver used to vet hosts (tests, egress gateways). */
  resolver?: HostResolver
  /** Custom fetch (tests, egress proxies). */
  fetch?: typeof globalThis.fetch
}

export const INBOUND_MEDIA_MAX_BYTES = 100 * 1024 * 1024
const INBOUND_MEDIA_TIMEOUT_MS = 120_000

const MEDIA_HOST = 'mmg.whatsapp.net'
const TRUSTED = { hosts: ['whatsapp.net'] } as const
/** What the ciphertext adds to the file: AES padding (up to 16 bytes) and the MAC. */
const MAC_BYTES = 10
const OVERHEAD = 16 + MAC_BYTES
/** Tolerance over the size the sender declared. */
const DECLARED_SLACK = 1024 * 1024

interface MediaContent { url?: string | null; directPath?: string | null; mediaKey?: Uint8Array | string | null; fileLength?: unknown }

/** The size the sender declared, or `undefined`. A claim: use it to refuse early, never to accept. */
export function declaredSize(content: { fileLength?: unknown } | null | undefined): number | undefined {
  const raw = content?.fileLength
  if (raw === undefined || raw === null) return undefined
  const size = toNumber(raw as Parameters<typeof toNumber>[0])
  return Number.isSafeInteger(size) && size > 0 ? size : undefined
}

/** The address to download from: always https on a WhatsApp host, whatever the sender wrote. */
export function trustedMediaUrl({ url, directPath }: MediaContent): string {
  const trusted = isAllowedHostUrl(url, TRUSTED) ? url : undefined
  if (directPath) {
    // It is appended to the host: anything but a path ('@evil.com/x') would replace it.
    const candidate = directPath.startsWith('/') ? `https://${trusted ? new URL(trusted).host : MEDIA_HOST}${directPath}` : undefined
    if (isAllowedHostUrl(candidate, TRUSTED)) return candidate
  } else if (trusted) {
    return trusted
  }
  throw new Error('the message does not point to a WhatsApp media server')
}

/** Download and decrypt the media of `message`, asking the sender's phone to re-upload expired media. */
export async function downloadInboundMedia(
  message: WAMessage,
  reuploadRequest: (message: WAMessage) => Promise<WAMessage>,
  config: InboundMediaConfig = {},
): Promise<Buffer> {
  const deadline = Date.now() + (config.timeoutMs ?? INBOUND_MEDIA_TIMEOUT_MS)
  try {
    return await downloadOnce(message, config, deadline)
  } catch (error) {
    if (!(error instanceof SecureHttpError) || (error.status !== 404 && error.status !== 410)) throw error
    const fresh = await beforeDeadline(reuploadRequest(message), deadline)
    return downloadOnce(fresh, config, deadline)
  }
}

async function downloadOnce(message: WAMessage, config: InboundMediaConfig, deadline: number): Promise<Buffer> {
  const content = extractMessageContent(message.message)
  const field = content ? getContentType(content) : undefined
  const media = (field ? content?.[field] : undefined) as MediaContent | null | undefined
  if (!field || !media || typeof media !== 'object' || !(media.url || media.directPath)) throw new Error('not a media message')

  const maxBytes = config.maxBytes ?? INBOUND_MEDIA_MAX_BYTES
  const declared = declaredSize(media)
  if (declared !== undefined && declared > maxBytes) throw new MediaTooLargeError(declared, maxBytes)
  // A sender that declares 1 kB and serves 90 MB is cut off, not buffered.
  const limit = declared === undefined ? maxBytes : Math.min(maxBytes, declared + DECLARED_SLACK)

  const url = trustedMediaUrl(media)
  const { cipherKey, iv, macKey } = await getMediaKeys(media.mediaKey, field.replace('Message', '') as MediaType)
  let encrypted: Buffer
  try {
    encrypted = await fetchBuffer(url, {
      headers: { Origin: 'https://web.whatsapp.com' },
      maxBytes: limit + OVERHEAD,
      timeoutMs: Math.max(1, deadline - Date.now()),
      ...(config.resolver ? { resolver: config.resolver } : {}),
      ...(config.fetch ? { fetch: config.fetch } : {}),
    })
  } catch (error) {
    if (error instanceof SecureHttpError && error.code === 'RESPONSE_TOO_LARGE') throw new MediaTooLargeError(limit + 1, limit)
    throw error
  }

  const body = encrypted.subarray(0, -MAC_BYTES)
  const mac = encrypted.subarray(-MAC_BYTES)
  const expected = createHmac('sha256', macKey!).update(iv).update(body).digest().subarray(0, MAC_BYTES)
  if (mac.length !== MAC_BYTES || !timingSafeEqual(mac, expected)) throw new Error('the media is corrupt (MAC mismatch)')
  const aes = createDecipheriv('aes-256-cbc', cipherKey, iv)
  return Buffer.concat([aes.update(body), aes.final()])
}

/** `promise`, or a rejection at `deadline` (Baileys waits for the phone without a limit). */
async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for the phone to upload the media again')), Math.max(1, deadline - Date.now()))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
