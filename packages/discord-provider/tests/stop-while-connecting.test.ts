/** The real `ws` against a server that never completes the handshake: stopping must not end the process. */
import { createServer, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { expect, it, vi } from 'vitest'
import { GatewaySocket } from '../src/gateway.js'

it('stop() while the socket is connecting raises no unhandled error', async () => {
  const open = new Set<Socket>()
  const server = createServer((s) => { open.add(s); s.on('error', () => {}) })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const uncaught = vi.fn()
  process.on('uncaughtException', uncaught)
  try {
    const gw = new GatewaySocket({
      token: 'T', intents: 1, gatewayUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      logger: { debug() {}, info() {}, warn() {}, error() {} } as never, reconnectDelayMs: 0, dispatch() {}, connection() {},
    } as never)
    const { defaultSocketFactory } = await import('../src/gateway.js')
    ;(gw as unknown as { cfg: { socketFactory: unknown } }).cfg.socketFactory ??= defaultSocketFactory
    await gw.connect()
    await vi.waitFor(() => expect(open.size).toBe(1))
    await gw.stop()
    await new Promise((r) => setTimeout(r, 30))
    expect(uncaught).not.toHaveBeenCalled()
  } finally {
    process.off('uncaughtException', uncaught)
    for (const s of open) s.destroy()
    server.close()
  }
})
