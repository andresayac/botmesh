/**
 * botmesh v2 — ejemplo de referencia
 * ==========================================
 *
 * Cubre la API pública real de @botmesh/core@2:
 *   - new Bot(config) + eventos de conexión (qr/ready/connection/error)
 *   - bot.plug(slashCommandsPlugin)
 *   - bot.when(trigger, handler) — texto / lista / regex
 *   - bot.use(flow(...)) — DSL declarativo (say/ask/choose)
 *   - bot.conversation(name, async (c, ctx) => {...}) — runtime async con control total
 *   - handlers de media tipada (onImage)
 *   - hooks (before/after), inyección de dependencias (provide) y scheduler
 *
 * Ejecutar:
 *   pnpm run build
 *   pnpm run example   # compila examples/ y corre node examples/bot.js
 *
 * Luego escanea el QR que aparece en la terminal con tu WhatsApp.
 */

import {
  Bot,
  flow,
  slashCommandsPlugin,
  type MessageContext,
} from '@botmesh/core'
import { BaileysProvider, GroupRequestError, type BaileysNativePayload } from '../lib/index.js'

// =============================================================================
// 1. CREAR EL BOT — inyectas el transporte (WhatsApp vía Baileys)
// =============================================================================

const SESSION = 'demo-bot'

const provider = new BaileysProvider({
  session: SESSION,
  sessionsDir: './sessions',
  qr: { terminal: true, small: true },
  interactive: 'native',             // botones y listas reales (por defecto: texto numerado)
  // pairingPhoneNumber: '+57300XXXXXXX',   // alternativa al QR
  markOnlineOnConnect: false,        // no le "robes" las notificaciones push al teléfono
  ignoreNewsletters: true,
  ignoreBroadcasts: true,
})

const bot = new Bot({ debug: false, provider })

// =============================================================================
// 2. EVENTOS DE CONEXIÓN
// =============================================================================

bot.on('qr', () => {
  console.log('\n📱 Escanea este QR con tu WhatsApp:\n')
})

bot.on('ready', () => {
  console.log('\n✅ Bot conectado y listo!\n')
})

bot.on('connection', (update) => {
  if (update.state === 'closed') {
    console.log('⚠️ Conexión cerrada. Motivo:', update.reason ?? update.detail?.message ?? 'desconocido')
  }
})

bot.on('error', ({ error, ctx }) => {
  console.error('❌ Error del bot:', error)
  if (ctx) console.error('   en el contexto de:', ctx.from)
})

// =============================================================================
// 3. COMANDOS SLASH INCLUIDOS (/start, /help, /reset, /id, /ping)
// =============================================================================

bot.plug(slashCommandsPlugin, {
  greeting: [
    '🤖 *Demo Bot* — hecho con @botmesh/core v2',
    '',
    'Comandos:',
    '  /help  — este mensaje',
    '  /reset — cancelar la conversación activa',
    '  /id    — ID de este chat',
    '  /ping  — comprobar que el bot vive',
    '',
    'Prueba enviando:',
    '  • hola      → saludo simple',
    '  • registrar → flujo de registro (ask + validate + choose)',
    '  • soporte   → conversación async con espera y timeout',
    '  • visitas   → demo de inyección de dependencias',
    '  • botones, enlaces, lista, copiar, carrusel → mensajes interactivos',
    '  • editar    → el bot corrige su propio mensaje',
    '  • en un grupo: grupo, enlace grupo, y expulsar / ascender / degradar @persona',
    '    cerrar grupo, abrir grupo, solicitudes (solo administradores)',
  ].join('\n'),
})

// =============================================================================
// 4. HANDLERS DECLARATIVOS (when) — texto / lista / regex
// =============================================================================

bot.when('hola', async (ctx: MessageContext) => {
  await ctx.reply('👋 ¡Hola! Envía "registrar" o "soporte" para ver los flujos, o /help.')
})

bot.when(['adios', 'chao', 'bye'], async (ctx: MessageContext) => {
  await ctx.reply('👋 ¡Hasta luego! Vuelve pronto.')
})

// Regex — detecta números largos (por ejemplo, un número de pedido)
bot.when(/\d{4,}/, async (ctx: MessageContext) => {
  await ctx.reply(`🔢 Detecté un número largo en tu mensaje: "${ctx.body}"`)
})

// Mensajes interactivos: un toque llega con el id del botón o de la fila.
bot.when('botones', async (ctx: MessageContext) => {
  await ctx.buttons('¿Confirmas el pedido?', [{ id: 'pedido:si', title: 'Sí' }, { id: 'pedido:no', title: 'No' }])
})

