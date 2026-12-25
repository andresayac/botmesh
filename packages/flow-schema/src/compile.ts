/**
 * JSON flow document → `CompiledFlow` compiler.
 *
 * Top-level steps map 1:1 onto core DSL steps where the core has one (`say`, `ask`,
 * `choose`, `goto`, `delay`, `media`, `guard`, `use`, `form`), so `describe()`/`lint()`
 * and persistent checkpoints work per step. Steps the core has no node for (`condition`,
 * `end`, `http`, `handoff`, `ai`) compile to a `do` action run by a small interpreter;
 * nested steps (`choose` options, `condition` branches, subflows) run through the same
 * interpreter.
 *
 * Nothing here executes document code: expressions are parsed by the safe evaluator,
 * templates only read own properties, HTTP goes through `@botmesh/http` (anti-SSRF,
 * redirects, timeouts and size limits) and forms go through the core's form runner.
 */

import {
  type CompiledFlow,
  type CompiledStep,
  type ConversationControls,
  type DynamicText,
  type FlowAction,
  type FlowLocation,
  type FlowMediaKind,
  type FlowMediaSource,
  type FormDefinition,
  type FormField,
  type FormStepOptions,
  type MediaSource,
  type RuntimeMessage,
  type Trigger,
  type WaitOptions,
} from '@botmesh/core'
import { upgradeLoadedDocument } from './migrate.js'
import { pauseControls, runFormStep } from '@botmesh/core/spi'
import { assertSafeTarget, secureFetch, type HostResolver, type SecureFetchOptions, type SecureFetchResponse } from '@botmesh/http'
import { evaluateCondition, hasTemplate, parseExpression, renderTemplate, resolvePath, soleTemplatePath, type ExpressionNode } from './expression.js'
import { compileFormPattern } from './pattern.js'
import {
  FLOW_DOCUMENT_LIMITS,
  FlowDocumentError,
  toMs,
  validateFlowDocument,
  type FlowDocument,
  type FlowFormDocument,
  type FlowMediaDocumentSource,
  type FlowStepDocument,
  type FlowDuration,
} from './schema.js'

/** A ready-built compiled flow, and where it came from (the JSON step is kept as metadata). */
export const FLOW_STEP_SOURCE = Symbol.for('botmesh.flow.step-source')
/** The whole JSON document a compiled flow came from (top-level metadata included). */
export const FLOW_DOCUMENT_SOURCE = Symbol.for('botmesh.flow.document-source')

/** Default `maxLength` of a text form field that has a `pattern` but no `maxLength`. */
export const PATTERN_ANSWER_MAX_LENGTH = 500

/** Options of {@link compileFlowDocument}. */
export interface CompileFlowOptions {
  /** Resolve a `subflow` step's document by id (required only when one is used). */
  resolveSubflow?: (flowId: string) => FlowDocument | undefined
  /** HTTP implementation of `http` steps (tests). Default `secureFetch` from `@botmesh/http`. */
  fetch?: (url: string, options: SecureFetchOptions) => Promise<SecureFetchResponse>
  /** Bounds of `http` steps: default 10 s and 64 KiB of response. */
  http?: { timeoutMs?: number; maxBytes?: number; allowHttp?: boolean }
  /** Target policy of `media` steps whose source is `{ stateKey }` (see {@link FlowMediaPolicy}). */
  media?: FlowMediaPolicy
  /** Flow timeout passed to a nested form's waits (default: the form's own option). */
  formTimeoutMs?: number
}

/**
 * Target policy of a `media` step that reads its URL from `c.state` (an end user's answer
 * or an `http` response). The provider (or a self-hosted gateway such as Evolution or
 * WPPConnect) downloads that URL from inside your network, so by default only `https:`
 * URLs whose host resolves to public addresses are sent, like `@botmesh/http`'s
 * `assertSafeTarget`. URLs written in the document itself are the author's and are not
 * checked.
 */
export interface FlowMediaPolicy {
  /** Also accept plain `http:` URLs (default: `https:` only). */
  allowHttp?: boolean
  /** Accept hosts that are or resolve to private, loopback or link-local addresses (default false). */
  allowPrivateHosts?: boolean
  /** DNS resolver used for the check (default `resolveHost` from `@botmesh/http`). */
  resolver?: HostResolver
}

/** The original JSON step a compiled step came from, when it was produced by the compiler. */
export function flowStepSource(step: CompiledStep): FlowStepDocument | undefined {
  return (step as unknown as Record<symbol, FlowStepDocument | undefined>)[FLOW_STEP_SOURCE]
}

/** The original JSON document a compiled flow came from (absent for DSL-built flows). */
export function flowDocumentSource(flow: CompiledFlow): FlowDocument | undefined {
  return (flow as unknown as Record<symbol, FlowDocument | undefined>)[FLOW_DOCUMENT_SOURCE]
}

