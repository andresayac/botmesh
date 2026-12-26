/**
 * Live test of @botmesh/baileys with a real phone: a bot that ticks off the checklist of
 * docs/release-readiness.md by itself, and asks the tester only for what a program cannot see.
 *
 * Use a TEST number, never the number of a bot in production. Run it from the repo root, after
 * `pnpm build`:
 *
 *   node packages/baileys-provider/examples/live-test.mjs --guia
 *
 * The results hold no message text, phone number or WhatsApp id. The sessions live apart, in
 * `packages/baileys-provider/live_sessions/` (ignored by git), and are never deleted here.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SESSIONS = join(PACKAGE, 'live_sessions')
const STATE = join(PACKAGE, '.live-test')
const DAY = 24 * 60 * 60 * 1000

// ---------------------------------------------------------------------------------------------
// The checklist
// ---------------------------------------------------------------------------------------------

export const CHECKS = {
  'anterior.vincular': 'Vincular con la versión publicada (rc14)',
  'version.subir': 'Pasar de la publicada a la nueva sin QR',
  'version.volver': 'Volver a la publicada sin QR',
  'qr': 'Vincular con QR',
  'codigo': 'Vincular con código',
  'reinicio.carpeta': 'Reiniciar sin QR (carpeta)',
  'reinicio.sqlite': 'Reiniciar sin QR (base de datos)',
  'reinicio.cifrada': 'Reiniciar sin QR (base de datos cifrada)',
  'importar.sqlite': 'Importar la carpeta a la base de datos, sin QR',
  'importar.cifrada': 'Importar la carpeta a la base cifrada, sin QR',
  'toma': 'Un segundo proceso toma la sesión y el primero queda cerrado',
  'desvincular.carpeta': 'Desvincular desde el teléfono pide vincular de nuevo (carpeta)',
  'desvincular.sqlite': 'Desvincular desde el teléfono pide vincular de nuevo (base de datos)',
  'red': 'Reconectar tras cortar la red',
  'offline': 'Recibir lo enviado con el bot apagado',
  'dia.carpeta': 'Responder tras 24 horas (carpeta)',
  'dia.sqlite': 'Responder tras 24 horas (base de datos)',
  'texto.privado': 'Mensaje en privado',
  'texto.grupo': 'Mensaje en un grupo',
  'lid.privado': 'Contacto con LID en privado',
  'lid.grupo': 'Contacto con LID en un grupo',
  'edicion': 'Recibir un mensaje editado',
  'borrado': 'Recibir un borrado para todos',
  'foto': 'Descargar una foto',
  'voz': 'Descargar una nota de voz',
  'encuesta': 'Contar los votos de una encuesta',
  'entregado': 'Aviso de entregado',
  'leido': 'Aviso de leído',
  'toque.privado': 'Tocar un botón en privado',
  'toque.grupo': 'Tocar un botón en un grupo',
  'toque.lista': 'Elegir una fila de la lista',
  'toque.carrusel': 'Tocar un botón del carrusel',
  'grupo.info': 'Leer los datos del grupo',
  'grupo.enlace': 'Obtener el enlace del grupo',
  'grupo.cerrar': 'Cerrar el grupo',
  'grupo.abrir': 'Abrir el grupo',
  'grupo.solicitudes': 'Aceptar una solicitud de ingreso',
  'grupo.ascender': 'Hacer administrador',
  'grupo.degradar': 'Quitar administrador',
  'grupo.expulsar': 'Expulsar',
  'grupo.403': 'Agregar a quien no lo permite (código 403)',
  'grupo.sin-admin': 'Rechazo cuando el bot no es administrador',
}

const VIEWS = ['botones', 'enlaces', 'lista', 'copiar', 'carrusel', 'editar']
const DEVICES = ['android', 'iphone', 'web']
const PLACES = ['privado', 'grupo']
for (const view of VIEWS) for (const device of DEVICES) for (const place of PLACES) {
  CHECKS[`vista.${view}.${device}.${place}`] = `Se ve bien: ${view}, ${device}, ${place}`
}

const RUN = 'node packages/baileys-provider/examples/live-test.mjs'
const GUIDE = `
PRUEBA DE BAILEYS CON UN TELÉFONO REAL

Necesitas: un número de PRUEBA para el bot, otro teléfono para escribirle y un grupo de
prueba con los dos y una tercera persona. No uses el número de un bot en producción.
Ctrl+C detiene el bot. En cada chat, lo primero es enviar: prueba (basta una vez)

1. Vincular con la versión publicada
   ${RUN} --anterior
   Escanea el QR, envía "prueba" y detén el bot.

2. Pasar a la versión nueva (no debe pedir QR)
   ${RUN}
   En privado y en el grupo: envía "prueba" y sigue lo que responde el bot.
   En el grupo, con el bot de administrador: envía "ayuda grupo".
   Corta la red del ordenador un minuto y vuelve a conectarla.
   Detén el bot, envía "prueba", espera un minuto y arráncalo otra vez.

3. Volver a la versión publicada (no debe pedir QR)
   ${RUN} --anterior
   Envía "prueba" y detén el bot.

4. Pasar la sesión a una base de datos (no debe pedir QR)
   ${RUN} --store sqlite --importar
   Envía "prueba". Sin detenerlo, abre otra terminal y ejecuta:
   ${RUN} --store sqlite
   El primero debe quedar cerrado. Espera su ✅ (20 segundos) y detenlo.

5. Desvincular (base de datos)
   Con el segundo en marcha, desvincula el dispositivo desde el teléfono.
   Debe salir un QR nuevo: escanéalo, envía "prueba" y detén el bot.

6. Vincular con código, y desvincular (carpeta)
   ${RUN} --session codigo --codigo
   Escribe el código en el teléfono y envía "prueba". Desvincula desde el teléfono:
   debe salir otro código. Escríbelo, envía "prueba" y detén el bot.

7. Pasar esa sesión a una base cifrada (no debe pedir QR)
   ${RUN} --session codigo --store cifrada --importar
   Envía "prueba", detén el bot y arráncalo otra vez sin --importar.

8. Un día completo
   ${RUN} --store sqlite
   Déjalo en marcha 24 horas, escríbele de vez en cuando y al final envía "prueba".
   Haz lo mismo con una sesión en carpeta:
   ${RUN} --session dia

Para ver qué falta:  ${RUN} --informe
`

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

/** Keeps the results on disk, so the test can go on after a restart. `file` undefined: in memory. */
export class Results {
  constructor(file) {
    this.file = file
    this.data = { checks: {}, sessions: {}, sizes: [] }
    this.load()
  }

