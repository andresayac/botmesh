---
'@botmesh/ai': minor
'create-botmesh': patch
---

Usage limits for the AI autoresponder, on by default: 30 messages per person every 10 minutes, 8000 characters per message and 40,000 characters of history. Set `limits.dailyTokens` for a daily token budget, or `limits: false` to remove them. Past a limit the model is not called and the user gets a short notice (`ai.limit.*`). Generated AI projects now answer in groups only when mentioned.
