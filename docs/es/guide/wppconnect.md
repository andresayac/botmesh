# WPPConnect

[WPPConnect Server](https://github.com/wppconnect-team/wppconnect-server), un
gateway self-hosted sobre WhatsApp Web (WA-JS). REST con token Bearer;
webhooks autenticados con un token en la URL del webhook.

::: warning No oficial: pueden bloquear el número
Automatizar WhatsApp Web puede infringir los términos de WhatsApp. Usa un número que puedas
permitirte perder y evita los envíos masivos. Este provider no espacia los envíos. La vía
oficial es la [WhatsApp Cloud API](/es/guide/whatsapp-cloud-api).
:::

## Instalación

```bash
pnpm add @botmesh/core @botmesh/wppconnect
```

::: warning Revisa la versión del servidor
Usa `wppconnect/server-cli:1.3.103` (servidor 2.10.103) o posterior. Los
servidores anteriores al 2.10.77 dejan que cualquiera que llegue al puerto borre
carpetas o restaure sesiones sin el secreto, y las versiones de npm
`@wppconnect/server` 2.10.82–2.10.83 y `@wppconnect-team/wppconnect` 2.4.1 y
2.4.3 (15 y 16 de noviembre de 2026) robaban credenciales: si instalaste el
servidor desde npm esos días, cámbialas. No expongas nunca su puerto a internet.
:::

## Uso

```ts
import { WPPConnectProvider } from '@botmesh/wppconnect'

const provider = new WPPConnectProvider({
  baseUrl: 'http://localhost:21465',
  session: 'my-bot',
  secretKey: process.env.WPP_SECRET_KEY!,       // or token: '<generated bearer>'
  webhookToken: process.env.WPP_WEBHOOK_TOKEN!, // webhook URL: …/webhooks/wpp?token=<it>
})
// POST /webhooks/wpp → res.sendStatus(await provider.ingest(body, headers, req.originalUrl))
```

- `ingest()` es **asíncrono** y recibe la URL de la petición como tercer
  argumento, porque wppconnect-server no puede añadir cabeceras: el token
  viaja en la query string.
- Los LID desconocidos se resuelven a número de teléfono (`contact/pn-lid`)
  antes de emitir.
- `markRead` marca el chat entero como leído; botones y listas se degradan a
  texto numerado.
- La conexión sigue los webhooks `status-find` del servidor: `isLogged` /
  `qrReadSuccess` → `ready`, `notLogged` y `qrcode` → `authenticating`, y
  desvincular el dispositivo desde el teléfono (`disconnectedMobile`) →
  `closed` con `sessionInvalid`. `bot.stop()` no cierra la sesión en el
  servidor.

## Siguientes pasos

- [Canales](/es/guide/canales): elegir un canal, la matriz de capacidades y el contrato común de los canales.
- [Evolution API](/es/guide/evolution): el otro gateway self-hosted, que comparte `@botmesh/wa-gateway-kit`.
- [Servidor de webhooks](/es/guide/servidor): monta el provider con `@botmesh/server`.
- [README del paquete](https://github.com/andresayac/botmesh/tree/main/packages/wppconnect-provider)
