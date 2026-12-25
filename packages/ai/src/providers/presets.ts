/**
 * Presets — OpenAI-compatible model providers reachable through the `openai`
 * SDK with a custom `baseURL`. Zero extra dependencies: DeepSeek, Qwen, GLM,
 * Kimi, Groq, OpenRouter, Mistral, Grok (xAI) and Together all speak the
 * OpenAI chat-completions protocol. `provider: 'deepseek'` etc. resolve to an
 * {@link OpenAIProvider} pointed at the preset's endpoint + default model.
 *
 * API keys fall back to each preset's conventional env var when `apiKey` is
 * not passed explicitly.
 */

import { deepFreeze } from '../freeze.js'

export interface Preset {
  /** OpenAI-compatible endpoint. */
  baseUrl: string
  /** Default model id (overridable via `cfg.model`). */
  model: string
  /** Conventional env var holding the API key. */
  env: string
  /**
   * Field these providers accept for the output-token cap. Nearly all OpenAI
   * clones want `max_tokens`; only current OpenAI chat models want
   * `max_completion_tokens`.
   */
  maxTokensField: 'max_tokens' | 'max_completion_tokens'
}

/** Names of the built-in OpenAI-compatible presets. */
export type PresetName = 'deepseek' | 'qwen' | 'glm' | 'kimi' | 'groq' | 'openrouter' | 'mistral' | 'grok' | 'together'

const presets: Record<PresetName, Preset> = {
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', env: 'DEEPSEEK_API_KEY', maxTokensField: 'max_tokens' },
  qwen: { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', model: 'qwen3.7-plus', env: 'DASHSCOPE_API_KEY', maxTokensField: 'max_tokens' },
  glm: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3', env: 'ZHIPUAI_API_KEY', maxTokensField: 'max_tokens' },
  kimi: { baseUrl: 'https://api.moonshot.ai/v1', model: 'kimi-k3.2-flash', env: 'MOONSHOT_API_KEY', maxTokensField: 'max_tokens' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', env: 'GROQ_API_KEY', maxTokensField: 'max_tokens' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/auto', env: 'OPENROUTER_API_KEY', maxTokensField: 'max_tokens' },
  mistral: { baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-small-latest', env: 'MISTRAL_API_KEY', maxTokensField: 'max_tokens' },
  grok: { baseUrl: 'https://api.x.ai/v1', model: 'grok-4.7', env: 'XAI_API_KEY', maxTokensField: 'max_tokens' },
  together: { baseUrl: 'https://api.together.xyz/v1', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', env: 'TOGETHER_API_KEY', maxTokensField: 'max_tokens' },
}

/**
 * The built-in presets by name. Frozen: copy an entry to tweak it
 * (`{ ...PRESETS.groq, model: '...' }`), or pass `model` / `baseUrl` / `maxTokensField`
 * to `aiPlugin()`.
 */
export const PRESETS: Readonly<Record<PresetName, Readonly<Preset>>> = deepFreeze(presets)

/**
 * Request fields that turn off (or lower) the reasoning these default models do on their own:
 * it is slow for a chat, and it can spend the whole default output cap, which leaves an empty answer.
 */
const DEFAULT_MODEL_BODY: Partial<Record<PresetName, Readonly<Record<string, unknown>>>> = deepFreeze({
  qwen: { enable_thinking: false },
  kimi: { reasoning_effort: 'low' }, // always reasons, 'max' by default
  groq: { reasoning_effort: 'low' },
  together: { reasoning: { enabled: false } },
})
/**
 * DeepSeek has one switch for all its models. With reasoning on and tools in the request, it wants
 * the `reasoning_content` of every earlier turn back, and the stored history is plain text (HTTP 400).
 */
const DEEPSEEK_BODY: Readonly<Record<string, unknown>> = deepFreeze({ thinking: { type: 'disabled' } })

/** Extra request fields a preset needs for `model` (other models may reject them). */
export function presetExtraBody(name: PresetName, model: string): Readonly<Record<string, unknown>> | undefined {
  if (name === 'deepseek') return DEEPSEEK_BODY
  return model === PRESETS[name].model ? DEFAULT_MODEL_BODY[name] : undefined
}

export function isPreset(name: string): name is PresetName {
  return Object.hasOwn(PRESETS, name)
}