/**
 * Compile a flow document into a core `CompiledFlow` (register it with
 * `bot.registerFlow()` / `bot.replaceFlow()`). Throws {@link FlowDocumentError}
 * when the document is invalid or a subflow cannot be resolved.
 */
export function compileFlowDocument(input: unknown, options: CompileFlowOptions = {}): CompiledFlow {
  // A version 1 document is migrated first, so its `retries` keep their v1 meaning.
  checkCompileOptions(options)
  input = upgradeLoadedDocument(input)
  const issues = validateFlowDocument(input)
  if (issues.length) throw new FlowDocumentError(issues)
  const scoped = memoizedResolver(options)
  checkInlinedSize(input as FlowDocument, scoped)
  return compileValid(input as FlowDocument, scoped, [])
}

/** Refuse option values that would only fail later, at every request or form wait. */
function checkCompileOptions(options: CompileFlowOptions): void {
  const positive = (value: unknown, name: string) => {
    if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
      throw new TypeError(`compileFlowDocument: ${name} must be a positive number of milliseconds (got ${String(value)})`)
    }
  }
  positive(options.http?.timeoutMs, 'http.timeoutMs')
  positive(options.formTimeoutMs, 'formTimeoutMs')
  const maxBytes = options.http?.maxBytes
  if (maxBytes !== undefined && !(Number.isSafeInteger(maxBytes) && maxBytes >= 0)) {
    throw new TypeError(`compileFlowDocument: http.maxBytes must be a non-negative integer (got ${String(maxBytes)})`)
  }
  if (options.resolveSubflow !== undefined && typeof options.resolveSubflow !== 'function') throw new TypeError('compileFlowDocument: resolveSubflow must be a function')
  if (options.fetch !== undefined && typeof options.fetch !== 'function') throw new TypeError('compileFlowDocument: fetch must be a function')
  const media = options.media
  if (media !== undefined) {
    if (typeof media !== 'object' || media === null) throw new TypeError('compileFlowDocument: media must be an object')
    for (const flag of ['allowHttp', 'allowPrivateHosts'] as const) {
      if (media[flag] !== undefined && typeof media[flag] !== 'boolean') throw new TypeError(`compileFlowDocument: media.${flag} must be a boolean`)
    }
    if (media.resolver !== undefined && typeof media.resolver !== 'function') throw new TypeError('compileFlowDocument: media.resolver must be a function')
  }
}

/** Subflows already resolved and validated during one compilation. */
const VALIDATED = new WeakMap<CompileFlowOptions, WeakSet<FlowDocument>>()

/** Resolve each subflow id once per compilation (a shared subflow is referenced many times). */
function memoizedResolver(options: CompileFlowOptions): CompileFlowOptions {
  const resolve = options.resolveSubflow
  if (!resolve) return options
  const cache = new Map<string, FlowDocument | undefined>()
  const scoped: CompileFlowOptions = {
    ...options,
    resolveSubflow: (id) => {
      if (!cache.has(id)) cache.set(id, upgradeLoadedDocument(resolve(id)) as FlowDocument | undefined)
      return cache.get(id)
    },
  }
  VALIDATED.set(scoped, new WeakSet())
  return scoped
}

/**
 * Refuse a flow whose `subflow` steps inline to more than `maxInlinedSteps` steps. A
 * subflow is inlined at every reference, so a chain of flows that each call the next
 * a few times grows exponentially (compile time, memory and the core's own walks).
 * Sizes are memoized per flow id, so the check itself is linear in the documents.
 * Unresolvable, invalid or cyclic subflows count as nothing here: compiling reports them.
 */
function checkInlinedSize(root: FlowDocument, options: CompileFlowOptions): void {
  const limit = FLOW_DOCUMENT_LIMITS.maxInlinedSteps
  const sizes = new Map<string, number>()
  const active = new Set<string>()
  type Nested = { kind: string; flowId?: string; then?: FlowStepDocument[]; else?: FlowStepDocument[]; options?: Array<{ steps?: FlowStepDocument[] }> }
  const sizeOfSteps = (steps: readonly FlowStepDocument[] | undefined): number => {
    let total = 0
    for (const raw of steps ?? []) {
      const step = raw as Nested
      total += 1
      if (step.kind === 'subflow' && typeof step.flowId === 'string') {
        const target = options.resolveSubflow?.(step.flowId)
        if (target) total += sizeOfDoc(target)
      }
      total += sizeOfSteps(step.then) + sizeOfSteps(step.else)
      for (const option of step.options ?? []) total += sizeOfSteps(option.steps)
      if (total > limit) return limit + 1
    }
    return total
  }
  const sizeOfDoc = (doc: FlowDocument): number => {
    const known = sizes.get(doc.id)
    if (known !== undefined) return known
    if (active.has(doc.id) || validateFlowDocument(doc).length) return 0
    active.add(doc.id)
    const size = sizeOfSteps(doc.steps)
    active.delete(doc.id)
    sizes.set(doc.id, size)
    return size
  }
  active.add(root.id)
  if (sizeOfSteps(root.steps) > limit) {
    throw new FlowDocumentError([{ path: '/steps', message: `subflows expand this flow to more than ${limit} steps (each subflow step inlines its flow again); share less or split the flow` }])
  }
}

