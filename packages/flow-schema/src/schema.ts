/**
 * Versioned JSON Schema (draft 2020-12) of a JSON flow document — see {@link FlowDocument}.
 * Served by the manager's REST API at `GET /v1/flows/schema` and referenced from its
 * OpenAPI document. {@link validateFlowDocument} enforces the same rules (plus expression
 * syntax and cross-field checks) without a schema-validator dependency.
 *
 * A flow document is **data only**: no code, no `eval`, no arbitrary module imports. The
 * only computation is the safe expression language (`expression.ts`) and `{{ path }}`
 * templates over `c.state`/the triggering message.
 */

import { deepFreeze } from './freeze.js'
import { expressionPaths, parseExpression, ExpressionError } from './expression.js'
import { linearPatternIssue } from './pattern.js'
import { upgradeV1ToV2 } from './legacy.js'

/**
 * Current flow document format version. Version 2 gave `retries` on `ask` / `form` steps
 * the core meaning (retries AFTER the first answer; `maxAttempts` is the total). Version 1
 * documents are still accepted where documents are loaded (validate, compile, artifacts):
 * they are migrated first (`retries: N` becomes `maxAttempts: N`), so they keep their behaviour.
 */
export const FLOW_DOCUMENT_VERSION = 2 as const

/** Older format versions still accepted on load (migrated with `migrateFlowDocument`). */
export const FLOW_DOCUMENT_LEGACY_VERSIONS: readonly number[] = Object.freeze([1])

/** Stable `$id` of the current (v2) schema. */
export const FLOW_DOCUMENT_SCHEMA_ID = 'https://botmesh.dev/schemas/flow-document/v2.json'

/** Structural limits of a flow document (also enforced by the validator). */
export const FLOW_DOCUMENT_LIMITS = Object.freeze({
  maxSteps: 500,
  /** Steps a flow may reach once its `subflow` steps are inlined (shared subflows count every time). */
  maxInlinedSteps: 5000,
  maxDepth: 8,
  maxTextLength: 4096,
  maxOptions: 20,
  maxDelayMs: 300_000,
  /** Upper bound of every `timeout` (7 days; must stay below setTimeout's 2^31-1 ms). */
  maxTimeoutMs: 604_800_000,
  maxKeywords: 50,
  maxFields: 50,
  maxTools: 20,
  maxUrlLength: 2048,
  maxHeaders: 20,
  maxHttpBodyBytes: 16_384,
  /**
   * Longest answer a text field with a `pattern` may accept (its `maxLength`, default 500):
   * the linear matcher costs answer length × pattern states per answer.
   */
  maxPatternAnswerLength: 1000,
})

/**
 * `new URL()` also takes `http:/../x`, `https:x` or backslashes. Channels do not read those as
 * URLs but as local paths (`http:/../x` exists on Windows), so documents need the full form.
 */
const HTTP_URL_PATTERN = '^[hH][tT][tT][pP][sS]?://[^/\\\\]'
const HTTP_URL = new RegExp(HTTP_URL_PATTERN)

/** Identifier pattern for flow ids, state keys, option keys and goto targets. */
export const FLOW_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'

/** Keyword trigger of a flow document. */
export type FlowDocumentTrigger =
  | string
  | string[]
  | { keywords: string[]; match?: 'equals' | 'contains' | 'startsWith' | 'endsWith'; scope?: 'dm' | 'group' | 'all' }

/** A duration: milliseconds, or `'500ms'` / `'30s'` / `'5m'` / `'1h'`. */
export type FlowDuration = number | string

/** Media kinds a document can send. */
export type FlowMediaDocumentKind = 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker' | 'location'

/** Where a media step gets its bytes: a public URL, a state path or coordinates. */
export type FlowMediaDocumentSource =
  | { url: string }
  | { stateKey: string }
  | { latitude: number; longitude: number; name?: string; address?: string }

/** A native form field in JSON (the `pattern` is a string, not a RegExp). */
export interface FlowFormFieldDocument {
  name: string
  label: string
  type: 'text' | 'number' | 'email' | 'date' | 'select' | 'multiselect' | 'optin'
  required?: boolean
  helper?: string
  prompt?: string
  error?: string
  minLength?: number
  maxLength?: number
  pattern?: string
  multiline?: boolean
  min?: number | string
  max?: number | string
  integer?: boolean
  options?: Record<string, string> | string[]
  minSelected?: number
  maxSelected?: number
}

/** A native form definition in JSON. */
export interface FlowFormDocument {
  id: string
  title?: string
  intro?: string
  cta?: string
  submitLabel?: string
  fields: FlowFormFieldDocument[]
}

/** One step of a flow document. */
export type FlowStepDocument =
  | { kind: 'say'; text: string }
  | { kind: 'ask'; text: string; stateKey: string; timeout?: FlowDuration; maxAttempts?: number; retries?: number; validate?: { expr: string; message?: string } }
  | { kind: 'choose'; text: string; options: Array<{ key: string; label: string; steps?: FlowStepDocument[] }>; stateKey?: string; timeout?: FlowDuration }
  | { kind: 'delay'; duration: FlowDuration }
  | { kind: 'goto'; target: string }
  | { kind: 'end'; text?: string }
  | { kind: 'condition'; if: string; then: FlowStepDocument[]; else?: FlowStepDocument[] }
  | { kind: 'media'; type: FlowMediaDocumentKind; source: FlowMediaDocumentSource; caption?: string; filename?: string }
  | { kind: 'form'; form: FlowFormDocument; stateKey?: string; flatten?: boolean; mode?: 'auto' | 'native' | 'degraded'; nativeId?: string; timeout?: FlowDuration; maxAttempts?: number; retries?: number }
  | { kind: 'guard'; if: string; message?: string; redirect?: string }
  | { kind: 'subflow'; flowId: string }
  | { kind: 'http'; method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string; headers?: Record<string, string>; body?: unknown; stateKey?: string; timeout?: FlowDuration }
  | { kind: 'handoff'; reason?: string; message?: string }
  | { kind: 'ai'; prompt: string; tools?: string[]; stateKey?: string }

/** A declarative, code-free flow (format version 2). */
export interface FlowDocument {
  $schema?: string
  version: typeof FLOW_DOCUMENT_VERSION
  id: string
  name?: string
  description?: string
  trigger: FlowDocumentTrigger
  timeout?: FlowDuration
  persistent?: boolean
  steps: FlowStepDocument[]
}

