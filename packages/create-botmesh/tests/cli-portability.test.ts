/**
 * "Next steps" must work in the user's shell, and an old Node is reported up front
 * instead of surfacing later as Node's own `bad option: --env-file-if-exists`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { scaffold } from '../src/scaffold.js'
// Plain-JS bin; typed through its JSDoc because tsconfig sets `allowJs`.
import { copyEnvCommand, createCommand, main, nodeVersionWarning } from '../src/cli.js'

const dirs: string[] = []
afterEach(async () => { while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }) })

describe('copying .env.example', () => {
  it('uses copy on Windows (cmd.exe has no cp) and cp elsewhere', () => {
    expect(copyEnvCommand('win32')).toBe('copy .env.example .env')
    expect(copyEnvCommand('linux')).toBe('cp .env.example .env')
    expect(copyEnvCommand('darwin')).toBe('cp .env.example .env')
  })

  it('the CLI prints the command for this platform', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-botmesh-cli-'))
    dirs.push(root)
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')) })
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      await main([join(root, 'bot'), '--yes'])
    } finally {
      Object.defineProperty(process, 'platform', platform)
      spy.mockRestore()
    }
    expect(lines.join('\n')).toMatch(/copy \.env\.example \.env/)
    expect(lines.join('\n')).not.toMatch(/\bcp \.env\.example/)
  })

  it('the generated README shows both forms', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-botmesh-cli-'))
    dirs.push(root)
    await scaffold({ targetDir: join(root, 'bot'), template: 'baileys' })
    const readme = await readFile(join(root, 'bot', 'README.md'), 'utf8')
    expect(readme).toMatch(/cp \.env\.example \.env/)
    expect(readme).toMatch(/copy \.env\.example \.env/)
  })
})

describe('Node version check', () => {
  it('warns below 22.19 (undici, used by the channels, does not load before)', () => {
    expect(nodeVersionWarning('22.8.0')).toMatch(/22\.19/)
    expect(nodeVersionWarning('20.11.1')).toMatch(/22\.19/)
    expect(nodeVersionWarning('22.18.0')).toMatch(/22\.19/)
    expect(nodeVersionWarning('22.19.0')).toBeUndefined()
    expect(nodeVersionWarning('24.1.0')).toBeUndefined()
  })
})

describe('the help text names the right dist-tag', () => {
  it('derives the tag from the prerelease of the CLI version', () => {
    expect(createCommand('1.0.0-beta.1')).toBe('npm create botmesh@beta')
    expect(createCommand('2.0.0-rc.0')).toBe('npm create botmesh@rc')
    expect(createCommand('1.2.3')).toBe('npm create botmesh')
  })

  it('--help prints the tag of this package version, never a stale one', async () => {
    const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')) })
    try {
      await main(['--help'])
    } finally {
      spy.mockRestore()
    }
    const text = lines.join('\n')
    expect(text).toContain(`${createCommand(version)} my-bot`)
    const tag = /-([0-9A-Za-z]+)/.exec(version)?.[1]
    for (const stale of ['alpha', 'beta', 'rc'].filter((t) => t !== tag)) expect(text).not.toContain(`botmesh@${stale}`)
  })
})