function compileValid(doc: FlowDocument, options: CompileFlowOptions, stack: readonly string[]): CompiledFlow {
  if (stack.includes(doc.id)) {
    throw new FlowDocumentError([{ path: '/id', message: `subflow cycle: ${[...stack, doc.id].join(' → ')}` }])
  }
  const next = [...stack, doc.id]
  const timeoutMs = doc.timeout !== undefined ? toMs(doc.timeout) : undefined
  const compiled: CompiledFlow = {
    id: doc.id,
    trigger: compileTrigger(doc.trigger),
    steps: doc.steps.map((step, i) => compileTopStep(step, options, next, `/steps/${i}`)),
    opts: { timeoutMs, persistent: doc.persistent === true },
  }
  Object.defineProperty(compiled, FLOW_DOCUMENT_SOURCE, {
    value: structuredClone(doc),
    enumerable: false,
    configurable: true,
    writable: false,
  })
  return compiled
}

/* ── top-level steps ──────────────────────────────────────────────────── */

function compileTopStep(step: FlowStepDocument, options: CompileFlowOptions, stack: readonly string[], path: string): CompiledStep {
  switch (step.kind) {
    case 'say':
      return withSource({ kind: 'say', text: textOf(step.text) }, step)
    case 'ask':
      return withSource({ kind: 'ask', text: textOf(step.text), stateKey: step.stateKey, opts: askOptions(step) }, step)
    case 'choose': {
      if (hasTemplate(step.text)) return withSource({ kind: 'do', fn: nestedAction([step], options, stack, path) }, step)
      const choices: Record<string, { label: string; then?: FlowAction }> = {}
      for (const o of step.options) {
        choices[o.key] = {
          label: o.label,
          ...(o.steps?.length ? { then: nestedAction(o.steps, options, stack, `${path}/options`) } : {}),
        }
      }
      return withSource({ kind: 'choose', prompt: step.text, options: choices, stateKey: step.stateKey, opts: waitOptions(step.timeout) }, step)
    }
    case 'goto':
      return withSource({ kind: 'goto', target: step.target }, step)
    case 'delay':
      return withSource({ kind: 'delay', ms: toMs(step.duration) }, step)
    case 'media':
      // The compiled media step has a static caption; a `{{ path }}` caption runs
      // through the interpreter, which renders it against `c.state`.
      if (hasTemplate(step.caption ?? '')) return withSource({ kind: 'do', fn: nestedAction([step], options, stack, path) }, step)
      return withSource({
        kind: 'media',
        type: step.type as FlowMediaKind,
        source: mediaSourceOf(step.source, step.type, options.media),
        ...(step.caption !== undefined ? { caption: step.caption } : {}),
        ...(step.filename !== undefined ? { opts: { filename: step.filename } } : {}),
      }, step)
    case 'form':
      return withSource({ kind: 'form', form: formDefinitionOf(step.form), ...(formOptionsOf(step) ? { opts: formOptionsOf(step) } : {}) }, step)
    case 'guard':
      return withSource({
        kind: 'guard',
        check: guardCheck(step.if),
        ...(step.message !== undefined ? { message: textOf(step.message) } : {}),
        ...(step.redirect !== undefined ? { redirect: step.redirect } : {}),
      }, step)
    case 'subflow': {
      const target = resolveSubflow(step.flowId, options, path)
      return withSource({ kind: 'use', flow: compileValid(target, options, stack) }, step)
    }
    case 'condition':
    case 'end':
    case 'http':
    case 'handoff':
    case 'ai':
      return withSource({ kind: 'do', fn: nestedAction([step], options, stack, path) }, step)
  }
}

function withSource<S extends CompiledStep>(compiled: S, source: FlowStepDocument): S {
  Object.defineProperty(compiled, FLOW_STEP_SOURCE, {
    value: structuredClone(source),
    enumerable: false,
    configurable: true,
    writable: false,
  })
  return compiled
}

