# eslint-plugin-botmesh

## 1.0.0-beta.1

### Patch Changes

- 7905edc: docs: the docs site moved to https://botmesh.afaya.com.co/ (Mintlify). Each package `homepage` and the README links to the guides point there, Spanish links use the new mirrored paths (`/es/guide/getting-started`) and anchors use the new slugs; the `eslint-plugin-botmesh` rules link `meta.docs.url` to the same section of the new site. The old GitHub Pages URLs redirect to the matching page.
- d551bed: The minimum Node.js version is 22.19. The channels and every package that uses `@botmesh/http` already failed to import before 22.15, and `undici` requires 22.19.

## 1.0.0-beta.0

### Major Changes

- 7e9c369: First public release of `eslint-plugin-botmesh` (ESLint 9+ flat config): six rules for botmesh bots and the `recommended` / `strict` presets.
  
  - **API freeze (main entry: 14 names before, 8 after).** The entry exports the plugin (default), `rules`, `configs`, `PLUGIN_NAMESPACE` and the `BotMeshPlugin` / `BotMeshConfigs` types (`BotWaPlugin` / `BotWaConfigs` stay as deprecated aliases). The rule modules are no longer named exports (`noV1Api`, `noAwaitRuntimeEnter`, …): reach them through `rules['no-v1-api']`.
  - `meta.version` is read from `package.json` instead of a hard-coded `0.1.0`.
  - Every rule links to its section of the guide (`meta.docs.url`), so editors show a "rule documentation" link.

### Patch Changes

- 23d8509: Align the rules with the real @botmesh API. `require-timeout-on-ask` accepts a flow `.choose(prompt, options, key, { timeout })`, checks `c.waitAny()` for `{ timeoutMs }` (and reports the ignored `{ timeout }`), adds `waitLocation` and flow `.form()` to `methods` and to the `strict` preset, and reports a zero timeout, which never expires. `no-empty-trigger` allows `flow([])`, the trigger-less sub-flow idiom. `no-await-runtime-enter` catches `await runtime?.enter(...)` and a returned `runtime.enter(...).catch(...)`, and explains an invalid `receiverPattern`. `prefer-ctx-user-over-global-state` also sees `ctx?.from` and `seen.add(ctx.from)`, and no longer reports read-only lookups such as `ADMINS.has(ctx.from)` on a constant allow/deny list: a keyed read is reported only when the same binding is written or reassigned inside a function.