bot.when('enlaces', async (ctx: MessageContext) => {
  await ctx.buttons('Más información:', [{ id: 'web', title: 'Abrir la web', url: 'https://botmesh.afaya.com.co/' }])
})

bot.when('lista', async (ctx: MessageContext) => {
  await bot.send(ctx.from, {
    kind: 'list', text: 'Elige del menú', buttonText: 'Ver menú', footer: 'Demo',
    sections: [
      { title: 'Bebidas', rows: [{ id: 'menu:cafe', title: 'Café', description: 'Recién hecho' }, { id: 'menu:te', title: 'Té' }] },
      { title: 'Postres', rows: [{ id: 'menu:torta', title: 'Torta' }] },
    ],
  })
})

bot.when('copiar', async (ctx: MessageContext) => {
  await ctx.sendNative('baileys', {
    interactive: { body: 'Tu cupón:', buttons: [{ type: 'copy', title: 'Copiar código', code: 'NAVIDAD' }] },
  } satisfies BaileysNativePayload)
})

// 1x1 PNG, para no depender de una imagen externa.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

bot.when('carrusel', async (ctx: MessageContext) => {
  await ctx.sendNative('baileys', {
    interactive: {
      body: 'Productos de hoy',
      cards: ['Pan', 'Torta', 'Galletas'].map((name) => ({
        image: PIXEL, body: name, buttons: [{ type: 'reply' as const, id: `compra:${name}`, title: 'Comprar' }],
      })),
    },
  } satisfies BaileysNativePayload)
})

bot.when(/^(pedido|menu|compra):/, async (ctx: MessageContext) => {
  await ctx.reply(ctx.interaction ? `✅ Tocaste: ${ctx.interaction.data}` : 'Eso lo escribiste tú, no es un toque.')
})

bot.when('editar', async (ctx: MessageContext) => {
  const sent = await ctx.reply('Mensaje con un herror')
  await new Promise((resolve) => { setTimeout(resolve, 2000) })
  await ctx.edit(sent.ref, 'Mensaje corregido')
})

// Administración de grupos: el bot debe ser administrador, y quien lo pide también.
const groupCommand = (run: (ctx: MessageContext) => Promise<string>, adminsOnly = true) => async (ctx: MessageContext) => {
  if (!ctx.isGroup) { await ctx.reply('Úsalo dentro de un grupo.'); return }
  try {
    if (adminsOnly && !(await provider.groups.getAdmins(ctx.from)).includes(ctx.sender)) {
      await ctx.reply('Solo para administradores del grupo.')
      return
    }
    await ctx.reply(await run(ctx))
  } catch (error) {
    await ctx.reply(error instanceof GroupRequestError ? `WhatsApp lo rechazó (${error.code}). ¿Es administrador el bot?` : 'No se pudo hacer.')
  }
}
const report = (results: Array<{ ok: boolean; code?: number }>) =>
  results.map((r) => (r.ok ? '✅ Hecho' : `❌ Rechazado (${r.code ?? 'sin código'})`)).join('\n') || 'No había nadie.'

bot.when('grupo', groupCommand(async (ctx) => {
  const info = await provider.groups.info(ctx.from)
  const admins = info.members.filter((m) => m.role !== 'member').length
  return `*${info.subject}*: ${info.size} miembros, ${admins} administradores. Aprobar ingresos: ${info.approveJoins ? 'sí' : 'no'}.`
}, false))
bot.when('enlace grupo', groupCommand((ctx) => provider.groups.inviteLink(ctx.from)))
bot.when('cerrar grupo', groupCommand(async (ctx) => { await provider.groups.setSettings(ctx.from, { onlyAdminsSend: true }); return '🔒 Solo escriben los administradores.' }))
bot.when('abrir grupo', groupCommand(async (ctx) => { await provider.groups.setSettings(ctx.from, { onlyAdminsSend: false }); return '🔓 Escriben todos.' }))
bot.when('solicitudes', groupCommand(async (ctx) => {
  const waiting = (await provider.groups.joinRequests(ctx.from)).map((r) => r.userId)
  return waiting.length ? report(await provider.groups.approveJoin(ctx.from, waiting)) : 'No hay solicitudes.'
}))
bot.when(/^(expulsar|ascender|degradar)\b/i, groupCommand(async (ctx) => {
  const people = [...(ctx.mentions ?? [])]
  if (!people.length) return 'Menciona a la persona: expulsar @persona'
  const action = ctx.body.trim().toLowerCase()
  if (action.startsWith('expulsar')) return report(await provider.groups.removeParticipants(ctx.from, people))
  if (action.startsWith('ascender')) return report(await provider.groups.promote(ctx.from, people))
  return report(await provider.groups.demote(ctx.from, people))
}))

