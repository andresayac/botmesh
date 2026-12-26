---
'@botmesh/baileys': minor
---

Baileys `7.3.1` (it was `7.0.0-rc14`), which closes eleven security advisories. Existing session folders keep working, with no new QR.

- **npm users with `better-sqlite3`:** add `"overrides": { "@whiskeysockets/baileys": { "better-sqlite3": "$better-sqlite3" } }` to your `package.json` (see the README).
- A resend request can only get the bot's own messages. Before, someone in a group could make the bot send their text as its own.
- The phone number a caller declares is no longer trusted: it could give one person another person's `senderId`. `call.from` is the LID when WhatsApp has not confirmed the number.
- Encrypted edits arrive like plain ones, and polls with an end time or hidden voters are read.
- Group statuses no longer arrive as messages of the group, nor pins and encrypted envelopes as `unknown` messages.
- A damaged session file stops the bot with an error that names it; nothing is deleted.
