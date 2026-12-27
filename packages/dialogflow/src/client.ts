/**
 * DialogflowClient — `detectIntent` over the REST API for Dialogflow ES (v2)
 * and CX (v3), normalized into one {@link DialogflowResult} shape.
 */

import { createHash } from 'node:crypto'
import { secureFetch } from '@botmesh/http'
import {
  DialogflowError,
  ServiceAccountTokenSource,
  type AccessTokenSource,
  type HttpOptions,
  type ServiceAccountCredentials,
} from './auth.js'
import { checkLocation, invalidConfig } from './validate.js'

/** Dialogflow CX agent coordinates. */
export interface DialogflowCxAgent {
  /** Agent id (the UUID in the console URL). */
  agentId: string
  /** Agent region, e.g. `'us-central1'`, `'europe-west1'` or `'global'`. */
  location: string
  /** Optional environment id (defaults to the draft agent). */
  environment?: string
}

/** Client configuration shared by ES and CX. */
export interface DialogflowClientConfig {
  /** Google Cloud project id. Defaults to `credentials.project_id`. */
  projectId?: string
  /** Service-account JSON key. Required unless `tokenSource` is given. */
  credentials?: ServiceAccountCredentials
  /** Custom bearer-token source (e.g. workload identity); overrides `credentials`. */
  tokenSource?: AccessTokenSource
  /** Language of the queries, one the agent supports (default `'en'`). */
  languageCode?: string
  /** Use Dialogflow CX instead of ES. */
  cx?: DialogflowCxAgent
  /** ES only: regional agent location (`'europe-west1'`…). Default global. */
  location?: string
  /** ES only: published environment id. Default the draft agent. */
  environment?: string
  /** Override the API base URL (default derived from the location). */
  baseUrl?: string
  /** Same as `baseUrl` (its name before it was shared by every package). */
  apiBaseUrl?: string
  /** HTTP knobs for `secureFetch` (tests inject `fetch` and `resolver`). */
  http?: HttpOptions
  /** Clock override (tests). */
  now?: () => number
}

/** Normalized detectIntent result (ES and CX). */
export interface DialogflowResult {
  /**
   * Matched intent display name, or `null` when there is none: nothing matched, or CX answered
   * without an intent (form filling, a playbook, a knowledge connector or an event).
   */
  intent: string | null
  /** Full intent resource name, when matched. */
  intentId?: string
  /** Intent detection confidence in `[0, 1]`. */
  confidence: number
  /** True for the ES fallback intent, or a CX `NO_MATCH` / `NO_INPUT`. */
  isFallback: boolean
  /** CX match type, when sent (`'INTENT'`, `'PARAMETER_FILLING'`, `'PLAYBOOK'`, `'NO_MATCH'`…). */
  matchType?: string
  /** Extracted parameters (plain JSON). */
  parameters: Record<string, unknown>
  /** ES: `allRequiredParamsPresent`. CX: always `true` (form filling lives in pages). */
  allRequiredParamsPresent: boolean
  /** Text responses, in order (ES fulfillmentMessages / CX responseMessages). */
  messages: string[]
  /** ES fulfillmentText, or the CX text messages joined by a newline. */
  fulfillmentText: string
  /** ES action name, when set. */
  action?: string
  /** CX current page display name, when set. */
  page?: string
  /** The raw `queryResult` JSON. */
  raw: unknown
}

/** Per-request options. */
export interface DetectIntentOptions {
  languageCode?: string
  /** Sent as `queryParams` verbatim (ES: contexts/payload…; CX: parameters/payload…). */
  queryParams?: Record<string, unknown>
}

type Json = Record<string, unknown>

const isObj = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x)
const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : undefined)
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0)

/**
 * Map an arbitrary chat/session key to a valid Dialogflow session id
 * (≤ 36 chars of `[A-Za-z0-9_-]`). The key is hashed, never parsed, so it
 * stays opaque — and private (a phone number is not sent to Google).
 */
export function toSessionId(key: string): string {
  return createHash('sha256').update(key).digest('base64url').slice(0, 32)
}

