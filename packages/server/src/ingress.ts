import { BodyAbortedError, BodyTimeoutError, BodyTooLargeError, BodyUnavailableError } from './errors.js'
import type { Ingress, IngressLogger, IngressOptions, IngressRequest, IngressResponse, IngressRoute } from './types.js'

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
export const DEFAULT_BODY_TIMEOUT_MS = 10_000
export const DEFAULT_INGEST_TIMEOUT_MS = 10_000
export const DEFAULT_MAX_CONCURRENT = 64
export const DEFAULT_MAX_READING = 256

const noop = () => {}
const silentLogger: IngressLogger = { warn: noop, error: noop }

const TIMEOUT = Symbol('timeout')
const EVICTED = Symbol('evicted')
const TOO_LARGE = 'webhook lost: body too large — raise maxBodyBytes on this route, or stop the platform from embedding media in the webhook'

/** `{ provider: id }` when the provider names itself. */
function providerId(route: IngressRoute): { provider?: string } {
  const id = (route.provider as { id?: unknown }).id
  return typeof id === 'string' ? { provider: id } : {}
}

/** Strip a trailing slash (except for `/`). */
export function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

function text(status: number, body: string, extra?: Partial<IngressResponse>): IngressResponse {
  return { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, body, ...extra }
}

function json(status: number, value: unknown): IngressResponse {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body: JSON.stringify(value) }
}

/** A final HTTP status: 1xx codes are informational and cannot end a response. */
function isStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 200 && value <= 599
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return !!value && (typeof value === 'object' || typeof value === 'function') && typeof (value as { then?: unknown }).then === 'function'
}

function positive(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new TypeError(`@botmesh/server: ${name} must be a positive number`)
  return value
}

/** Largest delay `setTimeout` honours; anything above is silently clamped to 1 ms. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

function timeoutMs(name: string, value: number | undefined, fallback: number): number {
  const ms = positive(name, value, fallback)
  if (ms > MAX_TIMEOUT_MS) throw new TypeError(`@botmesh/server: ${name} must be at most ${MAX_TIMEOUT_MS} ms (about 24.8 days)`)
  return ms
}

// RFC 9110 token for header names; values may not contain CR, LF or NUL (nor other controls but HTAB).
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/

/**
 * Framing and hop-by-hop headers the adapters own: letting `ingest()` set them would produce a
 * second `Content-Length`, or one that contradicts `Transfer-Encoding`, which clients reject.
 */
const RESERVED_HEADERS = new Set([
  'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade',
  'proxy-connection', 'te', 'trailer',
])

/** Valid, non-reserved headers from an `ingest()` result, with lowercase names (they replace ours). */
function resultHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers || typeof headers !== 'object') return out
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value !== 'string' || !HEADER_NAME.test(name) || !HEADER_VALUE.test(value)) continue
    const key = name.toLowerCase()
    if (!RESERVED_HEADERS.has(key)) out[key] = value
  }
  return out
}

/** Map whatever `ingest` returned to a response. */
function fromIngestResult(result: unknown): IngressResponse {
  if (isStatus(result)) return text(result, '')
  if (result && typeof result === 'object') {
    const { status, body, headers } = result as { status?: unknown; body?: unknown; headers?: unknown }
    const code = isStatus(status) ? status : 200
    const extraHeaders = resultHeaders(headers)
    let res: IngressResponse
    if (body === undefined || body === null) res = text(code, '')
    else if (typeof body === 'string') res = text(code, body)
    else res = json(code, body)
    res.headers = { ...res.headers, ...extraHeaders }
    return res
  }
  return text(200, '')
}

function contentLength(headers: IngressRequest['headers']): number | undefined {
  const raw = headers['content-length']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined
  return Number(value)
}

/**
 * Build the framework-neutral ingress. Adapters (`createNodeHandler`,
 * `expressIngress`, `fastifyIngress`, `honoIngress`, `createFetchHandler`)
 * translate their request into an {@link IngressRequest} and write back the
 * {@link IngressResponse}.
 *
 * @example
 * ```ts
 * const ingress = createIngress({
 *   routes: [
 *     { path: '/webhook/whatsapp', provider: cloudApi },
 *     { path: '/webhook/telegram', provider: telegram, body: 'text' },
 *   ],
 *   bot,
 * })
 * createServer(createNodeHandler(ingress)).listen(3000)
 * ```
 */