  /** Two processes share the file in the takeover test, so every change starts from the disk. */
  load() {
    if (this.file && existsSync(this.file)) this.data = JSON.parse(readFileSync(this.file, 'utf8'))
  }

  change(edit) {
    this.load()
    edit(this.data)
    if (!this.file) return
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, `${JSON.stringify(this.data, null, 2)}\n`)
  }

  /** @returns `true` the first time this result is seen. */
  mark(id, ok = true, note) {
    if (!(id in CHECKS)) throw new Error(`Unknown check: ${id}`)
    this.load()
    if (this.data.checks[id]?.ok === ok) return false
    this.change((data) => { data.checks[id] = { ok, at: new Date().toISOString(), ...(note && { note }) } })
    console.log(`${ok ? '✅' : '❌'} ${CHECKS[id]}${note ? ` (${note})` : ''}`)
    return true
  }

  report() {
    this.load()
    const lines = Object.entries(CHECKS).map(([id, title]) => {
      const result = this.data.checks[id]
      return `${result ? (result.ok ? '✅' : '❌') : '⬜'} ${title}${result?.note ? ` (${result.note})` : ''}`
    })
    const all = Object.keys(CHECKS).map((id) => this.data.checks[id]?.ok)
    const sizes = this.data.sizes.slice(-5).map((s) => `   ${s.at}  ${s.session}: ${s.files} archivos, ${Math.round(s.bytes / 1024)} KiB`)
    return [
      ...lines, '',
      `Bien: ${all.filter((ok) => ok === true).length}   Mal: ${all.filter((ok) => ok === false).length}   Faltan: ${all.filter((ok) => ok === undefined).length}`,
      ...(sizes.length ? ['', 'Tamaño de la sesión:', ...sizes] : []),
    ].join('\n')
  }
}

