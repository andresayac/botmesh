---
'@botmesh/ai': minor
---

- Tools work with every OpenAI GPT-6 model (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`…) and later ones. Those requests now use the Responses API, with `store: false`; everything else stays on Chat Completions. Before, OpenAI refused them, except on `gpt-6-luna` without reasoning.
- New option `api: 'chat' | 'responses'` (`aiPlugin` and `OpenAIProvider`) to choose the API for every request: a proxy in front of OpenAI, or a model that only exists on Responses, such as `gpt-5.5-pro`. `OpenAILike` has an optional `responses.create`; an injected client without it stays on Chat Completions.
- **Behaviour change with GPT-6 and later:** `effort` is now applied, the output cap is 8192 tokens instead of 1024 when you set no `maxTokens` (reasoning counts against it), and `gpt-6-luna` reasons when it has tools. `effort: 'low'` makes it faster and cheaper.