/** Keys that would reach an object's prototype when assigned or spread by user code. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * The parameters as a plain object without prototype-reaching keys: they come from a remote
 * service, and an own `__proto__` key (which `JSON.parse` creates) would replace the prototype of
 * whatever object user code copies them into.
 */
function safeParameters(parameters: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!isObj(parameters)) return out
  for (const [key, value] of Object.entries(parameters)) if (!UNSAFE_KEYS.has(key)) out[key] = value
  return out
}

/**
 * The text responses in order. ES returns the responses of every platform (`platform: 'TELEGRAM'`…)
 * next to the default ones; when the agent has default responses only those are kept, so a reply is
 * never duplicated per platform.
 */
function textMessages(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const all: string[] = []
  const unspecified: string[] = []
  for (const m of list) {
    if (!isObj(m) || !isObj(m.text)) continue
    const texts = m.text.text
    if (!Array.isArray(texts)) continue
    const isDefault = m.platform === undefined || m.platform === 'PLATFORM_UNSPECIFIED'
    for (const t of texts) {
      if (typeof t !== 'string' || !t) continue
      all.push(t)
      if (isDefault) unspecified.push(t)
    }
  }
  return unspecified.length > 0 ? unspecified : all
}

/** Normalize a v2 (ES) `queryResult`. */
export function normalizeEsResult(qr: unknown): DialogflowResult {
  const q = isObj(qr) ? qr : {}
  const intent = isObj(q.intent) ? q.intent : undefined
  const messages = textMessages(q.fulfillmentMessages)
  const fulfillmentText = str(q.fulfillmentText) ?? messages.join('\n')
  const name = intent ? str(intent.displayName) ?? null : null
  return {
    intent: name,
    ...(intent && str(intent.name) ? { intentId: str(intent.name) } : {}),
    confidence: num(q.intentDetectionConfidence),
    isFallback: intent ? intent.isFallback === true : true,
    parameters: safeParameters(q.parameters),
    allRequiredParamsPresent: q.allRequiredParamsPresent !== false,
    messages: messages.length > 0 ? messages : fulfillmentText ? [fulfillmentText] : [],
    fulfillmentText,
    ...(str(q.action) ? { action: str(q.action) } : {}),
    raw: qr,
  }
}

/** Normalize a v3 (CX) `queryResult`. */
export function normalizeCxResult(qr: unknown): DialogflowResult {
  const q = isObj(qr) ? qr : {}
  const match = isObj(q.match) ? q.match : {}
  const intent = isObj(match.intent) ? match.intent : isObj(q.intent) ? q.intent : undefined
  const matchType = str(match.matchType)
  // CX fills `intent` only for an intent match: form filling, playbooks, knowledge connectors and
  // events are answers too. Without a match type there is only the intent to go by.
  const typed = matchType !== undefined && matchType !== 'MATCH_TYPE_UNSPECIFIED'
  const noMatch = matchType === 'NO_MATCH' || matchType === 'NO_INPUT'
  const messages = textMessages(q.responseMessages)
  const page = isObj(q.currentPage) ? str(q.currentPage.displayName) : undefined
  return {
    intent: !noMatch && intent ? str(intent.displayName) ?? null : null,
    ...(!noMatch && intent && str(intent.name) ? { intentId: str(intent.name) } : {}),
    confidence: num(match.confidence ?? q.intentDetectionConfidence),
    isFallback: noMatch || (!typed && !intent),
    ...(matchType !== undefined ? { matchType } : {}),
    parameters: safeParameters(isObj(q.parameters) ? q.parameters : match.parameters),
    allRequiredParamsPresent: true,
    messages,
    fulfillmentText: messages.join('\n'),
    ...(page ? { page } : {}),
    raw: qr,
  }
}

export class DialogflowClient {
  readonly projectId: string
  readonly languageCode: string
  readonly edition: 'es' | 'cx'
  private readonly tokens: AccessTokenSource