/** One validation problem, with a JSON-pointer-like path (`/steps/2/text`). */
export interface FlowDocumentIssue {
  path: string
  message: string
}

/** Thrown by the compiler for an invalid document. */
export class FlowDocumentError extends Error {
  constructor(readonly issues: FlowDocumentIssue[]) {
    super(`invalid flow document: ${issues.slice(0, 3).map((i) => `${i.path || '/'} ${i.message}`).join('; ')}${issues.length > 3 ? ` (+${issues.length - 3} more)` : ''}`)
    this.name = 'FlowDocumentError'
  }
}

const durationOf = (maxMs: number) => ({
  description: `Milliseconds, or a duration string such as "500ms", "30s", "5m", "1h" (at most ${maxMs} ms).`,
  oneOf: [
    { type: 'integer', minimum: 0, maximum: maxMs },
    { type: 'string', pattern: '^\\s*\\d+(\\.\\d+)?\\s*(ms|s|m|h)\\s*$' },
  ],
})
const duration = durationOf(FLOW_DOCUMENT_LIMITS.maxTimeoutMs)
const text = { type: 'string', minLength: 1, maxLength: FLOW_DOCUMENT_LIMITS.maxTextLength, description: 'Message text; supports {{ path }} placeholders over c.state and $body/$from/$sender/$isGroup.' }
const expression = { type: 'string', minLength: 1, maxLength: 1000, description: 'Safe expression: literals, state paths, == != < <= > >= && || ! + -, and len/lower/upper/trim/number/string/contains/startsWith/endsWith/empty/oneOf.' }
const identifier = { type: 'string', pattern: FLOW_ID_PATTERN }
const steps = { type: 'array', items: { $ref: '#/$defs/step' }, maxItems: FLOW_DOCUMENT_LIMITS.maxSteps }
const options = {
  oneOf: [
    { type: 'array', items: { type: 'string', minLength: 1, maxLength: 200 }, minItems: 1, maxItems: FLOW_DOCUMENT_LIMITS.maxOptions },
    { type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: 200 }, minProperties: 1, maxProperties: FLOW_DOCUMENT_LIMITS.maxOptions },
  ],
}

