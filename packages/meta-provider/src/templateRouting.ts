/**
 * templateRouting — which Graph endpoint a template goes to. Meta moves marketing templates
 * from `/messages` to `/marketing_messages` (Marketing Messages API) while utility and
 * authentication ones stay, so a send needs the template's category. {@link TemplateRouter}
 * learns it from the application, the Message Templates API and the
 * `template_category_update` webhook, and corrects itself when Graph refuses an endpoint.
 */

import type { LoggerLike } from '@botmesh/core'
import { graphErrorCode } from '@botmesh/graph-core'
import type { MaybePromise } from './identity.js'

/** Category of a WhatsApp template, as Meta writes it. */
export type TemplateCategory = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION'

/** What identifies a template in a send. */
export interface TemplateKey {
  name: string
  /** The language code of the send, e.g. `es` or `en_US`. */
  language: string
}

export interface MarketingMessagesOptions {
  /**
   * Category of your templates, by template name, or a function that returns it. A
   * template it does not know (`undefined`) is looked up in Meta when the provider has a
   * `wabaId`. A change that Meta reports later wins over this.
   */
  categories?: Record<string, TemplateCategory> | ((template: TemplateKey) => MaybePromise<TemplateCategory | undefined>)
  /** How long a category read from Meta is used before asking again, in ms. Default 3 600 000 (1 hour). */
  cacheMs?: number
  /**
   * What Meta does with a marketing template while your account has not accepted the terms
   * of the Marketing Messages API: `true` (Meta's default) delivers it through the Cloud API,
   * `false` refuses it (`product_policy: 'STRICT'`).
   */
  fallback?: boolean
  /**
   * Share message activity, such as reads, with Meta to optimize delivery
   * (`message_activity_sharing`). Default: the setting of your WhatsApp Business Account.
   */
  activitySharing?: boolean
}

/** The Graph path that receives a message, after the phone number id. */
export type SendEndpoint = 'messages' | 'marketing_messages'

/** Reads one page of `GET /{WABA-ID}/message_templates`. */
export type TemplatePageReader = (query: Record<string, string>) => Promise<unknown>

const CATEGORIES: ReadonlySet<unknown> = new Set<TemplateCategory>(['MARKETING', 'UTILITY', 'AUTHENTICATION'])
const DEFAULT_CACHE_MS = 3_600_000
/** After a lookup that found nothing, sends do not ask again for this long. */
const LOOKUP_RETRY_MS = 60_000
/** The `name` filter may match other templates too: pages, and time, spent before giving up. */
const MAX_PAGES = 10
const LOOKUP_BUDGET_MS = 10_000
const PAGE_SIZE = 100
/** Templates remembered; an account holds up to a few thousand. */
const MAX_ENTRIES = 10_000

/** Marketing template on `/messages` while the account has marketing disabled there. */
const MARKETING_DISABLED = 131063
/** Utility or authentication template on `/marketing_messages`. */
const NOT_MARKETING: ReadonlySet<number | undefined> = new Set([131055, 134100])

