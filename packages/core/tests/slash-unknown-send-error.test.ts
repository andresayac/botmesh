/** An unknown `/command` whose reply cannot be sent must be reported, never crash the process. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestBot } from '../src/testing/createTestBot.js'
import { slashCommandsPlugin } from '../src/plugins/slashCommands.js'

const tick = () => new Promise((r) => setTimeout(r, 30))

describe('slashCommandsPlugin — the unknown-command reply fails', () => {
  const unhandled = vi.fn()
  beforeEach(() => { unhandled.mockReset(); process.on('unhandledRejection', unhandled) })
  afterEach(() => { process.off('unhandledRejection', unhandled) })

  it("reports the error through 'error'", async () => {
    const { bot, provider, chat } = await createTestBot()
    bot.plug(slashCommandsPlugin)
    const errors: unknown[] = []
    bot.on('error', (e) => { errors.push((e as { error: unknown }).error) })
    provider.send = async () => { throw new Error('not enough rights') }
    await chat.send('/nope')
    await tick()
    expect(errors.map(String)).toEqual(['Error: not enough rights'])
    expect(unhandled).not.toHaveBeenCalled()
  })

  it("does not reject when nobody listens to 'error'", async () => {
    const { bot, provider, chat } = await createTestBot()
    bot.plug(slashCommandsPlugin)
    bot.removeAllListeners('error')
    provider.send = async () => { throw new Error('not enough rights') }
    await chat.send('/nope')
    await tick()
    expect(unhandled).not.toHaveBeenCalled()
  })
})