/** The JSON Schema object itself (draft 2020-12). */
export const FLOW_DOCUMENT_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: FLOW_DOCUMENT_SCHEMA_ID,
  title: 'botmesh flow document',
  description: 'Declarative conversation flow compiled to a @botmesh/core CompiledFlow. Data only: no code.',
  type: 'object',
  required: ['version', 'id', 'trigger', 'steps'],
  additionalProperties: false,
  properties: {
    $schema: { type: 'string' },
    version: { enum: [...FLOW_DOCUMENT_LEGACY_VERSIONS, FLOW_DOCUMENT_VERSION], description: `Format version (current: ${FLOW_DOCUMENT_VERSION}). Version 1 is accepted and migrated on load: its retries: N becomes maxAttempts: N.` },
    id: identifier,
    name: { type: 'string', maxLength: 200 },
    description: { type: 'string', maxLength: 2000 },
    trigger: { $ref: '#/$defs/trigger' },
    timeout: duration,
    persistent: { type: 'boolean' },
    steps: { ...steps, minItems: 1 },
  },
  $defs: {
    keyword: { type: 'string', minLength: 1, maxLength: 200 },
    trigger: {
      oneOf: [
        { $ref: '#/$defs/keyword' },
        { type: 'array', items: { $ref: '#/$defs/keyword' }, minItems: 1, maxItems: FLOW_DOCUMENT_LIMITS.maxKeywords },
        {
          type: 'object',
          required: ['keywords'],
          additionalProperties: false,
          properties: {
            keywords: { type: 'array', items: { $ref: '#/$defs/keyword' }, minItems: 1, maxItems: FLOW_DOCUMENT_LIMITS.maxKeywords },
            match: { enum: ['equals', 'contains', 'startsWith', 'endsWith'] },
            scope: { enum: ['dm', 'group', 'all'] },
          },
        },
      ],
    },
    step: {
      oneOf: [
        { $ref: '#/$defs/say' }, { $ref: '#/$defs/ask' }, { $ref: '#/$defs/choose' }, { $ref: '#/$defs/delay' },
        { $ref: '#/$defs/goto' }, { $ref: '#/$defs/end' }, { $ref: '#/$defs/condition' }, { $ref: '#/$defs/media' },
        { $ref: '#/$defs/form' }, { $ref: '#/$defs/guard' }, { $ref: '#/$defs/subflow' }, { $ref: '#/$defs/http' },
        { $ref: '#/$defs/handoff' }, { $ref: '#/$defs/ai' },
      ],
    },
    say: { type: 'object', required: ['kind', 'text'], additionalProperties: false, properties: { kind: { const: 'say' }, text } },
    ask: {
      type: 'object',
      required: ['kind', 'text', 'stateKey'],
      additionalProperties: false,
      properties: {
        kind: { const: 'ask' },
        text,
        stateKey: identifier,
        timeout: duration,
        maxAttempts: { type: 'integer', minimum: 1, maximum: 21 },
        retries: { type: 'integer', minimum: 0, maximum: 20 },
        validate: {
          type: 'object',
          required: ['expr'],
          additionalProperties: false,
          properties: { expr: expression, message: text },
          description: 'The answer is accepted when `expr` is truthy. Only $answer (the raw answer), $body, $from, $sender and $isGroup are in scope: c.state is not.',
        },
      },
    },
    choose: {
      type: 'object',
      required: ['kind', 'text', 'options'],
      additionalProperties: false,
      properties: {
        kind: { const: 'choose' },
        text,
        stateKey: identifier,
        timeout: duration,
        options: {
          type: 'array',
          minItems: 1,
          maxItems: FLOW_DOCUMENT_LIMITS.maxOptions,
          items: {
            type: 'object',
            required: ['key', 'label'],
            additionalProperties: false,
            properties: { key: identifier, label: { type: 'string', minLength: 1, maxLength: 200 }, steps },
          },
        },
      },
    },
    delay: { type: 'object', required: ['kind', 'duration'], additionalProperties: false, properties: { kind: { const: 'delay' }, duration: durationOf(FLOW_DOCUMENT_LIMITS.maxDelayMs) } },
    goto: { type: 'object', required: ['kind', 'target'], additionalProperties: false, properties: { kind: { const: 'goto' }, target: identifier } },
    end: { type: 'object', required: ['kind'], additionalProperties: false, properties: { kind: { const: 'end' }, text } },
    condition: {
      type: 'object',
      required: ['kind', 'if', 'then'],
      additionalProperties: false,
      properties: { kind: { const: 'condition' }, if: expression, then: steps, else: steps },
    },
    media: {
      type: 'object',
      required: ['kind', 'type', 'source'],
      additionalProperties: false,
      properties: {
        kind: { const: 'media' },
        type: { enum: ['image', 'video', 'audio', 'voice', 'document', 'sticker', 'location'] },
        source: {
          oneOf: [
            { type: 'object', required: ['url'], additionalProperties: false, properties: { url: { type: 'string', minLength: 1, maxLength: FLOW_DOCUMENT_LIMITS.maxUrlLength, pattern: HTTP_URL_PATTERN } } },
            { type: 'object', required: ['stateKey'], additionalProperties: false, properties: { stateKey: identifier }, description: 'c.state[stateKey] holds an absolute http(s) URL (a string or { url }); anything else, such as a local path, is refused when the step runs.' },
            {
              type: 'object', required: ['latitude', 'longitude'], additionalProperties: false,
              properties: {
                latitude: { type: 'number', minimum: -90, maximum: 90 },
                longitude: { type: 'number', minimum: -180, maximum: 180 },
                name: { type: 'string', maxLength: 200 },
                address: { type: 'string', maxLength: 500 },
              },
            },
          ],
        },
        caption: text,
        filename: { type: 'string', maxLength: 255 },
      },
    },
    form: {
      type: 'object',
      required: ['kind', 'form'],
      additionalProperties: false,
      properties: {
        kind: { const: 'form' },
        form: { $ref: '#/$defs/formDefinition' },
        stateKey: identifier,
        flatten: { type: 'boolean' },
        mode: { enum: ['auto', 'native', 'degraded'] },
        nativeId: { type: 'string', minLength: 1, maxLength: 200 },
        timeout: duration,
        maxAttempts: { type: 'integer', minimum: 1, maximum: 21 },
        retries: { type: 'integer', minimum: 0, maximum: 20 },
      },
    },
    formDefinition: {
      type: 'object',
      required: ['id', 'fields'],
      additionalProperties: false,
      properties: {
        id: identifier,
        title: { type: 'string', maxLength: 200 },
        intro: text,
        cta: { type: 'string', minLength: 1, maxLength: 100 },
        submitLabel: { type: 'string', minLength: 1, maxLength: 100 },
        fields: { type: 'array', minItems: 1, maxItems: FLOW_DOCUMENT_LIMITS.maxFields, items: { $ref: '#/$defs/formField' } },
      },
    },
    formField: {
      type: 'object',
      required: ['name', 'label', 'type'],
      additionalProperties: false,
      properties: {
        name: identifier,
        label: { type: 'string', minLength: 1, maxLength: 200 },
        type: { enum: ['text', 'number', 'email', 'date', 'select', 'multiselect', 'optin'] },
        required: { type: 'boolean' },
        helper: { type: 'string', maxLength: 500 },
        prompt: text,
        error: { type: 'string', maxLength: 500 },
        minLength: { type: 'integer', minimum: 0 },
        maxLength: { type: 'integer', minimum: 1 },
        pattern: { type: 'string', minLength: 1, maxLength: 500, description: 'Regular expression the whole answer must match. Backreferences, lookarounds and repeated groups that repeat or alternate inside (ReDoS) are rejected, and answers are matched in linear time; without maxLength the answer is capped at 500 characters, and maxLength may not exceed 1000 when a pattern is set.' },
        multiline: { type: 'boolean' },
        min: { oneOf: [{ type: 'number' }, { type: 'string', maxLength: 20 }] },
        max: { oneOf: [{ type: 'number' }, { type: 'string', maxLength: 20 }] },
        integer: { type: 'boolean' },
        options,
        minSelected: { type: 'integer', minimum: 0 },
        maxSelected: { type: 'integer', minimum: 1 },
      },
    },
    guard: {
      type: 'object',
      required: ['kind', 'if'],
      additionalProperties: false,
      properties: { kind: { const: 'guard' }, if: expression, message: text, redirect: identifier },
    },
    subflow: { type: 'object', required: ['kind', 'flowId'], additionalProperties: false, properties: { kind: { const: 'subflow' }, flowId: identifier } },
    http: {
      type: 'object',
      required: ['kind', 'method', 'url'],
      additionalProperties: false,
      properties: {
        kind: { const: 'http' },
        method: { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        url: { type: 'string', minLength: 1, maxLength: FLOW_DOCUMENT_LIMITS.maxUrlLength, pattern: HTTP_URL_PATTERN, description: 'Absolute http(s) URL. {{ path }} placeholders are allowed only in the path, query or fragment; their values are percent-encoded and a bare "." or ".." value is refused.' },
        headers: { type: 'object', additionalProperties: { type: 'string', maxLength: 1000 }, maxProperties: FLOW_DOCUMENT_LIMITS.maxHeaders },
        body: { description: 'JSON body (not sent with GET). String values may hold {{ path }} placeholders; a string that is exactly one placeholder is replaced by the value itself (null when missing).' },
        stateKey: identifier,
        timeout: duration,
      },
    },
    handoff: {
      type: 'object',
      required: ['kind'],
      additionalProperties: false,
      properties: { kind: { const: 'handoff' }, reason: { type: 'string', maxLength: 200 }, message: text },
    },
    ai: {
      type: 'object',
      required: ['kind', 'prompt'],
      additionalProperties: false,
      properties: {
        kind: { const: 'ai' },
        prompt: text,
        tools: { type: 'array', items: identifier, minItems: 1, maxItems: FLOW_DOCUMENT_LIMITS.maxTools },
        stateKey: identifier,
      },
    },
  },
})

