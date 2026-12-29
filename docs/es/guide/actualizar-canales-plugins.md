# Notas de actualización: canales y plugins

Estos son los cambios desde la primera alpha (`@botmesh/core@2.0.0-alpha.2` y el resto en
`0.2.0-alpha.0`) que pueden cambiar cómo se comporta un bot existente, en los paquetes de
canales, stores y plugins. Cada uno dice qué cambió y qué hacer. La mayoría de los bots no
necesitan ningún cambio.

## Todos los canales

Lo que cambió para un bot que corría sobre una de las primeras alphas de 2.0, sea cual sea su canal:

- **`ctx.timestamp` es milisegundos epoch en todas partes.** Baileys, la Cloud API y
  `MockProvider` informaban segundos epoch. Quita cualquier `* 1000`
  (`new Date(ctx.timestamp)` ya es correcto). Lo mismo vale para los timestamps de
  `InboundMessage`, `InboundInteraction` y `DeliveryStatus` en hooks propios. Un provider
  de terceros que aún emite segundos sigue funcionando: el core convierte un valor menor
  que `1e12` para `ctx.timestamp` y el log de mensajes, pero actualízalo para emitir ms
  (`assertInboundContract` lo detecta).
- **Las pulsaciones de botones en Telegram** llevan la hora de recepción, no la fecha del
  mensaje que tiene el teclado.
- **Se quitaron métodos que no hacían nada**: `CloudAPIProvider#typing()` y
  `#deleteMessage()`, `TelegramProvider#markRead()` y `DiscordProvider#markRead()`. Usa
  `ctx.typing()`/`ctx.delete()`/`ctx.markRead()` (que ahí no hacen nada) o
  `provider.typing?.(…)`.
- **El texto largo se divide** en varios mensajes en vez de rechazar con
  `PayloadTooLargeError`. `new Bot({ splitLongText: false })` recupera el comportamiento
  anterior. Los hooks `before('send')` siguen corriendo una vez por mensaje (sobre el texto
  completo, antes de dividirlo); los `after('send')`, una vez por parte.
- **Demasiadas opciones rechazan** en Discord (más de 25 botones u opciones de menú, más
  de 10 respuestas de encuesta), Messenger (más de 3 botones, más de 10 filas de lista) e
  Instagram (más de 13 quick replies) con `UnsupportedContentError`; antes descartaban
  las opciones sobrantes en silencio.
- **Discord difiere las interacciones sin responder** tras 2 s.
  `autoAcknowledgeMs: false` recupera el comportamiento anterior. Un
  `ctx.acknowledge('texto')` tardío sale entonces como followup; sin `appId` ni id de
  aplicación recibido de Discord, rechaza.
- **`MockProvider`** informa `capabilities.typing` y `readReceipts` como `false` salvo que
  exista un método `typing()`/`markRead()` (antes tampoco tenían efecto), y emite
  timestamps en ms epoch.
- **`RateLimitedError.retryAfterMs`** tiene un tope de 24 h.
- **Las encuestas de Telegram se envían no anónimas** para que sus votos lleguen al bot
  como eventos `'poll'`. `new TelegramProvider({ anonymousPolls: true })` mantiene las
  encuestas anónimas.
- **Las ediciones de Discord se entregan** como mensajes con el `ref.id` original; un
  handler que no deba verlas comprueba `isEditedMessage(ctx)` o usa
  `editedMessages: 'ignore'`.
- **Helpers renombrados** (los nombres antiguos son alias deprecados hasta v3):
  `pollTimeout` de Telegram (segundos) → `pollTimeoutMs`; `toProviderError` →
  `toTelegramError`, `toTikTokError`; `toEmailProviderError` → `toEmailError`; el
  `toProviderError` de `@botmesh/meta` → `toGraphError` de `@botmesh/graph-core`.
  Discord, Messenger e Instagram quitaron su `toProviderError` de las alphas antes de su
  primera publicación en npm: usa `toDiscordError`, `toMessengerError` y
  `toInstagramError`.

## Paquetes públicos

### Canales con webhook

