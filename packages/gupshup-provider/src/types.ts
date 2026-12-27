/**
 * @botmesh/gupshup — configuration and Gupshup WhatsApp API wire shapes
 * (subset used). Inbound callbacks are the Gupshup **v2** format.
 */

import type { ProviderHttpOptions } from './http.js'
import type { LoggerLike } from '@botmesh/core'
import type { GupshupIdentityMap } from './identity.js'

export interface GupshupProviderConfig {
  /** App id of the Gupshup console; required with `customerSecret`. */
  appId?: string
  /**
   * Customer secret of the app (Gupshup console; valid for up to 90 days). The provider
   * generates the 24 h Customer App Token from it and renews it.
   */
  customerSecret?: string
  /**
   * Token sent as `Authorization: Bearer`, or a function asked for it before every call: for
   * apps linked to a partner (Universal Token), or when you generate the token yourself.
   */
  token?: string | (() => string | Promise<string>)
  /**
   * Account or app API key (`apikey` header).
   *
   * @deprecated Gupshup stops accepting API keys on 2027-03-31: use `appId` + `customerSecret`,
   * or `token`.
   */
  apiKey?: string
  /** Gupshup app name (`src.name`). */
  appName: string
  /** The app's WhatsApp business number, digits with country code (e.g. `'917834811114'`). */
  source: string
  /** API base. Default `'https://api.gupshup.io'`. */
  baseUrl?: string
  /**
   * Shared secret that authenticates callbacks. Gupshup does not sign its
   * callbacks, so put the secret in the callback URL you register
   * (`https://bot.example.com/gupshup?token=<secret>`) and use
   * `ingestRequest({ url, body, headers })`, or forward it as a header.
   * Compared in constant time. Prefer a URL-safe secret (`openssl rand -hex 32`);
   * a base64 one may be pasted raw (`+` in the query is also matched as `+`)
   * or percent-encoded. Required unless `allowUnsignedWebhooks`.
   */
  webhookToken?: string
  /** Header carrying the token for `ingest()`. Default `'x-webhook-token'`. */
  webhookTokenHeader?: string
  /** Query parameter carrying the token for `ingestRequest()`. Default `'token'`. */
  webhookTokenParam?: string
  /** Explicit local-development escape hatch: accept callbacks without the token. */
  allowUnsignedWebhooks?: boolean
  /** `secureFetch` options for every outbound request (REST + media). `fetch`/`resolver` are test seams. */
  http?: ProviderHttpOptions
  /** The bot's own id (defaults to `source`). */
  selfId?: string
  /**
   * Label of the list button used when `buttons` (4–10, no URLs) are sent as a WhatsApp
   * list (lists sent as `list` content use their own `buttonText`). Max 20 characters.
   * Default `'Options'` (e.g. `'Opciones'` for a Spanish bot).
   */
  listButtonText?: string
  /**
   * Where the links between a business-scoped user id (BSUID) and a phone number are kept, so
   * a user with a WhatsApp username keeps the same id after a restart. Any `Map` works; load
   * it from your database at startup. Without it links are only kept in memory.
   */
  identityMap?: GupshupIdentityMap
  /**
   * @deprecated Pass a `logger` (any `LoggerLike`, e.g. `pino({ level: 'debug' })`)
   * instead. Removal planned for v3.
   */
  debug?: boolean
  logger?: LoggerLike
}

export interface GupshupSender {
  /** Missing for users with a WhatsApp username the business has not talked to recently. */
  phone?: string
  /** Business-scoped user id (Gupshup's docs use both spellings). */
  user_id?: string
  userId?: string
  username?: string
  name?: string
  country_code?: string
  dial_code?: string
}

/** Inner message object of a `type: 'message'` callback. */
export interface GupshupMessagePayload {
  id?: string
  source?: string
  type?: string
  payload?: Record<string, unknown>
  sender?: GupshupSender
  context?: { id?: string; gsId?: string }
  [key: string]: unknown
}

/** Inner object of a `type: 'message-event'` callback. */
export interface GupshupEventPayload {
  id?: string
  gsId?: string
  type?: string
  destination?: string
  userId?: string
  user_id?: string
  payload?: { code?: number; reason?: string; ts?: number; [key: string]: unknown }
  [key: string]: unknown
}

/** A v2 callback envelope. */
export interface GupshupCallback {
  app?: string
  timestamp?: number
  version?: number
  type?: 'message' | 'message-event' | 'user-event' | 'billing-event' | (string & {})
  payload?: GupshupMessagePayload | GupshupEventPayload
  [key: string]: unknown
}

/** Response of `POST /wa/api/v1/msg` and `/wa/api/v1/template/msg`. */
export interface GupshupSendResponse {
  status?: string
  messageId?: string
  message?: string
}
