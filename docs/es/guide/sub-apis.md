# Sub-APIs (v1) → escape hatches del transporte (v2)

En v1 el bot exponía 5 sub-APIs tipadas de WhatsApp: `bot.groups`,
`bot.profile`, `bot.privacy`, `bot.chats`, `bot.presence`. **En v2 fueron
eliminadas del core**: `@botmesh/core` es agnóstico de transporte, y la
gestión de grupos/privacidad/perfil es específica de WhatsApp — no existe
con la misma forma en Telegram o Discord.

## Qué las reemplaza

Tres capas, según lo que necesites:

### 1. Capacidades normalizadas en todos los providers

Las operaciones comunes sobrevivieron en el contrato compartido — detecta
la capacidad, nunca asumas:

```ts
await ctx.markRead()     // provider.markRead(refs)
await ctx.typing()       // provider.typing(chatId, state)
await ctx.delete()       // provider.deleteMessage(ref)
bot.on('group', ...)     // cambios de participantes (add/remove/promote/demote) y solicitudes de ingreso
bot.on('presence', ...)  // actualizaciones de presencia de contactos
bot.on('status', ...)    // recibos de entrega/lectura
bot.on('message-deleted', ...)  // un mensaje borrado para todos
```

Cada provider publica `provider.capabilities` (`groups`, `presence`,
`edit`, `typing`, ...) para que puedas ramificar según lo que el
transporte soporta.

### 2. Administración de grupos (solo Baileys)

`provider.groups` sustituye a `bot.groups`, con ids de usuario canónicos, errores
tipados y el limitador de envíos:

```ts
const group = await provider.groups.create('Mi grupo', ['573001234567@s.whatsapp.net'])
const link = await provider.groups.inviteLink(group.chatId)
await provider.groups.promote(group.chatId, [userId])
```

Todos los métodos están en el
[README del paquete](https://github.com/andresayac/botmesh/tree/main/packages/baileys-provider#groups).

### 3. El socket nativo del transporte (solo Baileys)

Para todo lo demás — ajustes de privacidad, perfil, archivar/fijar/silenciar chats — accede al socket crudo desde
el provider de Baileys. `provider.socket` lo devuelve tipado como `unknown`
(los tipos de Baileys no forman parte de la API de `@botmesh/baileys`);
`socketOf(provider)` de `@botmesh/baileys/internal` lo devuelve tipado como
el socket de la versión de Baileys instalada (sin garantía semver). Importar
`/internal` arrastra los `.d.ts` de Baileys, que no compilan con
`skipLibCheck: false`: mantén `"skipLibCheck": true` en un proyecto que lo
use (la entrada principal no lo necesita):

```ts
import { Bot } from '@botmesh/core'
import { BaileysProvider } from '@botmesh/baileys'
import { socketOf } from '@botmesh/baileys/internal'

const provider = new BaileysProvider({ session: 'mi-bot' })
const bot = new Bot({ provider })

bot.on('ready', async () => {
  const sock = socketOf(provider) // el socket crudo de Baileys 7, tipado
  if (!sock) return

  // bot.profile.setName(...) de v1:
  await sock.updateProfileName('Mi Bot')

  // bot.privacy.setLastSeen(...) de v1:
  await sock.updateLastSeenPrivacy('all')
})

await bot.start()
```

::: warning El código específico de transporte se queda específico
Todo lo que escribas contra `provider.socket` solo funciona con
`@botmesh/baileys` (y solo contra una conexión real de WhatsApp — no con el
`MockProvider` que usa `createTestBot()`). Protégelo detrás de
`provider.id === 'baileys'` si tu código puede correr en otros transportes.
:::

Ver la [documentación de Baileys](https://github.com/WhiskeySockets/Baileys)
para la API completa del socket (`updateProfilePicture`, `chatModify`, ...).

## Siguientes pasos

- [Despliegue](./deploy) — configuración de producción
- [Referencia de API](/api/) — documentación técnica completa