function resolveSubflow(id: string, options: CompileFlowOptions, path: string): FlowDocument {
  const found = options.resolveSubflow?.(id)
  if (!found) {
    throw new FlowDocumentError([{ path: `${path}/flowId`, message: `subflow "${id}" cannot be resolved (pass resolveSubflow)` }])
  }
  const validated = VALIDATED.get(options)
  if (validated?.has(found)) return found
  const issues = validateFlowDocument(found)
  if (!issues.length) validated?.add(found)
  if (issues.length) throw new FlowDocumentError(issues.map((issue) => ({ path: `${path} → ${id}${issue.path}`, message: issue.message })))
  return found
}

function compileTrigger(trigger: FlowDocument['trigger']): Trigger {
  if (typeof trigger === 'string') return trigger
  if (Array.isArray(trigger)) return [...trigger]
  return { pattern: [...trigger.keywords], ...(trigger.match ? { match: trigger.match } : {}), ...(trigger.scope ? { scope: trigger.scope } : {}) }
}

/** A guard's check: the safe expression over `c.state` and the message fields. */
function guardCheck(source: string): (ctx: RuntimeMessage, c: { state: Record<string, unknown> }) => boolean {
  const ast = parseExpression(source)
  return (ctx, c) => evaluateCondition(ast, scopeOf(ctx, c))
}

/* ── nested interpreter ───────────────────────────────────────────────── */

type Prepared =
  | { kind: 'say'; text: string }
  | { kind: 'ask'; text: string; stateKey: string; opts?: WaitOptions }
  | { kind: 'choose'; text: string; labels: Record<string, string>; branches: Record<string, Prepared[]>; stateKey: string; opts?: WaitOptions }
  | { kind: 'delay'; ms: number }
  | { kind: 'goto'; target: string }
  | { kind: 'end'; text?: string }
  | { kind: 'condition'; test: ExpressionNode; then: Prepared[]; else: Prepared[] }
  | { kind: 'media'; type: FlowMediaKind; source: FlowMediaDocumentSource | { stateKey: string }; caption?: string; filename?: string }
  | { kind: 'form'; form: FormDefinition; opts: FormStepOptions }
  | { kind: 'guard'; test: ExpressionNode; message?: string; redirect?: string }
  | { kind: 'http'; method: string; url: string; headers?: Record<string, string>; body?: unknown; stateKey?: string; timeoutMs?: number }
  | { kind: 'handoff'; reason?: string; message?: string }
  | { kind: 'ai'; prompt: string; tools?: readonly string[]; stateKey?: string }

function nestedAction(steps: readonly FlowStepDocument[], options: CompileFlowOptions, stack: readonly string[], path: string): FlowAction {
  const program = steps.map((step, i) => prepare(step, options, stack, `${path}/${i}`))
  return async (ctx, c) => { await run(program, ctx, c, options) }
}

function prepare(step: FlowStepDocument, options: CompileFlowOptions, stack: readonly string[], path: string): Prepared {
  switch (step.kind) {
    case 'say': return { kind: 'say', text: step.text }
    case 'ask': return { kind: 'ask', text: step.text, stateKey: step.stateKey, opts: askOptions(step) }
    case 'choose': {
      const labels: Record<string, string> = {}
      const branches: Record<string, Prepared[]> = {}
      for (const o of step.options) {
        labels[o.key] = o.label
        branches[o.key] = (o.steps ?? []).map((s, i) => prepare(s, options, stack, `${path}/options/${o.key}/${i}`))
      }
      return { kind: 'choose', text: step.text, labels, branches, stateKey: step.stateKey ?? 'choice', opts: waitOptions(step.timeout) }
    }
    case 'delay': return { kind: 'delay', ms: toMs(step.duration) }
    case 'goto': return { kind: 'goto', target: step.target }
    case 'end': return step.text === undefined ? { kind: 'end' } : { kind: 'end', text: step.text }
    case 'condition': return {
      kind: 'condition',
      test: parseExpression(step.if),
      then: step.then.map((s, i) => prepare(s, options, stack, `${path}/then/${i}`)),
      else: (step.else ?? []).map((s, i) => prepare(s, options, stack, `${path}/else/${i}`)),
    }
    case 'media': return { kind: 'media', type: step.type as FlowMediaKind, source: step.source, ...(step.caption !== undefined ? { caption: step.caption } : {}), ...(step.filename !== undefined ? { filename: step.filename } : {}) }
    case 'form': {
      const opts = formOptionsOf(step) ?? {}
      if (step.timeout !== undefined || options.formTimeoutMs !== undefined) opts.timeout = step.timeout ?? options.formTimeoutMs
      return { kind: 'form', form: formDefinitionOf(step.form), opts }
    }
    case 'guard': return { kind: 'guard', test: parseExpression(step.if), ...(step.message !== undefined ? { message: step.message } : {}), ...(step.redirect !== undefined ? { redirect: step.redirect } : {}) }
    case 'subflow': {
      const target = resolveSubflow(step.flowId, options, path)
      if (stack.includes(target.id)) {
        throw new FlowDocumentError([{ path: `${path}/flowId`, message: `subflow cycle: ${[...stack, target.id].join(' → ')}` }])
      }
      // Inline the subflow's steps: `.use()` semantics (same c.state, no second trigger).
      return { kind: 'condition', test: { t: 'lit', v: true }, then: target.steps.map((s, i) => prepare(s, options, [...stack, target.id], `${path} → ${target.id}/${i}`)), else: [] }
    }
    case 'http': return { kind: 'http', method: step.method, url: step.url, ...(step.headers !== undefined ? { headers: step.headers } : {}), ...(step.body !== undefined ? { body: step.body } : {}), ...(step.stateKey !== undefined ? { stateKey: step.stateKey } : {}), ...(step.timeout !== undefined ? { timeoutMs: toMs(step.timeout) } : {}) }
    case 'handoff': return { kind: 'handoff', ...(step.reason !== undefined ? { reason: step.reason } : {}), ...(step.message !== undefined ? { message: step.message } : {}) }
    case 'ai': return { kind: 'ai', prompt: step.prompt, ...(step.tools !== undefined ? { tools: step.tools } : {}), ...(step.stateKey !== undefined ? { stateKey: step.stateKey } : {}) }
  }
}

