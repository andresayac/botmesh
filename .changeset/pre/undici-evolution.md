---
'@botmesh/http': patch
'@botmesh/evolution': patch
---

- `@botmesh/http` requires `undici` 8.14.1 or later.
- `@botmesh/evolution` is tested against Evolution API 2.3.8. The README covers two problems: an instance that stays `open` but delivers no messages, and `503 LICENSE_REQUIRED` with Evolution 2.4.