// ---------------------------------------------------------------------------------------------
// The bot
// ---------------------------------------------------------------------------------------------

// 1x1 PNG, so the test needs no external image.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const HELP = [
  'Haz esto en este chat. Yo marco lo que recibo:',
  '• envía "uno" y edítalo para que diga "dos"',
  '• envía un mensaje cualquiera y bórralo para todos',
  '• envía una foto',
  '• envía una nota de voz',
  '• envía "encuesta" y vota',
  '',
  'Envía cada una de estas palabras y toca lo que salga:',
  VIEWS.join(', '),
  '',
  'Después dime cómo se vio en cada aparato, por ejemplo:',
  'ok botones android',
  'mal lista iphone',
  `(aparatos: ${DEVICES.join(', ')})`,
].join('\n')

const GROUP_HELP = [
  'Solo para administradores del grupo:',
  '• grupo, enlace grupo, cerrar grupo, abrir grupo',
  '• solicitudes (activa "aprobar participantes" y pide entrar con otro número)',
  '• ascender @persona, degradar @persona, expulsar @persona',
  '• agregar 573001234567 (alguien que no permite que lo agreguen)',
  '• al final, quítame de administrador y envía "sin admin"',
].join('\n')

/**
 * Register the handlers. `core` and `baileys` are the modules of the version under test.
 * `where` is `carpeta`, `sqlite` or `cifrada`; `old` limits the bot to what the published version has.
 */
