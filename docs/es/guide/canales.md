# Canales (providers)

El motor del bot (`@botmesh/core`) no conoce ningún transporte. Un
**provider** lo conecta a un canal: recibe los eventos del canal, los
convierte en `InboundEvent` neutros y envía `OutboundContent` de vuelta. Los
mismos flujos, triggers y plugins funcionan en todos los canales; solo cambia
el constructor.

```ts
import { Bot } from '@botmesh/core'

const bot = new Bot({ provider }) // cualquiera de los providers de abajo
```

Instala el core y el canal que necesites:

```bash
pnpm add @botmesh/core @botmesh/baileys   # o @botmesh/meta, @botmesh/telegram, @botmesh/discord, @botmesh/twilio...
```

## Canales disponibles

Cada canal tiene su propia página con la configuración, las opciones y los límites.

| Canal | Paquete | Se conecta por | Qué necesitas |
| --- | --- | --- | --- |
| [WhatsApp Web (Baileys)](/es/guide/baileys) | `@botmesh/baileys` | su propio socket | Un número de WhatsApp para vincular por QR o código. **No oficial** |
| [WhatsApp Cloud API](/es/guide/whatsapp-cloud-api) | `@botmesh/meta` | webhook | Una app de Meta con un número de WhatsApp. Oficial |
| [Evolution API](/es/guide/evolution) | `@botmesh/evolution` | webhook | Tu propio servidor de Evolution API v2. **No oficial** |
| [WPPConnect](/es/guide/wppconnect) | `@botmesh/wppconnect` | webhook | Tu propio WPPConnect Server. **No oficial** |
| [Twilio](/es/guide/twilio) | `@botmesh/twilio` | webhook | Una cuenta de Twilio: WhatsApp, SMS y MMS |
| [Gupshup](/es/guide/gupshup) | `@botmesh/gupshup` | webhook | Una app de Gupshup con un número de WhatsApp |
| [HighLevel](/es/guide/gohighlevel) | `@botmesh/gohighlevel` | webhook | Una cuenta (location) de HighLevel: SMS, WhatsApp, email, Facebook, Instagram, chat web |
| [Messenger](/es/guide/messenger) | `@botmesh/messenger` | webhook | Una app de Meta y una página de Facebook |
| [Instagram](/es/guide/instagram) | `@botmesh/instagram` | webhook | Una app de Meta y una cuenta profesional vinculada a una página |
| [Telegram](/es/guide/telegram) | `@botmesh/telegram` | polling o webhook | Un token de bot de @BotFather |
| [Discord](/es/guide/discord) | `@botmesh/discord` | su propio socket | Un token de bot del portal de desarrolladores |
| [Email](/es/guide/email) | `@botmesh/email` | IMAP y SMTP | Un buzón de correo |
| [TikTok](/es/guide/tiktok) | `@botmesh/tiktok` | webhook | Acceso a la TikTok API for Business |

Todos están en npm salvo `@botmesh/tiktok`, que está implementado y con tests
pero es privado: se usa desde un clon del monorepo. Las versiones y los tags
están en [Paquetes y versiones](/es/guide/paquetes).

::: tip Prueba un canal sin cuenta
El [simulador en la terminal](/es/guide/simulador) te deja chatear con tu bot sin
app, número de teléfono ni URL pública. Desde un clon del monorepo, el
[sandbox de plataformas](/es/guide/sandbox) ejecuta además la mayoría de los providers
reales contra simuladores locales de cada plataforma.
:::

## Elegir un canal

### ¿Qué WhatsApp?

- **Oficial, para un negocio que no puede perder su número:** `@botmesh/meta`.
  Botones, listas, plantillas y [formularios de WhatsApp Flows](/es/guide/formularios)
  nativos. Necesita un webhook HTTPS público, y fuera de la
  [ventana de 24 horas](/es/guide/ventana-24h) solo puedes enviar plantillas.
- **Ya pagas Twilio, Gupshup o HighLevel:** usa esa cuenta con su provider. También
  son vías oficiales a WhatsApp, con la misma ventana de 24 horas.
- **Grupos, o sin cuenta de Meta:** `@botmesh/baileys`. Se vincula como un dispositivo
  de WhatsApp Web, sin servidor público ni coste por mensaje.
