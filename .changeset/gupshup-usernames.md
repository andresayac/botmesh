---
'@botmesh/gupshup': minor
---

Users with a WhatsApp username who arrive without a phone are no longer dropped: their business-scoped id is the chat id, and sends to it go through `userId`. The new `identityMap` option keeps the phone as their id across restarts.