const ID_RE = new RegExp(FLOW_ID_PATTERN)
const DURATION_RE = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)\s*$/
const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }
const MATCH = new Set(['equals', 'contains', 'startsWith', 'endsWith'])
const SCOPES = new Set(['dm', 'group', 'all'])
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const MEDIA_KINDS = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker', 'location'])
const FIELD_TYPES = new Set(['text', 'number', 'email', 'date', 'select', 'multiselect', 'optin'])
const STEP_KEYS: Record<FlowStepDocument['kind'], readonly string[]> = {
  say: ['kind', 'text'],
  ask: ['kind', 'text', 'stateKey', 'timeout', 'maxAttempts', 'retries', 'validate'],
  choose: ['kind', 'text', 'options', 'stateKey', 'timeout'],
  delay: ['kind', 'duration'],
  goto: ['kind', 'target'],
  end: ['kind', 'text'],
  condition: ['kind', 'if', 'then', 'else'],
  media: ['kind', 'type', 'source', 'caption', 'filename'],
  form: ['kind', 'form', 'stateKey', 'flatten', 'mode', 'nativeId', 'timeout', 'maxAttempts', 'retries'],
  guard: ['kind', 'if', 'message', 'redirect'],
  subflow: ['kind', 'flowId'],
  http: ['kind', 'method', 'url', 'headers', 'body', 'stateKey', 'timeout'],
  handoff: ['kind', 'reason', 'message'],
  ai: ['kind', 'prompt', 'tools', 'stateKey'],
}
const DOC_KEYS = ['$schema', 'version', 'id', 'name', 'description', 'trigger', 'timeout', 'persistent', 'steps']

/**
 * Validate an untrusted value as a {@link FlowDocument}. Returns every issue found
 * (empty array = valid). Checks the schema rules, the structural limits, the syntax of
 * every expression and the cross-field rules (location fields, form fields, URLs...).
 * A version 1 document is validated as its migration to the current version (the form
 * `compileFlowDocument` and `flowFromArtifact` load); {@link isFlowDocument} stays strict.
 */
export function validateFlowDocument(input: unknown): FlowDocumentIssue[] {
  const issues: FlowDocumentIssue[] = []
  const add = (path: string, message: string) => { if (issues.length < 100) issues.push({ path, message }) }
  if (!isObject(input)) return [{ path: '', message: 'must be an object' }]
  // A version 1 document is checked as its migration (what compile / flowFromArtifact load).
  if (input.version === 1) input = upgradeV1ToV2(input)
  if (!isObject(input)) return [{ path: '', message: 'must be an object' }]
  extraKeys(input, DOC_KEYS, '', add)
  if (input.$schema !== undefined && typeof input.$schema !== 'string') add('/$schema', 'must be a string')
  if (input.version !== FLOW_DOCUMENT_VERSION) add('/version', `must be ${FLOW_DOCUMENT_VERSION} (or 1, migrated on load; see migrateFlowDocument)`)
  checkId(input.id, '/id', add)
  if (input.name !== undefined && (typeof input.name !== 'string' || chars(input.name) > 200)) add('/name', 'must be a string of at most 200 characters')
  if (input.description !== undefined && (typeof input.description !== 'string' || chars(input.description) > 2000)) add('/description', 'must be a string of at most 2000 characters')
  checkTrigger(input.trigger, add)
  if (input.timeout !== undefined) checkTimeout(input.timeout, '/timeout', add)
  if (input.persistent !== undefined && typeof input.persistent !== 'boolean') add('/persistent', 'must be a boolean')
  const counter = { steps: 0 }
  if (!Array.isArray(input.steps) || input.steps.length === 0) add('/steps', 'must be a non-empty array')
  else checkSteps(input.steps, '/steps', 1, counter, add)
  return issues
}

/**
 * Type guard over {@link validateFlowDocument} for a document AT the current version
 * (a valid version 1 document needs `migrateFlowDocument` first).
 */
export function isFlowDocument(input: unknown): input is FlowDocument {
  return isObject(input) && input.version === FLOW_DOCUMENT_VERSION && validateFlowDocument(input).length === 0
}

/* ── validate ─────────────────────────────────────────────────────────── */

type Add = (path: string, message: string) => void

function checkSteps(steps: unknown[], path: string, depth: number, counter: { steps: number }, add: Add): void {
  if (depth > FLOW_DOCUMENT_LIMITS.maxDepth) { add(path, `nested deeper than ${FLOW_DOCUMENT_LIMITS.maxDepth} levels`); return }
  steps.forEach((step, i) => {
    if (++counter.steps === FLOW_DOCUMENT_LIMITS.maxSteps + 1) add(path, `more than ${FLOW_DOCUMENT_LIMITS.maxSteps} steps in total`)
    checkStep(step, `${path}/${i}`, depth, counter, add)
  })
}

