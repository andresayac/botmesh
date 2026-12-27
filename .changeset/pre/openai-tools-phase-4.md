---
'@botmesh/ai': patch
---

- OpenAI tools work again with the models that reason by default (GPT-5.5, GPT-5.6, `gpt-6-luna`): requests with tools send `reasoning_effort: 'none'`, which Chat Completions requires from GPT-5.4 on. `extraBody` overrides it. The GPT-6 Astra, Sol and Terra models still cannot use tools here, because they need the Responses API.
