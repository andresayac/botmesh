# @botmesh/rag

## 1.0.0-beta.2

### Minor Changes

- 3d47c4a: - **Breaking, `@botmesh/email`:** `nodemailer` must be 10.6.11 or later, or 11.2 or later, and `imapflow` 2.15.2 or later. Older versions have known security problems. `nodemailer` 11 is now supported.
  - **Breaking, `@botmesh/rag`:** `pdf-parse` must be 1.1.2 or later, or 2.

### Patch Changes

- Updated dependencies [3d47c4a]
  - @botmesh/http@1.0.0-beta.3

## 1.0.0-beta.1

### Patch Changes

- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.
- Updated dependencies [7905edc]
- Updated dependencies [d551bed]
  - @botmesh/http@1.0.0-beta.2

## 1.0.0-beta.0

### Major Changes

- dfcdd06: First public release. These plugins were private workspace packages; they now ship to npm with the beta and their API is frozen and covered by semver from 1.0.0. Each package keeps on its main entry what an application needs and moves its building blocks to a new `/internal` entry, without a semver guarantee (`@botmesh/nlu` has no internal entry):
  
  - `@botmesh/rag/internal`: `splitMarkdownSections`, `MarkdownSection`, `resolveChunkOptions`, `cosine`, `hashText`, `tokenize`, `resolveEmbedder`, `createPdfParser`. `SUPPORTED_EXTENSIONS` is frozen.
  - `@botmesh/voice/internal`: `trimPunctuation`, `resolveStt`, `resolveTts`, `OPENAI_TTS_MIMETYPES`, `elevenLabsMimetype`, `estimateOggDurationSec`, `estimateDurationSec`, `sniffMimetype`. `DEFAULT_VOICE_LIMITS` and `OPENAI_TTS_MIMETYPES` are frozen.
  - `@botmesh/dialogflow/internal`: `normalizeEsResult`, `normalizeCxResult`, `toSessionId`, `parseCredentials`, `createServiceAccountJwt`, `DIALOGFLOW_SCOPE`, `DEFAULT_TOKEN_URI`. `dialogflowPlugin` is the canonical name; `dialogflowContext` stays as a `@deprecated` alias of the same function.
  - `@botmesh/chatwoot/internal`: `ChatwootMapping`, `verifyWebhook`, `WebhookAuthConfig`, `inboundText`, `outboundText` (`chatwootPlugin().handleWebhook` and `webhookHandler` keep verifying every delivery). `handleWebhook({ query })` accepts `URLSearchParams` or any parsed query object such as Express `req.query`; only a string `token` is read.
  - `@botmesh/tickets/internal`: `renderTemplate`, `localClock`. `TICKET_PRIORITIES` and `TICKET_STATUSES` are frozen.
  - `@botmesh/moderation/internal`: `findLinks`, `findInviteLinks`, `InviteLink`, `compileTerms`, `foldText`, `CompiledTerm`. `GroupAdminApi` and `ModerationProvider.groups` stay on the main entry but are `@experimental` (outside semver) until `@botmesh/core` defines a groups capability for providers.

### Patch Changes

- 6b06f77: Hardening before 1.0:
  
  - A Markdown heading padded with thousands of spaces no longer freezes the process (the heading regex backtracked cubically; a 8 000-space line took minutes). Headings are parsed in linear time, and a trailing `#` that belongs to the title is kept (`## C#` stays `C#`; only a closing sequence after a space is stripped).
  - Changing the embedder no longer loses data: documents added at runtime and, without `documents`, a prebuilt index are embedded again with the new embedder instead of being dropped (the prebuilt index used to be served empty). The switch is reported to `onError` as `RagError('EMBEDDER_CHANGED')` and the old file is kept as `<persistPath>.previous` before it is overwritten.
  - Save failures are typed: an index that cannot be saved while it loads (read-only file or directory) is reported to `onError` as `RagError('PERSIST_FAILED')` and served from memory, instead of `ready()`/`retrieve()` rejecting with a raw `EPERM`; an explicit change (`addText`, `addDocuments`, `removeDocument`, `save()`) that cannot be saved rejects with `PERSIST_FAILED` (the file system error is its `cause`). New `RagErrorCode`s `PERSIST_FAILED` and `EMBEDDER_CHANGED`.
  - JSON nested deeper than 64 levels fails with `RagError('LOAD_FAILED')` instead of a raw stack overflow, and a long word cut by the chunker never splits an emoji or other surrogate pair.
  - Clearer errors: `documents` that is not an array, a non-finite `minScore`, an invalid `maxFileBytes`, a per-call `topK`/`minScore` that is not valid, `addText()` without `text` or `source`, a custom `Embedder` without an `id` and an unknown embeddings provider all fail with `INVALID_OPTIONS` and say what to pass. A failed embedding request names the endpoint origin (never its path or query) and the network error code (`ECONNREFUSED`, `TIMEOUT`...).
  - `retrieve()` returns copies of the chunk metadata, so mutating a hit no longer changes the index, and an index file without `hash` fields is repaired on load.