- **Ya tienes Evolution API o WPPConnect en marcha:** sus providers hablan con ese
  servidor por REST y reciben sus webhooks.

::: warning Baileys, Evolution API y WPPConnect no son oficiales
Los tres automatizan WhatsApp Web. Eso puede infringir los términos de WhatsApp y
acabar con el número bloqueado. Usa un número que puedas permitirte perder, escribe
solo a quien lo espera y evita los envíos masivos. Baileys espacia sus envíos por
defecto ([rate limiting](/es/guide/rate-limiting)); los dos gateways no.
:::

### Socket, polling o webhook

- **Socket o polling** (el provider abre la conexión): Baileys, Discord, Telegram por
  defecto y el email por IMAP. No hay nada que exponer a internet.
- **Webhook** (`capabilities.pushIngress: true`): todos los demás, y Telegram con
  `polling: false`. **Tu** servidor HTTP recibe el POST y le pasa el **body crudo** y
  las cabeceras a `provider.ingest()`, que comprueba la firma o el token y devuelve el
  estado HTTP con el que responder.

Para los webhooks usa [`@botmesh/server`](/es/guide/servidor) (`pnpm add @botmesh/server`).
Se encarga del body crudo, los límites de tamaño, los timeouts, los endpoints de salud y
el handshake `GET` de Meta, en `node:http`, Express, Fastify y Hono:

```ts
import { createServer } from 'node:http'
import { createIngress, createNodeHandler } from '@botmesh/server'

const ingress = createIngress({ routes: [{ path: '/webhook', provider }], bot })
createServer(createNodeHandler(ingress)).listen(3000) // también /healthz y /readyz
```

Sin él basta una ruta en cualquier framework. Lee el body **como bytes** (la
firma cubre los bytes exactos, así que nunca pases un objeto JSON
re-serializado) y responde con el status que devuelve `ingest()`:

