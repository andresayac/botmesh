# WhatsApp Cloud API

The official API. Webhook-based: GET handshake with `verifyChallenge()`,
POST events with `ingest()` (see the server example
in the [channels overview](/guide/channels#socket-polling-or-webhook)).

## Install

```bash
pnpm add @botmesh/core @botmesh/meta
```

## Usage

Setup in Meta: create an app with the **WhatsApp** product on
developers.facebook.com, generate a permanent **system-user token** with
`whatsapp_business_messaging`, copy the sender's **phone number id**, then set
the webhook URL and a verify token of your choice under WhatsApp →
Configuration and subscribe it to the **`messages`** field (it carries both
messages and delivery statuses).

```ts
import { CloudAPIProvider } from '@botmesh/meta'

const provider = new CloudAPIProvider({
  accessToken: process.env.META_TOKEN!,        // system-user token
  phoneNumberId: process.env.META_PHONE_ID!,
  verifyToken: process.env.META_VERIFY_TOKEN!, // the one you set in Meta
  appSecret: process.env.META_APP_SECRET!,     // verifies X-Hub-Signature-256
})
```

- Native reply buttons (max 3: more rejects with `UnsupportedContentError`,
  send a list instead), lists, templates and WhatsApp Flows forms. A button
  with `url` goes out as a `cta_url` link button (one per message: several
  links, or a link mixed with reply buttons, reject). A `card` keeps its
  image (as the media or the interactive header) and its buttons. Graph's
  limits are checked before sending: no buttons, repeated button ids or
  titles (compared after the 20-character cut), a list with no rows, more
  than 10 rows in total or repeated row ids reject with
  `UnsupportedContentError`. Labels are cut on grapheme boundaries, so an
  emoji is kept whole or dropped, never split.
- A missing `accessToken`, `phoneNumberId` or `verifyToken` fails at
  construction with an error naming the field (`phoneNumberId` may also be
  a safe integer). Every Graph request has a timeout (`requestTimeoutMs`,
  60 s by default); media uploads have their own (`uploadTimeoutMs`, 5 min
  by default).
- An interactive reply that is not a button or list press (for example
  `call_permission_reply`) arrives as an `unknown` message with the raw
  payload in `ctx.ref.native`.
- **Graph API version:** `apiVersion` defaults to `DEFAULT_GRAPH_API_VERSION`
  from `@botmesh/graph-core` (`v26.0`, released 2026-07-29; Messenger and
  Instagram use the same default). Meta retires each version about two years
  after its release, so the default follows the current one and moves in a
  minor release, after the payloads are checked against Meta's changelog. Pin
  `apiVersion` (for example `'v24.0'`) to stay on a version until you
  migrate. A `played` status (a voice note was listened to) is reported as
  `read` with `platformData.played: true`.
- Users with a WhatsApp username may arrive with a BSUID instead of a phone
  number; the provider keeps one stable id per person (`identityMap`).
- Outside the 24 h window free-form sends reject with
  `OutsideSessionWindowError`. The optional `sessionWindow` manager reopens
  the chat with a template and retries: see
  [24-hour window and pricing](/guide/session-window).
- The API has no polls and cannot delete a message for everyone. It does have a typing
  indicator and groups (for Official Business Accounts), but this provider does not
  support them yet: `ctx.typing()` and `ctx.delete()` do nothing, and a group message is
  handled as a private chat with its author, so keep the number out of groups.
- Text over 4096 characters is split into several messages by the core.
- While the bot is stopped, `ingest()` answers `503`, so Meta redelivers the
  webhook after the restart.
- `publishForm()` bakes the default submit label of a form into the Flow in
  the provider's `lang` (default `'en'`; set it to your bot's `BotConfig.lang`),
  or in `publishForm(def, { lang })` for one Flow. A form's own `submitLabel`
  always wins.

## Marketing templates

Meta is moving marketing templates to its
[Marketing Messages API](https://developers.facebook.com/documentation/business-messaging/whatsapp/marketing-messages/overview).
The endpoint used until now (`/messages`) stops accepting them on
**April 13, 2027** for new accounts and on **October 13, 2027** for all.
Utility and authentication templates stay where they are.

```ts
const provider = new CloudAPIProvider({
  /* ... */
  wabaId: process.env.META_WABA_ID!, // WhatsApp Business Account id
  marketingMessages: true,
})
```

You send templates as before. The provider reads the category of each one
from Meta the first time it is sent, and sends marketing templates through
`/marketing_messages` and the rest through `/messages`. Without the option,
every template goes through `/messages`.

Before you turn it on:

1. Accept the Marketing Messages API terms in WhatsApp Manager
   (Overview → Alerts).
2. Check that the token has `whatsapp_business_management`, which reading the
   categories needs. Without it, list your templates in `categories`; you do
   not need `wabaId` then.
3. Subscribe the webhook to `template_category_update`, so the provider
   learns at once that Meta moved a template to another category.

| Option of `marketingMessages` | Default | What it does |
| --- | --- | --- |
| `categories` | — | Category by template name (`{ summer_sale: 'MARKETING' }`), or a function that returns it. Templates it does not cover are looked up when there is a `wabaId`. |
| `cacheMs` | `3600000` (1 h) | How long a category read from Meta is used before asking again. |
| `fallback` | `true` | While your account has not accepted the terms, Meta delivers marketing templates through the Cloud API. `false` makes Meta refuse them (`product_policy: 'STRICT'`). |
| `activitySharing` | your account's setting | Share message activity, such as reads, with Meta to optimize delivery. |

If the category cannot be read, the template goes through `/messages` and the
log says why. If Meta refuses a template because it went through the wrong
endpoint, the provider sends it once through the other one and remembers it.
It never resends after any other error.

::: warning Not tested with a live account yet
This follows Meta's documentation and is tested against the
[sandbox](/guide/sandbox) simulator. Try it with one of your templates before a
large send.
:::

## Next steps

- [Channels](/guide/channels): choosing a channel, the capability matrix and the cross-channel contract.
- [24-hour window and pricing](/guide/session-window): reopen a chat with a template and track usage.
- [Forms](/guide/forms): native WhatsApp Flows.
- [Webhook server](/guide/server): mount the provider with `@botmesh/server`.
- [Package README](https://github.com/andresayac/botmesh/tree/main/packages/meta-provider)
