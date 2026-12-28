/**
 * OpenAI's Responses API for the OpenAI provider: builds the request, replays the tool turns and
 * reads the answer (whole or streamed). From GPT-6 on, OpenAI only runs function tools with
 * reasoning here, not on Chat Completions.
 */
import type { AIToolCall } from '../tools/types.js'
import type { AIChatMessage, GenerateInput, GenerateResult } from '../types.js'
import { endStream } from './streamEnd.js'

type Item = Record<string, unknown>
type Body = Readonly<Record<string, unknown>>

/** The fields the provider reads of a response; anything else a server sends is ignored. */
interface ResponseLike {
  model?: string
  status?: string
  output?: Item[]
  error?: { message?: unknown } | string | null
  incomplete_details?: { reason?: string } | null
  usage?: { input_tokens: number; output_tokens: number } | null
}

/** Major version of an OpenAI `gpt-N` model id; 0 for anything else. */
const gptMajor = (model: string): number => Number(/^gpt-(\d+)(?![\w])/.exec(model)?.[1] ?? 0)

/** GPT-6 and later: they reason by default and need the Responses API for tools. */
export const isGpt6OrLater = (model: string): boolean => gptMajor(model) >= 6

/** Parse a function-call `arguments` JSON string; an unparseable payload is passed raw (validation reports it). */
export function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

const isObject = (v: unknown): v is Item => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Request fields written for Chat Completions, under their Responses names, so `extraBody` means
 * the same on both APIs. The fields the provider owns are dropped.
 */
function translate(extra: Body): Item {
  const {
    messages: _messages, max_tokens: _maxTokens, max_completion_tokens: _maxCompletionTokens,
    reasoning_effort: effort, verbosity, response_format: format, ...rest
  } = extra
  const body: Item = rest
  if (effort !== undefined) body.reasoning = { effort, ...(isObject(body.reasoning) ? body.reasoning : {}) }
  if (verbosity === undefined && format === undefined) return body
  const { json_schema: schema, ...plain } = isObject(format) ? format : {}
  body.text = {
    ...(verbosity !== undefined ? { verbosity } : {}),
    ...(format !== undefined ? { format: isObject(schema) ? { ...plain, ...schema } : format } : {}),
    ...(isObject(body.text) ? body.text : {}),
  }
  return body
}

/** One provider-neutral turn as Responses input items. */
function toInputItems(m: AIChatMessage): Item[] {
  if (m.role === 'tool') return m.results.map((r) => ({ type: 'function_call_output', call_id: r.callId, output: r.content }))
  if (m.role !== 'assistant' || !m.toolCalls?.length) return [{ role: m.role, content: m.content }]
  const native = (m.providerData as { responseOutput?: unknown } | null | undefined)?.responseOutput
  if (Array.isArray(native)) return native as Item[]
  return [
    ...(m.content ? [{ role: 'assistant', content: m.content }] : []),
    ...m.toolCalls.map((c) => ({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) })),
  ]
}

/** The body of a `responses.create` call. */
export function responsesBody(input: GenerateInput, opts: { model: string; maxTokens: number; effort?: string; extraBody: Body }): Item {
  const extra = translate(opts.extraBody)
  return {
    // Like Chat Completions: nothing is kept on OpenAI's side unless `extraBody.store` asks for it.
    store: false,
    ...extra,
    ...(opts.effort ? { reasoning: { effort: opts.effort, ...(isObject(extra.reasoning) ? extra.reasoning : {}) } } : {}),
    model: opts.model,
    // The system prompt goes first in `input`, not in `instructions`: from GPT-6.2 on those are
    // placed after the history, which breaks the prefix the encrypted reasoning depends on.
    input: [...(input.system ? [{ role: 'developer', content: input.system }] : []), ...input.messages.flatMap(toInputItems)],
    max_output_tokens: opts.maxTokens,
    // `strict: false` because omitting it means strict mode, which refuses schemas with optional fields.
    ...(input.tools?.length
      ? { tools: input.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false })) }
      : {}),
  }
}

const parts = (item: Item): Item[] => (Array.isArray(item.content) ? item.content.filter(isObject) : [])
const isNote = (item: Item): boolean => item.phase === 'commentary'