**`ingest()` puede devolver una promesa.** Ahora espera a que el bot acepte el mensaje y
responde `503` si no pudo, para que la plataforma lo reenvíe. `@botmesh/server` no necesita
cambios. En una ruta propia, añade `await`:

```ts
res.sendStatus(await provider.ingest(req.body, req.headers)) // antes: provider.ingest(...)
```

### `@botmesh/baileys`

**Los mensajes recibidos durante una desconexión llegan al bot.** Antes se descartaban. Los
de menos de 24 horas se procesan ahora al reconectar; `offlineMessages: 'drop'` recupera el
comportamiento anterior.


**`toJid()` lanza con una entrada que no puede convertir en JID.** Devolvía
`'@s.whatsapp.net'` para una entrada sin dígitos, y un texto inválido `…@g.us:<usuario>`
para `{ groupId, userId }`. Las dos lanzan ahora un `TypeError`.

```ts
toJid({ groupId: '120363000000000000', userId: '573001112233' }) // antes: texto inválido; ahora: TypeError
toJid({ groupId: '120363000000000000' })                         // '120363000000000000@g.us'
toJid('573001112233')                                           // '573001112233@s.whatsapp.net'
```

Un participante de un grupo no tiene JID propio: usa el JID del grupo para el chat y
`toJid(userId)` para la persona.

**Las ediciones de texto llegan al bot.** Un mensaje editado se descartaba. Ahora llega como
mensaje con el texto nuevo y el `ref.id` **original**, como en Telegram.
`isEditedMessage(ctx)` lo distingue. El dedupe del core deja pasar la edición y sigue
descartando un reintento idéntico. Solo se entrega la edición de un mensaje que el proceso
ha visto, enviado en el mismo chat por quien manda la edición: la que nombra el mensaje de
otra persona, uno del propio bot o uno de otro chat se descarta, igual que la de un original
que ya no está en la caché de mensajes del provider (p. ej. tras un reinicio). Para volver al
comportamiento anterior:

```ts
new BaileysProvider({ session: 'mi-bot', editedMessages: 'ignore' })
```

### `@botmesh/ai`

**`provider: 'openai'` con `baseUrl` envía `max_tokens`.** Con cualquier `baseUrl` que no
sea `api.openai.com` ni Azure OpenAI (`*.openai.azure.com`, `*.cognitiveservices.azure.com` o
un endpoint de Azure AI Foundry `*.services.ai.azure.com` bajo `/openai`), el tope de tokens de salida va ahora en
`max_tokens`, que es lo que esperan los servidores compatibles con OpenAI (vLLM, LM Studio,
gateways). Si tu `baseUrl` es un proxy delante de OpenAI y usas un modelo o-series o gpt-5,
vuelve a fijar el campo:

```ts
aiPlugin({ provider: 'openai', baseUrl: 'https://mi-proxy.example/v1', maxTokensField: 'max_completion_tokens' })
```

**Las opciones de memoria fallan pronto.** Un `memory.maxFactLength`, `memory.maxFacts` o
`memory.ttl` inválido lanza ahora un `RangeError` desde `aiPlugin()` en vez de fallar en
`plug()` (o, con `maxFactLength`, descartar en silencio todos los hechos).

**`onStreamEnd` tiene un contrato fijo.** `GenerateInput.onStreamEnd(info)` (un
`AIStreamEndInfo`: `stopReason`, más `usage` en Anthropic y Gemini) se llama exactamente una vez
por llamada a `stream()`, tras el último fragmento y antes de que termine la iteración, y solo
si el stream termina con normalidad: nunca si falla, se aborta o el consumidor sale antes con
`break`. Una excepción lanzada por el callback hace fallar la iteración del consumidor. Todos
los proveedores integrados y `MockAIProvider` lo cumplen, también la regla del aborto cuando el
cliente ignora `signal` (un stream abortado no llama al callback y rechaza con el motivo del
aborto); un `AIProvider` propio que llame a `onStreamEnd` también debería (comprueba
`signal.aborted` antes de llamarlo).

