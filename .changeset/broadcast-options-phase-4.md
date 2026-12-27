---
'@botmesh/core': patch
---

- `bot.broadcast()`: `sendOptions` can be a function that returns the options of each chat, for example its own `idempotencyKey`. It is awaited once per chat, right before its first send.