/** The text of the answer; the progress notes of the model (`commentary`) only when there is nothing else. */
function textOf(output: Item[]): string {
  const read = (items: Item[]): string => items
    .map((i) => parts(i).map((p) => (p.type === 'output_text' && typeof p.text === 'string' ? p.text : '')).join(''))
    .filter(Boolean).join('\n\n')
  const messages = output.filter((i) => i.type === 'message')
  return read(messages.filter((i) => !isNote(i))) || read(messages)
}

const usageOf = (res: ResponseLike): GenerateResult['usage'] =>
  res.usage ? { input: res.usage.input_tokens, output: res.usage.output_tokens } : undefined

const stopReasonOf = (res: ResponseLike): string | undefined => res.incomplete_details?.reason ?? res.status

function failure(name: string, error: unknown): Error {
  const message = isObject(error) ? error.message ?? JSON.stringify(error) : error ?? 'the response failed'
  return new Error(`${name}: ${String(message)}`)
}

/**
 * The output as the next step has to send it back, or `undefined` when it cannot be replayed (the
 * calls are then rebuilt from `toolCalls`): it was cut off, or it was not stored and its reasoning
 * came without the encrypted copy.
 */
function replayable(res: ResponseLike, output: Item[], stored: boolean): Item[] | undefined {
  if (res.status === 'incomplete') return undefined
  if (!stored && output.some((i) => i.type === 'reasoning' && !i.encrypted_content)) return undefined
  return output.map(({ created_by: _createdBy, ...item }) => item)
}

/** A finished response as a {@link GenerateResult}. */
export function readResponse(name: string, raw: unknown, opts: { model: string; stored: boolean }): GenerateResult {
  const res = (raw ?? {}) as ResponseLike
  if (res.status === 'failed' || res.error) throw failure(name, res.error)
  const output = Array.isArray(res.output) ? res.output.filter(isObject) : []
  const toolCalls: AIToolCall[] = output
    .filter((i) => i.type === 'function_call' && typeof i.name === 'string')
    .map((i) => ({ id: String(i.call_id), name: String(i.name), args: parseArguments(i.arguments) }))
  const text = textOf(output)
  const refused = !text && !toolCalls.length && output.some((i) => parts(i).some((p) => p.type === 'refusal'))
  const responseOutput = toolCalls.length ? replayable(res, output, opts.stored) : undefined
  return {
    text,
    model: res.model ?? opts.model,
    stopReason: refused ? 'refusal' : stopReasonOf(res),
    usage: usageOf(res),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(responseOutput ? { providerData: { responseOutput } } : {}),
  }
}

/** The text of a streamed response, with the same rules as {@link readResponse}. */
export async function* readResponseStream(name: string, events: AsyncIterable<Item>, input: GenerateInput): AsyncIterable<string> {
  const noteIds = new Set<unknown>()
  let notes = ''
  let current: unknown
  let sawText = false
  let refused = false
  let end: ResponseLike | undefined
  for await (const e of events) {
    switch (e.type) {
      case 'response.output_item.added':
        if (isObject(e.item) && isNote(e.item)) noteIds.add(e.item.id)
        break
      case 'response.output_text.delta': {
        if (typeof e.delta !== 'string' || !e.delta) break
        if (noteIds.has(e.item_id)) { notes += e.delta; break }
        if (sawText && e.item_id !== current) yield '\n\n'
        sawText = true
        current = e.item_id
        yield e.delta
        break
      }
      case 'response.refusal.delta':
        refused = true
        break
      case 'response.completed':
      case 'response.incomplete':
        end = (e.response ?? {}) as ResponseLike
        break
      case 'response.failed':
        throw failure(name, (e.response as ResponseLike | undefined)?.error)
      case 'error':
        throw failure(name, isObject(e.error) ? e.error : e)
    }
  }
  input.signal?.throwIfAborted()
  if (!end) throw new Error(`${name}: the stream ended before the response was complete`)
  if (!sawText && notes) yield notes
  endStream(input, { stopReason: refused ? 'refusal' : stopReasonOf(end), usage: usageOf(end) })
}
