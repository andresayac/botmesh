/**
 * OpenAI-compatible speech-to-text (`POST /audio/transcriptions`).
 *
 * Works with `gpt-transcribe`, the older `whisper-1` / `gpt-4o-*-transcribe` and any
 * server that speaks the same API (Groq, LocalAI, faster-whisper-server, Azure
 * gateways…) through `baseUrl`.
 */

import { audioFilename, effectiveMimetype } from '../audio.js'
import { VoiceConfigError, VoiceError } from '../errors.js'
import { joinUrl, parseJson, voiceRequest } from '../http.js'
import type { AudioInput, SttAdapter, TranscribeOptions, Transcription, VoiceHttpOptions } from '../types.js'
import { encodeMultipart, type MultipartPart } from '../multipart.js'

export interface OpenAISttOptions extends VoiceHttpOptions {
  /** API key. Falls back to `process.env.OPENAI_API_KEY`. */
  apiKey?: string
  /**
   * Default `'gpt-transcribe'` on OpenAI itself and `'whisper-1'` with another `baseUrl`.
   * OpenAI shuts down `whisper-1` and `gpt-4o-*-transcribe` on 2027-02-26.
   */
  model?: string
  /** Default language hint (ISO-639-1, e.g. `'es'`). */
  language?: string
  /** Default prompt (vocabulary, names, style). */
  prompt?: string
  /** Literal terms to expect, such as product names (`gpt-transcribe` only). One line each, without `<` or `>`. */
  keywords?: readonly string[]
  /** Sampling temperature (0–1). */
  temperature?: number
  /** Default `https://api.openai.com/v1`. */
  baseUrl?: string
  /** OpenAI organization header. */
  organization?: string
}

const SERVICE = 'openai-stt'

/** `gpt-transcribe` on OpenAI; compatible servers (Groq, LocalAI…) keep the Whisper name. */
export function defaultSttModel(baseUrl: string | undefined): string {
  return isOpenAI(baseUrl) ? 'gpt-transcribe' : 'whisper-1'
}

/** Does this `baseUrl` (or its absence) point to OpenAI itself? */
export function isOpenAI(baseUrl: string | undefined): boolean {
  return baseUrl === undefined || URL.parse(baseUrl)?.hostname === 'api.openai.com'
}

/** `gpt-transcribe` takes bare ISO codes (`es`, not `es-MX`); only Chinese has regions. */
function languageCode(tag: string): string {
  const code = tag.toLowerCase().replace('_', '-')
  return code.startsWith('zh') ? code : code.split('-')[0]!
}

export function openaiStt(options: OpenAISttOptions = {}): SttAdapter {
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY
  if (!apiKey) throw new VoiceConfigError('openai STT needs an apiKey (or OPENAI_API_KEY)')
  const model = options.model ?? defaultSttModel(options.baseUrl)
  // Its own dialect: `languages[]` and `keywords[]` in, `languages: [{ code }]` out.
  const gptTranscribe = model.startsWith('gpt-transcribe')
  const keywords = options.keywords ?? []
  if (keywords.length && !gptTranscribe) throw new VoiceConfigError(`openai STT: keywords need the gpt-transcribe model, not '${model}' (use prompt)`)
  if (keywords.some((k) => !k.trim() || /[<>\r\n]/.test(k))) throw new VoiceConfigError('openai STT: each keyword must be a non-empty line without < or >')
  const baseUrl = options.baseUrl ?? 'https://api.openai.com/v1'
  // whisper-1 can return language + duration (verbose_json); the others only `json`.
  const responseFormat = model.startsWith('whisper') ? 'verbose_json' : 'json'

  return {
    name: 'openai',
    async transcribe(audio: AudioInput, opts: TranscribeOptions = {}): Promise<Transcription> {
      const mimetype = effectiveMimetype(audio.buffer, audio.mimetype)
      const parts: MultipartPart[] = [
        { name: 'file', filename: audioFilename(mimetype, audio.filename), contentType: mimetype, data: audio.buffer },
        { name: 'model', value: model },
        { name: 'response_format', value: responseFormat },
      ]
      const language = opts.language ?? options.language
      if (language) parts.push(gptTranscribe ? { name: 'languages[]', value: languageCode(language) } : { name: 'language', value: language })
      for (const keyword of keywords) parts.push({ name: 'keywords[]', value: keyword })
      const prompt = opts.prompt ?? options.prompt
      if (prompt) parts.push({ name: 'prompt', value: prompt })
      if (options.temperature !== undefined) parts.push({ name: 'temperature', value: String(options.temperature) })

      const form = encodeMultipart(parts)
      const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, 'content-type': form.contentType }
      if (options.organization) headers['openai-organization'] = options.organization
      const res = await voiceRequest(
        { service: SERVICE, url: joinUrl(baseUrl, 'audio/transcriptions'), headers, body: form.body, signal: opts.signal, timeoutMs: opts.timeoutMs, defaultMaxBytes: 1024 * 1024, secret: apiKey },
        options,
      )
      const json = parseJson(SERVICE, res.body) as { text?: unknown; language?: unknown; languages?: Array<{ code?: unknown }>; duration?: unknown }
      if (typeof json?.text !== 'string') throw new VoiceError(`${SERVICE} response has no text`, 'BAD_RESPONSE')
      const detected = Array.isArray(json.languages) ? json.languages[0]?.code : json.language
      return {
        text: json.text.trim(),
        language: typeof detected === 'string' ? detected : language,
        durationSec: typeof json.duration === 'number' ? json.duration : undefined,
        provider: 'openai',
      }
    },
  }
}
