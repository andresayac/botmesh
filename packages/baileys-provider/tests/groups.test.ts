/** `provider.groups`: canonical ids in and out, typed errors, pacing, and join requests. */
import { Boom } from '@hapi/boom'
import { describe, it, expect, vi } from 'vitest'
import { ProviderError, RateLimitedError } from '@botmesh/core'
import { ME_LID, ME_PN, connect, fakeMakeWASocket } from './support/harness.js'

vi.mock('@whiskeysockets/baileys', async (original) => {
  const real = await original<typeof import('@whiskeysockets/baileys')>()
  return { ...real, default: fakeMakeWASocket, makeWASocket: fakeMakeWASocket }
})
const { BaileysProvider } = await import('../src/BaileysProvider.js')
const { GroupRequestError } = await import('../src/index.js')

const ANA = '573001112233@s.whatsapp.net'
const ANA_LID = '184523390222111@lid'
const BEA = '573009990000@s.whatsapp.net'
const BEA_LID = '199999999999999@lid'
const EVE_LID = '177777777777777@lid' // no phone number known
const GROUP = '120363041234567890@g.us'

const META = {
  id: GROUP, subject: 'Vecinos', desc: 'Reglas', creation: 1760700000, size: 4, owner: BEA_LID, ownerPn: BEA,
  announce: true, restrict: false, memberAddMode: false, joinApprovalMode: true, addressingMode: 'lid',
  participants: [
    { id: BEA_LID, phoneNumber: BEA, admin: 'superadmin' },
    { id: ME_LID, phoneNumber: ME_PN, admin: 'admin' },
    { id: ANA_LID, phoneNumber: ANA, admin: null },
    { id: EVE_LID, admin: null },
  ],
}

async function setup(methods: Record<string, unknown> = {}, config = {}) {
  const h = await connect(BaileysProvider, config)
  const sock = {
    groupMetadata: vi.fn(async () => META),
    groupParticipantsUpdate: vi.fn(async (_g: string, jids: string[]) => jids.map((jid) => ({ jid, status: '200' }))),
    ...methods,
  }
  Object.assign(h.sock, sock)
  return { h, sock, groups: h.provider.groups }
}

describe('reading a group', () => {
  it('names members by the id their messages carry', async () => {
    const { groups } = await setup()
    expect(await groups.info(GROUP)).toEqual({
      chatId: GROUP, subject: 'Vecinos', description: 'Reglas', createdBy: BEA, createdAt: 1760700000_000, size: 4,
      members: [
        { userId: BEA, role: 'owner' }, { userId: ME_PN, role: 'admin' }, { userId: ANA, role: 'member' }, { userId: EVE_LID, role: 'member' },
      ],
      onlyAdminsSend: true, onlyAdminsEdit: false, membersCanAdd: false, approveJoins: true,
    })
    expect(await groups.getAdmins(GROUP)).toEqual([BEA, ME_PN])
  })

  it('lists every group', async () => {
    const { groups } = await setup({ groupFetchAllParticipating: vi.fn(async () => ({ [GROUP]: META })) })
    expect((await groups.list()).map((g) => g.subject)).toEqual(['Vecinos'])
  })
})

describe('members', () => {
  it('addresses each person the way the group does, and reports who is not in it', async () => {
    const { groups, sock } = await setup()
    expect(await groups.removeParticipants(GROUP, [ANA, '573005550000@s.whatsapp.net'])).toEqual([
      { userId: ANA, ok: true }, { userId: '573005550000@s.whatsapp.net', ok: false, code: 404 },
    ])
    expect(sock.groupParticipantsUpdate).toHaveBeenCalledWith(GROUP, [ANA_LID], 'remove')
    await groups.promote(GROUP, [EVE_LID])
    await groups.demote(GROUP, [BEA])
    expect(sock.groupParticipantsUpdate.mock.calls.slice(1)).toEqual([[GROUP, [EVE_LID], 'promote'], [GROUP, [BEA_LID], 'demote']])
  })

  it('asks WhatsApp nothing when nobody named is in the group', async () => {
    const { groups, sock } = await setup()
    expect(await groups.removeParticipants(GROUP, ['573005550000'])).toEqual([{ userId: '573005550000@s.whatsapp.net', ok: false, code: 404 }])
    expect(sock.groupParticipantsUpdate).not.toHaveBeenCalled()
  })

  it('matches the answers to an add, whatever their order and form', async () => {
    const { groups } = await setup({ groupParticipantsUpdate: vi.fn(async () => [
      { jid: BEA_LID, phoneNumber: BEA, status: '403' }, { jid: ANA_LID, phoneNumber: ANA, status: '200' },
    ]) })
    expect(await groups.addParticipants(GROUP, [ANA, BEA, '573005550000@s.whatsapp.net'])).toEqual([
      { userId: ANA, ok: true }, { userId: BEA, ok: false, code: 403 }, { userId: '573005550000@s.whatsapp.net', ok: false },
    ])
  })

  it('refuses an empty list and a chat that is not a group', async () => {
    const { groups } = await setup()
    await expect(groups.removeParticipants(GROUP, [])).rejects.toThrow(TypeError)
    await expect(groups.removeParticipants(ANA, [ANA])).rejects.toThrow(ProviderError)
  })
})