export function createIngress(options: IngressOptions): Ingress {
  if (!options || typeof options !== 'object') throw new TypeError('@botmesh/server: createIngress() needs an options object: createIngress({ routes: [{ path, provider }] })')
  if (!Array.isArray(options.routes)) throw new TypeError('@botmesh/server: options.routes must be an array of { path, provider } (use [] for health endpoints only)')
  if (options.bot !== undefined && typeof options.bot?.getConnectionState !== 'function') {
    throw new TypeError('@botmesh/server: bot must have a getConnectionState() method (pass the Bot instance)')
  }
  if (options.readiness !== undefined && typeof options.readiness !== 'function') {
    throw new TypeError('@botmesh/server: readiness must be a function returning a boolean or a Promise<boolean>')
  }
  const maxBodyBytes = positive('maxBodyBytes', options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES)
  const bodyTimeoutMs = timeoutMs('bodyTimeoutMs', options.bodyTimeoutMs, DEFAULT_BODY_TIMEOUT_MS)
  const ingestTimeoutMs = timeoutMs('ingestTimeoutMs', options.ingestTimeoutMs, DEFAULT_INGEST_TIMEOUT_MS)
  const maxConcurrent = positive('maxConcurrent', options.maxConcurrent, DEFAULT_MAX_CONCURRENT)
  const maxReading = positive('maxReading', options.maxReading, DEFAULT_MAX_READING)
  const logger = options.logger ?? silentLogger
  const healthPath = options.healthPath === false ? undefined : normalizePath(options.healthPath ?? '/healthz')
  const readyPath = options.readyPath === false ? undefined : normalizePath(options.readyPath ?? '/readyz')

  const routes = new Map<string, IngressRoute>()
  const reserved = new Set([healthPath, readyPath].filter((p): p is string => !!p))
  for (const p of reserved) if (!p.startsWith('/')) throw new TypeError(`@botmesh/server: health path "${p}" must start with "/"`)
  if (healthPath !== undefined && healthPath === readyPath) throw new TypeError(`@botmesh/server: duplicate path "${healthPath}" (healthPath and readyPath must differ)`)
  for (const [index, route] of options.routes.entries()) {
    if (!route || typeof route !== 'object') throw new TypeError(`@botmesh/server: routes[${index}] must be an object { path, provider }`)
    if (typeof route.path !== 'string' || !route.path.startsWith('/')) {
      throw new TypeError(`@botmesh/server: route path "${String(route.path)}" must start with "/"`)
    }
    if (typeof route.provider?.ingest !== 'function') {
      throw new TypeError(`@botmesh/server: provider for "${route.path}" has no ingest() — socket providers (Baileys, Discord gateway) need no ingress`)
    }
    if (route.body !== undefined && route.body !== 'buffer' && route.body !== 'text') {
      throw new TypeError(`@botmesh/server: body of "${route.path}" must be 'buffer' or 'text', got ${JSON.stringify(route.body)}`)
    }
    if (route.maxBodyBytes !== undefined) positive(`maxBodyBytes of "${route.path}"`, route.maxBodyBytes, 0)
    const path = normalizePath(route.path)
    if (routes.has(path) || reserved.has(path)) throw new TypeError(`@botmesh/server: duplicate path "${path}"`)
    routes.set(path, route)
  }
  const paths = Object.freeze([...routes.keys(), ...reserved])

  let inflight = 0
  let ingesting = 0
  /** Bodies being received, oldest first: call one to give up on it. The sender is not authenticated yet. */
  const reading = new Set<() => void>()
  let closing = false
  const idleWaiters = new Set<() => void>()
  const release = () => {
    inflight--
    if (inflight === 0) for (const w of [...idleWaiters]) w()
  }

  /** The bot's connection state, or undefined when there is no bot or reading it threw. */
  function connectionState(): string | undefined {
    if (!options.bot) return undefined
    try { return String(options.bot.getConnectionState()) }
    catch (err) {
      logger.warn({ errName: errName(err) }, 'ingress could not read the bot connection state')
      return undefined
    }
  }

  async function isReady(): Promise<boolean> {
    if (closing) return false
    if (options.bot && connectionState() !== 'ready') return false
    if (options.readiness) {
      try { return (await options.readiness()) === true }
      catch (err) {
        logger.warn({ errName: errName(err) }, 'ingress readiness check failed')
        return false
      }
    }
    return true
  }

  async function readiness(): Promise<IngressResponse> {
    const ready = await isReady()
    const body: Record<string, unknown> = { status: ready ? 'ready' : 'not_ready' }
    const connection = connectionState()
    if (connection !== undefined) body.connection = connection
    if (closing) body.draining = true
    return json(ready ? 200 : 503, body)
  }

  async function webhook(req: IngressRequest, path: string, route: IngressRoute): Promise<IngressResponse> {
    const method = req.method.toUpperCase()
    const allow = route.provider.verifyChallenge ? 'GET, HEAD, POST' : 'POST'
    if ((method === 'GET' || method === 'HEAD') && route.provider.verifyChallenge) {
      const challenge = await route.provider.verifyChallenge(Object.fromEntries(req.query))
      if (typeof challenge !== 'string') {
        logger.warn({ method, path, status: 403 }, 'webhook verification rejected')
        return text(403, '')
      }
      logger.info?.({ method, path, status: 200 }, 'webhook verification accepted')
      return text(200, challenge)
    }
    if (method !== 'POST') return text(405, '', { headers: { allow, 'content-type': 'text/plain; charset=utf-8' } })

    if (closing) return text(503, 'shutting down', { headers: { 'retry-after': '1', 'content-type': 'text/plain; charset=utf-8' }, closeConnection: true })
    if (ingesting >= maxConcurrent) return busy(method, path)
    const limit = route.maxBodyBytes ?? maxBodyBytes
    const declared = contentLength(req.headers)
    if (declared !== undefined && declared > limit) {
      logger.error({ method, path, status: 413, bytes: declared, limit, ...providerId(route) }, TOO_LARGE)
      return text(413, 'payload too large', { closeConnection: true })
    }

    inflight++
    let released = false
    let holdsIngest = false
    const done = () => {
      if (released) return
      released = true
      if (holdsIngest) ingesting--
      release()
    }
    const started = Date.now()
    try {
      let raw: Buffer
      try {
        const body = await receive(req, limit)
        if (body === EVICTED) {
          done()
          logger.warn({ method, path, status: 408, maxReading }, 'webhook dropped: too many bodies being received and this one was the oldest')
          return text(408, 'request timeout', { closeConnection: true })
        }
        raw = body
      } catch (err) {
        done()
        return bodyFailure(err, method, path, limit, route)
      }
      if (ingesting >= maxConcurrent) {
        done()
        return busy(method, path)
      }
      ingesting++
      holdsIngest = true
      let result: unknown
      try {
        const query = req.rawQuery ?? req.query.toString()
        result = route.provider.ingest!(route.body === 'text' ? raw.toString('utf8') : raw, req.headers, query ? `${path}?${query}` : path)
      } catch (err) {
        done()
        return ingestFailure(err, method, path)
      }
      if (isPromiseLike(result)) {
        // The slot is held until the ingest really settles, even past the timeout.
        const settled = Promise.resolve(result)
        settled.then(done, done)
        let timer: NodeJS.Timeout | undefined
        const timeout = new Promise<typeof TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ingestTimeoutMs) })
        try {
          result = await Promise.race([settled, timeout])
        } catch (err) {
          return ingestFailure(err, method, path)
        } finally {
          clearTimeout(timer)
        }
        if (result === TIMEOUT) {
          logger.error({ method, path, status: 503, timeoutMs: ingestTimeoutMs }, 'webhook ingest timed out')
          return text(503, 'timeout', { headers: { 'retry-after': '1', 'content-type': 'text/plain; charset=utf-8' } })
        }
      } else {
        done()
      }
      const res = fromIngestResult(result)
      logger.debug?.({ method, path, status: res.status, bytes: raw.length, durationMs: Date.now() - started }, 'webhook ingested')
      return res
    } catch (err) {
      done()
      throw err
    }
  }

  /**
   * Read the body. Past `maxReading` the oldest unfinished one is dropped: real platforms send
   * theirs in milliseconds, so slow connections evict each other instead of blocking everyone.
   */
  async function receive(req: IngressRequest, limit: number): Promise<Buffer | typeof EVICTED> {
    let evict!: () => void
    const evicted = new Promise<typeof EVICTED>((resolve) => { evict = () => { reading.delete(evict); resolve(EVICTED) } })
    if (reading.size >= maxReading) {
      const [oldest] = reading
      oldest?.()
    }
    reading.add(evict)
    try {
      return await Promise.race([req.readBody(limit, bodyTimeoutMs), evicted])
    } finally {
      reading.delete(evict)
    }
  }

  function busy(method: string, path: string): IngressResponse {
    logger.warn({ method, path, status: 503, ingesting }, 'webhook rejected: concurrency limit reached')
    return text(503, 'busy', { headers: { 'retry-after': '1', 'content-type': 'text/plain; charset=utf-8' } })
  }

  function bodyFailure(err: unknown, method: string, path: string, limit: number, route: IngressRoute): IngressResponse {
    if (err instanceof BodyTooLargeError) {
      logger.error({ method, path, status: 413, limit, ...providerId(route) }, TOO_LARGE)
      return text(413, 'payload too large', { closeConnection: true })
    }
    if (err instanceof BodyTimeoutError) {
      logger.warn({ method, path, status: 408, timeoutMs: err.timeoutMs }, 'webhook rejected: body timeout')
      return text(408, 'request timeout', { closeConnection: true })
    }
    if (err instanceof BodyUnavailableError) {
      logger.error({ method, path, status: 500 }, 'raw body unavailable — mount the ingress before any body parser (express.json(), etc.)')
      return text(500, 'raw body unavailable')
    }
    if (err instanceof BodyAbortedError) {
      logger.debug?.({ method, path, status: 400 }, 'client aborted the webhook body')
      return text(400, '', { closeConnection: true })
    }
    logger.error({ method, path, status: 400, errName: errName(err) }, 'failed to read webhook body')
    return text(400, '', { closeConnection: true })
  }

  function ingestFailure(err: unknown, method: string, path: string): IngressResponse {
    // Only the error class is logged: messages (e.g. JSON.parse) can quote the body.
    if (err instanceof SyntaxError) {
      logger.warn({ method, path, status: 400, errName: errName(err) }, 'webhook body could not be parsed')
      return text(400, '')
    }
    logger.error({ method, path, status: 500, errName: errName(err) }, 'webhook ingest failed')
    return text(500, '')
  }

  return {
    paths,
    get inflight() { return inflight },
    get closing() { return closing },
    matches: (path) => {
      const p = normalizePath(path)
      return routes.has(p) || reserved.has(p)
    },
    isReady,
    async handle(req) {
      const path = normalizePath(req.path)
      const method = req.method.toUpperCase()
      if (path === healthPath || path === readyPath) {
        if (method !== 'GET' && method !== 'HEAD') return text(405, '', { headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' } })
        return path === healthPath ? json(200, { status: 'ok' }) : readiness()
      }
      const route = routes.get(path)
      if (!route) return undefined
      try {
        return await webhook(req, path, route)
      } catch (err) {
        logger.error({ method, path, status: 500, errName: errName(err) }, 'webhook handling failed')
        return text(500, '')
      }
    },
    close(opts) {
      const limit = opts?.timeoutMs
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0 || limit > MAX_TIMEOUT_MS)) {
        return Promise.reject(new TypeError(`@botmesh/server: close() timeoutMs must be a number between 0 and ${MAX_TIMEOUT_MS}`))
      }
      closing = true
      if (inflight === 0) return Promise.resolve()
      return new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | undefined
        const finish = () => { clearTimeout(timer); idleWaiters.delete(finish); resolve() }
        idleWaiters.add(finish)
        if (limit !== undefined) timer = setTimeout(finish, limit)
      })
    },
  }
}

function errName(err: unknown): string {
  if (err instanceof Error) return err.name
  return typeof err
}
