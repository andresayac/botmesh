# Baileys (WhatsApp Web)

WhatsApp Web a través de [Baileys](https://github.com/WhiskeySockets/Baileys).
Se vincula con un código QR (o un código de emparejamiento, `pairingPhoneNumber`) y guarda la sesión en
`sessionsDir` (`./sessions/<session>`) o [en una base de datos](#sesion-en-una-base-de-datos): los arranques siguientes reconectan sin
QR. Depende de la versión exacta `7.3.1` de `@whiskeysockets/baileys`; el README explica esa fijación y la
política de actualización.

::: warning No oficial: pueden bloquear el número
Automatizar WhatsApp Web puede infringir los términos de WhatsApp. Usa un número que puedas
permitirte perder y evita los envíos masivos. Los envíos se espacian por defecto ([rate limiting](/es/guide/rate-limiting)). La vía
oficial es la [WhatsApp Cloud API](/es/guide/whatsapp-cloud-api).
:::

## Instalación

```bash
pnpm add @botmesh/core @botmesh/baileys
```

## Uso

```ts
import { BaileysProvider } from '@botmesh/baileys'

const provider = new BaileysProvider({ session: 'my-bot' })
```

- Socket propio del provider, con reconexión y backoff
  (`reconnect: { maxAttempts, baseMs, capMs }` lo ajusta, `false` lo
  desactiva).
- Las formas LID y número de teléfono de un usuario se unen en un único
  `senderId` estable.
- Los botones y las listas son texto numerado por defecto. `interactive: 'native'`
  envía los reales (hasta 10 botones de respuesta o 3 enlaces) y un toque llega con el
  `id` del botón. `ctx.sendNative('baileys', …)` añade carruseles, botones de llamar y
  copiar y ofertas
  ([detalles](https://github.com/andresayac/botmesh/tree/main/packages/baileys-provider#buttons-and-lists)).
  Pruébalos antes en teléfonos reales: WhatsApp ya los ha roto alguna vez.
- `ctx.edit()` corrige un texto que envió el bot (unos 15 minutos) y
  `bot.send(chat, contenido, { mentions: [userId] })` menciona a personas; escribe también `@número` en el texto.
- `provider.groups` administra grupos: miembros, administradores, ajustes, enlaces de
  invitación y solicitudes de ingreso
  ([detalles](https://github.com/andresayac/botmesh/tree/main/packages/baileys-provider#groups)).
  Para casi todos los cambios el bot debe ser administrador del grupo. Una solicitud de
  ingreso llega por `bot.on('group')` con `action: 'join-request'`.
- El rate limiting anti-baneo de envíos está activado por defecto
  (`rateLimit`).
- Las reacciones y los [borrados](/es/guide/mensajes#mensajes-borrados) llegan como eventos, nunca como mensajes,
  así que un handler comodín o un `ask` abierto no los toman como texto.
  Una **edición de texto** llega como mensaje con el texto nuevo y el
  `ref.id` original, como en Telegram: `isEditedMessage(ctx)` (de
  `@botmesh/baileys`) la distingue y `editedMessages: 'ignore'` descarta las
  ediciones. Solo el autor de un mensaje que el proceso ha visto puede
  editarlo: la edición de un mensaje ajeno, de uno del bot o de un original
  que ya no está en caché se descarta.
- `bot.on('status')` avisa cuando un mensaje del bot se entrega y se lee en un chat
  1:1, y cuando WhatsApp rechaza uno (`failed`). `receipts: 'all'` añade un evento por
  miembro en los grupos; `'off'` deja solo los fallos.
- Lo que la gente escribió **mientras el bot estaba desconectado** se procesa al
  reconectar si tiene menos de 24 horas. `offlineMessages: { maxAge: '2h' }` cambia el
  límite y `'drop'` lo ignora todo.
- `ctx.voice()` y `ctx.sticker()` aceptan URLs y streams (descargados con los
  mismos controles anti-SSRF que el resto de la media); `ctx.poll()` necesita
  de 2 a 12 opciones distintas.

## Sesión en una base de datos

`sessionStore` guarda la sesión de WhatsApp en PostgreSQL, MySQL, SQLite o Redis en
lugar de una carpeta. Úsalo cuando el contenedor no tiene disco persistente o cuando
varias réplicas necesitarían un volumen compartido.

```ts
import { Bot } from '@botmesh/core'
import { BaileysProvider } from '@botmesh/baileys'
import { PostgresStore } from '@botmesh/postgres-store'

const store = new PostgresStore({ url: process.env.DATABASE_URL })
const provider = new BaileysProvider({ session: 'my-bot', sessionStore: store.sessions() })
const bot = new Bot({ provider, store })
```

- **Un proceso por sesión.** El último que arranca se queda con la sesión. El anterior
  ya no puede escribir en ella: se cierra y emite `closed` con el motivo
  `sessionTakenOver`. Esto no sustituye a la
  [coordinación](./replicas), que decide qué réplica se conecta.
- **El store debe arrancar antes que el provider.** El bot se encarga si es su propio
  `store`; si no, llama antes a `await store.start()`.
- **En Redis, activa la persistencia** (`appendonly yes`) y usa
  `maxmemory-policy noeviction`. Si Redis pierde la sesión, hay que volver a vincular
  el teléfono.
- `@botmesh/mongo-store` no tiene store de sesiones.

### Mover una carpeta existente

`importSession` copia la carpeta, así no escaneas otro QR. **Detén antes el bot**:

```ts
import { importSession } from '@botmesh/baileys'

await store.start()
await importSession({ session: 'my-bot', sessionsDir: './sessions', sessionStore: store.sessions() })
await store.stop()
```

La carpeta solo se lee. Cuando el bot ya se haya conectado desde la base de datos, no
vuelvas a conectar con la carpeta: sus claves están desfasadas y romperían el cifrado de
tus chats. Bórrala cuando compruebes que el bot funciona.

### Cifrarla

Quien lee la sesión puede usar la cuenta. `encryptSessionStore` cifra cada valor
(AES-256-GCM) antes de que llegue a la base de datos:

```ts
import { encryptSessionStore } from '@botmesh/baileys'

const sessionStore = encryptSessionStore(store.sessions(), process.env.SESSION_KEY!)
```

- Crea la clave con `openssl rand -base64 32` y guárdala fuera de la base de datos.
- Si pierdes o cambias la clave, hay que volver a vincular el teléfono.
- **Los nombres de los registros no se cifran**, y contienen números de teléfono e ids de
  WhatsApp de tus contactos.
- Actívalo antes de vincular o importar: una sesión guardada sin cifrar se rechaza.

## Siguientes pasos

- [Canales](/es/guide/canales): elegir un canal, la matriz de capacidades y el contrato común de los canales.
- [Rate limiting (anti-ban)](/es/guide/rate-limiting): el ritmo de envío que viene activado por defecto.
- [Sub-APIs](/es/guide/sub-apis): grupos, y perfil y privacidad a través del socket nativo.
- [README del paquete](https://github.com/andresayac/botmesh/tree/main/packages/baileys-provider)
