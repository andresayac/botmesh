import type { AIProvider, AIConfig } from '../types.js'
import { loadModule } from './loadModule.js'
import { AnthropicProvider } from './anthropic.js'
import type { AnthropicLike } from './anthropic.js'
import { OpenAIProvider } from './openai.js'
import type { OpenAILike } from './openai.js'
import { OllamaProvider } from './ollama.js'
import { GeminiProvider, fromGoogleGenAI } from './gemini.js'
import type { GeminiLike, GoogleGenAILike } from './gemini.js'
import { PRESETS, isPreset, presetExtraBody } from './presets.js'

/**
 * Resolve the configured AI backend. Preset names (deepseek, qwen, glm, kimi,
 * groq, openrouter, mistral, grok, together) map to the OpenAI client pointed
 * at that vendor's endpoint — no extra dependency beyond `openai`. API keys
 * fall back to each preset's conventional env var.
 */
/**
 * Token-cap field for `provider: 'openai'`: OpenAI itself and Azure OpenAI want
 * `max_completion_tokens`; any other `baseUrl` is an OpenAI-compatible server, and those
 * nearly all want `max_tokens`. Azure OpenAI is `*.openai.azure.com`,
 * `*.cognitiveservices.azure.com`, or an Azure AI Foundry `*.services.ai.azure.com`
 * endpoint under `/openai` (its `/models` inference API serves non-OpenAI models).
 */
export function openAIMaxTokensField(baseUrl: string | undefined): 'max_tokens' | 'max_completion_tokens' {
  if (!baseUrl) return 'max_completion_tokens'
  let url: URL
  try { url = new URL(baseUrl) } catch { return 'max_tokens' }
  const host = url.hostname.toLowerCase()
  const openaiPath = url.pathname === '/openai' || url.pathname.startsWith('/openai/')
  const openai = host === 'api.openai.com'
    || host.endsWith('.openai.azure.com')
    || host.endsWith('.cognitiveservices.azure.com')
    || (host.endsWith('.services.ai.azure.com') && openaiPath)
  return openai ? 'max_completion_tokens' : 'max_tokens'
}

/**
 * Which API `provider: 'openai'` calls: the configured one; else the provider's own choice
 * (`undefined`) on OpenAI itself and Azure OpenAI, and Chat Completions on any other `baseUrl`,
 * whose servers may not have the Responses API.
 */
export function openAIApi(baseUrl: string | undefined, api?: AIConfig['api']): AIConfig['api'] {
  return api ?? (openAIMaxTokensField(baseUrl) === 'max_completion_tokens' ? undefined : 'chat')
}

/**
 * From GPT-5.4 on, OpenAI's Chat Completions only runs function tools with reasoning off,
 * and newer models reason by default. GPT-6 and later normally use the Responses API for
 * tools; with `api: 'chat'` only GPT-6 Luna and Sol run them this way. The rest (GPT-6 Astra,
 * 6.1, 6.2, 6.3) never do on Chat Completions: left alone, so OpenAI's own error shows.
 */
export function openAIToolsBody(baseUrl: string | undefined, model: string): Record<string, unknown> | undefined {
  if (openAIMaxTokensField(baseUrl) !== 'max_completion_tokens') return undefined
  const noReasoning = /^gpt-5\.([4-9]|\d{2,})(?!\d)/.test(model) || /^gpt-6-(luna|sol)(?![\w.])/.test(model)
  return noReasoning && !/-(pro|codex)\b/.test(model) ? { reasoning_effort: 'none' } : undefined
}

