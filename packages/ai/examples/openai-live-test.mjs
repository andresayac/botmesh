/**
 * Live test of the OpenAI provider with a real account: tools over the Responses API, the
 * replay of the reasoning between steps, plain text over Chat Completions, streaming and the
 * token cap. Run it from the repo root, after `pnpm build`:
 *
 *   node packages/ai/examples/openai-live-test.mjs
 *
 * It costs well under one US cent with `gpt-6-luna`, the default model. The key is read from
 * OPENAI_API_KEY or typed without showing it, only ever goes to api.openai.com, and is never
 * printed nor saved. The conversations are invented; the report goes to
 * `packages/ai/.live-test/` (ignored by git).
 */

import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPORT = join(PACKAGE, '.live-test', 'openai.json')
const REPLY_MS = 120_000
/** USD per million tokens (input, output), for the estimate shown at the end. */
const PRICES = { 'gpt-6-luna': [0.1, 0.5] }

const HELP = `
Prueba de @botmesh/ai con una cuenta real de OpenAI.

  node packages/ai/examples/openai-live-test.mjs [--modelo gpt-6-luna]

La clave se lee de OPENAI_API_KEY; si no está, la pide sin mostrarla. No se guarda.
`

// ---------------------------------------------------------------------------------------------
// The key
// ---------------------------------------------------------------------------------------------

/** Read a line without echoing it. */
function askHidden(question) {
  process.stdout.write(question)
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() })
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true })
  return new Promise((resolveKey) => {
    let answer = ''
    rl.once('line', (line) => { answer = line.trim(); rl.close() })
    rl.once('SIGINT', () => rl.close())
    rl.once('close', () => { process.stdout.write('\n'); resolveKey(answer) })
  })
}

let key = ''
/** OpenAI's own errors quote part of the key and the organization: neither may be shown or saved. */
const redact = (value) => {
  const text = String(value)
  return (key ? text.replaceAll(key, '[clave]') : text)
    .replace(/sk-[\w*.-]+/g, '[clave]')
    .replace(/\b(org|proj)[-_][\w-]{6,}/g, '[$1]')
}

// ---------------------------------------------------------------------------------------------
// What travels to OpenAI
// ---------------------------------------------------------------------------------------------

const requests = []

/** Wrap `fetch` to note the shape of each request and answer; never the headers. */
function recordRequests() {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    const entry = {
      path: url.pathname,
      stream: body.stream === true,
      store: body.store,
      effort: body.reasoning?.effort ?? body.reasoning_effort,
      cap: body.max_output_tokens ?? body.max_completion_tokens,
      tools: body.tools?.length ?? 0,
      input: (body.input ?? body.messages ?? []).map((i) => i.type ?? i.role),
      sealed: (body.input ?? []).filter((i) => i.type === 'reasoning' && i.encrypted_content).length,
    }
    requests.push(entry)
    const started = Date.now()
    const res = await original(input, init)
    entry.status = res.status
    entry.ms = Date.now() - started
    if (!entry.stream || !res.ok) {
      const answer = await res.clone().json().catch(() => ({}))
      entry.output = answer.output?.map((i) => (i.phase ? `${i.type}:${i.phase}` : i.type))
      entry.finish = answer.incomplete_details?.reason ?? answer.status ?? answer.choices?.[0]?.finish_reason
      entry.usage = answer.usage && {
        input: answer.usage.input_tokens ?? answer.usage.prompt_tokens,
        output: answer.usage.output_tokens ?? answer.usage.completion_tokens,
        reasoning: (answer.usage.output_tokens_details ?? answer.usage.completion_tokens_details)?.reasoning_tokens,
      }
      if (answer.error) entry.error = { code: answer.error.code ?? answer.error.type, message: redact(answer.error.message) }
    }
    return res
  }
}

// ---------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------

const RESPONSES = '/v1/responses'
const CHAT = '/v1/chat/completions'
const PERSONA = 'Eres el asistente de una tienda de prueba. Contesta en una sola frase. ' +
  'Los datos de clientes y pedidos salen siempre de las herramientas: nunca los inventes. ' +
  'Copia los códigos tal como te los da la herramienta.'

function must(condition, message) {
  if (!condition) throw new Error(message)
}

/** A code the model cannot guess: it can only come from the tool. */
const newCode = () => `K${randomInt(1000, 10_000)}QX`
const mentions = (text, code) => text.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(code)

const string = (description) => ({ type: 'string', description })
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false })