async function run(program: readonly Prepared[], ctx: RuntimeMessage, c: ConversationControls, options: CompileFlowOptions): Promise<void> {
  for (const step of program) {
    switch (step.kind) {
      case 'say':
        await c.say(renderTemplate(step.text, scopeOf(ctx, c)))
        break
      case 'ask':
        c.state[step.stateKey] = await c.ask(renderTemplate(step.text, scopeOf(ctx, c)), step.opts)
        break
      case 'choose': {
        const picked = await c.choose(renderTemplate(step.text, scopeOf(ctx, c)), step.labels, step.opts)
        c.state[step.stateKey] = picked
        await run(step.branches[picked] ?? [], ctx, c, options)
        break
      }
      case 'delay':
        // Cancellable: ends with the conversation (abort, /reset, bot.stop()) and then unwinds.
        await pauseControls(c, step.ms)
        break
      case 'goto':
        c.goto(step.target)
        break
      case 'end':
        c.end(step.text === undefined ? undefined : renderTemplate(step.text, scopeOf(ctx, c)))
        break
      case 'condition':
        await run(evaluateCondition(step.test, scopeOf(ctx, c)) ? step.then : step.else, ctx, c, options)
        break
      case 'media':
        await sendMedia(ctx, step, scopeOf(ctx, c), options.media)
        break
      case 'form':
        await runFormStep(step.form, ctx, c, step.opts, options.formTimeoutMs)
        break
      case 'guard':
        if (evaluateCondition(step.test, scopeOf(ctx, c))) break
        if (step.message !== undefined) await c.say(renderTemplate(step.message, scopeOf(ctx, c)))
        if (step.redirect !== undefined) c.goto(step.redirect)
        c.end()
        break
      case 'http': {
        const response = await httpStep(step, scopeOf(ctx, c), options)
        if (step.stateKey !== undefined) c.state[step.stateKey] = response
        break
      }
      case 'handoff': {
        const rich = ctx as RichContext
        if (typeof rich.handoff !== 'function') throw new Error('handoff step: this context does not support handoff')
        await rich.handoff({ ...(step.reason !== undefined ? { reason: step.reason } : {}) })
        if (step.message !== undefined) await c.say(renderTemplate(step.message, scopeOf(ctx, c)))
        // The handoff cancelled this conversation; end explicitly in case the runtime did not.
        c.end()
        break
      }
      case 'ai': {
        const answer = await aiStep(step, ctx, c)
        if (step.stateKey !== undefined) c.state[step.stateKey] = answer
        break
      }
    }
  }
}

/* ── helpers ──────────────────────────────────────────────────────────── */

/** Expression/template scope: `c.state` plus read-only `$` fields of the triggering message. */
export function flowScope(ctx: RuntimeMessage, c: { state: Record<string, unknown> }): Record<string, unknown> {
  return { ...c.state, $body: ctx.body, $from: ctx.from, $sender: ctx.sender, $isGroup: ctx.isGroup }
}
const scopeOf = flowScope

function textOf(text: string): string | DynamicText {
  if (!hasTemplate(text)) return text
  return (ctx: RuntimeMessage, c: ConversationControls) => renderTemplate(text, scopeOf(ctx, c))
}

