---
'@botmesh/meta': minor
---

New `marketingMessages` option: marketing templates go through Meta's Marketing Messages API (`/marketing_messages`) and the rest through `/messages`. Meta stops accepting marketing templates on `/messages` on April 13, 2027 for new accounts and on October 13, 2027 for all. `true` reads the category of each template from Meta (it needs `wabaId` and a token with `whatsapp_business_management`); `{ categories }` lets you give it. Off by default, and nothing changes without it. Not tested with a live account yet.

`usage.rates` applies the `marketing` rate to messages that Meta reports as `marketing_lite`, unless you set one for that category.