function checkStep(step: unknown, path: string, depth: number, counter: { steps: number }, add: Add): void {
  if (!isObject(step)) { add(path, 'must be an object'); return }
  const kind = step.kind
  if (typeof kind !== 'string' || !Object.hasOwn(STEP_KEYS, kind)) {
    add(`${path}/kind`, `must be one of ${Object.keys(STEP_KEYS).join(', ')}`)
    return
  }
  extraKeys(step, STEP_KEYS[kind as FlowStepDocument['kind']], path, add)
  const nested = (value: unknown, p: string, required: boolean) => {
    if (value === undefined && !required) return
    if (!Array.isArray(value)) { add(p, 'must be an array of steps'); return }
    checkSteps(value, p, depth + 1, counter, add)
  }
  switch (kind) {
    case 'say':
      checkText(step.text, `${path}/text`, add)
      break
    case 'ask':
      checkText(step.text, `${path}/text`, add)
      checkId(step.stateKey, `${path}/stateKey`, add)
      if (step.timeout !== undefined) checkTimeout(step.timeout, `${path}/timeout`, add)
      checkAttempts(step, path, add)
      if (step.validate !== undefined) {
        if (!isObject(step.validate)) add(`${path}/validate`, 'must be an object')
        else {
          extraKeys(step.validate, ['expr', 'message'], `${path}/validate`, add)
          checkExpression(step.validate.expr, `${path}/validate/expr`, add, 'validate')
          if (step.validate.message !== undefined) checkText(step.validate.message, `${path}/validate/message`, add)
        }
      }
      break
    case 'choose': {
      checkText(step.text, `${path}/text`, add)
      if (step.stateKey !== undefined) checkId(step.stateKey, `${path}/stateKey`, add)
      if (step.timeout !== undefined) checkTimeout(step.timeout, `${path}/timeout`, add)
      const choices = step.options
      if (!Array.isArray(choices) || choices.length === 0 || choices.length > FLOW_DOCUMENT_LIMITS.maxOptions) {
        add(`${path}/options`, `must be an array of 1-${FLOW_DOCUMENT_LIMITS.maxOptions} options`)
        break
      }
      const seen = new Set<string>()
      choices.forEach((o, i) => {
        const p = `${path}/options/${i}`
        if (!isObject(o)) { add(p, 'must be an object'); return }
        extraKeys(o, ['key', 'label', 'steps'], p, add)
        checkId(o.key, `${p}/key`, add)
        if (typeof o.key === 'string') {
          if (seen.has(o.key)) add(`${p}/key`, `duplicate option key "${o.key}"`)
          seen.add(o.key)
        }
        if (typeof o.label !== 'string' || o.label.length === 0 || chars(o.label) > 200) add(`${p}/label`, 'must be a string of 1-200 characters')
        nested(o.steps, `${p}/steps`, false)
      })
      break
    }
    case 'delay':
      if (checkDuration(step.duration, `${path}/duration`, add) && toMs(step.duration as FlowDuration) > FLOW_DOCUMENT_LIMITS.maxDelayMs) {
        add(`${path}/duration`, `must be at most ${FLOW_DOCUMENT_LIMITS.maxDelayMs} ms`)
      }
      break
    case 'goto':
      checkId(step.target, `${path}/target`, add)
      break
    case 'end':
      if (step.text !== undefined) checkText(step.text, `${path}/text`, add)
      break
    case 'condition':
      checkExpression(step.if, `${path}/if`, add)
      nested(step.then, `${path}/then`, true)
      nested(step.else, `${path}/else`, false)
      break
    case 'media':
      checkMedia(step, path, add)
      break
    case 'form':
      checkForm(step, path, add)
      break
    case 'guard':
      checkExpression(step.if, `${path}/if`, add)
      if (step.message !== undefined) checkText(step.message, `${path}/message`, add)
      if (step.redirect !== undefined) checkId(step.redirect, `${path}/redirect`, add)
      if (step.message === undefined && step.redirect === undefined) add(path, 'a guard needs a message, a redirect or both')
      break
    case 'subflow':
      checkId(step.flowId, `${path}/flowId`, add)
      break
    case 'http':
      checkHttp(step, path, add)
      break
    case 'handoff':
      if (step.reason !== undefined && (typeof step.reason !== 'string' || chars(step.reason) > 200)) add(`${path}/reason`, 'must be a string of at most 200 characters')
      if (step.message !== undefined) checkText(step.message, `${path}/message`, add)
      break
    case 'ai':
      checkText(step.prompt, `${path}/prompt`, add)
      if (step.stateKey !== undefined) checkId(step.stateKey, `${path}/stateKey`, add)
      if (step.tools !== undefined) {
        if (!Array.isArray(step.tools) || step.tools.length === 0 || step.tools.length > FLOW_DOCUMENT_LIMITS.maxTools) {
          add(`${path}/tools`, `must be an array of 1-${FLOW_DOCUMENT_LIMITS.maxTools} tool ids`)
        } else {
          step.tools.forEach((tool, i) => checkId(tool, `${path}/tools/${i}`, add))
        }
      }
      break
  }
}

function checkMedia(step: Record<string, unknown>, path: string, add: Add): void {
  const type = step.type
  if (typeof type !== 'string' || !MEDIA_KINDS.has(type)) {
    add(`${path}/type`, `must be one of ${[...MEDIA_KINDS].join(', ')}`)
    return
  }
  if (step.caption !== undefined) checkText(step.caption, `${path}/caption`, add)
  if (step.filename !== undefined && (typeof step.filename !== 'string' || step.filename.length === 0 || chars(step.filename) > 255)) {
    add(`${path}/filename`, 'must be a string of 1-255 characters')
  }
  const source = step.source
  if (!isObject(source)) { add(`${path}/source`, 'must be an object'); return }
  if (type === 'location') {
    extraKeys(source, ['latitude', 'longitude', 'name', 'address'], `${path}/source`, add)
    if (typeof source.latitude !== 'number' || source.latitude < -90 || source.latitude > 90) add(`${path}/source/latitude`, 'must be a number between -90 and 90')
    if (typeof source.longitude !== 'number' || source.longitude < -180 || source.longitude > 180) add(`${path}/source/longitude`, 'must be a number between -180 and 180')
    if (source.name !== undefined && (typeof source.name !== 'string' || chars(source.name) > 200)) add(`${path}/source/name`, 'must be a string of at most 200 characters')
    if (source.address !== undefined && (typeof source.address !== 'string' || chars(source.address) > 500)) add(`${path}/source/address`, 'must be a string of at most 500 characters')
    return
  }
  extraKeys(source, ['url', 'stateKey'], `${path}/source`, add)
  if (source.url !== undefined && source.stateKey !== undefined) {
    add(`${path}/source`, 'needs a url or a stateKey, not both')
  } else if (source.url !== undefined) {
    checkUrl(source.url, `${path}/source/url`, add)
  } else if (source.stateKey !== undefined) {
    checkId(source.stateKey, `${path}/source/stateKey`, add)
  } else {
    add(`${path}/source`, 'needs a url or a stateKey')
  }
}

