---
'@botmesh/server': minor
---

Slow connections can no longer block every webhook. Bodies being received used to count against `maxConcurrent`, so 64 unauthenticated connections sending a byte at a time left all routes answering 503. They now have their own limit, `maxReading` (256): past it the oldest unfinished body is dropped with 408. `maxConcurrent` only counts webhooks being ingested.