export async function resolveProvider(cfg: AIConfig): Promise<AIProvider> {
  const name = cfg.provider ?? 'anthropic'

  if (isPreset(name)) {
    const preset = PRESETS[name]
    const mod = await loadModule<{ default: new (o: { apiKey?: string; baseURL?: string }) => OpenAILike }>(
      'openai',
      'pnpm add openai',
    )
    const apiKey = cfg.apiKey ?? process.env[preset.env]
    const baseURL = cfg.baseUrl ?? preset.baseUrl
    const client = new mod.default({ apiKey, baseURL })
    // Default the model to the preset's unless the caller overrode it.
    const presetCfg: AIConfig = cfg.model ? cfg : { ...cfg, model: preset.model }
    return new OpenAIProvider(client, presetCfg, {
      name,
      maxTokensField: cfg.maxTokensField ?? preset.maxTokensField,
      api: cfg.api ?? 'chat',
      extraBody: (model) => presetExtraBody(name, model),
    })
  }

  switch (name) {
    case 'anthropic': {
      const mod = await loadModule<{ default: new (o: { apiKey?: string; baseURL?: string }) => AnthropicLike }>(
        '@anthropic-ai/sdk',
        'pnpm add @anthropic-ai/sdk',
      )
      // `baseUrl` (a gateway / proxy) only when set: otherwise the SDK keeps ANTHROPIC_BASE_URL or its default.
      return new AnthropicProvider(new mod.default({ apiKey: cfg.apiKey, ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}) }), cfg)
    }
    case 'openai': {
      const mod = await loadModule<{ default: new (o: { apiKey?: string; baseURL?: string }) => OpenAILike }>(
        'openai',
        'pnpm add openai',
      )
      return new OpenAIProvider(new mod.default({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl }), cfg, {
        maxTokensField: cfg.maxTokensField ?? openAIMaxTokensField(cfg.baseUrl),
        api: openAIApi(cfg.baseUrl, cfg.api),
        toolsBody: (model) => openAIToolsBody(cfg.baseUrl, model),
      })
    }
    case 'ollama':
      return new OllamaProvider(cfg)
    case 'gemini':
      return new GeminiProvider(await resolveGeminiClient(cfg), cfg)
    default:
      throw new Error(`Unknown AI provider "${String(name)}". Use one of: ${['anthropic', 'openai', 'ollama', 'gemini', ...Object.keys(PRESETS)].join(', ')}`)
  }
}

/** Loads an optional peer SDK by name (`loadModule` in production, a stub in tests). */
type ModuleLoader = (name: string, installHint: string) => Promise<unknown>

/** `loadModule`'s "not installed" error (any other load failure is rethrown as is). */
const isNotInstalled = (err: unknown): boolean => err instanceof Error && /which is not installed/.test(err.message)

let warnedLegacyGemini = false

/**
 * The Gemini client: `@google/genai` when installed (with `baseUrl` as its
 * `httpOptions.baseUrl`), else the deprecated `@google/generative-ai` with a one-time
 * DeprecationWarning. The key falls back to GEMINI_API_KEY, then GOOGLE_API_KEY.
 */
export async function resolveGeminiClient(cfg: AIConfig, load: ModuleLoader = loadModule): Promise<GeminiLike> {
  const apiKey = cfg.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY
  let genai: { GoogleGenAI: new (o: { apiKey?: string; httpOptions?: { baseUrl: string } }) => GoogleGenAILike }
  try {
    genai = (await load('@google/genai', 'pnpm add @google/genai')) as typeof genai
  } catch (err) {
    if (!isNotInstalled(err)) throw err
    let legacy: { GoogleGenerativeAI: new (apiKey?: string) => GeminiLike }
    try {
      legacy = (await load('@google/generative-ai', 'pnpm add @google/genai')) as typeof legacy
    } catch (legacyErr) {
      if (isNotInstalled(legacyErr)) throw err
      throw legacyErr
    }
    if (!warnedLegacyGemini) {
      warnedLegacyGemini = true
      process.emitWarning('@google/generative-ai is deprecated upstream: install @google/genai (pnpm add @google/genai) and @botmesh/ai uses it instead.', { type: 'DeprecationWarning', code: 'BOTMESH_AI_GEMINI_LEGACY_SDK' })
    }
    return new legacy.GoogleGenerativeAI(apiKey)
  }
  return fromGoogleGenAI(new genai.GoogleGenAI({ apiKey, ...(cfg.baseUrl ? { httpOptions: { baseUrl: cfg.baseUrl } } : {}) }))
}
