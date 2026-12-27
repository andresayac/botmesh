---
'@botmesh/core': patch
---

- A `'message'` or `'error'` listener that throws is reported, and the message counts as handled. Before, the error left no trace and, with durability, the handler ran again every second without end.
- Replacing a `.persistent()` flow with another (`bot.trigger(..., { ifActive: 'replace' })`): the new flow keeps its checkpoint and, with coordination, it really starts. It used to die in silence while the old one came back after a restart.
- Replicas with an exclusive transport session and durability: a replica that does not hold the session no longer replays messages (they were marked as answered with nothing sent) nor uses up the retries of queued sends.
- `c.goto()` loops that never wait for the user stop after 100 jumps in a minute, with an error. They could take all the memory of the process or flood the chat.