export function wireLiveTest({ bot, provider, core, baileys, results, where, session = 'live', old = false, imported = false, pairing = 'qr', activeFile, stillClosedMs = 20_000 }) {
  const startedAt = Date.now()
  const key = `${where}:${session}`
  // Chat ids, so the file lives with the sessions and not with the results.
  const active = new Set(activeFile && existsSync(activeFile) ? JSON.parse(readFileSync(activeFile, 'utf8')) : [])
  const activate = (chatId) => {
    if (active.has(chatId)) return
    active.add(chatId)
    if (activeFile) writeFileSync(activeFile, JSON.stringify([...active]), { mode: 0o600 })
  }
  const isActive = (ctx) => {
    if (active.has(ctx.from)) return true
    console.log('   Ignorado: envía antes "prueba" en ese chat.')
    return false
  }
  const deletable = new Set()
  let askedToLink = false
  let wasReady = false
  let droppedAt = 0
  let unlinked = false
  const place = (ctx) => (ctx.isGroup ? 'grupo' : 'privado')
  const has = (id) => id in CHECKS
  // Read from the message as it came: `ctx.sender` is already translated to the phone number.
  const cameAsLid = ({ raw, isGroup }) => ((isGroup ? raw?.key?.participant : raw?.key?.remoteJid) ?? '').endsWith('@lid')

  bot.on('qr', (payload) => {
    askedToLink = true
    if (unlinked && has(`desvincular.${where}`)) results.mark(`desvincular.${where}`)
    if (pairing === 'codigo') console.log(`\n🔑 Código para el teléfono: ${typeof payload === 'string' ? payload : payload?.authPayload ?? payload}\n`)
    else console.log('\n📱 Escanea el QR: WhatsApp → Dispositivos vinculados\n')
  })

  bot.on('connection', (update) => {
    if (update.state === 'ready') {
      const before = results.data.sessions[key]
      if (askedToLink) {
        results.mark(old ? 'anterior.vincular' : pairing === 'codigo' ? 'codigo' : 'qr')
      } else if (!wasReady) {
        if (imported) results.mark(`importar.${where}`)
        else if (before) {
          if (before.old && !old) results.mark('version.subir')
          else if (!before.old && old) results.mark('version.volver')
          else if (!old) results.mark(`reinicio.${where}`)
        }
      }
      if (wasReady && droppedAt && !askedToLink && !old) results.mark('red')
      results.change((data) => {
        const kept = askedToLink ? undefined : data.sessions[key]
        data.sessions[key] = { since: kept?.since ?? Date.now(), old }
      })
      wasReady = true
      droppedAt = 0
      unlinked = false
      askedToLink = false
      console.log('🟢 Conectado. Envía "prueba" desde el otro teléfono.')
      return
    }
    if (update.state !== 'closed') return
    console.log(`🔴 Conexión cerrada: ${update.reason ?? 'sin motivo'} ${update.detail?.code ?? ''}`)
    if (!wasReady) return
    droppedAt = Date.now()
    if (update.reason === 'sessionInvalid') unlinked = true
    if (update.reason === 'sessionTakenOver') {
      const closedAt = droppedAt
      console.log(`⏳ Otro bot tomó la sesión. No detengas este: compruebo ${Math.round(stillClosedMs / 1000)} segundos que no vuelva a conectarse.`)
      setTimeout(() => {
        const stayed = droppedAt === closedAt
        if (!old) results.mark('toma', stayed, stayed ? undefined : 'volvió a conectarse')
      }, stillClosedMs).unref?.()
    }
  })

  bot.on('error', ({ error }) => console.error(`⚠️ Error del bot: ${error?.name ?? 'Error'}`))

  bot.on('status', ({ status, error }) => {
    if (old) return
    if (status === 'delivered') results.mark('entregado')
    if (status === 'read') { results.mark('entregado'); results.mark('leido') }
    if (status === 'failed') console.log(`⚠️ WhatsApp rechazó un envío (${error?.code ?? 'sin código'})`)
  })
  bot.on('poll', (vote) => {
    if (!old && vote.options.some((option) => option.votes > 0)) results.mark('encuesta')
  })
  bot.on('message-deleted', ({ ref }) => { if (!old && deletable.has(ref.id)) results.mark('borrado') })
  bot.on('group', ({ action }) => console.log(`👥 Cambio en el grupo: ${action}`))

  // What reaches the bot, without text or ids: tells "it never arrived" from "it was ignored".
  provider.onEvent((event) => {
    if (event.kind !== 'message' && event.kind !== 'interaction') return
    const { chat, fromMe, type } = event.message ?? event.interaction
    const why = fromMe ? ': ignorado, sale del número del bot (escribe desde otro número)' : ''
    console.log(`📥 ${type ?? 'toque'} en ${chat?.kind === 'dm' ? 'privado' : 'grupo'}${why}`)
  })

  // Only the chats that asked for the test get an answer: nobody else who writes to the number does.
  bot.when('prueba', async (ctx) => {
    activate(ctx.from)
    if (!old) {
      results.mark(`texto.${place(ctx)}`)
      if (cameAsLid(ctx)) results.mark(`lid.${place(ctx)}`)
      if (ctx.timestamp && ctx.timestamp < startedAt - 5000) results.mark('offline')
      const since = results.data.sessions[key]?.since
      if (since && Date.now() - since >= DAY && has(`dia.${where}`)) results.mark(`dia.${where}`)
    }
    await ctx.reply(old ? '👋 Funciona. Esta es la versión publicada: ya puedes detener el bot.' : `👋 Funciona.\n\n${HELP}`)
  })

  /** A command that answers only in the chats that sent `prueba`. */
  const command = (trigger, run) => bot.when(trigger, async (ctx) => {
    if (!isActive(ctx)) return
    await run(ctx)
  })

  if (!old) {
    // Asking for help starts the test in that chat too.
    bot.when('ayuda', async (ctx) => { activate(ctx.from); await ctx.reply(HELP) })
    bot.when('ayuda grupo', async (ctx) => {
      activate(ctx.from)
      if (ctx.isGroup) results.mark('texto.grupo')
      if (ctx.isGroup && cameAsLid(ctx)) results.mark('lid.grupo')
      await ctx.reply(ctx.isGroup ? GROUP_HELP : 'Envíalo dentro del grupo de prueba.')
    })
    command('encuesta', (ctx) => ctx.poll('¿Funciona la encuesta?', ['Sí', 'No']))
    command('botones', (ctx) => ctx.buttons('¿Confirmas el pedido?', [{ id: 'toque:si', title: 'Sí' }, { id: 'toque:no', title: 'No' }]))
    command('enlaces', (ctx) => ctx.buttons('Más información:', [{ id: 'web', title: 'Abrir la web', url: 'https://botmesh.afaya.com.co/' }]))
    command('lista', (ctx) => bot.send(ctx.from, {
      kind: 'list', text: 'Elige del menú', buttonText: 'Ver menú', footer: 'Prueba',
      sections: [
        { title: 'Bebidas', rows: [{ id: 'lista:cafe', title: 'Café', description: 'Recién hecho' }, { id: 'lista:te', title: 'Té' }] },
        { title: 'Postres', rows: [{ id: 'lista:torta', title: 'Torta' }] },
      ],
    }))
    command('copiar', (ctx) => ctx.sendNative('baileys', {
      interactive: { body: 'Tu cupón:', buttons: [{ type: 'copy', title: 'Copiar código', code: 'PRUEBA' }] },
    }))
    command('carrusel', (ctx) => ctx.sendNative('baileys', {
      interactive: {
        body: 'Productos de hoy',
        cards: ['Pan', 'Torta', 'Galletas'].map((name, i) => ({ image: PIXEL, body: name, buttons: [{ type: 'reply', id: `carrusel:${i}`, title: 'Comprar' }] })),
      },
    }))
    command('editar', async (ctx) => {
      const sent = await ctx.reply('Mensaje con un herror')
      await new Promise((done) => { setTimeout(done, 2000) })
      await ctx.edit(sent.ref, 'Mensaje corregido')
    })
    command(/^(toque|lista|carrusel):/, async (ctx) => {
      if (!ctx.interaction) { await ctx.reply('Eso llegó como texto, no como un toque.'); return }
      const kind = ctx.interaction.data.split(':')[0]
      results.mark(kind === 'toque' ? `toque.${place(ctx)}` : `toque.${kind}`)
      await ctx.reply('✅ Toque recibido.')
    })
    command(/^(ok|mal)\s/i, async (ctx) => {
      const [verdict, view, device] = ctx.body.trim().toLowerCase().split(/\s+/)
      if (!VIEWS.includes(view) || !DEVICES.includes(device)) { await ctx.reply('Escríbelo así: ok botones android'); return }
      results.mark(`vista.${view}.${device}.${place(ctx)}`, verdict === 'ok')
      await ctx.reply('📝 Anotado.')
    })

    // Group administration: whoever asks must be an admin too.
    const groupCommand = (trigger, run) => command(trigger, async (ctx) => {
      if (!ctx.isGroup) { await ctx.reply('Úsalo dentro del grupo de prueba.'); return }
      try {
        if (!(await provider.groups.getAdmins(ctx.from)).includes(ctx.sender)) { await ctx.reply('Solo para administradores del grupo.'); return }
        await ctx.reply(await run(ctx))
      } catch (error) {
        if (!(error instanceof baileys.GroupRequestError)) throw error
        console.log(`⚠️ WhatsApp rechazó la operación (${error.code})`)
        await ctx.reply(`WhatsApp lo rechazó (${error.code}). Si soy administrador, es un fallo.`)
      }
    })
    const summary = (id, people) => {
      if (people.length && people.every((p) => p.ok)) results.mark(id)
      else console.log(`⚠️ ${CHECKS[id]}: rechazado (${people.map((p) => p.code ?? 'sin código').join(', ')})`)
      return people.map((p) => (p.ok ? '✅ Hecho' : `❌ Rechazado (${p.code ?? 'sin código'})`)).join('\n') || 'No había nadie.'
    }
    groupCommand('grupo', async (ctx) => {
      const info = await provider.groups.info(ctx.from)
      results.mark('grupo.info')
      return `${info.size} miembros, ${info.members.filter((m) => m.role !== 'member').length} administradores.`
    })
    groupCommand('enlace grupo', async (ctx) => {
      const link = await provider.groups.inviteLink(ctx.from)
      results.mark('grupo.enlace')
      return link
    })
    groupCommand('cerrar grupo', async (ctx) => {
      await provider.groups.setSettings(ctx.from, { onlyAdminsSend: true })
      results.mark('grupo.cerrar')
      return '🔒 Solo escriben los administradores.'
    })
    groupCommand('abrir grupo', async (ctx) => {
      await provider.groups.setSettings(ctx.from, { onlyAdminsSend: false })
      results.mark('grupo.abrir')
      return '🔓 Escriben todos.'
    })
    groupCommand('sin admin', async (ctx) => {
      try {
        await provider.groups.setSettings(ctx.from, { onlyAdminsSend: true })
      } catch (error) {
        if (!(error instanceof baileys.GroupRequestError)) throw error
        results.mark('grupo.sin-admin', true, `código ${error.code}`)
        return '✅ WhatsApp lo rechazó, como debe ser.'
      }
      await provider.groups.setSettings(ctx.from, { onlyAdminsSend: false })
      return 'Todavía soy administrador: quítame primero.'
    })
    groupCommand('solicitudes', async (ctx) => {
      const waiting = (await provider.groups.joinRequests(ctx.from)).map((request) => request.userId)
      return waiting.length ? summary('grupo.solicitudes', await provider.groups.approveJoin(ctx.from, waiting)) : 'No hay solicitudes.'
    })
    for (const [word, method] of [['ascender', 'promote'], ['degradar', 'demote'], ['expulsar', 'removeParticipants']]) {
      groupCommand(new RegExp(`^${word}\\b`, 'i'), async (ctx) => {
        const people = [...(ctx.mentions ?? [])]
        return people.length ? summary(`grupo.${word}`, await provider.groups[method](ctx.from, people)) : `Menciona a la persona: ${word} @persona`
      })
    }
    groupCommand(/^agregar\s+\+?[\d\s-]{6,}$/i, async (ctx) => {
      const [person] = await provider.groups.addParticipants(ctx.from, [baileys.toJid(ctx.body.replace(/\D/g, ''))])
      if (person?.code === 403) results.mark('grupo.403')
      return person?.ok ? 'Entró: para esta prueba hace falta alguien que no lo permita.' : `Rechazado (${person?.code ?? 'sin código'}).`
    })

    bot.onMessage(async (ctx) => {
      if (!isActive(ctx)) return
      if (baileys.isEditedMessage(ctx)) {
        results.mark('edicion')
        await ctx.reply('✏️ Edición recibida.')
        return
      }
      if (ctx.type === 'image' || ctx.type === 'voice') {
        const id = ctx.type === 'image' ? 'foto' : 'voz'
        try {
          const media = await core.loadMediaOf(ctx, { throwOnError: true })
          if (!media?.buffer.length) throw new Error('empty')
          results.mark(id)
          await ctx.reply(`✅ ${id === 'foto' ? 'Foto' : 'Nota de voz'} descargada (${Math.round(media.buffer.length / 1024)} KiB).`)
        } catch (error) {
          results.mark(id, false, error?.name)
          await ctx.reply('❌ No la pude descargar.')
        }
        return
      }
      deletable.add(ctx.ref.id)
    })
  }
}