**Entradas y datos congelados.** `MockAIProvider` pasa a `@botmesh/ai/testing`, los helpers del
plugin y los nombres de los tipos de los SDK a `@botmesh/ai/internal`, y los vocabularios,
presets y textos exportados quedan congelados. Ver
[Migrar a la API estable](./migracion-estable#entradas-de-botmesh-ai).

### `@botmesh/meta`

- **Los límites interactivos se comprueban antes de enviar.** Un `buttons` o `card` sin
  botones, ids o títulos de botón repetidos (comparados tras el corte a 20 caracteres), una
  lista sin filas, con más de 10 filas o con ids de fila repetidos rechazan ahora con
  `UnsupportedContentError`. Graph también los rechazaba, pero con un error opaco tras la
  petición.
- **Una respuesta interactiva que no es una pulsación** (por ejemplo
  `call_permission_reply`) llega como mensaje `unknown` con el payload en `ctx.ref.native`,
  no como interacción `button` con datos vacíos. Un handler que dependía de eso debe leer el
  mensaje.
- Las subidas de media tienen su propio timeout, `uploadTimeoutMs` (5 minutos por defecto).
- **Nueva opción `lang`** para las etiquetas que `publishForm()` fija en un Flow (por
  defecto `'en'`): ponle el `BotConfig.lang` de tu bot. `publishForm(def, { lang })` la
  sobrescribe.
- **Deprecados (se quitan en v3):** `toProviderError` (usa `toGraphError` de
  `@botmesh/graph-core`), `GraphClient` (internos del transporte), los
  `verifyChallenge`/`verifySignature` reexportados (usa `provider.verifyChallenge(query)` y
  `provider.ingest()`, o impórtalos de `@botmesh/graph-core`) y `debug` (pasa un `logger`).
  `phoneNumberId` admite `string | number` en el tipo.

### `@botmesh/telegram`

- En modo webhook, `ingest()` tras `stop()` responde `503` y no emite nada (Telegram reenvía
  el Update tras el reinicio). Los hosts que vuelven a arrancar el provider no tienen que
  cambiar nada.
- Las subidas de archivos tienen su propio timeout, `uploadTimeoutMs` (5 minutos por
  defecto).
- **Las encuestas se envían no anónimas y sus votos llegan al bot.** Cada `poll_answer` se
  convierte en un evento `'poll'` con la misma forma que en WhatsApp (`vote.ref`,
  `vote.senderId`, `vote.options` con `voters`). Los miembros del chat ven quién votó. Los canales no
  admiten votantes públicos: una encuesta a un canal se reintenta una vez como anónima (sin
  votos) y el canal se recuerda. Para
  mantener encuestas anónimas (sin recibir votos):

```ts
new TelegramProvider({ token, anonymousPolls: true })
```

- **`pollTimeoutMs`** sustituye a `pollTimeout` (segundos, deprecado): `pollTimeout: 30`
  equivale a `pollTimeoutMs: 30_000`. `toProviderError` pasa a ser `toTelegramError` (el
  nombre antiguo es un alias deprecado), `debug` queda deprecado (pasa un `logger`) y los
  helpers de cable `parseUpdate`, `parsePollAnswer`, `toOutbound` y `MEDIA_UPLOAD` son
  `@experimental`.

### `@botmesh/sqlite-store`

`saveMessage` y `setCursor` lanzan `TypeError` con un id de mensaje, id de chat, clave o
valor de cursor que lleve un surrogate UTF-16 suelto (antes SQLite lo guardaba como U+FFFD y
dos ids podían compartir fila). Escapa o quita esos caracteres antes de guardarlos.

**Versionado del esquema.** La base de datos guarda su layout en `PRAGMA user_version`
(`SQLITE_SCHEMA_VERSION`, ahora `3`). Abrir un archivo escrito por una versión anterior
(versión `0`, `1` o `2`) lo migra en el sitio y conserva todas las filas; no hay que hacer nada.
La versión `2` incorpora a las migraciones versionadas las tablas del scheduler durable
(`schedules`, `schedule_fences`) y la de durabilidad (`durable`): antes se creaban sobre la
marcha la primera vez que se llamaba a `schedules()` o `durability()`, y ahora se crean al
abrir el archivo. La versión `3` añade las tablas de las
[sesiones de WhatsApp](./baileys#sesion-en-una-base-de-datos) (`session_owners`,
`session_records`). Un
archivo escrito por una versión **más nueva** se rechaza con `SQLiteSchemaVersionError`
(`code: 'SQLITE_SCHEMA_TOO_NEW'`) y no se toca: no se admite volver atrás, así que haz una
copia del archivo antes de actualizar si puedes necesitar revertir.

**Volver a la alpha anterior.** La alpha anterior escribe y lee la versión de esquema `1`.
En cuanto esta versión abre un archivo, este pasa a la versión `3` y la alpha anterior lo
rechaza con `SQLITE_SCHEMA_TOO_NEW` en su siguiente arranque, aunque la app nunca llame a
`schedules()` ni a `durability()`. Pasa lo mismo en un despliegue escalonado: un proceso que
sigue en la alpha anterior y comparte el archivo falla al reiniciarse, así que para todos
los procesos de la versión vieja antes de que el primero de la nueva abra el archivo. Para
volver atrás, restaura la copia hecha antes de actualizar. La migración no cambia ninguna
fila (solo añade tablas con `CREATE TABLE IF NOT EXISTS`), así que, si no tienes copia,
puedes fijar a mano `PRAGMA user_version = 1` con la CLI `sqlite3` mientras ningún proceso
tenga el archivo abierto, y la alpha anterior vuelve a abrirlo. El salto de versión existe
para que las migraciones futuras puedan dar por hecho que esas tablas existen; sin él
seguirían fuera de la versión.

Opciones nuevas:
`busyTimeoutMs` (por defecto 5000, `PRAGMA busy_timeout`) y un `logger` que acepta
cualquier `LoggerLike`. Las cadenas DDL exportadas `SCHEDULES_SCHEMA` y `DURABLE_SCHEMA`
quedan deprecadas.

### `@botmesh/messenger` y `@botmesh/instagram`

Los dos canales son públicos desde la beta (`1.0.0-beta`), así que su primera versión en npm
ya trae la entrada congelada. Dentro del monorepo o de un fork, importar un nombre quitado
deja de compilar:

| Quitado de la entrada principal | Usa en su lugar |
| --- | --- |
| `toProviderError` | `toMessengerError` / `toInstagramError` |
| reexportaciones de `verifyChallenge`, `verifySignature` | `provider.verifyChallenge(query)` / `provider.ingest()`, o `@botmesh/graph-core` |
| `parseInbound`, `toOutbound`, `toOutboundMessages` (Messenger) | `@botmesh/messenger/internal` (sin semver) |
| `GraphClient`, `parseInbound`, `toOutbound` (Instagram) | `@botmesh/instagram/internal` (sin semver) |
| `GraphSendResponse` (Instagram) | `InstagramSendResponse` (misma forma) |

La opción `debug` queda deprecada en los dos: pasa un `logger`. Más de 3 botones (o 10
filas de lista) en Messenger, o más de 13 quick replies en Instagram, rechazan con
`UnsupportedContentError` en vez de cortarse.

### `@botmesh/evolution`, `@botmesh/wppconnect` y `@botmesh/wa-gateway-kit`

Nuevos en npm en la beta (antes eran privados). Si los usabas desde el monorepo:

- Los parsers de webhooks, los mapeadores de salida y los tokens de media (`parseWebhook`,
  `parseMessage`, `toOutbound`, `numberedMenu`, `keyFromRef`, `target`, `jidOf`…) y los
  helpers JWT de Evolution (`verifyHs256Jwt`, `signHs256Jwt`) pasaron a
  `@botmesh/evolution/internal` y `@botmesh/wppconnect/internal`, sin garantía semver.
- Los providers ya no reexportan `WaIdentityStore` ni `normalizeJid`: impórtalos de
  `@botmesh/wa-gateway-kit`. `IdentityPersistence` y `RestHttpOptions` siguen en la entrada
  principal de los providers.
- Se quitó la opción `debug`: pasa un `logger` (`pino({ level: 'debug' })`).
- Las opciones inválidas lanzan `TypeError` (antes un `Error` genérico; los mensajes no cambian).
  Además, `baseUrl` ya no admite credenciales (`user:pass@`), query string ni fragmento,
  `identityCacheSize` debe ser un entero positivo (o `Infinity`) y `http.timeoutMs` /
  `http.maxBytes` se validan al construir el provider, no en la primera petición.
- Solo una URL `http(s)` se entrega al gateway para que la descargue. `{ url }` es siempre un
  enlace, como en Meta y Telegram: admite `http(s)` o un `data:` URI en base64 (que va inline),
  y una ruta local o una URL `file:` ahí rechaza con `UnsupportedContentError` en vez de leerse
  (antes se pasaba tal cual y el gateway intentaba abrir esa ruta en su propio host). Envía un
  archivo local como `{ path }` o como string con la ruta; el bot lo lee y lo manda en base64.

## Drivers y SDK que instalas tú

Algunos paquetes usan un driver o un SDK que instalas junto a ellos. Las versiones que
aceptan han cambiado, sobre todo para dejar fuera las que tienen fallos de seguridad
conocidos. Si la tuya queda fuera del rango, npm se detiene con `ERESOLVE` y pnpm avisa.

| Paquete | Necesitas ahora | Ya no se acepta |
| --- | --- | --- |
| `@botmesh/mongo-store` | `mongodb` 7.9 o posterior, u 8 | 6.x, que no tiene arreglo para un fallo crítico con `mongodb+srv://` |
| `@botmesh/mysql-store` | `mysql2` 3.25 o posterior | Las 3.x anteriores |
| `@botmesh/email` | `nodemailer` 10.6.11 o posterior, u 11.2 o posterior; `imapflow` 2.15.2 o posterior | `nodemailer` de 6 a 9, `imapflow` 1.x |
| `@botmesh/rag` | `pdf-parse` 1.1.2 o posterior, o 2 | 1.1.1 |
| `@botmesh/ai` | `@google/genai` 2 o 3; `@anthropic-ai/sdk` de 0.68 a 1.x | Nada |

- **`mongodb` 8 necesita Node.js 22.24 o posterior.** Con uno más antiguo, sigue en la 7.
- **MySQL 8 sin TLS:** las versiones recientes de `mysql2` se niegan a pedirle al servidor su
  clave pública, y la primera conexión falla con `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Usa TLS
  o mira [las opciones](./store).
- **`@google/genai` 3** llama a la API estable `v1` en lugar de `v1beta`. Mira
  [la guía de IA](./ai) si necesitas una función en preview.

## Plugins que pasan a npm

`@botmesh/rag`, `@botmesh/voice`, `@botmesh/nlu`, `@botmesh/dialogflow`,
`@botmesh/chatwoot`, `@botmesh/tickets` y `@botmesh/moderation` se publican en npm desde
la beta (`1.0.0-beta`). El código que
los usaba desde el monorepo (`workspace:*`) necesita estos cambios:

- **Helpers movidos a una entrada `/internal`** (sin semver; una aplicación rara vez los
  necesita): `@botmesh/rag/internal` (`splitMarkdownSections`, `resolveChunkOptions`,
  `cosine`, `hashText`, `tokenize`, `resolveEmbedder`, `createPdfParser`),
  `@botmesh/voice/internal` (`trimPunctuation`, `resolveStt`, `resolveTts`,
  `OPENAI_TTS_MIMETYPES`, `elevenLabsMimetype`, `estimateOggDurationSec`,
  `estimateDurationSec`, `sniffMimetype`), `@botmesh/dialogflow/internal`
  (`normalizeEsResult`, `normalizeCxResult`, `toSessionId`, `parseCredentials`,
  `createServiceAccountJwt`, `DIALOGFLOW_SCOPE`, `DEFAULT_TOKEN_URI`),
  `@botmesh/chatwoot/internal` (`ChatwootMapping`, `verifyWebhook`, `inboundText`,
  `outboundText`), `@botmesh/tickets/internal` (`renderTemplate`, `localClock`) y
  `@botmesh/moderation/internal` (`findLinks`, `findInviteLinks`, `compileTerms`,
  `foldText`).
- **`@botmesh/dialogflow`:** `dialogflowPlugin` es el nombre canónico y
  `dialogflowContext` un alias obsoleto. `languageCode` vale por defecto `'en'` (antes
  `'es'`): ponle el idioma de tu agente. En grupos, `sessionScope` vale por defecto
  `'participant'` (una sesión de Dialogflow por miembro, como las conversaciones);
  usa `sessionScope: 'chat'` para mantener una sesión por grupo. Las opciones mal
  escritas (`minConfidence: 80`, un `fulfillment` desconocido…) lanzan ahora
  `DialogflowError` (`INVALID_CONFIG`) en `bot.plug()`, y los textos de más de 256
  caracteres ya no se envían (`maxTextLength`).
- **Datos congelados:** `DEFAULT_VOICE_LIMITS`, `SUPPORTED_EXTENSIONS` (rag),
  `TICKET_PRIORITIES` y `TICKET_STATUSES` ya no se pueden mutar; cópialos antes.
- **`@botmesh/chatwoot`:** se rechaza una firma de webhook sin `x-chatwoot-timestamp` (no
  caducaba, así que una petición capturada se podía repetir). Activa
  `webhookAllowUntimedSignature: true` solo para un emisor que no pueda añadir el timestamp.
- **`@botmesh/tickets`:** `TicketKeyValue` tiene un `setIf` opcional. Un almacenamiento
  propio que lo implemente pasa el desk a modo compartido (seguro con réplicas).

## Paquetes que eran privados

Estas notas importan al código que usaba los paquetes desde el monorepo o un fork antes de
la beta. `@botmesh/discord`, `@botmesh/email` y `@botmesh/flow-schema` están en npm desde la
beta; `@botmesh/tiktok` y los paquetes de producto siguen siendo privados.

- **`@botmesh/discord`:** `ctx.interaction.id` (`interactionId`) es el id de la interacción a
  secas; el token se queda en el provider, y la forma alfa `"<id>:<token>"` de
  `acknowledgeInteraction()` se quitó antes de la primera publicación (solo se conocen los ids
  que recibió el provider). Las interacciones que el bot no confirma en `autoAcknowledgeMs`
  (2 s; el alias alfa `autoAckMs` se quitó) se difieren por él; pon `autoAcknowledgeMs: false`
  para seguir haciéndolo tú. Los mensajes enviados llevan `allowed_mentions: { parse: ['users'] }`
  si no indican otro (`allowedMentions` lo cambia), así que `@everyone`, `@here` y las
  menciones de rol ya no notifican por defecto.
  Las ediciones de mensajes (`MESSAGE_UPDATE`) llegan ahora como mensajes con el `ref.id`
  original (`isEditedMessage(ctx)`; `editedMessages: 'ignore'` las descarta).
- **Mapeadores de errores renombrados** (los nombres antiguos son alias deprecados):
  `toTikTokError`, `toEmailError`. `toDiscordError` no tiene alias: `toProviderError` se
  quitó de `@botmesh/discord` antes de su primera publicación.
- **Stores de producto:** `InboxStore.erase`, `ContactStore.erase` y
  `DeploymentStore.prune` son métodos nuevos obligatorios, y `DeploymentStore.list` /
  `InboxStore.listNotes` aceptan un cursor `after`. Un store propio debe añadirlos (las
  suites de conformidad compartidas de `test-utils/` los comprueban). `attachInbox()` sin
  `tenantId` guarda ahora las conversaciones en el tenant del propio bot en vez de
  `'local'`.
- **`@botmesh/flow-schema`:** `publishFlow()` acepta cualquier registro con un `publish()`
  compatible (un `DeploymentRegistry` encaja) y ya no depende de `@botmesh/deployments` en
  tiempo de ejecución.