function checkForm(step: Record<string, unknown>, path: string, add: Add): void {
  const form = step.form
  if (!isObject(form)) { add(`${path}/form`, 'must be an object'); return }
  extraKeys(form, ['id', 'title', 'intro', 'cta', 'submitLabel', 'fields'], `${path}/form`, add)
  checkId(form.id, `${path}/form/id`, add)
  if (form.title !== undefined && (typeof form.title !== 'string' || chars(form.title) > 200)) add(`${path}/form/title`, 'must be a string of at most 200 characters')
  if (form.intro !== undefined) checkText(form.intro, `${path}/form/intro`, add)
  for (const key of ['cta', 'submitLabel'] as const) {
    if (form[key] !== undefined && (typeof form[key] !== 'string' || form[key].length === 0 || chars(form[key]) > 100)) add(`${path}/form/${key}`, 'must be a string of 1-100 characters')
  }
  if (!Array.isArray(form.fields) || form.fields.length === 0 || form.fields.length > FLOW_DOCUMENT_LIMITS.maxFields) {
    add(`${path}/form/fields`, `must be an array of 1-${FLOW_DOCUMENT_LIMITS.maxFields} fields`)
    return
  }
  const names = new Set<string>()
  form.fields.forEach((field, i) => {
    const p = `${path}/form/fields/${i}`
    if (!isObject(field)) { add(p, 'must be an object'); return }
    const allowed = ['name', 'label', 'type', 'required', 'helper', 'prompt', 'error', 'minLength', 'maxLength', 'pattern', 'multiline', 'min', 'max', 'integer', 'options', 'minSelected', 'maxSelected']
    extraKeys(field, allowed, p, add)
    checkId(field.name, `${p}/name`, add)
    if (typeof field.name === 'string') {
      if (names.has(field.name)) add(`${p}/name`, `duplicate field name "${field.name}"`)
      names.add(field.name)
    }
    if (typeof field.label !== 'string' || field.label.length === 0 || chars(field.label) > 200) add(`${p}/label`, 'must be a string of 1-200 characters')
    if (typeof field.type !== 'string' || !FIELD_TYPES.has(field.type)) { add(`${p}/type`, `must be one of ${[...FIELD_TYPES].join(', ')}`); return }
    if (field.required !== undefined && typeof field.required !== 'boolean') add(`${p}/required`, 'must be a boolean')
    if (field.helper !== undefined && (typeof field.helper !== 'string' || chars(field.helper) > 500)) add(`${p}/helper`, 'must be a string of at most 500 characters')
    if (field.prompt !== undefined) checkText(field.prompt, `${p}/prompt`, add)
    if (field.error !== undefined && (typeof field.error !== 'string' || chars(field.error) > 500)) add(`${p}/error`, 'must be a string of at most 500 characters')
    if (field.pattern !== undefined) {
      if (typeof field.pattern !== 'string' || field.pattern.length === 0 || chars(field.pattern) > 500) add(`${p}/pattern`, 'must be a string of 1-500 characters')
      else {
        let compiles = true
        try { new RegExp(field.pattern) } catch { compiles = false; add(`${p}/pattern`, 'must be a valid regular expression') }
        // Defense in depth: the compiled field matches with a linear-time engine
        // (pattern.ts), which also refuses syntax outside its regular subset.
        const unsafe = compiles ? unsafePatternReason(field.pattern) ?? linearPatternIssue(field.pattern) : undefined
        if (unsafe) add(`${p}/pattern`, unsafe)
      }
    }
    checkFieldBounds(field, p, add)
  })
  if (step.stateKey !== undefined) checkId(step.stateKey, `${path}/stateKey`, add)
  if (step.flatten !== undefined && typeof step.flatten !== 'boolean') add(`${path}/flatten`, 'must be a boolean')
  if (step.mode !== undefined && !['auto', 'native', 'degraded'].includes(step.mode as string)) add(`${path}/mode`, 'must be auto, native or degraded')
  if (step.nativeId !== undefined && (typeof step.nativeId !== 'string' || step.nativeId.length === 0 || chars(step.nativeId) > 200)) add(`${path}/nativeId`, 'must be a string of 1-200 characters')
  if (step.timeout !== undefined) checkTimeout(step.timeout, `${path}/timeout`, add)
  checkAttempts(step, path, add)
}

/**
 * Shape of the optional field properties (the JSON Schema checks them whatever the field
 * type, so the validator does too), then the type-specific rules and the bounds no answer
 * could ever satisfy (`minLength` > `maxLength`, `min` > `max`, an impossible date...).
 */
function checkFieldBounds(field: Record<string, unknown>, p: string, add: Add): void {
  const int = (key: string, min: number) => {
    const v = field[key]
    if (v !== undefined && !(Number.isInteger(v) && (v as number) >= min)) add(`${p}/${key}`, min === 0 ? 'must be a non-negative integer' : 'must be a positive integer')
  }
  int('minLength', 0)
  int('maxLength', 1)
  int('minSelected', 0)
  int('maxSelected', 1)
  for (const key of ['multiline', 'integer'] as const) if (field[key] !== undefined && typeof field[key] !== 'boolean') add(`${p}/${key}`, 'must be a boolean')
  for (const key of ['min', 'max'] as const) {
    const v = field[key]
    if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v)) && !(typeof v === 'string' && chars(v) <= 20)) add(`${p}/${key}`, 'must be a number or a string of at most 20 characters')
  }
  if (field.options !== undefined && field.type !== 'select' && field.type !== 'multiselect') checkFieldOptions(field.options, p, add)
  const num = (key: string) => (Number.isInteger(field[key]) ? (field[key] as number) : undefined)
  switch (field.type) {
    case 'text': {
      const min = num('minLength')
      const max = num('maxLength')
      if (min !== undefined && max !== undefined && min > max) add(`${p}/minLength`, `must not exceed maxLength (${max})`)
      const cap = FLOW_DOCUMENT_LIMITS.maxPatternAnswerLength
      if (field.pattern !== undefined) {
        if (max !== undefined && max > cap) add(`${p}/maxLength`, `must be at most ${cap} when the field has a pattern (matching costs answer length × pattern size)`)
        else if (max === undefined && min !== undefined && min > cap) add(`${p}/minLength`, `must be at most ${cap} when the field has a pattern`)
      }
      break
    }
    case 'number':
      if (field.min !== undefined && typeof field.min !== 'number') add(`${p}/min`, 'must be a number')
      if (field.max !== undefined && typeof field.max !== 'number') add(`${p}/max`, 'must be a number')
      if (typeof field.min === 'number' && typeof field.max === 'number' && field.min > field.max) add(`${p}/min`, `must not exceed max (${field.max})`)
      break
    case 'date': {
      const valid: Partial<Record<'min' | 'max', string>> = {}
      for (const key of ['min', 'max'] as const) {
        const v = field[key]
        if (v === undefined) continue
        if (typeof v === 'string' && isCalendarDate(v)) valid[key] = v
        else add(`${p}/${key}`, 'must be a real YYYY-MM-DD date')
      }
      if (valid.min !== undefined && valid.max !== undefined && valid.min > valid.max) add(`${p}/min`, `must not be after max (${valid.max})`)
      break
    }
    case 'select':
    case 'multiselect': {
      const count = checkFieldOptions(field.options, p, add)
      if (field.type === 'multiselect' && count !== undefined) {
        const min = num('minSelected')
        const max = num('maxSelected')
        if (min !== undefined && min > count) add(`${p}/minSelected`, `must not exceed the number of options (${count})`)
        else if (min !== undefined && max !== undefined && min > max) add(`${p}/minSelected`, `must not exceed maxSelected (${max})`)
      }
      break
    }
  }
}