interface Entry {
  marketing: boolean
  readAt: number
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Meta writes `en-US` in webhooks and `en_US` in the API. */
const keyOf = ({ name, language }: TemplateKey): string => `${name}\n${language.replace(/-/g, '_').toLowerCase()}`

/** The template of a Cloud API message body, if it is one. */
function templateOf(message: Record<string, unknown>): TemplateKey | undefined {
  if (message['type'] !== 'template' || !isRecord(message['template'])) return undefined
  const { name, language } = message['template']
  const code = isRecord(language) ? language['code'] : undefined
  return typeof name === 'string' && typeof code === 'string' ? { name, language: code } : undefined
}

/** Throws a `TypeError` that names the wrong option. */
export function assertMarketingMessages(options: MarketingMessagesOptions, wabaId: string | undefined): void {
  const { categories, cacheMs } = options
  if (categories === undefined && !wabaId) {
    throw new TypeError('CloudAPIProvider: `marketingMessages` needs `wabaId`, to read the category of each template from Meta, or `marketingMessages.categories`')
  }
  if (isRecord(categories)) {
    for (const [name, category] of Object.entries(categories)) {
      if (!CATEGORIES.has(category)) {
        throw new TypeError(`CloudAPIProvider: \`marketingMessages.categories\`: the category of ${JSON.stringify(name)} must be ${[...CATEGORIES].join(', ')}`)
      }
    }
  }
  if (cacheMs !== undefined && !(Number.isFinite(cacheMs) && cacheMs > 0)) {
    throw new TypeError('CloudAPIProvider: `marketingMessages.cacheMs` must be a positive number of milliseconds')
  }
}

/** Sends each template through the endpoint of its category. Everything else goes to `/messages`. */
export class TemplateRouter {
  /** What Meta said about each template; it wins over `categories`. */
  private readonly known = new Map<string, Entry>()
  /** Lookups in flight, by template name. */
  private readonly lookups = new Map<string, Promise<void>>()
  /** Templates whose last lookup gave nothing → when to ask again. */
  private readonly retryAt = new Map<string, number>()
  private readonly cacheMs: number
  /** Extra fields of a `/marketing_messages` body. */
  private readonly extra: Record<string, unknown>

  constructor(
    private readonly options: MarketingMessagesOptions,
    private readonly logger: LoggerLike,
    /** Without it, only the application, the webhook and refused sends give categories. */
    private readonly readPage?: TemplatePageReader,
  ) {
    this.cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS
    this.extra = {
      ...(options.fallback === false ? { product_policy: 'STRICT' } : {}),
      ...(options.activitySharing !== undefined ? { message_activity_sharing: options.activitySharing } : {}),
    }
  }

  /**
   * Post `message` to its endpoint. When Graph refuses it there because of the category, it
   * goes to the other one, once: that refusal is the only failure known not to have
   * delivered anything.
   */
  async send<T>(
    message: Record<string, unknown>,
    post: (endpoint: SendEndpoint, message: Record<string, unknown>) => Promise<T>,
  ): Promise<{ endpoint: SendEndpoint; result: T }> {
    const attempt = async (marketing: boolean): Promise<{ endpoint: SendEndpoint; result: T }> => {
      const endpoint = marketing ? 'marketing_messages' : 'messages'
      return { endpoint, result: await post(endpoint, marketing ? { ...message, ...this.extra } : message) }
    }
    const template = templateOf(message)
    if (!template) return attempt(false)
    const marketing = await this.isMarketing(template)
    try {
      return await attempt(marketing)
    } catch (err) {
      const code = graphErrorCode(err)
      if (marketing ? !NOT_MARKETING.has(code) : code !== MARKETING_DISABLED) throw err
      this.logger.info({ template: template.name, language: template.language, code }, 'template category changed: resending through the other endpoint')
      this.remember(template, !marketing)
      return attempt(!marketing)
    }
  }

  /**
   * Apply the completed `template_category_update` changes of a webhook. The advance notice
   * (`correct_category`) is skipped: Meta keeps the current category until the change is done.
   * With `wabaId`, the templates of another business account are skipped too.
   */
  noteWebhook(body: unknown, wabaId: string | undefined): void {
    const entries = isRecord(body) && Array.isArray(body['entry']) ? body['entry'] : []
    for (const entry of entries) {
      if (!isRecord(entry) || !Array.isArray(entry['changes'])) continue
      if (wabaId !== undefined && entry['id'] !== undefined && String(entry['id']) !== wabaId) continue
      for (const change of entry['changes']) {
        if (!isRecord(change) || change['field'] !== 'template_category_update' || !isRecord(change['value'])) continue
        const value = change['value']
        const { message_template_name: name, message_template_language: language, new_category: category } = value
        if (value['correct_category'] !== undefined || value['previous_category'] === undefined) continue
        if (typeof name !== 'string' || typeof language !== 'string' || typeof category !== 'string') continue
        this.remember({ name, language }, category.toUpperCase() === 'MARKETING')
        this.logger.info({ template: name, language, category }, 'template category updated by Meta')
      }
    }
  }