bot.on('group', (event) => { console.log('👥 Grupo:', event.action, event.participants.length) })

// =============================================================================
// 5. HANDLER DE MEDIA TIPADA (onImage)
// =============================================================================

bot.onImage(async (ctx: MessageContext) => {
  await ctx.reply('📸 ¡Buena foto! Aún no la proceso, pero la recibí perfectamente.')
})

// =============================================================================
// 6. FLOW DECLARATIVO — say / ask / validate / choose
// =============================================================================

const registerFlow = flow('registrar')
  .say('📝 *Vamos a registrarte*')
  .ask('¿Cuál es tu nombre?', 'name')
  .ask('¿Cuál es tu email?', 'email', {
    validate: (body) =>
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body) ? true : '❌ Ese email no parece válido. Intenta de nuevo.',
  })
  .choose('¿Qué te interesa recibir?', {
    ofertas: { label: 'Ofertas y promociones 🏷️', then: (_ctx, c) => { c.state.interest = 'ofertas' } },
    soporte: { label: 'Novedades de soporte 🛠️', then: (_ctx, c) => { c.state.interest = 'soporte' } },
    nada: { label: 'Nada por ahora 🙅', then: (_ctx, c) => { c.state.interest = 'nada' } },
  })
  .say((_ctx, c) => [
    '✅ *Registro completo*',
    '',
    `👤 Nombre: ${c.state.name}`,
    `📧 Email: ${c.state.email}`,
    `🎯 Interés: ${c.state.interest}`,
  ].join('\n'))

bot.use(registerFlow)

// =============================================================================
// 7. CONVERSACIÓN ASYNC — control total con las controls (c.ask/waitText/choose)
// =============================================================================

bot.conversation('soporte', async (c, ctx) => {
  await ctx.reply('🛠️ Describe tu problema en una frase (tienes 2 minutos):')
  const problema = await c.waitText({ timeout: '2m', retries: 2 })

  const prioridad = await c.choose('¿Qué tan urgente es?', {
    alta: 'Urgente 🔴',
    media: 'Puede esperar unas horas 🟡',
    baja: 'No corre prisa 🟢',
  })

  await ctx.reply(`🎫 Ticket registrado ("${problema}", prioridad ${prioridad}). Te contactaremos pronto.`)
})

// =============================================================================
// 8. HOOKS (middleware antes/después de cada mensaje)
// =============================================================================

bot.before('message', async (ctx, next) => {
  console.log(`📥 [${new Date().toISOString()}] ${ctx.from}: ${ctx.body}`)
  await next()
})

bot.after('message', async (ctx) => {
  console.log(`📤 Procesado: ${ctx.from} (tipo: ${ctx.type})`)
})

// =============================================================================
// 9. INYECCIÓN DE DEPENDENCIAS (provide)
// =============================================================================

bot.provide('db', {
  visits: new Map<string, number>(),
  touch(jid: string): number {
    const n = (this.visits.get(jid) ?? 0) + 1
    this.visits.set(jid, n)
    return n
  },
})

bot.when('visitas', async (ctx: MessageContext) => {
  const db = ctx.tools as { db: { touch(jid: string): number } }
  await ctx.reply(`📊 Has visitado este bot ${db.db.touch(ctx.from)} veces.`)
})

// =============================================================================
// 10. SCHEDULER (cron / every / delay)
// =============================================================================

bot.every('5 minutes', () => {
  console.log(`💓 Heartbeat — ${new Date().toISOString()}`)
})

// bot.schedule('0 9 * * 1-5', async () => {
//   await bot.sendText('57300XXXXXXX@s.whatsapp.net', '🌅 ¡Buenos días! El bot está activo.')
// })

// =============================================================================
// 11. CATCH-ALL — mensajes que no matchearon ningún handler
// =============================================================================

bot.onMessage(async (ctx: MessageContext) => {
  await ctx.reply('🤔 No reconocí ese mensaje. Envía /help para ver las opciones.')
})

// =============================================================================
// 12. ARRANCAR EL BOT
// =============================================================================

console.log('🚀 Iniciando botmesh v2 demo...')
console.log('   Sesión:', SESSION)
console.log('   Esperando QR...\n')

bot.start().catch((err) => {
  console.error('No se pudo iniciar el bot:', err)
  process.exit(1)
})

process.on('SIGINT', async () => {
  console.log('\n🛑 Deteniendo bot...')
  await bot.stop()
  process.exit(0)
})

process.on('SIGTERM', async () => {
  await bot.stop()
  process.exit(0)
})