function askOptions(step: Extract<FlowStepDocument, { kind: 'ask' }>): WaitOptions | undefined {
  const opts: WaitOptions = { ...waitOptions(step.timeout) }
  if (step.maxAttempts !== undefined) opts.maxAttempts = step.maxAttempts
  if (step.retries !== undefined) opts.retries = step.retries
  if (step.validate) {
    const test = parseExpression(step.validate.expr)
    const message = step.validate.message
    opts.validate = (body, ctx) => {
      const scope = { $answer: body, $body: ctx.body, $from: ctx.from, $sender: ctx.sender, $isGroup: ctx.isGroup }
      return evaluateCondition(test, scope) ? true : (message ?? step.text)
    }
  }
  return Object.keys(opts).length ? opts : undefined
}

function waitOptions(timeout: FlowDuration | undefined): WaitOptions | undefined {
  return timeout === undefined ? undefined : { timeout: toMs(timeout) }
}

function mediaSourceOf(source: FlowMediaDocumentSource, type: string, policy: FlowMediaPolicy | undefined): FlowMediaSource {
  if (type === 'location') {
    const loc = source as Extract<FlowMediaDocumentSource, { latitude: number }>
    return { lat: loc.latitude, lng: loc.longitude, ...(loc.name !== undefined ? { name: loc.name } : {}) } satisfies FlowLocation
  }
  // Normalized: providers look for a lower-case `http(s)://` and take anything else as a local path.
  if ('url' in source) return new URL((source as { url: string }).url).href
  if (!isStateSource(source)) throw new TypeError('media step: source must be a url, a stateKey or coordinates')
  const key = source.stateKey
  return (async (_ctx: RuntimeMessage, c: ConversationControls) => ({ url: await stateMediaUrl(c.state[key], key, policy) })) as unknown as FlowMediaSource
}

/** The MessageContext members an action needs beyond the narrow `RuntimeMessage`. */
interface RichContext extends RuntimeMessage {
  photo?(source: MediaSource, caption?: string): Promise<unknown>
  video?(source: MediaSource, caption?: string, opts?: { gifPlayback?: boolean; ptv?: boolean }): Promise<unknown>
  audio?(source: MediaSource): Promise<unknown>
  voice?(source: MediaSource): Promise<unknown>
  file?(source: MediaSource, filename?: string, caption?: string): Promise<unknown>
  sticker?(source: MediaSource, opts?: { pack?: string; author?: string }): Promise<unknown>
  location?(lat: number, lng: number, name?: string): Promise<unknown>
  handoff?(opts?: { reason?: string }): Promise<boolean>
  tools?: unknown
}

async function sendMedia(ctx: RuntimeMessage, step: Extract<Prepared, { kind: 'media' }>, scope: Record<string, unknown>, policy: FlowMediaPolicy | undefined): Promise<void> {
  const rich = ctx as RichContext
  const raw = 'stateKey' in step.source ? await resolveMediaSource(step.source, scope, policy) : step.source
  if (step.type === 'location') {
    const loc = raw as Extract<FlowMediaDocumentSource, { latitude: number }>
    if (typeof rich.location !== 'function') throw new Error('media step: this context cannot send a location')
    await rich.location(loc.latitude, loc.longitude, loc.name)
    return
  }
  const media: MediaSource = { url: new URL((raw as { url: string }).url).href }
  const caption = step.caption !== undefined ? renderTemplate(step.caption, scope) : undefined
  const send = async () => {
    switch (step.type) {
      case 'image':
        if (typeof rich.photo !== 'function') throw new Error('media step: this context cannot send an image')
        return rich.photo(media, caption)
      case 'video':
        if (typeof rich.video !== 'function') throw new Error('media step: this context cannot send a video')
        return rich.video(media, caption)
      case 'audio':
        if (typeof rich.audio !== 'function') throw new Error('media step: this context cannot send audio')
        return rich.audio(media)
      case 'voice':
        if (typeof rich.voice !== 'function') throw new Error('media step: this context cannot send a voice note')
        return rich.voice(media)
      case 'sticker':
        if (typeof rich.sticker !== 'function') throw new Error('media step: this context cannot send a sticker')
        return rich.sticker(media)
      case 'document':
        if (typeof rich.file !== 'function') throw new Error('media step: this context cannot send a document')
        return rich.file(media, step.filename, caption)
    }
  }
  await send()
}

function isStateSource(source: FlowMediaDocumentSource | { stateKey: string }): source is { stateKey: string } {
  return typeof source === 'object' && source !== null && 'stateKey' in source
}

async function resolveMediaSource(source: FlowMediaDocumentSource | { stateKey: string }, scope: Record<string, unknown>, policy: FlowMediaPolicy | undefined): Promise<FlowMediaDocumentSource> {
  if (!isStateSource(source)) return source
  return { url: await stateMediaUrl(scope[source.stateKey], source.stateKey, policy) }
}