describe('settings and invite links', () => {
  it('changes only the settings given', async () => {
    const calls: unknown[] = []
    const log = (name: string) => vi.fn(async (...args: unknown[]) => { calls.push([name, ...args]) })
    const { groups } = await setup({
      groupSettingUpdate: log('setting'), groupMemberAddMode: log('add'), groupJoinApprovalMode: log('approval'), groupToggleEphemeral: log('ephemeral'),
    })
    await groups.setSettings(GROUP, { onlyAdminsSend: false, approveJoins: true, disappearing: '7d' })
    expect(calls).toEqual([['setting', GROUP, 'not_announcement'], ['approval', GROUP, 'on'], ['ephemeral', GROUP, 604800]])
    await expect(groups.setSettings(GROUP, { onlyAdminsEdit: true, disappearing: '1h' as never })).rejects.toThrow(/disappearing/)
    expect(calls).toHaveLength(3)
  })

  it('returns full links and accepts a link or a code', async () => {
    const groupAcceptInvite = vi.fn(async () => GROUP)
    const { groups } = await setup({ groupInviteCode: vi.fn(async () => 'AbC123'), groupRevokeInvite: vi.fn(async () => undefined), groupAcceptInvite })
    expect(await groups.inviteLink(GROUP)).toBe('https://chat.whatsapp.com/AbC123')
    await expect(groups.revokeInviteLink(GROUP)).rejects.toThrow(ProviderError)
    for (const link of ['AbC123', 'https://chat.whatsapp.com/AbC123?mode=ac_t', 'chat.whatsapp.com/invite/AbC123/']) await groups.join(link)
    expect(groupAcceptInvite.mock.calls).toEqual([['AbC123'], ['AbC123'], ['AbC123']])
    await expect(groups.join('https://example.com/AbC123')).rejects.toThrow(TypeError)
  })
})

describe('join requests', () => {
  it('arrive as a group event; withdrawn or rejected ones do not', async () => {
    const { h } = await setup()
    const request = { id: GROUP, author: ANA_LID, authorPn: ANA, participant: ANA_LID, participantPn: ANA, method: 'invite_link' }
    await h.emit({ 'group.join-request': { ...request, action: 'created' } })
    await h.emit({ 'group.join-request': { ...request, action: 'revoked' } })
    expect(h.ofKind('group').map((e) => e.event)).toEqual([{ chatId: GROUP, action: 'join-request', participants: [ANA], actor: ANA }])
  })

  it('are listed and answered', async () => {
    const groupRequestParticipantsUpdate = vi.fn(async (_g: string, jids: string[]) => jids.map((jid) => ({ jid, status: '200' })))
    const { groups } = await setup({
      groupRequestParticipantsList: vi.fn(async () => [{ jid: ANA_LID, phone_number: ANA, request_time: '1760700000' }]),
      groupRequestParticipantsUpdate,
    })
    expect(await groups.joinRequests(GROUP)).toEqual([{ userId: ANA, requestedAt: 1760700000_000 }])
    expect(await groups.approveJoin(GROUP, [ANA, BEA])).toEqual([{ userId: ANA, ok: true }, { userId: BEA, ok: false, code: 404 }])
    expect(groupRequestParticipantsUpdate).toHaveBeenCalledWith(GROUP, [ANA_LID], 'approve')
  })
})

describe('failures', () => {
  const failing = (err: Error) => setup({ groupUpdateSubject: vi.fn(async () => { throw err }) })

  it('are typed, with the code WhatsApp gave', async () => {
    // As Baileys' assertNodeErrorFree builds it.
    const refused = await (await failing(new Boom('forbidden', { data: 403 }))).groups.setSubject(GROUP, 'X').catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(GroupRequestError)
    expect(refused).toMatchObject({ code: 403, cause: expect.any(Boom) })
    await expect((await failing(new Boom('rate-overlimit', { data: 429 }))).groups.setSubject(GROUP, 'X')).rejects.toBeInstanceOf(RateLimitedError)
    const timeout = await (await failing(new Boom('Timed Out', { statusCode: 408 }))).groups.setSubject(GROUP, 'X').catch((e: unknown) => e)
    expect(timeout).toBeInstanceOf(ProviderError)
    expect(timeout).not.toBeInstanceOf(GroupRequestError)
  })

  it('without a connection', async () => {
    const provider = new BaileysProvider({ session: 'groups-offline' })
    await expect(provider.groups.info(GROUP)).rejects.toThrow('Provider not connected')
    await expect(provider.groups.leave(GROUP)).rejects.toThrow('Provider not connected')
  })

  it('changes wait for the rate limiter, reads do not', async () => {
    const { groups } = await setup({ groupLeave: vi.fn(async () => {}) }, { rateLimit: { perChat: { max: 1, window: '1h' }, maxWait: 20 } })
    await groups.leave(GROUP)
    await groups.info(GROUP)
    await expect(groups.leave(GROUP)).rejects.toBeInstanceOf(RateLimitedError)
  })
})

it('a demoted admin can no longer delete other people\'s messages', async () => {
  const { h, sock } = await setup()
  const revoke = () => h.emit({ 'messages.update': [{ key: { remoteJid: GROUP, participant: BEA, id: 'M1', fromMe: false }, update: { message: null, messageStubType: 1, key: { id: 'R' } } }] })
  await revoke()
  sock.groupMetadata.mockResolvedValue({ ...META, participants: [{ id: BEA_LID, phoneNumber: BEA, admin: null }] } as never)
  await h.emit({ 'group-participants.update': { id: GROUP, author: ANA, participants: [{ id: BEA_LID, phoneNumber: BEA }], action: 'demote' } })
  await revoke()
  expect(h.ofKind('message-deleted').map((e) => e.deletion.byAdmin)).toEqual([true, undefined])
})
