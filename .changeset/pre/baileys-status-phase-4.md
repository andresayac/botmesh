---
'@botmesh/baileys': patch
---

- Statuses and broadcast lists are filtered by their own chat id, also when WhatsApp names the sender in the same key. They could arrive as messages, and the bot would answer them.
