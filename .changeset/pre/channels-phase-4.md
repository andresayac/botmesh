---
'@botmesh/messenger': patch
'@botmesh/instagram': patch
'@botmesh/meta': patch
---

- Messenger and Instagram: the notices Meta sends the business when its Business Agent hands a chat over (`admin_text`, `handoff_reason`) are dropped, and so is any message without text, attachments or payload. The bot used to answer them to the customer, or take them as the customer's reply.
- Cloud API: when Meta delivers to a `wa_id` other than the number used (`+57…`, Mexico, Brazil), the receipts and replies of that person keep the chat id you sent to. They used to open a second chat, so the flow never saw the answer and the queued messages never left.