/**
 * The media URL stored in `c.state[key]` (a string or `{ url }`), only when it is an
 * absolute https URL (http with `allowHttp`) whose host is public (see {@link FlowMediaPolicy}).
 * State values can come from an end user's answer or an `http` response; providers read a
 * plain string that is not a URL as a LOCAL FILE PATH (Baileys even streams a non-http
 * `{ url }` from disk), and gateways download the URL from inside the operator's network:
 * anything else is refused. The value (host included) never goes into the error (it may be
 * personal data).
 */
async function stateMediaUrl(value: unknown, key: string, policy: FlowMediaPolicy = {}): Promise<string> {
  const raw = typeof value === 'string' ? value : typeof value === 'object' && value !== null && typeof (value as { url?: unknown }).url === 'string' ? (value as { url: string }).url : undefined
  if (raw === undefined) throw new Error(`media step: c.state.${key} must be an http(s) URL string or { url } (got ${value === null ? 'null' : typeof value})`)
  let url: URL
  try { url = new URL(raw.trim()) } catch { throw new Error(`media step: c.state.${key} is not an absolute http(s) URL`) }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`media step: c.state.${key} must use http or https (got ${url.protocol})`)
  if (url.protocol === 'http:' && policy.allowHttp !== true) throw new Error(`media step: c.state.${key} must use https (set media.allowHttp to accept http)`)
  if (url.username || url.password) throw new Error(`media step: c.state.${key} must not carry credentials`)
  // With private hosts allowed there is nothing to judge: skip the DNS lookup.
  if (policy.allowPrivateHosts === true) return url.href
  try {
    await assertSafeTarget(url, { allowHttp: policy.allowHttp === true, ...(policy.resolver ? { resolver: policy.resolver } : {}) })
  } catch {
    throw new Error(`media step: c.state.${key} points to a host that is not allowed (private, loopback or unresolvable)`)
  }
  return url.href
}

function formDefinitionOf(form: FlowFormDocument): FormDefinition {
  const fields = form.fields.map((field): FormField => {
    const base = {
      name: field.name,
      label: field.label,
      ...(field.required !== undefined ? { required: field.required } : {}),
      ...(field.helper !== undefined ? { helper: field.helper } : {}),
      ...(field.prompt !== undefined ? { prompt: field.prompt } : {}),
      ...(field.error !== undefined ? { error: field.error } : {}),
    }
    switch (field.type) {
      case 'text':
        return {
          ...base, type: 'text',
          ...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
          ...(field.maxLength !== undefined
            ? { maxLength: field.maxLength }
            // A pattern runs against untrusted answers: bound the input (the length check runs first).
            : field.pattern !== undefined ? { maxLength: Math.max(PATTERN_ANSWER_MAX_LENGTH, field.minLength ?? 0) } : {}),
          // Matched in linear time (pattern.ts): the core's backtracking RegExp never sees it.
          ...(field.pattern !== undefined ? { pattern: compileFormPattern(field.pattern) } : {}),
          ...(field.multiline !== undefined ? { multiline: field.multiline } : {}),
        }
      case 'number':
        return {
          ...base, type: 'number',
          ...(typeof field.min === 'number' ? { min: field.min } : {}),
          ...(typeof field.max === 'number' ? { max: field.max } : {}),
          ...(field.integer !== undefined ? { integer: field.integer } : {}),
        }
      case 'email':
        return { ...base, type: 'email' }
      case 'date':
        return {
          ...base, type: 'date',
          ...(typeof field.min === 'string' ? { min: field.min } : {}),
          ...(typeof field.max === 'string' ? { max: field.max } : {}),
        }
      case 'select':
        return { ...base, type: 'select', options: field.options! }
      case 'multiselect':
        return {
          ...base, type: 'multiselect', options: field.options!,
          ...(field.minSelected !== undefined ? { minSelected: field.minSelected } : {}),
          ...(field.maxSelected !== undefined ? { maxSelected: field.maxSelected } : {}),
        }
      case 'optin':
        return { ...base, type: 'optin' }
    }
  })
  return {
    id: form.id,
    ...(form.title !== undefined ? { title: form.title } : {}),
    ...(form.intro !== undefined ? { intro: form.intro } : {}),
    ...(form.cta !== undefined ? { cta: form.cta } : {}),
    ...(form.submitLabel !== undefined ? { submitLabel: form.submitLabel } : {}),
    fields,
  }
}

