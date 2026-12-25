---
'@botmesh/gohighlevel': patch
---

The bundled webhook key is the one HighLevel signs with since 2026-12-21 07:30 UTC; with the old one every webhook was answered `401`. `publicKey` also takes an array (any key may match), so a future rotation can be configured in advance, and the first signature mismatch is logged as an error instead of a warning.
