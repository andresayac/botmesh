---
'@botmesh/ai': minor
'create-botmesh': patch
---

- `@botmesh/ai` accepts `@google/genai` 3, which calls the stable `v1` API instead of `v1beta`, and every `@anthropic-ai/sdk` version from 0.68 to 1.x.
- `create-botmesh` generates Claude bots with `@anthropic-ai/sdk` 1.x.