  private async isMarketing(template: TemplateKey): Promise<boolean> {
    const key = keyOf(template)
    const entry = this.known.get(key)
    // Without lookups nothing newer can come but a webhook or a refusal, which overwrite it.
    if (entry && (!this.readPage || Date.now() - entry.readAt < this.cacheMs)) return entry.marketing
    if (!entry) {
      const given = await this.given(template)
      if (given !== undefined) return given === 'MARKETING'
    }
    if (this.readPage && Date.now() >= (this.retryAt.get(key) ?? 0)) await this.lookUp(template, this.readPage)
    // An old answer is a better guess than none; an unknown template goes where it always went.
    return this.known.get(key)?.marketing ?? false
  }

  /** The category the application gives. A failing function must not lose the message. */
  private async given(template: TemplateKey): Promise<TemplateCategory | undefined> {
    const { categories } = this.options
    if (typeof categories !== 'function') return categories && Object.hasOwn(categories, template.name) ? categories[template.name] : undefined
    try {
      return await categories({ ...template })
    } catch (err) {
      this.logger.warn({ err, template: template.name }, '`marketingMessages.categories` failed: category unknown')
      return undefined
    }
  }

  private async lookUp(template: TemplateKey, readPage: TemplatePageReader): Promise<void> {
    let lookup = this.lookups.get(template.name)
    if (!lookup) {
      lookup = this.readCategories(template.name, readPage).finally(() => this.lookups.delete(template.name))
      this.lookups.set(template.name, lookup)
    }
    const key = keyOf(template)
    const before = this.known.get(key)
    let reason: unknown
    try {
      await lookup
    } catch (err) {
      reason = err
    }
    if (this.known.get(key) !== before) return
    // Several sends may have waited for the same lookup: the first one reports it.
    if (Date.now() < (this.retryAt.get(key) ?? 0)) return
    bounded(this.retryAt, key, Date.now() + LOOKUP_RETRY_MS)
    this.logger.warn(
      { template: template.name, language: template.language, ...(reason !== undefined ? { err: reason } : {}) },
      before
        ? 'could not refresh the template category: using the last one known'
        : 'template category unknown: sending through /messages. Check that the template exists and that the token has whatsapp_business_management, or set `marketingMessages.categories`',
    )
  }

  /** Remember the category of every language of the templates called `name`. */
  private async readCategories(name: string, readPage: TemplatePageReader): Promise<void> {
    const deadline = Date.now() + LOOKUP_BUDGET_MS
    let after: string | undefined
    for (let page = 0; page < MAX_PAGES && Date.now() < deadline; page++) {
      const body = await readPage({ name, fields: 'name,language,category', limit: String(PAGE_SIZE), ...(after !== undefined ? { after } : {}) })
      for (const row of isRecord(body) && Array.isArray(body['data']) ? body['data'] : []) {
        if (!isRecord(row) || row['name'] !== name || typeof row['language'] !== 'string' || typeof row['category'] !== 'string') continue
        this.remember({ name, language: row['language'] }, row['category'].toUpperCase() === 'MARKETING')
      }
      const paging = isRecord(body) && isRecord(body['paging']) ? body['paging'] : undefined
      const next = paging?.['next'] !== undefined && isRecord(paging['cursors']) ? paging['cursors']['after'] : undefined
      if (typeof next !== 'string' || next === after) return
      after = next
    }
  }

  private remember(template: TemplateKey, marketing: boolean): void {
    const key = keyOf(template)
    this.retryAt.delete(key)
    bounded(this.known, key, { marketing, readAt: Date.now() })
  }
}

/** Set `key` as the newest entry, dropping the oldest one when the map is full. */
function bounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value as string)
}
