---
'@botmesh/core': patch
---

- Durable tasks: `bot.stop()` waits up to 5 seconds for the running handlers, and an occurrence it cuts short runs again after the restart. It used to be marked as done, so a one-shot reminder was lost.
- `bot.forgetTask()` or `cancel()` on one replica ends a one-shot task on all of them. The other replicas registered it again and repeated it.
- Cron tasks without `timeZone` no longer run in a loop during the repeated hour of the autumn time change. They now follow the same daylight-saving rules as tasks with a zone.
