---
'@botmesh/core': minor
'@botmesh/ai': minor
'create-botmesh': minor
---

Orderly stop.

- `bot.stop({ drain: true })` finishes the messages already accepted: handlers, queued messages, conversation steps and AI answers. Before, it only waited for sends in flight and the AI aborted its answers at once.
- New `stopOnSignals(bot, { timeout, cleanup })`: stops in order on SIGINT and SIGTERM, then exits. Generated projects call it.
- The `'stopping'` event carries `{ drain, signal }`.
- With durability, an AI answer cut short by the stop is given on the next start.
