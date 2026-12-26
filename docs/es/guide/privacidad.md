# Datos personales y borrado

Qué guarda un bot de las personas que le escriben, durante cuánto tiempo, y cómo
atender una solicitud para ver o borrar esos datos. Esta página describe el software;
lo que te exige la ley depende de tu país y de tu uso.

## Atender una solicitud

```ts
// Acceso: todo lo que el bot tiene de una persona, listo para serializar
const data = await bot.exportSubject(userId)

// Borrado
const result = await bot.deleteSubject(userId)
if (result.failures.length > 0) {
  // Algo NO se pudo borrar (falló un plugin o un journal). Corrígelo y repite la llamada.
  console.error('sin borrar todavía:', result.failures.map((f) => f.source))
}
```

`userId` es el id que tus handlers ven como `ctx.sender`. Las dos llamadas se pueden
repetir sin riesgo y solo cubren este bot: hazlas en cada bot que habló con la persona.

::: warning Mira `failures` antes de confirmar
`deleteSubject()` termina aunque una parte falle, para que un plugin roto no detenga el
resto. Solo un `failures` vacío significa que el bot borró todo lo que está a su alcance.
:::

### Qué datos son de la persona

- **Los chats directos que son solo suyos** se borran enteros, con lo que respondió el bot.
- **Grupos e hilos compartidos con otras personas:** se borra lo que la persona escribió y
  también las respuestas del bot que lo citan. Las demás respuestas se quedan: si el bot repitió
  datos personales en un grupo sin citar, borra tú esos mensajes con
  `bot.getStore().deleteMessage(ref)`.
- **Otros ids de la misma persona.** El bot cubre también los que conoce el canal: el LID y el
  teléfono en WhatsApp, el teléfono y el BSUID en Cloud API y Gupshup. Si conoces más (un número
  antiguo, por ejemplo), pásalos:

```ts
await bot.deleteSubject('573001112233@s.whatsapp.net', { aliases: ['573009998877@s.whatsapp.net'] })
```

Puede que el bot ya no conozca un alias aprendido antes del último reinicio. Pásalo, o dale al
canal un mapa de identidad persistente (`identityPersistence` en Evolution y WPPConnect,
`identityMap` en Cloud API y Gupshup).

## Qué se guarda y cuánto dura

| Dato | Dónde | Cuánto dura | `deleteSubject()` |
| --- | --- | --- | --- |
| Mensajes, chats, contactos | Store | Hasta que se borre, o `maxMessagesPerChat` | Sí |
| Perfil `ctx.user` y memoria de la IA | Store | Hasta que se borre, o su TTL | Sí |
| Historial de IA de cada conversación | Store | Una ventana de mensajes recientes | Sí |
| Flujos abiertos y lo que recogieron (`c.state`) | Store | Hasta que termina el flujo | Sí |
| Handoff y marca de `WELCOME` | Store | Hasta reanudar o borrar | Sí |
| Journals de entrada y salida ([durabilidad](./durabilidad)) | Backend de durabilidad | `retention` (7 días); los mensajes fallidos, `deadRetention` (30 días) | Sí |
| [Tickets](./integraciones#tickets) de sus chats directos | Store o tu `storage` | Hasta que se borre | Sí, también los cerrados |
| Enlace entre el chat y [Chatwoot](./integraciones#chatwoot) | Store o tu `storage` | Hasta que se borre | Sí; el servidor de Chatwoot, **no** |
| Hilos de email (dirección, asunto) | `threadStore` | Hasta que se borre | Sí |
| Listas de acceso (`blacklist`, `whitelist`) | Memoria y tu código | Hasta que lo quites | **No** |
| Pares de LID y teléfono | Memoria, o tu mapa de identidad | Hasta que salga de la caché o lo borres | **No** |
| Sesión de WhatsApp en Baileys (claves cuyos nombres llevan números e ids de contactos) | `sessionsDir`, o tu [`sessionStore`](./baileys#sesion-en-una-base-de-datos) | Hasta que se desvincule el dispositivo | **No** |

Un mensaje que su autor elimina para todos pierde su contenido por sí solo: mira
[Mensajes borrados](./mensajes#mensajes-borrados).

## Lo que tienes que borrar tú

- **La plataforma de mensajería.** WhatsApp, Telegram y las demás guardan su propia copia.
- **Tu proveedor de IA**, según su política de retención. El bot le envía la conversación.
- **Chatwoot.** Borra el contacto en Chatwoot; con él se van sus conversaciones.
- **Documentos de RAG** en los que incluiste datos personales: quítalos y vuelve a indexar.
- **Tickets abiertos desde un grupo.** Son del chat del grupo, no de una persona.
- **Eventos que escribe tu aplicación** con `@botmesh/events`: solo se borran los registros del bot.
- **Copias de seguridad y logs.** El bot no registra el texto de los mensajes y por defecto
  resume los ids con un hash (`logIds`), pero tus propios logs pueden tener más. Si restauras una
  copia, repite el borrado.

## Borrar los datos de tu plugin

Un plugin que guarda datos personales participa en las dos llamadas con `ctx.onSubjectData()`:

```ts
import { definePlugin } from '@botmesh/core'

const notes = new Map<string, string[]>()

export const notesPlugin = definePlugin({
  name: 'notes',
  version: '1.0.0',
  install(ctx) {
    ctx.onSubjectData({
      export: ({ ids }) => ids.flatMap((id) => notes.get(id) ?? []),
      erase: ({ ids }) => ids.filter((id) => notes.delete(id)).length, // cuántos registros se borraron
    })
  },
})
```

`ids` son todos los ids de la persona y `chatIds` los chats directos que son solo suyos. Si
`erase` lanza un error, aparece en `failures` con el nombre del plugin. Al desenchufar el plugin
se quita el handler.

Una aplicación sin plugins propios puede registrar uno solo para esto.

## Siguientes pasos

- [Datos por usuario](./datos-usuario)
- [Seguridad](./seguridad)
- [Procesamiento durable](./durabilidad)
