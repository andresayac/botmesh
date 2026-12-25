/**
 * OpenAI speech models with a published shutdown date, so the plugin can say so in the
 * log before (and after) the calls start to fail. Source: OpenAI's deprecations page.
 */

import type { SttConfig, TtsConfig } from './resolve.js'
import { defaultSttModel, isOpenAI } from './stt/openai.js'

const TTS_SHUTDOWN = '2027-01-06'
const STT_SHUTDOWN = '2027-02-26'
const RETIRED_TTS = new Set(['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'])
const RETIRED_STT = new Set(['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe'])

export interface RetiredModelNotice {
  message: string
  /** The shutdown date has passed: calls fail now. */
  over: boolean
}

/** The model a built-in `openai` spec uses against OpenAI itself; `undefined` for anything else. */
function openAIModel(config: SttConfig | TtsConfig | undefined, fallback: string): string | undefined {
  const spec = config as { provider?: unknown; model?: string; baseUrl?: string } | undefined
  if (spec?.provider !== 'openai') return undefined
  if (!isOpenAI(spec.baseUrl)) return undefined
  return spec.model ?? fallback
}

function notice(kind: string, model: string, date: string, now: number, alternative: string): RetiredModelNotice {
  const over = now >= Date.parse(date)
  return { over, message: `voice: OpenAI ${over ? 'shut down' : 'shuts down'} the ${kind} model '${model}' on ${date}. ${alternative}` }
}

/** One notice per configured OpenAI model that has a shutdown date. */
export function retiredModelNotices(cfg: { stt?: SttConfig; tts?: TtsConfig }, now = Date.now()): RetiredModelNotice[] {
  const out: RetiredModelNotice[] = []
  const stt = openAIModel(cfg.stt, defaultSttModel(undefined))
  if (stt !== undefined && RETIRED_STT.has(stt)) {
    out.push(notice('speech-to-text', stt, STT_SHUTDOWN, now, "Alternatives: model: 'gpt-transcribe' (the default), stt: { provider: 'deepgram' }, or a compatible server through `baseUrl`."))
  }
  const tts = openAIModel(cfg.tts, 'gpt-4o-mini-tts')
  if (tts !== undefined && RETIRED_TTS.has(tts)) {
    out.push(notice('text-to-speech', tts, TTS_SHUTDOWN, now, "Alternatives: tts: { provider: 'elevenlabs', voiceId, outputFormat: 'opus_48000_64' }, or a compatible server through `baseUrl`."))
  }
  return out
}