/** Options of a select field: 1-20 labels of 1-200 characters. Returns how many, when valid. */
function checkFieldOptions(opts: unknown, p: string, add: Add): number | undefined {
  const labels = Array.isArray(opts) ? opts : isObject(opts) ? Object.values(opts) : undefined
  const limit = FLOW_DOCUMENT_LIMITS.maxOptions
  if (!labels || labels.length === 0 || labels.length > limit || !labels.every((o) => typeof o === 'string' && o.length > 0 && chars(o) <= 200)) {
    add(`${p}/options`, `must be an array of 1-${limit} labels or a { key: label } object with 1-${limit} entries (each label 1-200 characters)`)
    return undefined
  }
  return labels.length
}

/** A real calendar day written as `YYYY-MM-DD` (rejects `2020-13-45`, `2023-02-29`). */
function isCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const date = new Date(Date.UTC(y, mo - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
}

/**
 * `maxAttempts` (total answers, 1-21) and `retries` (answers after the first, 0-20) of an
 * `ask` / `form` step: same meaning as the core `WaitOptions`; both together must agree.
 */
function checkAttempts(step: Record<string, unknown>, path: string, add: Add): void {
  const max = step.maxAttempts
  const retries = step.retries
  if (max !== undefined && !(Number.isInteger(max) && (max as number) >= 1 && (max as number) <= 21)) add(`${path}/maxAttempts`, 'must be an integer between 1 and 21')
  if (retries !== undefined && !(Number.isInteger(retries) && (retries as number) >= 0 && (retries as number) <= 20)) add(`${path}/retries`, 'must be an integer between 0 and 20')
  if (typeof max === 'number' && typeof retries === 'number' && max !== retries + 1) add(`${path}/maxAttempts`, 'must equal retries + 1 when both are given (pass one of them)')
}

function checkHttp(step: Record<string, unknown>, path: string, add: Add): void {
  if (typeof step.method !== 'string' || !METHODS.has(step.method)) add(`${path}/method`, `must be one of ${[...METHODS].join(', ')}`)
  checkUrl(step.url, `${path}/url`, add)
  if (typeof step.url === 'string' && placeholderInAuthority(step.url)) {
    add(`${path}/url`, '{{ path }} placeholders are only allowed in the path, query or fragment (not in the scheme, credentials, host or port)')
  }
  if (step.stateKey !== undefined) checkId(step.stateKey, `${path}/stateKey`, add)
  if (step.timeout !== undefined) checkTimeout(step.timeout, `${path}/timeout`, add)
  if (step.headers !== undefined) {
    if (!isObject(step.headers)) add(`${path}/headers`, 'must be an object of string values')
    else {
      if (Object.keys(step.headers).length > FLOW_DOCUMENT_LIMITS.maxHeaders) add(`${path}/headers`, `must have at most ${FLOW_DOCUMENT_LIMITS.maxHeaders} headers`)
      for (const [name, value] of Object.entries(step.headers)) {
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) add(`${path}/headers/${name}`, 'invalid header name')
        if (typeof value !== 'string' || chars(value) > 1000) add(`${path}/headers/${name}`, 'must be a string of at most 1000 characters')
        if (/^(host|content-length|connection|transfer-encoding)$/i.test(name)) add(`${path}/headers/${name}`, 'header is managed by the HTTP client')
      }
    }
  }
  if (step.body !== undefined) {
    let size: number
    try { size = Buffer.byteLength(JSON.stringify(step.body), 'utf8') } catch { add(`${path}/body`, 'must be JSON-serializable'); return }
    if (size > FLOW_DOCUMENT_LIMITS.maxHttpBodyBytes) add(`${path}/body`, `must serialize to at most ${FLOW_DOCUMENT_LIMITS.maxHttpBodyBytes} bytes`)
  }
}

const PLACEHOLDER_RE = /\{\{\s*[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\s*\}\}/g

/**
 * Whether a `{{ path }}` placeholder can change where the request goes. The URL is parsed
 * twice with different stand-ins for every placeholder: if the origin or the credentials
 * differ, a placeholder sits in the scheme, userinfo, host or port.
 */
function placeholderInAuthority(url: string): boolean {
  if (!url.includes('{{')) return false
  const parts = (stand: string) => {
    try {
      const u = new URL(url.replace(PLACEHOLDER_RE, stand))
      return `${u.protocol}//${u.username}:${u.password}@${u.host}`
    } catch {
      return undefined
    }
  }
  const a = parts('zqa')
  const b = parts('zqb.zqc')
  return a === undefined || b === undefined || a !== b
}

/** Unbounded (`*`, `+`, `{n,}`) or large bounded repetition, as `{ max }` (`Infinity` = unbounded). */
function quantifierAt(source: string, i: number): { max: number; length: number } | undefined {
  const ch = source[i]
  let q: { max: number; length: number } | undefined
  if (ch === '*' || ch === '+') q = { max: Infinity, length: 1 }
  else if (ch === '?') q = { max: 1, length: 1 }
  else if (ch === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i))
    if (m) q = { max: m[2] === undefined ? Number(m[1]) : m[3] === '' ? Infinity : Number(m[3]), length: m[0].length }
  }
  if (q && source[i + q.length] === '?') q.length++ // lazy
  return q
}

/**
 * A conservative static check against catastrophic backtracking (ReDoS) in the `pattern` of
 * a form field, which runs against untrusted user answers. Rejects backreferences and any
 * repeated group (`*`, `+`, `{n,}`, or `{n,m}` with m ≥ 10) whose body itself repeats or
 * alternates. Returns the reason, or `undefined` for an accepted pattern.
 */
