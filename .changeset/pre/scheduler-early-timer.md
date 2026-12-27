---
'@botmesh/core': patch
---

A durable task could start up to a second late (one `scheduler.tickMs`) when its timer fired a millisecond early. It now starts on time.
