import { describe, expect, it } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { BotManager, createControlPlaneApi, type ControlPlaneApiHandler } from '../src/index.js'

function call(handler: ControlPlaneApiHandler, method: string, url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: any }>((resolve) => {
    const res = { status: 200, writeHead(status: number) { this.status = status; return this }, end(raw: string) { resolve({ status: this.status, body: JSON.parse(raw) }) } }
    handler({ method, url, headers } as unknown as IncomingMessage, res as unknown as ServerResponse)
  })
}
describe('control plane /v1', () => {
  it('requires scopes, audits calls and coalesces lifecycle retries', async () => {
    let starts = 0
    const manager = new BotManager()
    manager.add({ start: async () => { starts += 1 }, stop: async () => {} }, { id: 'bot', tenantId: 'acme' })
    const api = createControlPlaneApi(manager, { tenantId: 'acme', apiKeys: [
      { id: 'reader', tenantId: 'acme', secret: 'read', scopes: ['bots:read'] },
      { id: 'operator', tenantId: 'acme', secret: 'operate', scopes: ['bots:read', 'bots:operate', 'audit:read'] },
    ] })
    expect((await call(api, 'GET', '/v1/bots')).status).toBe(401)
    expect((await call(api, 'POST', '/v1/bots/bot/start', { 'x-api-key': 'read' })).status).toBe(403)
    const [a, b] = await Promise.all([
      call(api, 'POST', '/v1/bots/bot/start', { 'x-api-key': 'operate', 'idempotency-key': 'same' }),
      call(api, 'POST', '/v1/bots/bot/start', { 'x-api-key': 'operate', 'idempotency-key': 'same' }),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(starts).toBe(1)
    const audit = await call(api, 'GET', '/v1/audit', { 'x-api-key': 'operate' })
    expect(audit.status).toBe(200)
    expect(audit.body.data.some((entry: { action: string }) => entry.action === 'bots.start')).toBe(true)
  })

  it("never lists, starts or stops another tenant's bots", async () => {
    const manager = new BotManager()
    const bot = () => ({ start: async () => {}, stop: async () => {} })
    manager.add(bot(), { id: 'acme-bot', tenantId: 'acme', meta: { apiKey: 'own-secret', city: 'Cali' } })
    manager.add(bot(), { id: 'globex-bot', tenantId: 'globex', meta: { apiKey: 'globex-secret' } })
    manager.add(bot(), { id: 'loose-bot' })
    await manager.start('globex-bot')
    const key = { 'x-api-key': 'k' }
    const apiKeys = [{ id: 'op', tenantId: 'acme', secret: 'k', scopes: ['bots:read', 'bots:operate', 'audit:read'] as const }]
    const api = createControlPlaneApi(manager, { tenantId: 'acme', apiKeys })

    expect((await call(api, 'GET', '/v1/health', key)).body.data).toMatchObject({ bots: 1, running: 0 })
    const list = (await call(api, 'GET', '/v1/bots', key)).body.data
    expect(list.map((b: { id: string }) => b.id)).toEqual(['acme-bot'])
    expect(list[0].meta.city).toBe('Cali')
    expect(JSON.stringify(list)).not.toMatch(/secret/)

    const other = await call(api, 'POST', '/v1/bots/globex-bot/stop', key)
    const unknown = await call(api, 'POST', '/v1/bots/nope/stop', key)
    expect([other.status, other.body.error.code]).toEqual([unknown.status, unknown.body.error.code])
    expect(other.status).toBe(404)
    expect(manager.isRunning('globex-bot')).toBe(true)
    expect((await call(api, 'POST', '/v1/bots/loose-bot/start', key)).status).toBe(404)
    expect((await call(api, 'GET', '/v1/audit', key)).body.data).toContainEqual(expect.objectContaining({ resource: 'bots/globex-bot', outcome: 'denied' }))

    // Bots without a tenant belong to the default one.
    const single = createControlPlaneApi(manager, { tenantId: 'acme', defaultTenantId: 'acme', apiKeys })
    expect((await call(single, 'POST', '/v1/bots/loose-bot/start', key)).status).toBe(200)
  })
})
