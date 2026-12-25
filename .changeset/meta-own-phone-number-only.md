---
'@botmesh/meta': patch
---

The provider ignores messages and statuses addressed to another `phone_number_id` (still answering `200`, with one warning per number). Meta sends the webhooks of every number of an app to one URL, so a bot could answer the conversations of another number. With several numbers, pass each webhook to all the providers.
