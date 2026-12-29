/**
 * @botmesh/meta — types for the WhatsApp Cloud API (official Meta) transport.
 */

import type { SecureFetchOptions } from '@botmesh/http'
import type { IdentityMap } from './identity.js'
import type { SessionWindowManager, SessionWindowOptions } from './sessionWindow.js'
import type { UsageTracker, UsageTrackerOptions } from './pricing.js'
import type { FlowRef } from './flows.js'
import type { MarketingMessagesOptions } from './templateRouting.js'
import type { LoggerLike } from '@botmesh/core'

export interface CloudAPIProviderConfig {
  /** Permanent (system-user) access token with whatsapp_business_messaging. */
  accessToken: string
  /**
   * The phone-number id of the sending number (from the Meta app dashboard). A
   * number (e.g. parsed from JSON) is accepted when it is a safe integer.
   */
  phoneNumberId: string | number
  /** Shared secret the host configured in the webhook subscription (GET verify). */
  verifyToken: string
  /**
   * App secret — when set, inbound POSTs are verified against the
   * `X-Hub-Signature-256` header (HMAC-SHA256). Strongly recommended.
  */
  appSecret?: string
  /**
   * Explicitly allow unsigned webhook POSTs. Intended only for isolated local
   * development; production deployments should always configure `appSecret`.
   */
  allowUnsignedWebhooks?: boolean
  /** Graph API version, e.g. `'v26.0'`. Default: `DEFAULT_GRAPH_API_VERSION` from `@botmesh/graph-core` (the current version, `'v26.0'`). */
  apiVersion?: string
  /** Graph base URL. Default 'https://graph.facebook.com'. */
  graphUrl?: string
  /**
   * Time allowed for each Graph API request (send, mark read, media lookup), in ms.
   * A request that takes longer rejects with a `ProviderError`. Default 60 000.
   * Media uploads use `uploadTimeoutMs`; the media CDN download has its own
   * `mediaDownload.timeoutMs`.
   */
  requestTimeoutMs?: number
  /**
   * Time allowed for one media upload (`POST /{phone-number-id}/media`, up to 100 MB),
   * in ms. Default 300 000 (5 minutes), or `requestTimeoutMs` when that is larger.
   */
  uploadTimeoutMs?: number
  /** Safe-download policy for inbound media. HTTPS/public hosts are enforced by default. */
  mediaDownload?: Omit<SecureFetchOptions, 'fetch'>
  /** The bot's own wa_id (for identity/mention logic). Optional. */
  selfId?: string
  /**
   * Where learned phone ↔ BSUID links are kept. WhatsApp username users arrive
   * with only a business-scoped user id (BSUID); a user first seen with a phone
   * number keeps the phone-based chatId only if this map remembers the link.
   * Default: a bounded in-memory {@link MemoryIdentityMap} (lost on restart).
   * Provide a persistent implementation (sync or async) to keep ids stable
   * across restarts.
   */
  identityMap?: IdentityMap
  /**
   * 24 h customer-service window management: track each chat's last inbound
   * message, reopen closed chats with an approved template and retry the
   * original send once the user replies. Pass options (or a shared
   * {@link SessionWindowManager}). Off by default: sends outside the window
   * reject with `OutsideSessionWindowError`.
   */
  sessionWindow?: SessionWindowOptions | SessionWindowManager
  /**
   * Aggregate the `pricing` of status webhooks per chat/category (see
   * `provider.usage`). Default: an in-memory bounded {@link UsageTracker};
   * `false` disables counting (pricing still reaches `platformData`).
   */
  usage?: UsageTrackerOptions | UsageTracker | false
  /**
   * Published WhatsApp Flows for `flow().form()`, keyed by form id: a Flow id
   * (all digits), a Flow name, or a {@link FlowRef} (e.g. `{ flowId, mode: 'draft' }`
   * to test an unpublished draft). Forms without a mapping (and without
   * `.form(def, { nativeId })`) fall back to field-by-field questions.
   * `publishForm()` fills this in at runtime.
   */
  flows?: Record<string, string | FlowRef>
  /** WhatsApp Business Account id: needed by `publishForm()`, and by `marketingMessages` to read template categories. */
  wabaId?: string
  /**
   * Send marketing templates through Meta's Marketing Messages API
   * (`/marketing_messages`) and the rest through `/messages`. Meta stops accepting
   * marketing templates on `/messages` on 2027-04-13 for new accounts and on 2027-10-13 for
   * all. `true` reads the category of each template from Meta (it needs `wabaId` and a token
   * with `whatsapp_business_management`); pass options to give the categories yourself.
   * Default: off, every template goes through `/messages`.
   */
  marketingMessages?: boolean | MarketingMessagesOptions
  /**
   * Language of the built-in labels baked into a Flow by `publishForm()` (the
   * default submit button, `core.form.submit`) when the form sets no
   * `submitLabel`. A published Flow cannot follow each user's `ctx.lang`, so set
   * it to the bot's language (`BotConfig.lang`). Default `'en'`, the core
   * default; `publishForm(def, { lang })` overrides it per Flow.
   */
  lang?: string
  /**
   * @deprecated Pass a `logger` (any `LoggerLike`, e.g. `pino({ level: 'debug' })`)
   * instead. Removal planned for v3.
   */
  debug?: boolean
  logger?: LoggerLike
}

/* --- Graph API request/response shapes (subset used) --------------------- */

/**
 * Graph API error body.
 *
 * @deprecated No longer used by the provider: Graph responses are checked by
 * `readGraphResponse()` from `@botmesh/graph-core`, which maps errors to the core
 * `ProviderError` subclasses. Will be removed in a future release; use
 * `GraphSendMessageResponse['error']` or `GraphError` from `@botmesh/graph-core`.
 */
export interface GraphErrorBody {
  error?: {
    code?: number
    message?: string
    error_subcode?: number
    fbtrace_id?: string
  }
}

export interface GraphSendMessageResponse {
  messages?: Array<{ id: string }>
  /** `input` echoes `to`/`recipient`; `wa_id` is omitted for BSUID sends Meta can't map to a phone. */
  contacts?: Array<{ input?: string; wa_id?: string; user_id?: string }>
  error?: {
    code?: number
    message?: string
    error_subcode?: number
    fbtrace_id?: string
  }
}