function checks({ aiPlugin, resolveProvider, createTestBot, model }) {
  /** A bot that answers on a mock channel, with the errors the plugin only logs. */
  async function withBot(options, run) {
    const problems = []
    const note = (fields, message) => { problems.push(fields?.err?.message ?? message ?? String(fields)) }
    const quiet = () => {}
    const logger = { trace: quiet, debug: quiet, info: quiet, warn: note, error: note, fatal: note, child: () => logger }
    const t = await createTestBot({ logger })
    try {
      t.bot.plug(aiPlugin({ provider: 'openai', model, persona: PERSONA, humanizeTyping: false, ...options }))
      const say = async (text) => {
        const before = t.chat.replies().length
        await t.chat.send(text)
        const limit = Date.now() + REPLY_MS
        while (t.chat.replies().length === before && Date.now() < limit) await new Promise((r) => setTimeout(r, 50))
        const reply = t.chat.replies()[before]
        must(!problems.length, problems.join(' | '))
        must(reply, 'el bot no contestó')
        return reply
      }
      return await run(say)
    } finally {
      await t.bot.stop()
    }
  }

  const code = newCode()
  const pickup = newCode()
  return [
    {
      id: 'herramienta',
      title: 'El bot usa una herramienta y recuerda la respuesta',
      api: RESPONSES,
      async run() {
        let ran = 0
        const tools = {
          buscar_pedido: {
            description: 'Devuelve el código de recogida de un pedido.',
            schema: object({ numero: string('Número del pedido'), tienda: string('Tienda, solo si el cliente la dice') }, ['numero']),
            handler: () => { ran++; return { codigo_recogida: code } },
          },
        }
        return withBot({ effort: 'low', tools }, async (say) => {
          const first = await say('¿Cuál es el código de recogida del pedido 1042?')
          must(ran > 0, `contestó sin usar la herramienta: ${first}`)
          must(mentions(first, code), `la respuesta no trae el código de la herramienta: ${first}`)
          const second = await say('Repíteme ese código, por favor.')
          must(mentions(second, code), `no recordó el código: ${second}`)
          return [first, second]
        })
      },
    },
    {
      id: 'dos-pasos',
      title: 'Dos herramientas seguidas, razonando entre medias',
      api: RESPONSES,
      async run(sent) {
        const order = []
        const tools = {
          buscar_cliente: {
            description: 'Busca un cliente por su nombre y devuelve su id.',
            schema: object({ nombre: string('Nombre del cliente') }, ['nombre']),
            handler: () => { order.push('cliente'); return { cliente_id: 'C-77' } },
          },
          ver_ultimo_pedido: {
            description: 'Devuelve el último pedido de un cliente. Necesita el id que da buscar_cliente.',
            schema: object({ cliente_id: string('Id del cliente, por ejemplo C-12') }, ['cliente_id']),
            handler: ({ cliente_id: id }) => {
              order.push('pedido')
              return id === 'C-77' ? { codigo_recogida: pickup } : { error: 'cliente desconocido' }
            },
          },
        }
        const reply = await withBot({ effort: 'medium', tools }, (say) => say('Soy Ana de Prueba. ¿Qué código de recogida tiene mi último pedido?'))
        must(order.includes('cliente') && order.includes('pedido'), `no usó las dos herramientas (${order.join(', ') || 'ninguna'}): ${reply}`)
        must(mentions(reply, pickup), `la respuesta no trae el código de la herramienta: ${reply}`)
        const reasoned = sent().some((r) => r.output?.includes('reasoning'))
        const replayed = sent().some((r) => r.sealed > 0)
        must(!reasoned || replayed, 'el modelo razonó, pero su razonamiento cifrado no se reenvió')
        return [reply, reasoned ? 'razonamiento reenviado' : 'el modelo no razonó: el reenvío queda sin comprobar']
      },
    },
    {
      id: 'sin-herramientas',
      title: 'Una respuesta normal, sin herramientas',
      api: CHAT,
      run: () => withBot({ effort: 'low', persona: 'Contesta en una sola frase corta.' }, async (say) => [await say('Hola, ¿qué día viene después del lunes?')]),
    },
    {
      id: 'streaming',
      title: 'Respuesta por partes en la API nueva',
      api: RESPONSES,
      async run() {
        const provider = await resolveProvider({ provider: 'openai', model, api: 'responses', effort: 'low' })
        let text = ''
        let pieces = 0
        let end
        for await (const piece of provider.stream({
          messages: [{ role: 'user', content: 'Escribe los números del uno al diez, en palabras.' }],
          signal: AbortSignal.timeout(REPLY_MS),
          onStreamEnd: (info) => { end = info },
        })) { text += piece; pieces++ }
        must(text.trim(), 'no llegó texto')
        must(end?.stopReason === 'completed', `terminó con ${end?.stopReason}`)
        must(end.usage?.output > 0, 'no llegó el uso de tokens')
        const last = requests.at(-1)
        last.finish = end.stopReason
        last.usage = end.usage
        return [text, `${pieces} partes`]
      },
    },
    {
      id: 'limite',
      title: 'Una respuesta cortada por el límite de tokens',
      api: RESPONSES,
      async run() {
        const provider = await resolveProvider({ provider: 'openai', model, effort: 'low' })
        const r = await provider.generate({
          messages: [{ role: 'user', content: 'Escribe un cuento de tres párrafos.' }],
          tools: [{ name: 'nada', description: 'No hace nada. No la uses.', parameters: object({}, []) }],
          maxTokens: 64,
          signal: AbortSignal.timeout(REPLY_MS),
        })
        must(r.stopReason === 'max_output_tokens', `terminó con ${r.stopReason}`)
        return [`cortada como se esperaba (${r.stopReason})`]
      },
    },
  ]
}

