---
'@botmesh/voice': minor
---

Speech-to-text with OpenAI uses `gpt-transcribe` by default, the replacement for the models OpenAI shuts down on 2027-02-26. It takes the language hint, reports the detected language and adds a `keywords` option. With another `baseUrl` (Groq, LocalAI…) the default is still `whisper-1`. Set `model: 'whisper-1'` to keep the old model until that date.
