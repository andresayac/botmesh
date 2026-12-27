---
'@botmesh/dialogflow': patch
'@botmesh/chatwoot': patch
---

- Dialogflow CX: `isFallback` is true only for `NO_MATCH` and `NO_INPUT`. Form filling, playbooks, knowledge connectors and events are answers, and `fulfillment: 'unrouted'` now sends them. `DialogflowResult.matchType` tells them apart.
- Chatwoot: the plugin marks its own messages (`content_attributes.botmesh`) and ignores their webhook. After a failed response, or on another replica, it took them for an agent's reply: the customer got the message twice and the bot went silent.
