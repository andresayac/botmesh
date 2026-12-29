# @botmesh/ai

## 1.0.0-beta.5

### Minor Changes

- 3d47c4a: - `@botmesh/ai` accepts `@google/genai` 3, which calls the stable `v1` API instead of `v1beta`, and every `@anthropic-ai/sdk` version from 0.68 to 1.x.
  - `create-botmesh` generates Claude bots with `@anthropic-ai/sdk` 1.x.

## 1.0.0-beta.4

### Minor Changes

- 97bc52d: - Tools work with every OpenAI GPT-6 model (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`…) and later ones. Those requests now use the Responses API, with `store: false`; everything else stays on Chat Completions. Before, OpenAI refused them, except on `gpt-6-luna` without reasoning.
  - New option `api: 'chat' | 'responses'` (`aiPlugin` and `OpenAIProvider`) to choose the API for every request: a proxy in front of OpenAI, or a model that only exists on Responses, such as `gpt-5.5-pro`. `OpenAILike` has an optional `responses.create`; an injected client without it stays on Chat Completions.
  - **Behaviour change with GPT-6 and later:** `effort` is now applied, the output cap is 8192 tokens instead of 1024 when you set no `maxTokens` (reasoning counts against it), and `gpt-6-luna` reasons when it has tools. `effort: 'low'` makes it faster and cheaper.

## 1.0.0-beta.3

### Patch Changes

- 2f93e8e: - A `confirm` or `dedupe` tool that exceeds its timeout is not started again with the same arguments while it is still running, nor repeated by the model in the same turn. The model is told that the outcome is unknown, and a result that arrives late is remembered as a normal run. Before, a slow payment could be charged twice.
- 37181d4: - OpenAI tools work again with the models that reason by default (GPT-5.5, GPT-5.6, `gpt-6-luna`): requests with tools send `reasoning_effort: 'none'`, which Chat Completions requires from GPT-5.4 on. `extraBody` overrides it. The GPT-6 Astra, Sol and Terra models still cannot use tools here, because they need the Responses API.
- Updated dependencies [dc74996]
- Updated dependencies [a15c932]
- Updated dependencies [c725b42]
- Updated dependencies [cc97123]
  - @botmesh/core@2.0.0-beta.7

## 1.0.0-beta.2

### Minor Changes

- 7574eb4: Usage limits for the AI autoresponder, on by default: 30 messages per person every 10 minutes, 8000 characters per message and 40,000 characters of history. Set `limits.dailyTokens` for a daily token budget, or `limits: false` to remove them. Past a limit the model is not called and the user gets a short notice (`ai.limit.*`). Generated AI projects now answer in groups only when mentioned.
- 72e0671: Orderly stop.
  
  - `bot.stop({ drain: true })` finishes the messages already accepted: handlers, queued messages, conversation steps and AI answers. Before, it only waited for sends in flight and the AI aborted its answers at once.
  - New `stopOnSignals(bot, { timeout, cleanup })`: stops in order on SIGINT and SIGTERM, then exits. Generated projects call it.
  - The `'stopping'` event carries `{ drain, signal }`.
  - With durability, an AI answer cut short by the stop is given on the next start.

### Patch Changes

- 59a4327: - Presets move to current models: `deepseek-flash`, `qwen3.7-plus`, `kimi-k3.2-flash`, `openai/gpt-oss-120b` (Groq) and `deepseek-ai/DeepSeek-V4.1-Flash-1017` (Together). The previous defaults were retired or deprecated by their providers.
  - The presets turn off or lower the reasoning of those models, and the new `extraBody` option adds or overrides request fields of the OpenAI-compatible providers.
  - `reasoning_content` is sent back inside the tool loop, which DeepSeek requires.
- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
- 837f937: Work started in the background (socket close, sweeps, timers, queued sends) can no longer end the process with an unhandled rejection: every such promise now has an error handler.
- Updated dependencies [8828664]
- Updated dependencies [4d0f4a3]
- Updated dependencies [7905edc]
- Updated dependencies [cba7d87]
- Updated dependencies [72e0671]
- Updated dependencies [8dadc1c]
- Updated dependencies [d551bed]
- Updated dependencies [72e0671]
- Updated dependencies [121984d]
- Updated dependencies [f843bd9]
- Updated dependencies [837f937]
- Updated dependencies [4342dd5]
  - @botmesh/core@2.0.0-beta.5

## 1.0.0-beta.1

### Major Changes

- 79af076: First stable line: the public API of this package is frozen and covered by semver from 1.0.0 (alongside `@botmesh/core` 2.0.0). The breaking changes made during the alpha are listed in the other notes of this release and in the stable migration guides. `@botmesh/baileys` ships stable on the exact `@whiskeysockets/baileys` `7.0.0-rc14` pin, which is upstream's npm `latest` tag (there is no stable Baileys 7.x); moving to a newer upstream release is a minor or patch of `@botmesh/baileys` unless its public API changes (see the README's upstream upgrade policy).

### Minor Changes

- 5f1a3ca: API freeze of `@botmesh/ai` before stable (main entry: 135 names before, 97 after).
  
  - **New entries.** `@botmesh/ai/testing` (semver) holds `MockAIProvider`, `MockOptions`, `MockTurn`, `validateArgs` and `ArgsValidation`. `@botmesh/ai/internal` (no semver) holds the plugin's helpers and the names of the SDK request/response shapes. `MockAIProvider`, `MockOptions` and `MockTurn` stay on the main entry as `@deprecated` re-exports.
  - **Breaking: helpers moved to `@botmesh/ai/internal`** (no longer on the main entry): `aiText`, `defaultConfirmPrompt`, `DEFAULT_MAX_STEPS`, `DEFAULT_TOOL_TIMEOUT_MS`, `toolDefinitions`, `parametersOf`, `isAffirmative`, `humanizeName`, `toolTitle`, `ToolLedger`, `stableKey`, `DEFAULT_DEDUPE_WINDOW_MS`, `DEFAULT_LEDGER_RETENTION_MS`, `toGeminiSchema`, `DEFAULT_MEMORY_NAMESPACE`, `factsSchema`, `parseFacts`, `DEFAULT_RAG_INSTRUCTIONS`, `ragContextBlock`, `citedChunks`, `citedPassages`, `formatSources`. `validateArgs` and `ArgsValidation` moved to `@botmesh/ai/testing`.
  - **Breaking: wire type names moved to `@botmesh/ai/internal`:** `AnthropicMessage`, `AnthropicContentBlock`, `AnthropicUsage`, `AnthropicStreamEvent`, `AnthropicRequestOptions`, `OpenAIChatCompletion`, `OpenAIChoice`, `OpenAIStreamChunk`, `OpenAIToolCall`, `OpenAIRequestOptions`, `GeminiResponse`, `GeminiUsage`, `GeminiPart`, `GeminiFunctionCall`, `GeminiRequestOptions`, `GoogleGenAIResponse`. The client contracts (`AnthropicLike`, `OpenAILike`, `GeminiLike`, `GeminiModelLike`, `GoogleGenAILike`) stay on the main entry with the same shape, now written inline, so fake clients compile unchanged.
  - **Breaking: exported data is deep-frozen** and typed `readonly`: `PRESETS`, `DEFAULT_YES`, `DEFAULT_NO`, `AI_MESSAGES`, `AI_LOCALES`. Mutating them used to change the defaults of every bot in the process; extend a copy instead (`[...DEFAULT_YES, 'arre']`). `PresetName` is now an explicit union; `isPreset()` only accepts own keys.
  - **`onStreamEnd` settled:** `GenerateInput.onStreamEnd` receives the new named type `AIStreamEndInfo` and has a documented, tested contract for every built-in provider and `MockAIProvider`: called exactly once per `stream()`, after the last chunk and before the iteration completes, only when the stream ends normally (never on an error, an abort or an early `break`); an exception thrown by the callback fails the consumer's iteration. The abort rule holds even with a client that ignores `signal`: an aborted stream skips the callback and rejects with the abort reason.
  - Provider constructors take the new `AIProviderConfig` (`model`, `maxTokens`, `effort`, `thinking`, `baseUrl`) instead of the whole `AIConfig`; an `AIConfig` held in a variable is still accepted, but an object literal with plugin fields (`{ model, persona }`) now fails with TS2353. `toolConfirm.yes`/`.no` accept `readonly string[]`, so `DEFAULT_YES`/`DEFAULT_NO` can be passed unchanged.
  - `provider: 'openai'` also sends `max_completion_tokens` to Azure OpenAI on `*.cognitiveservices.azure.com` and to Azure AI Foundry `*.services.ai.azure.com` endpoints under `/openai` (before, only `*.openai.azure.com`); the Foundry `/models` inference API keeps `max_tokens`.
- 0c0d203: **Breaking:** the built-in texts (confirmation prompt, Yes/No buttons, fallback replies, sources line, notes) are English when no language is known, matching the core's new default locale (`'en'`). They used to be Spanish without a context. Inside a bot nothing changes beyond the core default: set `lang: 'es'` (or `i18n: { defaultLocale: 'es' }`) on the `Bot` to keep the Spanish texts, or pass a context with `lang: 'es'` to `aiText()` / `defaultConfirmPrompt()`.
- 473728a: The `ollama` provider sends `aiPlugin({ apiKey })` as `Authorization: Bearer <key>` (Ollama Cloud at `https://ollama.com`, or an Ollama behind an authenticated proxy). Without `apiKey` no header is sent, as before. The key is never logged nor included in error messages. New exported type `OllamaProviderConfig` (`AIProviderConfig` plus `apiKey`) for `new OllamaProvider(config, fetch?)`.
- fb81c5d: Fixes for the low-severity defects left open by the alpha exit review:
  
  - `toGeminiSchema` now walks `anyOf`/`oneOf`/`allOf`: `oneOf` becomes `anyOf`, a one-element `allOf` is merged, unsupported keywords are dropped at every level, and a `null` alternative (zod `.nullable()`, or `type: [T, 'null']`) becomes `nullable: true`. Tool schemas with nullable fields no longer get rejected by Gemini.
  - **Behaviour change:** `provider: 'openai'` with a `baseUrl` that is not OpenAI (`api.openai.com`) or Azure OpenAI (`*.openai.azure.com`) now sends the output-token cap as `max_tokens`, which OpenAI-compatible servers (vLLM, LM Studio, gateways) expect, instead of `max_completion_tokens`. The new `maxTokensField` option overrides the guess, for `'openai'` and for the presets. If you point `baseUrl` at a proxy in front of OpenAI with an o-series or gpt-5 model, set `maxTokensField: 'max_completion_tokens'`.
  - `aiPlugin()` validates `memory.maxFactLength`, `memory.maxFacts` and `memory.ttl` and throws a `RangeError` naming the option (before, a bad `maxFactLength` silently dropped every fact, and a bad `ttl` only failed at `plug()`), and rejects an unknown `maxTokensField`.
  - Confirmation prompts show argument names and values on one line also when they contain NEL (U+0085) or the line/paragraph separators, and drop bidi control characters.
  - Aborting a call with your own signal (`/reset` of an autoreply turn, or `signal` passed to `ctx.tools.ai` methods) now releases the caller with an `AbortError` even when the provider ignores the signal, instead of waiting for `timeoutMs` (or forever with `0`).
  - `timeoutMs` is documented as a total deadline for non-streaming calls and an idle timeout between chunks when streaming.
  
  What to change when upgrading: "Upgrade notes: channels and plugins" in the guide (`docs/guide/upgrade-channels-plugins.md`).
- 50fb2b6: New `'stopping'` bot event: `bot.stop()` on a running bot emits it right after inbound is closed, before the drain and the transport stop (`'stopped'` still comes last; a throwing listener goes to `'error'`). `@botmesh/ai` now aborts its in-flight model calls on `'stopping'` instead of `'stopped'`, so nothing waits on the model while the transport is stopping.
- 76782b5: **Breaking (defaults): current SDKs and models.**
  
  - Gemini now uses `@google/genai` (`^2.0.0`, a new optional peer dependency), the SDK Google maintains. When it is not installed, the deprecated `@google/generative-ai` is still used, with a one-time `DeprecationWarning`. `baseUrl` becomes the SDK's `httpOptions.baseUrl`. New export `fromGoogleGenAI(client)` adapts a `GoogleGenAI` client (Gemini API or Vertex AI) for `new GeminiProvider()`. A blocked Gemini answer is reported as a refusal with both SDKs.
  - Default models: `claude-opus-5-5` (was `claude-opus-4-8`), `gemini-3.8-flash` (was `gemini-2.0-flash`, shut down by Google), preset `grok` → `grok-4.7` (was `grok-2-latest`), preset `glm` → `glm-5.3` (was `glm-4-plus`). Default models are documented as outside semver; set `model` to pin one.
  - The SDK peer ranges are verified at both ends: `@anthropic-ai/sdk` 0.68.0 and 1.x, `openai` 6.48.0 and 7.x, `@google/genai` 2.0.0 and 2.x (plain replies, tool calls and streaming against local fakes of each API).
  - The package description now lists Gemini and the OpenAI-compatible presets.

### Patch Changes

- b9fcc87: `fromGoogleGenAI(new GoogleGenAI(...))` compiles without a cast. `GoogleGenAILike` did not accept a real `@google/genai` client: its `config` parameter was a `Record` (the SDK's `GenerateContentConfig` is an interface) and its responses required `functionCall.name` / `functionResponse.name` (the SDK marks every field optional). The contract now takes `config?: object` and optional names; a function call without a name is dropped, since it cannot be run.
- 57ab9ea: Hardening found by an end-to-end review of `@botmesh/ai`:
  
  - `bot.stop()` now aborts every model call still in flight: the autoreply turns (one-shot and streamed), the background memory extraction and the calls user handlers make through `ctx.tools.ai` (`ask`, `generate`, `stream`, `replyInChat`, `streamReplyInChat`, `runTools`). Those calls reject with an `AbortError`, even when the provider ignores its abort signal, so a slow or hung provider no longer answers into a stopped bot nor keeps the process alive for up to `timeoutMs` (forever with `0`). Calls made after a restart work as usual.
  - Whitespace-only text messages are no longer sent to the model.
  - `aiPlugin()` validates its numeric options when the config is built and throws a `RangeError`/`TypeError` naming the option: `timeoutMs`, `toolTimeoutMs`, `rag.timeoutMs` and each tool's `timeoutMs` must be finite and at most 2^31-1 ms (a `NaN` or larger value used to fire after 1 ms), `maxTokens` a positive integer, `context.maxMessages` a non-negative integer (`NaN` never trimmed the history), `maxSteps` a finite number, `dedupe.windowMs` finite, `toolConfirm.timeout` a valid duration (a typo used to cancel every confirmation silently), and every tool needs a `handler`. Values that worked before keep working (`0` or a negative timeout disables it, `maxSteps` below 1 means 1).
  - With `provider: 'openai'` or `'ollama'` and no `model`, the plugin logs a warning at install instead of failing silently on the first message. Provider error messages are now in English and say how to fix the problem (unknown provider, missing SDK, missing model, Ollama HTTP errors).
  - Confirmation prompts: argument names coming from the model are shown on one line and clipped, so a crafted key can no longer add lines (for example a fake "Do you confirm?") to the prompt.
  - Tool arguments are always validated as an object, also when a JSON Schema omits the top-level `type`.
  - OpenAI-compatible tool calls without an `id` get a synthesized one, so their results still match.
  - `formatMarkdown`: a bare URL right before a Markdown link no longer leaks an internal placeholder character into the message, and the `'html'` format only turns `http(s)`, `mailto:` and `tel:` URLs into links (a `javascript:` or `data:` link is kept as text).
- 57ab9ea: The autoreply's fallback replies follow the chat language like the other built-in texts: when `errorMessage` / `refusalMessage` are not set, the plugin answers the new `ai.error` / `ai.refusal` messages (`AI_MESSAGES.error` / `AI_MESSAGES.refusal`), translatable with `bot.locale()`. The Spanish defaults are unchanged (`'⚠️ Ahora no puedo responder, intenta luego.'` / `'No puedo ayudar con eso.'`), so a bot without i18n behaves as before; an English chat now gets `"⚠️ I can't answer right now, please try again later."` / `"I can't help with that."`.
- e928b87: The optional SDK peers accept the current majors: `@anthropic-ai/sdk` `^0.68.0 || ^1.0.0`, `openai` `^6.48.0 || ^7.0.0` and `@google/generative-ai` up to `0.24.x`. Before, `pnpm add @botmesh/ai@alpha @anthropic-ai/sdk` (or `openai`) installed a version outside the declared range, which pnpm reports as an unmet peer and npm can refuse with `ERESOLVE`. Both the oldest and the newest SDK of each range were checked against local fakes of the three HTTP APIs (text, tool calls with their results, streaming and usage).
- 5ad624e: The docs site is now published at https://andresayac.github.io/botmesh/. Each package's `homepage` points to its page there (the site root for `@botmesh/core`), and the README links to the guides open the site instead of the Markdown sources on GitHub (the `@botmesh/ai` README link to the side-effecting tools section also had a stale anchor).
- Updated dependencies [ac11ddf]
- Updated dependencies [ac11ddf]
- Updated dependencies [ac11ddf]
- Updated dependencies [50fb2b6]
- Updated dependencies [473728a]
- Updated dependencies [088c920]
- Updated dependencies [b4c298d]
- Updated dependencies [c03fb3c]
- Updated dependencies [a448242]
- Updated dependencies [a7992c3]
- Updated dependencies [0864a3b]
- Updated dependencies [a998e70]
- Updated dependencies [50fb2b6]
- Updated dependencies [50fb2b6]
- Updated dependencies [473728a]
- Updated dependencies [511589e]
- Updated dependencies [9bb285a]
- Updated dependencies [88c0fef]
- Updated dependencies [59a09d1]
- Updated dependencies [473728a]
- Updated dependencies [0c0d203]
- Updated dependencies [50fb2b6]
- Updated dependencies [ee49c56]
- Updated dependencies [2ff24f5]
- Updated dependencies [50fb2b6]
- Updated dependencies [b9a9d6a]
- Updated dependencies [a2c946a]
- Updated dependencies [5ad624e]
  - @botmesh/core@2.0.0-beta.3

## 0.2.0-alpha.0

### Minor Changes

- a398e1f: Tool confirmations use native Yes/No buttons on channels that render them (`capabilities.buttons`: Telegram inline keyboards, WhatsApp Cloud API reply buttons, Discord, Messenger, Instagram). The button text is the summary without the "(yes/no)" hint (new `ai.tools.confirmButtons` key; a `bot.locale()` override of `ai.tools.confirm` is reused when it is the only one translated) and the labels are localized (`ai.tools.button.yes` / `ai.tools.button.no`: "Sí"/"No", "Yes"/"No"). A press resolves the confirmation exactly like typing yes/no (typed answers keep working), the interaction is acknowledged, and the buttons are removed by editing the message where the provider can edit. A press on a stale confirmation (answered, superseded, timed out, `/reset`) is acknowledged and ignored. Channels without buttons (Baileys, Twilio, SMS…) keep the typed question. New `toolConfirm.buttons` option (`false` always asks for a typed answer), `ToolConfirmRequest.buttonsPrompt` and an optional `{ buttons }` argument of `defaultConfirmPrompt()`.
- 39a8149: `confirmWith(c)` (confirmations inside your own conversation) asks with the same native Yes/No buttons as the autoreply when the channel renders them: typed answers keep working, the press is acknowledged and the buttons are edited away where the provider edits. It sends them to the chat of the `ctx` given to `replyInChat` (new `ToolConfirmRequest.ctx`) or of its new `ctx` option; `buttons: false` keeps the typed question. A press on a confirmation that is no longer pending is now acknowledged and dropped in a `before(message)` hook (also with `autoReply: false`), so it never answers a later question of a conversation. On channels that cannot edit messages (WhatsApp Cloud API, Messenger, Instagram) such a press gets a short localized reply (`ai.tools.confirmExpired`, on by default, `toolConfirm.expiredNotice: false` turns it off; never in a chat handed off to a human); `toolConfirm.answeredNotice` / `confirmWith({ answeredNotice })` (off by default) also acknowledge the pressed answer there (`ai.tools.confirmAnswered`).
  
  Built-in texts for a language without its own catalog (anything but `es` and `en`) now use the bot default locale (`ctx.defaultLang`) when it is `es` or `en`, else English, instead of always Spanish. Without a context they stay in Spanish.
- 522bcca: Type `ctx.tools.ai` as `AIClient` through the core `DefaultTools` augmentation, so it needs no cast in handlers or `bot.conversation()`.
- 003be68: The built-in user-facing texts are localizable: the `confirm: true` tool prompt, the `maxSteps` reply and the `rag.appendSources: true` line now come from the `ai.*` catalog (`AI_MESSAGES`, `AI_LOCALES` with `es` and `en`) resolved through `ctx.t`, so they follow `ctx.lang` and can be overridden with `bot.locale('en', { ai: { tools: { confirm: '…' } } })`. Without i18n (or without a message context) the Spanish texts are unchanged. `defaultConfirmPrompt()` and `formatSources()` take an optional context, `streamReplyInChat()` accepts `ctx`, and the `toolConfirm.yes` doc now lists the real `DEFAULT_YES` words.
- 5703d57: Long-term per-user memory and RAG hooks. `aiPlugin({ memory })` stores facts about each user in `ctx.user` (namespace `ai.memory`), injects them into the autoreply and, with `autoExtract`, extracts new facts in the background as strict JSON (`{"facts": string[]}`), with `maxFacts` and per-fact `ttl`; `bot.deleteSubject()` erases them. New `ctx.tools.ai.memory(userId)`, `memoryFacts()`, `remember()`, `forget()`, `extractMemory()` and `idle()`. `aiPlugin({ rag })` accepts any `AIRetriever` (such as `createRag()` from `@bot-wa/rag`) and injects the retrieved passages with numbered citations; `appendSources` adds a "Fuentes:" line, and retrieval is bounded by `rag.timeoutMs` (default 10 s). Facts are not injected into group replies unless `memory.injectInGroups` is on, and facts extracted in the background are dropped when the user's data is erased meanwhile. New `replyInChatDetailed()` returns the citations and facts of the turn, and `replyInChat()` accepts `{ userId, isGroup }`.
- 687a8ca: Model-aware Anthropic thinking, safer tool loop, roomier memory extraction and stable source numbers:
  
  - New `thinking` option (`'auto' | 'adaptive' | 'off' | { budgetTokens }`, default `'auto'`). The Anthropic provider used to always send `thinking: { type: 'adaptive' }`, which models before 4.6 (e.g. `claude-haiku-4-5`) reject with a 400. `'auto'` now sends it only to models that support it (Opus/Sonnet 4.6+, Haiku 5+, Fable, Mythos and unknown ids), and `effort` only to models that accept it. `{ budgetTokens }` enables budgeted thinking on older models. A 400 whose message names `thinking`/`effort` is retried once without that parameter, and the model is remembered. New `anthropicModelSupport(model)` helper.
  - The tool loop never runs tool calls cut off by the output-token cap (`stopReason` `max_tokens` / `length` / `MAX_TOKENS`): their arguments may be incomplete. The model gets an error result explaining it, a `tool.truncated` event is emitted, the plugin logs a warning and `ToolLoopResult.truncatedToolCalls` counts them.
  - `memory.autoExtract.maxTokens` defaults to 1024 instead of 300 (still a soft cap that Ollama ignores), so reasoning models no longer spend the whole budget thinking.
  - `rag.appendSources` keeps the original `[n]` of the cited passages (`Fuentes: [2] b.md`); uncited replies still list every source unnumbered. A custom `appendSources` function receives a second `cited` argument (`{ n, chunk }[]`); new `citedPassages()` helper. Visible change: the default sources line now carries the numbers.
- 2e16743: `@bot-wa/ai`: native tool / function calling. `aiPlugin({ tools })` maps each tool (description, JSON Schema or `safeParse` schema, handler, `confirm`) to Anthropic, OpenAI (and OpenAI-compatible presets), Gemini and Ollama, with a multi-step loop (`maxSteps`), per-tool timeouts, errors returned to the model, human confirmation for `confirm: true` tools through the conversation runtime (no FIFO deadlock) and audit events (`onToolEvent`, `bot.on('ai.tool')`). New exports: `defineTool`, `confirmWith`, `runToolLoop`, `AIToolCancelledError` and the tool types; `MockAIProvider` can script tool calls.
  
  `@bot-wa/core`: `bot.enterConversation(nameOrHandler, ctx)` enters a conversation programmatically, fire-and-forget, so a handler can start one and release the chat queue; it returns a promise that settles (never rejects) once the conversation has ended.
- 96d2a8e: Tool confirmations that read like a person wrote them, and fewer duplicated side effects:
  
  - The default confirmation prompt shows the tool `title` (new optional field; default: the humanized name, `crear_pedido` → `Crear pedido`) and the arguments as short lines (`• 5 × torta_chocolate`), never the model-facing description nor raw JSON. The `ai.tools.confirm` default text changes to `Voy a: {tool}{args}\n¿Confirmas? (sí/no)` (en: `About to: {tool}{args}\nDo you confirm? (yes/no)`).
  - An answer that is not a clear yes/no (e.g. "sí pero cambia a 5 unidades") no longer counts as a denial: the tool is not run and the model gets `{ executed: false, reason: 'user_replied', userReply }` so it can re-propose. New `classifyConfirmation()`, `DEFAULT_NO`, `toolConfirm.no`, `ToolConfirmReply`, event `tool.confirm.replied`; `DEFAULT_YES` gains a few words.
  - A localized system prompt note lists the tools the system confirms itself, so the model does not ask before calling them (`toolConfirm.systemNote`, `AIClientOptions.toolNote`).
  - Successful runs of `confirm`/`dedupe` tools are remembered per chat (in memory, cleared by `/reset` / `clearToolHistory()`): a repeated call is flagged in the confirmation prompt (`ai.tools.confirmRepeat`, `ToolConfirmRequest.previous`) and in the system prompt, and the new per-tool `dedupe: 'args' | { windowMs }` blocks an identical re-run (`{ executed: false, reason: 'duplicate', previous }`, event `tool.duplicate`).
  - The JSON Schema validator also checks `minimum`/`maximum`, `minLength`/`maxLength` and `minItems`/`maxItems`; invalid arguments (including `enum` inside `items`) are rejected before any confirmation.
  - The autoreply converts the model's Markdown to the channel's format from `capabilities.textFormat` (WhatsApp `*bold*`, stripped on plain channels), also when streaming. New `format` option and `formatMarkdown()` / `formatMarkdownStream()` exports.
- c5e8fcb: Tools can render their confirmation for humans without a full custom message: `labels` maps argument values to human labels per argument key (`{ producto: { pan_de_bono: 'Pan de bono' } }` → `• 2 × Pan de bono`, also inside list items), and `confirmLines(args)` replaces the argument lines with your own (e.g. prices and a total computed in code) inside the localized `ai.tools.confirm` wrapper. The model and the handler keep the raw values. `argLines()` and `summarizeValue()` accept the labels as an optional extra argument; new exported type `AIToolLabels`. Defaults are unchanged.
- a0707c1: Per-turn tool selection: `replyInChat`/`ask` accept `tools: ['id', …]` to restrict the tool loop to those configured tools (unknown ids reject with a clear error; `[]` runs the turn without tools). Used by the declarative `ai` step of `@bot-wa/flow-schema`.
- 397c2be: Export `AIPluginConfig` and the injectable client shapes (`AnthropicLike`, `OpenAILike`, `GeminiLike` and the request/response types they reference). `AITimeoutError` now extends core's `TimeoutError`.
- 0a2291f: Breaking (alpha): `aiPlugin({ instance })` is the public way to inject a ready-built `AIProvider` (`MockAIProvider` in tests, or your own); it skips the `provider`/`apiKey`/`model` resolution and the lazy SDK load. The test-only `__provider` hook is stripped from the published types (`stripInternal`) but still honoured at runtime; `instance` wins when both are set.
- e4574e6: Tracing hooks, opt-in through `BotConfig.telemetry`. Without the key nothing changes (no span code runs). With a `BotTracer` (OpenTelemetry through the private `@bot-wa/otel`, or your own) the bot emits spans for inbound events, persistence, dispatch (queue wait, routing stage), handlers, conversation turns (one per stretch between waits; flow steps as events), triggers, broadcasts, pacing and sends, with chat/sender/message ids hashed by default (`ids: 'hash' | 'raw' | 'omit'`, `idKey`) and never message bodies, prompts or error messages (unless `errorMessages: true`). A throwing tracer never breaks the bot. New API: `bot.tracing`, the `BotTracer`/`BotTracing`/`BotSpan`/`TelemetryConfig` types, `TRACE_ATTR`, `SPAN_NAMES`, `noopTracer`, `NOOP_TRACING`, `errorTypeOf`, and `createRecordingTracer()` in `@bot-wa/core/testing`. `Dispatcher.conversationMatcher()` takes an optional `{ flow }`.
  
  `@bot-wa/ai`: `AIClientOptions.tracing` (aiPlugin passes `bot.tracing`) and `providerName`. Model calls become `chat {model}` spans with OpenTelemetry GenAI attributes (models, token usage, finish reason, purpose; a timeout is `error.type = timeout`), tool calls `execute_tool {name}` spans with their outcome, and RAG retrieval a `bot.ai.retrieve` span; no prompts, completions, arguments or results are recorded. `GenerateInput.onStreamEnd` also reports `usage` when the provider streams it (Anthropic, Gemini).
- efb1fa6: Native streaming of long/AI replies with `ctx.stream(source, opts)`. The strategy comes from the new `ProviderCapabilities.streaming` field (`'draft' | 'edit' | 'none'`): native drafts (Telegram `sendMessageDraft`, with `can_stop`/`keep_on_stop`), throttled message edits (Discord, Telegram groups) or sentence chunks with typing (WhatsApp). Updates are throttled, cancellation is supported (`signal`, the user's stop button) and no message exceeds `maxTextLength`. New exports: `streamText`, `resolveStreamStrategy`, `splitMessage`, `findSplitPoint` and their types; `IProvider.sendDraft`; `MockProvider({ streaming })`. `@bot-wa/ai` gains `AIClient.streamReplyInChat()` and the `stream` option for the autoresponder. The Telegram long-poll now also asks for `stopped_message_generation` updates. Live edits and drafts run the `before('send')` hooks (payload `stream: 'draft' | 'edit'`) and the message log keeps the final edited text; rate-limited edits back off for `retryAfterMs`; `onCancel: 'discard'` deletes the live message when the transport can. The streamed autoreply honours refusals (`refusalMessage`, not stored), replies `errorMessage` on an empty answer and, with `onCancel: 'discard'`, keeps a cancelled answer out of the context.

### Patch Changes

- ce7790f: Lazy loading of the optional AI SDKs (`@anthropic-ai/sdk`, `openai`, `@google/generative-ai`) only reports "not installed" when the SDK package itself cannot be found, and keeps the original resolution error as `cause`. An SDK that is installed but fails while loading (or misses one of its own dependencies) is no longer misreported as missing: its real error is rethrown.
- 637ea2d: Tool loop, thinking and sources polish:
  
  - `thinking: { budgetTokens }` must be a positive integer: NaN, ±Infinity, fractions, zero, negatives or a non-number throw a `RangeError` from `aiPlugin()` / `new AnthropicProvider()` instead of reaching the API.
  - Tool calls cut off by the output-token cap on the last allowed step are reported as truncated (`tool.truncated` events, `truncatedToolCalls`, `stopReason` `'max_tokens'`) with a clear localized reply (`ai.tools.truncated`) instead of the generic `maxSteps` message.
  - `appendSources`: a cited passage without `citation`/`source` is listed as `[2]` instead of `[2] #2`.
  - The `AIThinking` doc comment now says which models accept, deprecate or reject thinking budgets.
- 403929e: The "already done, confirming will do it again" notice of a tool confirmation (`ai.tools.confirmRepeat`) is only shown when the new call has the same (validated) arguments as a previous successful run in the chat; a call with different arguments (e.g. changing an order from 3 to 2 units) is a new action and gets no notice. `ToolConfirmRequest.previous` follows the same rule. The result summary in that notice (and in `summarizeValue()`) leaves out fields too nested to read instead of rendering them as `…, …`.
- 162cc3d: The AI plugin's `/reset` reply now goes through the i18n catalog (`core.commands.reset`): it still defaults to Spanish and comes out in English when the chat resolves to English.
- 8754bee: Robustness fixes across the AI plugin:
  
  - The chat history handed to the providers always starts with a user turn and has no blank turns: an odd `context.maxMessages` no longer makes Anthropic/Gemini reject every later call, and an empty model answer is no longer stored (it used to poison the chat until `/reset`). The one-shot autoreply answers `errorMessage` (and logs a warning) instead of sending a blank message.
  - Refusals are reported uniformly as `stopReason: 'refusal'` (so `refusalMessage` is used): OpenAI `message.refusal` / streamed refusal deltas, and Gemini safety blocks (finish reason `SAFETY`, `RECITATION`, … or a blocked prompt), which used to throw.
  - Gemini and Ollama streams now call `onStreamEnd` with the stop reason (streamed refusals are detected there too).
  - Ollama: the last NDJSON line of a stream is no longer dropped when it has no trailing newline, an `{"error"}` line rejects, HTTP errors include the server message, and `maxTokens` is sent as `options.num_predict` when set. Memory extraction's 300-token default is now a soft cap (new optional `GenerateInput.defaultMaxTokens`): Anthropic, OpenAI-compatible and Gemini apply it as before, Ollama ignores it, so reasoning models are not cut off unless `memory.autoExtract.maxTokens` is set.
  - OpenAI-compatible gateways that answer HTTP 200 with `{ error }` reject with that message instead of producing an empty reply.
  - `baseUrl` is passed to the Anthropic SDK (gateways / proxies).
  - `LazyProvider` retries a failed provider resolution on the next call instead of caching the failure forever.
  - JSON Schema validation of tool arguments checks own keys only (`required` / `additionalProperties: false` are no longer fooled by `toString`, `constructor`, …).
  - `formatMarkdown(..., 'html')` escapes `"` inside link URLs.
  - A memory extraction cut off by the token cap reports an actionable error (raise `memory.autoExtract.maxTokens`).
  - An unknown `provider` name now lists the valid ones in the error.
- 20f6674: The one-shot autoreply no longer shows the typing indicator twice when `BotConfig.typing` is on: with `humanizeTyping` the indicator is shown while the answer is generated and the reply is sent with `typing: false`.
- 8e61c20: A side-effecting tool (`confirm` / `dedupe`) whose handler returns an object with a non-empty `error` (e.g. `{ error: 'No existe el pedido P-1' }`) is no longer remembered as a done action: it does not trigger the repeat notice, the "actions already done" system note or a `dedupe` block.
- 32a2254: The system note for tools that require confirmation tells the model not to claim actions no tool confirmed, not to mention the confirmation process to the user and not to compute amounts on its own (findings from a live test with WhatsApp + Ollama).
- 1f7e9b1: A failing typing indicator no longer turns the autoreply into `errorMessage`: the `ctx.typing()` shown while the answer is generated is ignored when it fails (one-shot, tool and streamed paths).
- 2bab262: `@bot-wa/core`: new optional `IProvider.textFormatFor(chatId)` for providers that serve several channels with different markup through one instance (e.g. Twilio WhatsApp + SMS). It wins over `capabilities.textFormat` (the fallback when it returns `undefined`) and reaches handlers as `ctx.textFormat`. `MockProvider` accepts `textFormatFor`; `ChaosProvider` forwards it.
  
  `@bot-wa/ai`: the autoreply (one-shot and streamed) formats Markdown with the chat's `ctx.textFormat` instead of the provider-wide `capabilities.textFormat`.
- ce7790f: Packaging: dependencies between `@bot-wa/*` packages are published as caret ranges (`^x.y.z`, from `workspace:^`) instead of exact versions, so npm dedupes a single `@bot-wa/core` instead of installing a second copy when one package lags a patch behind. Published READMEs use absolute GitHub links (relative links broke on npmjs.com), and `@bot-wa/core`/`@bot-wa/http` gain `repository.directory`, `homepage` and `bugs` metadata.
- Updated dependencies [2e16743]
- Updated dependencies [397c2be]
- Updated dependencies [0a2291f]
- Updated dependencies [ddfb1e9]
- Updated dependencies [ee5777c]
- Updated dependencies [522bcca]
- Updated dependencies [588fa34]
- Updated dependencies [a33cb08]
- Updated dependencies [909fa96]
- Updated dependencies [9cb6621]
- Updated dependencies [99251ef]
- Updated dependencies [7cc66b2]
- Updated dependencies [39a8149]
- Updated dependencies [31fcc2e]
- Updated dependencies [40fdab4]
- Updated dependencies [4bbd0ad]
- Updated dependencies [f8c1d4f]
- Updated dependencies [231cbd2]
- Updated dependencies [ca25eb7]
- Updated dependencies [18958c6]
- Updated dependencies [40ec0bd]
- Updated dependencies [fd07c8c]
- Updated dependencies [0149d66]
- Updated dependencies [9c94d93]
- Updated dependencies [08a933f]
- Updated dependencies [1a81406]
- Updated dependencies [64fb59f]
- Updated dependencies [2549ffe]
- Updated dependencies [a4e9429]
- Updated dependencies [310db8d]
- Updated dependencies [2bab262]
- Updated dependencies [6ea4442]
- Updated dependencies [136caa5]
- Updated dependencies [634993f]
- Updated dependencies [b866fbd]
- Updated dependencies [c6a4292]
- Updated dependencies [7b00477]
- Updated dependencies [6504335]
- Updated dependencies [ce42173]
- Updated dependencies [1984f6f]
- Updated dependencies [522bcca]
- Updated dependencies [02a21cc]
- Updated dependencies [23371fb]
- Updated dependencies [9b97391]
- Updated dependencies [f25b2af]
- Updated dependencies [2232f88]
- Updated dependencies [27620ef]
- Updated dependencies [e4574e6]
- Updated dependencies [ce7790f]
- Updated dependencies [b95b523]
- Updated dependencies [5196990]
- Updated dependencies [2c4f9f0]
- Updated dependencies [efb1fa6]
- Updated dependencies [4fc0560]
  - @bot-wa/core@2.0.0-alpha.2
