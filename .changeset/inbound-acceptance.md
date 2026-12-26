---
'@botmesh/core': minor
'@botmesh/baileys': minor
'@botmesh/meta': minor
'@botmesh/telegram': minor
'@botmesh/messenger': minor
'@botmesh/instagram': minor
'@botmesh/discord': minor
'@botmesh/evolution': minor
'@botmesh/wppconnect': minor
'@botmesh/twilio': minor
'@botmesh/gohighlevel': minor
'@botmesh/gupshup': minor
'@botmesh/email': minor
---

Messages are no longer lost when the bot cannot take them.

- A channel now learns whether the bot accepted a message: recorded in the journal or, without durability, stored and queued. Webhooks answer 503 when it was not (stopped, stopping, or the store or journal is down), Telegram polling keeps its offset and IMAP its cursor, so the message is delivered again.
- **`provider.ingest()` may return a promise:** use `await provider.ingest(...)` in your own webhook routes. `@botmesh/server` needs no change.
- When the store or journal fails, the bot also retries the message after 1, 5 and 15 seconds. With durability, what arrives while the bot stops is journaled and processed on the next start.
- `metrics().dropped` gains `stopped` and `failed`. `InboundFeed`, `ingestStatus` and `InboundNotAcceptedError` in `@botmesh/core/spi` help custom providers.
