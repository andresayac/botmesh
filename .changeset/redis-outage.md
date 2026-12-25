---
'@botmesh/redis-store': patch
---

- After a Redis outage longer than the lease, turns and leaderships granted since are no longer rejected as expired.
- `RedisCoordinator` and `RedisDurability` no longer hang on `stop()` when Redis does not answer, and with their own client `start()` fails at once if it cannot connect.