// ---------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------

/** Files and bytes under a path. Only sizes: nothing is opened. */
function sizeOf(path) {
  if (!existsSync(path)) return { files: 0, bytes: 0 }
  const stat = statSync(path)
  if (!stat.isDirectory()) return { files: 1, bytes: stat.size }
  return readdirSync(path).map((name) => sizeOf(join(path, name)))
    .reduce((sum, one) => ({ files: sum.files + one.files, bytes: sum.bytes + one.bytes }), { files: 0, bytes: 0 })
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      guia: { type: 'boolean' }, informe: { type: 'boolean' }, anterior: { type: 'boolean' },
      importar: { type: 'boolean' }, codigo: { type: 'boolean' },
      store: { type: 'string', default: 'carpeta' }, session: { type: 'string', default: 'live' },
    },
  })
  const results = new Results(join(STATE, 'results.json'))
  if (args.guia) { console.log(GUIDE); return }
  if (args.informe) { console.log(results.report()); return }

  const { store: where, session, anterior: old = false } = args
  if (!['carpeta', 'sqlite', 'cifrada'].includes(where)) throw new Error('--store es carpeta, sqlite o cifrada')
  if (!/^[a-z0-9-]+$/.test(session)) throw new Error('--session solo admite letras minúsculas, números y guiones')
  if (old && where !== 'carpeta') throw new Error('La versión publicada solo usa carpeta')
  if (args.importar && where === 'carpeta') throw new Error('--importar va con --store sqlite o --store cifrada')
  mkdirSync(SESSIONS, { recursive: true })

  const oldRequire = createRequire(join(STATE, 'anterior', 'package.json'))
  const load = (name, path) => import(pathToFileURL(old ? oldRequire.resolve(name) : resolve(PACKAGE, path)).href)
  const core = await load('@botmesh/core', '../core/lib/index.js')
  const baileys = await load('@botmesh/baileys', 'lib/index.js')

  let sessionStore
  let database
  const databaseFile = join(SESSIONS, `${where}.db`)
  if (where !== 'carpeta') {
    const { SQLiteStore } = await import(pathToFileURL(resolve(PACKAGE, '../sqlite-store/lib/index.js')).href)
    database = new SQLiteStore({ file: databaseFile })
    await database.start()
    sessionStore = database.sessions()
    if (where === 'cifrada') {
      const keyFile = join(SESSIONS, 'cifrada.key')
      if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' })
      sessionStore = baileys.encryptSessionStore(sessionStore, readFileSync(keyFile))
    }
    if (args.importar) {
      const { records } = await baileys.importSession({ sessionStore, session, sessionsDir: SESSIONS })
      console.log(`📦 Sesión copiada (${records} registros). No vuelvas a usar la carpeta "${session}".`)
    }
  }

  let phone
  if (args.codigo) {
    const input = createInterface({ input: process.stdin, output: process.stdout })
    phone = (await input.question('Número del bot, con código de país: ')).trim()
    input.close()
    if (!phone) throw new Error('Hace falta el número para vincular con código')
  }

  const provider = new baileys.BaileysProvider({
    session,
    ...(sessionStore ? { sessionStore } : { sessionsDir: SESSIONS }),
    ...(phone ? { pairingPhoneNumber: phone } : { qr: { terminal: true, small: true } }),
    ...(!old && { interactive: 'native' }),
    markOnlineOnConnect: false,
    ignoreNewsletters: true,
    ignoreBroadcasts: true,
  })
  const bot = new core.Bot({ provider })
  wireLiveTest({ bot, provider, core, baileys, results, where, session, old, imported: args.importar, activeFile: join(SESSIONS, 'chats.json'), pairing: phone ? 'codigo' : 'qr' })

  const measure = () => {
    const size = sizeOf(where === 'carpeta' ? join(SESSIONS, session) : databaseFile)
    results.change((data) => { data.sizes.push({ at: new Date().toISOString(), session: `${where}:${session}`, ...size }) })
  }
  const timer = setInterval(measure, 60 * 60 * 1000)

  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    console.log('\n🛑 Deteniendo...')
    clearInterval(timer)
    await bot.stop()
    await database?.stop()
    measure()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  console.log(`🚀 Versión ${old ? 'publicada' : 'nueva'}, sesión "${session}" en ${where}. Ctrl+C para detener.`)
  await bot.start()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`)
    process.exit(1)
  })
}