export function unsafePatternReason(source: string): string | undefined {
  type Frame = { repeats: boolean; unbounded: boolean; alternates: boolean }
  const stack: Frame[] = [{ repeats: false, unbounded: false, alternates: false }]
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    const top = stack[stack.length - 1]!
    if (ch === '\\') {
      const next = source[i + 1] ?? ''
      if (/[1-9]/.test(next) || next === 'k') return 'backreferences are not allowed'
      i++
    } else if (ch === '[') {
      for (i++; i < source.length && source[i] !== ']'; i++) if (source[i] === '\\') i++
    } else if (ch === '(') {
      stack.push({ repeats: false, unbounded: false, alternates: false })
      if (source[i + 1] === '?') {
        const m = /^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/.exec(source.slice(i + 1))
        if (m) i += m[0].length
      }
    } else if (ch === '|') {
      top.alternates = true
    } else if (ch === ')') {
      if (stack.length === 1) continue
      const group = stack.pop()!
      const parent = stack[stack.length - 1]!
      const q = quantifierAt(source, i + 1)
      if (q) {
        const outerUnbounded = q.max === Infinity
        if ((outerUnbounded && (group.repeats || group.alternates)) || (q.max >= 10 && group.unbounded)) {
          return 'a repeated group must not contain another repetition or an alternation (nested quantifiers can take exponential time); use a character class such as [a-z0-9-]+'
        }
        i += q.length
      }
      parent.repeats ||= group.repeats || (q !== undefined && q.max > 1)
      parent.unbounded ||= group.unbounded || q?.max === Infinity
      parent.alternates ||= group.alternates
    } else {
      const q = quantifierAt(source, i)
      if (q) {
        if (q.max > 1) top.repeats = true
        if (q.max === Infinity) top.unbounded = true
        i += q.length - 1
      }
    }
  }
  return undefined
}

function checkUrl(v: unknown, path: string, add: Add): void {
  if (typeof v !== 'string' || v.length === 0 || chars(v) > FLOW_DOCUMENT_LIMITS.maxUrlLength) {
    add(path, `must be a string of 1-${FLOW_DOCUMENT_LIMITS.maxUrlLength} characters`)
    return
  }
  let url: URL
  try { url = new URL(v) } catch { add(path, 'must be an absolute http(s) URL'); return }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') add(path, 'must use http or https')
  else if (!HTTP_URL.test(v)) add(path, 'must start with http:// or https:// followed by a host')
}

function checkTrigger(trigger: unknown, add: Add): void {
  const kw = (v: unknown, p: string) => { if (typeof v !== 'string' || v.trim() === '' || chars(v) > 200) add(p, 'must be a non-empty keyword of at most 200 characters') }
  const list = (v: unknown, p: string) => {
    if (!Array.isArray(v) || v.length === 0 || v.length > FLOW_DOCUMENT_LIMITS.maxKeywords) { add(p, `must be an array of 1-${FLOW_DOCUMENT_LIMITS.maxKeywords} keywords`); return }
    v.forEach((k, i) => kw(k, `${p}/${i}`))
  }
  if (typeof trigger === 'string') return kw(trigger, '/trigger')
  if (Array.isArray(trigger)) return list(trigger, '/trigger')
  if (!isObject(trigger)) { add('/trigger', 'must be a keyword, an array of keywords or { keywords, match?, scope? }'); return }
  extraKeys(trigger, ['keywords', 'match', 'scope'], '/trigger', add)
  list(trigger.keywords, '/trigger/keywords')
  if (trigger.match !== undefined && !MATCH.has(trigger.match as string)) add('/trigger/match', 'must be equals, contains, startsWith or endsWith')
  if (trigger.scope !== undefined && !SCOPES.has(trigger.scope as string)) add('/trigger/scope', 'must be dm, group or all')
}

function checkId(v: unknown, path: string, add: Add): void {
  if (typeof v !== 'string' || !ID_RE.test(v)) add(path, `must match ${FLOW_ID_PATTERN}`)
}

function checkText(v: unknown, path: string, add: Add): void {
  if (typeof v !== 'string' || v.length === 0 || chars(v) > FLOW_DOCUMENT_LIMITS.maxTextLength) add(path, `must be a string of 1-${FLOW_DOCUMENT_LIMITS.maxTextLength} characters`)
}

function checkDuration(v: unknown, path: string, add: Add): boolean {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return true
  if (typeof v === 'string' && DURATION_RE.test(v)) return true
  add(path, 'must be milliseconds or a duration such as "30s", "5m", "1h"')
  return false
}

function checkTimeout(v: unknown, path: string, add: Add): void {
  if (checkDuration(v, path, add) && toMs(v as FlowDuration) > FLOW_DOCUMENT_LIMITS.maxTimeoutMs) {
    add(path, `must be at most ${FLOW_DOCUMENT_LIMITS.maxTimeoutMs} ms`)
  }
}

const MESSAGE_VARIABLES: readonly string[] = ['$body', '$from', '$sender', '$isGroup']

/**
 * Syntax of an expression, then the variables it reads. `ask.validate.expr` runs before the
 * answer is stored and only sees `$answer` plus the message fields (not `c.state`); every
 * other expression sees `c.state` plus the message fields (no `$answer`). A read that can
 * only ever be `undefined` is an author mistake, so it is reported here.
 */
function checkExpression(v: unknown, path: string, add: Add, context: 'state' | 'validate' = 'state'): void {
  if (typeof v !== 'string') { add(path, 'must be an expression string'); return }
  let ast
  try {
    ast = parseExpression(v)
  } catch (error) {
    add(path, error instanceof ExpressionError ? error.message : 'invalid expression')
    return
  }
  for (const [root = ''] of expressionPaths(ast)) {
    if (context === 'validate') {
      if (root !== '$answer' && !MESSAGE_VARIABLES.includes(root)) {
        add(path, `"${root}" is not available here: ask.validate.expr only sees $answer, ${MESSAGE_VARIABLES.join(', ')} (c.state is not readable while an answer is validated)`)
        return
      }
    } else if (root === '$answer') {
      add(path, '$answer is only available in ask.validate.expr; read the stored answer by its stateKey')
      return
    } else if (root.startsWith('$') && !MESSAGE_VARIABLES.includes(root)) {
      add(path, `unknown variable "${root}" (available: ${MESSAGE_VARIABLES.join(', ')} and state keys)`)
      return
    }
  }
}

/** Length in characters (code points), as JSON Schema `maxLength` counts it: an emoji is 1, not 2. */
function chars(value: string): number {
  let count = 0
  for (const _ of value) count++
  return count
}

/** Parse a duration into milliseconds; throws for an invalid value (document must be validated first). */
export function toMs(d: FlowDuration): number {
  if (typeof d === 'number') return d
  const m = DURATION_RE.exec(d)
  if (!m) throw new TypeError(`invalid duration: ${JSON.stringify(d)}`)
  return Math.round(parseFloat(m[1]) * UNITS[m[2]])
}

function extraKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string, add: Add): void {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) add(`${path}/${key}`, 'unknown property')
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