```ts
import { createServer } from 'node:http'
import { Bot } from '@botmesh/core'
import { CloudAPIProvider } from '@botmesh/meta'

const provider = new CloudAPIProvider({
  accessToken: process.env.META_TOKEN!,
  phoneNumberId: process.env.META_PHONE_ID!,
  verifyToken: process.env.META_VERIFY_TOKEN!,
  appSecret: process.env.META_APP_SECRET!,
})
const bot = new Bot({ provider })
await bot.start()

createServer(async (req, res) => {
  const url = URL.parse(req.url ?? '/', 'http://localhost')
  if (!url) return void res.writeHead(400).end() // p. ej. `GET //`
  if (url.pathname !== '/webhook') return void res.writeHead(404).end()
  if (req.method === 'GET') { // handshake de suscripción de Meta
    const challenge = provider.verifyChallenge(Object.fromEntries(url.searchParams))
    return void (challenge ? res.writeHead(200).end(challenge) : res.writeHead(403).end())
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      if ((size += chunk.length) > 1024 * 1024) return void res.writeHead(413).end() // tope de 1 MiB
      chunks.push(chunk)
    }
  } catch {
    return void res.destroy() // el cliente cortó la subida: se descarta sin tumbar el proceso
  }
  res.writeHead(await provider.ingest(Buffer.concat(chunks), req.headers)).end()
}).listen(3000)
```

Los demás providers por webhook siguen el mismo patrón. Messenger e Instagram tienen el
mismo handshake `GET`; Telegram, ninguno. Los providers cuya autenticación cubre la URL
también la reciben: `ingest(body, headers, url)` en WPPConnect e
`ingestRequest({ url, body, headers })` en Twilio y Gupshup.

- **Espera siempre a `ingest()` con `await`.** Responde cuando el bot ha aceptado el
  mensaje (guardado y encolado), sin esperar a tus handlers. Si el bot está parado o su
  store no responde devuelve `503`, y la mayoría de las plataformas entregan el mensaje
  otra vez.
- **La credencial del webhook es obligatoria.** Sin su app secret, auth token o token
  compartido, el constructor lanza un error. `allowUnsignedWebhooks: true` se salta la
  comprobación: solo para desarrollo local aislado. HighLevel no necesita ninguna, porque
  su clave pública viene incluida.

## Matriz de capacidades

Lo que hace hoy cada provider; la plataforma que hay detrás puede ofrecer más.

### Lo que el bot puede enviar

| Provider | Botones | Listas | Encuestas | Reacciones | Editar | Borrar | Plantillas | Formularios |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Baileys | con `interactive: 'native'` | con `interactive: 'native'` | sí | sí | sí (texto) | sí | no | campo a campo |
| Cloud API (`meta`) | sí (3) | sí | no | sí | no | no | sí | nativo (WhatsApp Flows) |
| Evolution | no | no | sí | sí | sí (texto) | sí | no | campo a campo |
| WPPConnect | no | no | sí | sí | sí (texto) | sí | no | campo a campo |
| Twilio | no | no | no | no | no | no | sí | campo a campo |
| Gupshup | sí (3) | sí | no | no | no | no | sí | campo a campo |
| HighLevel | no | no | no | no | no | no | sí | campo a campo |
| Messenger | sí (3) | sí | no | no | no | no | no | campo a campo |
| Instagram | sí (13 quick replies) | no | no | no | no | no | no | campo a campo |
| Telegram | sí | no (teclado inline) | sí | sí | sí | sí | no | campo a campo |
| Discord | sí (25) | sí | sí | sí | sí | sí | no | campo a campo |
| Email | no | no | no | no | no | no | no | campo a campo |
| TikTok | sí (3, en DMs) | sí (3 filas, en DMs) | no | no | no | no | no | campo a campo |

Un «no» no rompe tu flujo, salvo en las encuestas y las plantillas:

- **Los botones y las listas** salen como un menú de texto numerado, con el enlace de
  cada botón y la descripción de cada fila. En Telegram una lista es un teclado inline.
- **`ctx.edit`** envía un mensaje nuevo, **`ctx.react`** resuelve `{ skipped: true }` y
  **`ctx.delete`** no hace nada.
- **Las encuestas y las plantillas** rechazan con `UnsupportedContentError`.
- **Los formularios** (`flow().form()`) son un WhatsApp Flow en la Cloud API; en el resto,
  el bot pregunta cada campo con un mensaje.

### Archivos y otros contenidos

| Provider | Media desde | Sticker | Ubicación | Contacto | Tarjeta | `ctx.quote` |
| --- | --- | --- | --- | --- | --- | --- |
| Baileys | archivo, buffer o URL | sí | sí | sí | imagen y texto | sí |
| Cloud API (`meta`) | archivo, buffer o URL | sí | sí | sí | sí | sí |
| Evolution | archivo, buffer o URL | sí | sí | sí | imagen y texto | sí |
| WPPConnect | archivo, buffer o URL | sí | sí | sí | imagen y texto | sí |
| Twilio | URL pública | como imagen | sí (WhatsApp) | no | no | sin la cita |
| Gupshup | URL pública | sí | sí | sí | no | sin la cita |
| HighLevel | URL pública | no | no | no | no | sí |
| Messenger | URL pública | no | no | no | sí | sin la cita |
| Instagram | URL pública | no | no | no | el texto y luego la imagen | sin la cita |
| Telegram | archivo, buffer o URL | sí | sí | sí | sí | sí |
| Discord | archivo, buffer o URL | como imagen | como texto | como texto | sí | sí |
| Email | archivo, buffer o URL | como adjunto | como texto | como texto | como texto | sí (hilo) |
| TikTok | solo imágenes, en DMs | no | no | no | no | sí (DMs) |

Aquí un «no» rechaza con `UnsupportedContentError`. Para lo que un canal tiene y el core
no, usa `ctx.sendNative('<id del provider>', payload)`: envía un payload de la API propia
de ese canal, como los carruseles de Baileys.

### Lo que le llega al bot

| Provider | Ediciones | Borrados | Reacciones | Votos de encuesta | Ubicación | Contactos | Estado de entrega |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Baileys | sí | sí | sí | sí | sí | sí | sí |
| Cloud API (`meta`) | no | no | sí | no | sí | sí | sí |
| Evolution | no | sí | sí | no | sí | sí | sí |
| WPPConnect | no | sí | sí | no | sí | sí | sí |
| Twilio | no | no | no | no | sí | no | sí |
| Gupshup | no | no | sí | no | sí | sí | sí |
| HighLevel | no | no | no | no | no | no | no |
| Messenger | sí | no | sí | no | sí | no | no |
| Instagram | no | sí | sí | no | sí | no | no |
| Telegram | sí | no | no | sí | sí | sí | no |
| Discord | sí | sí | no | no | no | no | no |
| Email | no | no | no | no | no | no | solo rebotes |
| TikTok | no | no | sí | no | no | no | sí |

- El texto, la media y las pulsaciones de botones llegan en todos los canales. Evolution,
  WPPConnect, Twilio, HighLevel y el email muestran los botones como texto, así que la
  respuesta es el texto que escribe la persona.
- **Las llamadas** (`bot.on('call')`) llegan en Baileys, Evolution, WPPConnect y HighLevel,
  y **los cambios de grupo** (`bot.on('group')`) en Baileys, Evolution y WPPConnect.
- Un mensaje con varios archivos llega como un mensaje por archivo en Messenger, Instagram
  y Twilio. Discord y HighLevel entregan el primero; los demás están en `ctx.raw`.
- Cómo leer cada uno: [Mensajes y media](/es/guide/mensajes#recibir-media).

### Presencia, grupos y streaming

| Provider | Escribiendo | Marcar como leído | Grupos | `ctx.stream` |
| --- | --- | --- | --- | --- |
| Baileys | sí | sí | sí | fragmentos |
| Cloud API (`meta`) | no | sí | no | fragmentos |
| Evolution | sí | sí | sí | fragmentos |
| WPPConnect | sí | sí (el chat entero) | sí | fragmentos |
| Twilio | sí (WhatsApp) | no | no | fragmentos |
| Gupshup | no | no | no | fragmentos |
| HighLevel | no | solo en el CRM | no | fragmentos |
| Messenger | sí | sí | no | fragmentos |
| Instagram | sí | sí | no | fragmentos |
| Telegram | sí | no | sí, con temas | borrador |
| Discord | sí | no | sí | edición |
| Email | no | no | no | fragmentos |
| TikTok | sí (DMs) | sí (DMs) | no | fragmentos |

- **`ctx.stream`**: `borrador` muestra una vista previa nativa y luego un mensaje final
  (chats privados de Telegram; ediciones en el resto), `edición` actualiza un mensaje a
  medida que crece el texto y `fragmentos` envía mensajes del tamaño de una frase. Ver
  [Respuestas en streaming](/es/guide/streaming).
- **La administración de grupos** (miembros, administradores, enlaces de invitación) está
  en Baileys, en `provider.groups`. Ver [Sub-APIs](/es/guide/sub-apis).

### Formato del texto

Quien genera Markdown, como `@botmesh/ai`, lo convierte a lo que muestra cada canal.
`ctx.textFormat` dice cuál se aplica:

- `'whatsapp'` (`*negrita*`, `_cursiva_`, `~tachado~`): Baileys, Cloud API, Evolution,
  WPPConnect, Gupshup y los chats de WhatsApp de Twilio y HighLevel.
- `'markdown'`: Discord.
- `'plain'` (sin formato): Telegram, Messenger, Instagram, TikTok y los demás chats de
  Twilio y HighLevel.
- El email no declara ninguno, así que su texto sale tal cual.

## En producción

| Provider | Con varias réplicas | Respuestas libres | Texto más largo |
| --- | --- | --- | --- |
| Baileys | se conecta una | siempre | 65 536 |
| Cloud API (`meta`) | reciben todas | 24 h | 4096 |
| Evolution, WPPConnect | reciben todas | siempre | 65 536 |
| Twilio | reciben todas | 24 h en WhatsApp | 1600 |
| Gupshup | reciben todas | 24 h | 4096 |
| HighLevel | reciben todas | según el canal del contacto | sin declarar |
| Messenger | reciben todas | 24 h | 2000 |
| Instagram | reciben todas | 24 h | 1000 bytes |
| Telegram | una con polling, todas con webhook | siempre | 4096 |
| Discord | se conecta una | siempre | 2000 |
| Email | una con IMAP | siempre | sin declarar |
| TikTok | reciben todas | 48 h | 6000 en DMs, 150 en comentarios |

- **Réplicas.** «Se conecta una» significa que la cuenta admite una sola conexión. Activa
  la [coordinación](/es/guide/replicas) para que solo la abra la réplica elegida.
- **Las respuestas libres** cuentan desde el último mensaje de la persona. Pasado ese
  tiempo, el envío rechaza con `OutsideSessionWindowError`: en WhatsApp envía una
  plantilla ([ventana de 24 horas](/es/guide/ventana-24h)).
- **Texto más largo.** El core divide un texto mayor en varios mensajes
  ([detalles](/es/guide/mensajes#el-texto-largo-se-divide-solo)).
- **Tras una parada.** Baileys procesa al reconectar lo que llegó en las últimas 24 horas
  (`offlineMessages`). El email sigue después del último mensaje que procesó, si guardas
  su cursor en un store. Telegram y las plataformas con webhook lo entregan otra vez.
- **Cuando un canal se cierra del todo**, `bot.on('connection')` informa `terminal: true`:
  el provider no se reconectará solo. Ver
  [Comprobaciones de salud](/es/guide/deploy#comprobaciones-de-salud).

## Contrato común de los canales

Las mismas reglas valen en todos los canales, así un bot se comporta igual donde corra.
Quien escribe un provider las comprueba con los helpers de `@botmesh/core/testing`
(ver [Testing](/es/guide/testing#contratos-de-providers)).

- **Un id por persona.** `ctx.sender` es el mismo para la misma persona en todos los
  eventos, aunque la plataforma use varios ids (ver
  [Identidad por transporte](/es/guide/mensajes#identidad-por-transporte)).
- **Los timestamps son milisegundos epoch**, en mensajes, interacciones y estados de
  entrega. Si la plataforma no da la hora (Twilio, un botón de Telegram), es la de recepción.
- **Lo que un canal no puede hacer no existe.** `typing`, `markRead`, `editMessage` y
  `deleteMessage` están en el provider solo si funcionan de verdad, y su flag en
  `provider.capabilities` lo dice.
- **La presencia nunca falla por falta de conexión.** Con el canal desconectado,
  `ctx.typing()` y `ctx.markRead()` no hacen nada; `metrics().presenceSkipped` los cuenta.
- **Demasiadas opciones rechazan** con `UnsupportedContentError` en la Cloud API, Messenger,
  Instagram y Discord. Baileys, Gupshup y TikTok pasan a texto numerado.
- **Un archivo local que no se puede leer** rechaza con `UnsupportedContentError`, con el
  error original en `cause`.
- **Las esperas tienen tope.** Cada llamada REST tiene timeout, y un `RateLimitedError`
  nunca pide más de 24 h.
- **Una edición conserva el id original.** Llega como un mensaje con el texto nuevo y el
  mismo `ref.id`. `isEditedMessage(ctx)`, que exportan los paquetes de Baileys, Telegram,
  Discord y Messenger, la distingue. `editedMessages: 'ignore'` descarta las ediciones
  (en todos menos Messenger, donde se elige al suscribirse a `message_edits`).
- **Un borrado dice quién lo hizo** cuando la plataforma lo informa, y el bot borra el
  contenido guardado (ver [Mensajes borrados](/es/guide/mensajes#mensajes-borrados)).
- **Los votos de encuesta tienen una sola forma** en Baileys y Telegram:
  `bot.on('poll', (vote) => …)`, con el recuento actual de cada opción.
- **Los errores tienen tipo.** Cada provider rechaza con las clases `ProviderError` del
  core y exporta su mapeador como `to<Canal>Error` (`toTelegramError`, `toTwilioError`…;
  la Cloud API usa `toGraphError` de `@botmesh/graph-core`).

Si tenías un bot sobre una de las primeras alphas de 2.0, parte de esto cambió: ver
[Notas de actualización: canales y plugins](/es/guide/actualizar-canales-plugins#todos-los-canales).

## Siguientes pasos

- [Mensajes y media](/es/guide/mensajes): qué hace cada helper.
- [Servidor de webhooks](/es/guide/servidor): monta los canales por webhook con
  `@botmesh/server`.
- [Réplicas](/es/guide/replicas): ejecuta varias copias del mismo bot.
- [Privacidad](/es/guide/privacidad): qué guarda cada parte y cómo borrarlo.
- [Sandbox de plataformas](/es/guide/sandbox): prueba los providers reales sin cuentas.
