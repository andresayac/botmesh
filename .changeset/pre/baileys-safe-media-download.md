---
'@botmesh/baileys': minor
---

Inbound media is downloaded only from WhatsApp's servers, with a size and time limit and an integrity check. The address came from the sender, so anyone could make the bot request an internal URL or fill its memory. New option `inboundMedia: { maxBytes, timeoutMs }` (100 MiB and 2 minutes by default); larger files reject with `MediaTooLargeError`. `MediaRef.size` now carries the declared size.
