---
'@botmesh/baileys': patch
---

A connection closed with code 500 reconnects with backoff and keeps the session folder. Baileys uses that code for TLS failures and stream errors without a code, so valid sessions were deleted and had to scan a new QR. If your lockfile resolves `libsignal` 6.0.0, update it to 6.0.1 or later (`pnpm up -r libsignal --depth Infinity`): 6.0.0 prints session keys to the console, so also purge old logs that contain `Closing session`.
