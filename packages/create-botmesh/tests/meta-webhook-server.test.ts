/** The generated Cloud API webhook server must survive a request target that `new URL()` cannot parse. */
import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scaffold } from '../src/scaffold.js'

const coreLib = fileURLToPath(new URL('../../core/lib/', import.meta.url))
const STUB = `import { MockProvider } from '${pathToFileURL(join(coreLib, 'testing/index.js')).href}'
export class CloudAPIProvider extends MockProvider {
  verifyChallenge() { return null }
  ingest() { return 200 }
}
`

let child: ChildProcess | undefined
let dir: string | undefined
afterEach(async () => {
  if (child && child.exitCode === null) { child.kill(); await new Promise((r) => child!.once('exit', r)) }
  if (dir) await rm(dir, { recursive: true, force: true })
})

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)) })
})
const get = (port: number, path: string) => new Promise<number | string>((resolve) => {
  request({ host: '127.0.0.1', port, path, agent: false }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
    .on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error')).end()
})

describe.skipIf(!existsSync(join(coreLib, 'testing/index.js')))('template "meta" — webhook server', () => {
  it('answers 400 to GET // and keeps running', async () => {
    dir = await mkdtemp(join(tmpdir(), 'create-botmesh-meta-'))
    const target = join(dir, 'bot')
    await scaffold({ targetDir: target, template: 'meta' })
    const source = await readFile(join(target, 'src/bot.js'), 'utf8')
    await writeFile(join(target, 'src/stub.mjs'), STUB)
    await writeFile(join(target, 'src/bot.sim.mjs'), source
      .replace(/from '@botmesh\/core'/g, `from '${pathToFileURL(join(coreLib, 'index.js')).href}'`)
      .replace(/from '@botmesh\/meta'/g, "from './stub.mjs'"))
    const port = await freePort()
    child = spawn(process.execPath, [join(target, 'src/bot.sim.mjs')], {
      stdio: 'ignore',
      env: { ...process.env, PORT: String(port), META_TOKEN: 't', META_PHONE_ID: '1', META_VERIFY_TOKEN: 'v', META_APP_SECRET: 's' },
    })
    let status: number | string = 'ECONNREFUSED'
    for (let i = 0; i < 80 && status === 'ECONNREFUSED'; i++) { await new Promise((r) => setTimeout(r, 100)); status = await get(port, '/other') }
    expect(status).toBe(404)
    expect(await get(port, '//')).toBe(400)
    expect(await get(port, '/other')).toBe(404)
    expect(child.exitCode).toBeNull()
  })
})