function formOptionsOf(step: Extract<FlowStepDocument, { kind: 'form' }>): FormStepOptions | undefined {
  const opts: FormStepOptions = {
    ...(step.stateKey !== undefined ? { stateKey: step.stateKey } : {}),
    ...(step.flatten !== undefined ? { flatten: step.flatten } : {}),
    ...(step.mode !== undefined ? { mode: step.mode } : {}),
    ...(step.nativeId !== undefined ? { nativeId: step.nativeId } : {}),
    ...(step.timeout !== undefined ? { timeout: toMs(step.timeout) } : {}),
    ...(step.maxAttempts !== undefined ? { maxAttempts: step.maxAttempts } : {}),
    ...(step.retries !== undefined ? { retries: step.retries } : {}),
  }
  return Object.keys(opts).length ? opts : undefined
}

/**
 * Encoder of values interpolated into an `http` step URL. The validator only lets
 * placeholders sit in the path, query or fragment; percent-encoding keeps a value inside
 * its slot (no `/`, `?`, `#`, `&`...), and a bare dot segment is refused because the URL
 * parser would resolve it (`/orders/..` climbs to the parent path).
 */
function encodeUrlValue(value: string): string {
  if (value === '.' || value === '..') throw new Error('http step: a URL value cannot be a dot segment ("." or "..")')
  return encodeURIComponent(value)
}

async function httpStep(step: Extract<Prepared, { kind: 'http' }>, scope: Record<string, unknown>, options: CompileFlowOptions): Promise<unknown> {
  const url = renderTemplate(step.url, scope, encodeUrlValue)
  const headers = Object.fromEntries(Object.entries(step.headers ?? {}).map(([k, v]) => {
    const value = renderTemplate(v, scope)
    // A rendered value (often user data) must not split the header; the value is not echoed.
    if (/[\r\n\0]/.test(value)) throw new Error(`http step: header "${k}" renders with a line break or NUL character`)
    return [k, value]
  }))
  const hasBody = step.body !== undefined && step.method !== 'GET'
  const fetch = options.fetch ?? secureFetch
  const response = await fetch(url, {
    method: step.method,
    headers,
    ...(hasBody ? { body: JSON.stringify(renderBody(step.body, scope)) } : {}),
    timeoutMs: step.timeoutMs ?? options.http?.timeoutMs ?? 10_000,
    maxBytes: options.http?.maxBytes ?? 64 * 1024,
    ...(options.http?.allowHttp === true ? { allowHttp: true } : {}),
  })
  if (!response.response.ok) throw new Error(`http step: ${step.method} ${describeUrl(step.url)} answered HTTP ${response.response.status}`)
  const text = response.body.toString('utf8')
  const type = response.response.headers.get('content-type') ?? ''
  if (type.includes('json')) {
    try { return JSON.parse(text) } catch { throw new Error(`http step: ${step.method} ${describeUrl(step.url)} returned invalid JSON`) }
  }
  return text
}

/**
 * The JSON body of an `http` step with its placeholders rendered: a string that is exactly
 * one `{{ path }}` becomes the value itself (number, object... `null` when missing), any
 * other string is rendered as text. Rendered values are never parsed again as templates.
 */
function renderBody(value: unknown, scope: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const sole = soleTemplatePath(value)
    if (sole) return toJsonValue(resolvePath(scope, sole))
    return hasTemplate(value) ? renderTemplate(value, scope) : value
  }
  if (Array.isArray(value)) return value.map((item) => renderBody(item, scope))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) Object.defineProperty(out, key, { value: renderBody(item, scope), enumerable: true, writable: true, configurable: true })
    return out
  }
  return value
}

/** A state value as JSON can carry it (`undefined` and functions become `null`). */
function toJsonValue(value: unknown): unknown {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol' ? null : value
}

/**
 * The request as errors (and so logs) show it: the document's URL template without
 * credentials, query or fragment. Never the rendered URL, which carries user values and
 * query secrets such as `?api_key=`.
 */
function describeUrl(template: string): string {
  return template.replace(/[?#].*$/s, '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
}

interface AILike {
  replyInChat(chatKey: string, userText: string, opts?: { userId?: string; isGroup?: boolean; ctx?: RuntimeMessage; tools?: readonly string[] }): Promise<string>
}

async function aiStep(step: Extract<Prepared, { kind: 'ai' }>, ctx: RuntimeMessage, c: ConversationControls): Promise<string> {
  const tools = ((ctx as RichContext).tools as { ai?: AILike } | undefined)?.ai
  if (!tools || typeof tools.replyInChat !== 'function') {
    throw new Error('ai step: ctx.tools.ai is not available (plug aiPlugin() first)')
  }
  const answer = await tools.replyInChat(ctx.from, renderTemplate(step.prompt, scopeOf(ctx, c)), {
    userId: ctx.sender,
    isGroup: ctx.isGroup,
    ctx,
    ...(step.tools !== undefined ? { tools: step.tools } : {}),
  })
  return answer
}
