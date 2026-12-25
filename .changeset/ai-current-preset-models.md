---
'@botmesh/ai': patch
---

- Presets move to current models: `deepseek-flash`, `qwen3.7-plus`, `kimi-k3.2-flash`, `openai/gpt-oss-120b` (Groq) and `deepseek-ai/DeepSeek-V4.1-Flash-1017` (Together). The previous defaults were retired or deprecated by their providers.
- The presets turn off or lower the reasoning of those models, and the new `extraBody` option adds or overrides request fields of the OpenAI-compatible providers.
- `reasoning_content` is sent back inside the tool loop, which DeepSeek requires.