/** What to do about a problem of the account, which would fail every check alike. */
function accountProblem(sent) {
  const failed = sent.find((r) => r.status >= 400)
  if (!failed) return undefined
  if (failed.status === 401) return 'OpenAI no aceptó la clave. Revisa que esté completa y activa.'
  if (failed.error?.code === 'insufficient_quota') return 'La cuenta no tiene saldo. Añade crédito en la sección de facturación de OpenAI.'
  if (failed.status === 403 || failed.error?.code === 'model_not_found') return 'La cuenta o la clave no tiene acceso a este modelo.'
  return undefined
}

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------

async function main() {
  const { values } = parseArgs({ options: { modelo: { type: 'string', default: 'gpt-6-luna' }, ayuda: { type: 'boolean', short: 'h' } } })
  if (values.ayuda) { console.log(HELP); return 0 }
  const model = values.modelo
  if (!/^gpt-([6-9]|\d{2,})(?!\d)/.test(model)) throw new Error(`--modelo: esta prueba es para GPT-6 o posterior, no para ${model}`)
  if (!existsSync(join(PACKAGE, 'lib', 'index.js'))) throw new Error('Falta compilar: ejecuta antes pnpm build')

  const host = process.env.OPENAI_BASE_URL ? new URL(process.env.OPENAI_BASE_URL).hostname : 'api.openai.com'
  if (host !== 'api.openai.com' && host !== '127.0.0.1') {
    throw new Error(`OPENAI_BASE_URL apunta a ${host}: la clave no se envía allí. Quita esa variable y repite.`)
  }

  key = (process.env.OPENAI_API_KEY ?? '').trim() || await askHidden('Pega tu clave de OpenAI y pulsa Enter (no se verá): ')
  if (!key) throw new Error('Hace falta una clave de OpenAI')
  process.env.OPENAI_API_KEY = key

  recordRequests()
  const [{ aiPlugin, resolveProvider }, { createTestBot }] = await Promise.all([import('@botmesh/ai'), import('@botmesh/core/testing')])

  console.log(`\nModelo: ${model}. Servidor: ${host}\n`)
  const results = []
  for (const check of checks({ aiPlugin, resolveProvider, createTestBot, model })) {
    const from = requests.length
    const sent = () => requests.slice(from)
    const started = Date.now()
    const result = { id: check.id, title: check.title }
    try {
      result.notes = (await check.run(sent)).map(redact)
      must(sent().length > 0, 'no se envió ninguna petición a OpenAI')
      const other = sent().find((r) => !r.path.endsWith(check.api))
      must(!other, `usó ${other?.path} en lugar de ${check.api}`)
      must(check.api !== RESPONSES || sent().every((r) => r.store === false), 'una petición no pidió que no se guardara')
      result.ok = true
    } catch (err) {
      result.ok = false
      result.error = redact(err instanceof Error ? err.message : err)
    }
    result.ms = Date.now() - started
    result.requests = sent()
    results.push(result)
    console.log(`${result.ok ? '✔' : '✘'} ${check.title} (${(result.ms / 1000).toFixed(1)} s)`)
    for (const line of result.ok ? result.notes : [result.error]) console.log(`    ${line}`)
    const problem = accountProblem(sent())
    if (problem) { console.log(`\n${problem} No sigo con las demás pruebas.`); result.stopped = problem; break }
  }

  const usage = requests.reduce((sum, r) => ({
    input: sum.input + (r.usage?.input ?? 0), output: sum.output + (r.usage?.output ?? 0),
  }), { input: 0, output: 0 })
  const price = PRICES[model]
  const usd = price && (usage.input * price[0] + usage.output * price[1]) / 1e6
  const passed = results.filter((r) => r.ok).length
  mkdirSync(dirname(REPORT), { recursive: true })
  writeFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), node: process.version, host, model, passed, usage, usd, results }, null, 2)}\n`)

  console.log(`\nBien: ${passed} de ${results.length}. Tokens: ${usage.input} de entrada y ${usage.output} de salida${usd === undefined ? '' : ` (unos ${usd.toFixed(5)} USD)`}.`)
  console.log('Informe: packages/ai/.live-test/openai.json (sin la clave)')
  return passed === results.length && !results.some((r) => r.stopped) ? 0 : 1
}

try {
  process.exitCode = await main()
} catch (err) {
  console.error(`\n${redact(err instanceof Error ? err.message : err)}`)
  process.exitCode = 1
}