  constructor(private readonly config: DialogflowClientConfig) {
    if (!config || typeof config !== 'object') invalidConfig('DialogflowClient needs a config object ({ credentials } or { projectId, tokenSource })')
    if (config.tokenSource) this.tokens = config.tokenSource
    else if (config.credentials) this.tokens = new ServiceAccountTokenSource(config.credentials, config.http, config.now)
    else throw new DialogflowError('either credentials or tokenSource is required', undefined, 'INVALID_CREDENTIALS')
    const projectId = config.projectId ?? config.credentials?.project_id
    if (!projectId) throw new DialogflowError('projectId is required (or credentials.project_id)', undefined, 'INVALID_CONFIG')
    if (config.cx && (!config.cx.agentId || !config.cx.location)) {
      throw new DialogflowError('cx.agentId and cx.location are required for Dialogflow CX', undefined, 'INVALID_CONFIG')
    }
    if (config.baseUrl !== undefined && config.apiBaseUrl !== undefined && config.baseUrl !== config.apiBaseUrl) {
      throw new TypeError('DialogflowClient: `baseUrl` and `apiBaseUrl` are the same option; set only `baseUrl`')
    }
    checkLocation(config.cx?.location, 'cx.location')
    checkLocation(config.location, 'location')
    this.projectId = projectId
    this.languageCode = config.languageCode ?? 'en'
    this.edition = config.cx ? 'cx' : 'es'
  }

  /** The REST URL of a session's `detectIntent`. */
  sessionUrl(sessionId: string): string {
    const p = encodeURIComponent(this.projectId)
    const s = encodeURIComponent(sessionId)
    const cx = this.config.cx
    if (cx) {
      const loc = encodeURIComponent(cx.location)
      const base = this.config.baseUrl ?? this.config.apiBaseUrl ?? (cx.location === 'global' ? 'https://dialogflow.googleapis.com' : `https://${loc}-dialogflow.googleapis.com`)
      const env = cx.environment ? `/environments/${encodeURIComponent(cx.environment)}` : ''
      return `${base}/v3/projects/${p}/locations/${loc}/agents/${encodeURIComponent(cx.agentId)}${env}/sessions/${s}:detectIntent`
    }
    const location = this.config.location
    const regional = location && location !== 'global'
    const base = this.config.baseUrl ?? this.config.apiBaseUrl ?? (regional ? `https://${encodeURIComponent(location)}-dialogflow.googleapis.com` : 'https://dialogflow.googleapis.com')
    const parent = regional ? `projects/${p}/locations/${encodeURIComponent(location)}` : `projects/${p}`
    const env = this.config.environment ? `/environments/${encodeURIComponent(this.config.environment)}/users/-` : ''
    return `${base}/v2/${parent}/agent${env}/sessions/${s}:detectIntent`
  }

  /** Send `text` to the agent in session `sessionId` and normalize the answer. */
  async detectIntent(sessionId: string, text: string, opts: DetectIntentOptions = {}): Promise<DialogflowResult> {
    const languageCode = opts.languageCode ?? this.languageCode
    const queryInput = this.edition === 'cx'
      ? { text: { text }, languageCode }
      : { text: { text, languageCode } }
    const payload = JSON.stringify({ queryInput, ...(opts.queryParams ? { queryParams: opts.queryParams } : {}) } satisfies Json)
    const url = this.sessionUrl(sessionId)
    let token = ''
    const post = async () => {
      token = await this.tokens.getAccessToken()
      if (typeof token !== 'string' || !token) {
        throw new DialogflowError('the token source returned no access token', undefined, 'INVALID_TOKEN')
      }
      return secureFetch(url, {
        ...this.config.http,
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
        body: payload,
      })
    }
    let { response, body } = await post()
    // A token revoked or expired early (or a clock that jumped back) answers 401: drop the cached
    // token and retry once with a fresh one.
    if (response.status === 401 && this.tokens.invalidate) {
      this.tokens.invalidate(token)
      ;({ response, body } = await post())
    }
    let json: unknown
    try {
      json = JSON.parse(body.toString('utf8'))
    } catch {
      json = undefined
    }
    if (!response.ok) {
      const err = isObj(json) && isObj(json.error) ? json.error : {}
      throw new DialogflowError(
        `detectIntent failed: ${str(err.message) ?? `HTTP ${response.status}`}`,
        response.status,
        str(err.status) ?? 'HTTP_ERROR',
      )
    }
    const qr = isObj(json) ? json.queryResult : undefined
    return this.edition === 'cx' ? normalizeCxResult(qr) : normalizeEsResult(qr)
  }
}
