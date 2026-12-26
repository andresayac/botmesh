/**
 * Group administration behind `provider.groups`: maps canonical user ids to the form each group
 * addresses its members by (LID or phone number) and back, paces every change through the
 * provider's rate limiter and turns WhatsApp's refusals into typed errors.
 */

import { Boom } from '@hapi/boom'
import type makeWASocket from '@whiskeysockets/baileys'
import type { GroupMetadata } from '@whiskeysockets/baileys'
import { ProviderError, RateLimitedError, type ChatId, type UserId } from '@botmesh/core'
import { GroupRequestError } from './groupErrors.js'
import { normalize, toJid } from './jid.js'
import type { BaileysGroupInfo, BaileysGroupMember, BaileysGroups, GroupMemberResult } from './types.js'

type Socket = ReturnType<typeof makeWASocket>

/** What the group operations need from the provider. */
export interface GroupsDeps {
  /** The live socket; throws a `ProviderError` when there is none. */
  socket(): Socket
  /** Wait for the rate limiter. */
  acquire(chatId: ChatId): Promise<void>
  /** Canonical id of a JID, given the twin WhatsApp sent with it. */
  canonicalId(jid?: string | null, alt?: string | null): Promise<string>
  /** Every known JID form of the given ids. */
  forms(...jids: Array<string | null | undefined>): string[]
}

/** Limiter key of the operations that name no group yet. */
const NO_GROUP = 'groups'
const NOT_FOUND = 404
const INVITE_URL = 'https://chat.whatsapp.com/'
const DISAPPEARING = { off: 0, '24h': 86_400, '7d': 604_800, '90d': 7_776_000 } as const

function groupError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err
  const message = err instanceof Error ? err.message : String(err)
  // Baileys puts the code of WhatsApp's answer in `data`; `output.statusCode` is then always 500.
  const code = err instanceof Boom && typeof err.data === 'number' ? err.data : undefined
  const mapped = code === 429 ? new RateLimitedError(1000, message)
    : code ? new GroupRequestError(code, `WhatsApp refused the group operation (${code} ${message})`)
      : new ProviderError(`Group operation failed: ${message}`)
  ;(mapped as { cause?: unknown }).cause = err
  return mapped
}

function groupJid(chatId: ChatId): string {
  if (typeof chatId !== 'string' || !chatId.endsWith('@g.us')) throw new ProviderError('Not a WhatsApp group: the chat id must end in @g.us')
  return chatId
}

function userJids(userIds: UserId[]): string[] {
  if (!Array.isArray(userIds) || userIds.length === 0) throw new TypeError('provider.groups: pass at least one user id')
  return [...new Set(userIds.map((id) => normalize(toJid(id))))]
}

function inviteCode(link: string): string {
  const code = /^(?:(?:https?:\/\/)?chat\.whatsapp\.com\/(?:invite\/)?)?([\w-]+)\/?(?:[?#].*)?$/i.exec(String(link).trim())?.[1]
  if (!code) throw new TypeError('provider.groups: not a WhatsApp invite link or code')
  return code
}

function subjectOf(subject: string): string {
  if (typeof subject !== 'string' || !subject.trim()) throw new TypeError('provider.groups: the group name is empty')
  return subject.trim()
}

export function createGroups(deps: GroupsDeps): BaileysGroups {
  const read = async <T>(run: (sock: Socket) => Promise<T>): Promise<T> => {
    try {
      return await run(deps.socket())
    } catch (err) {
      throw groupError(err)
    }
  }
  const change = async <T>(key: string, run: (sock: Socket) => Promise<T>): Promise<T> => {
    try {
      deps.socket() // fail now, not after the queue
      await deps.acquire(key)
    } catch (err) {
      throw groupError(err)
    }
    return read(run)
  }

  const toInfo = async (meta: GroupMetadata): Promise<BaileysGroupInfo> => {
    const members: BaileysGroupMember[] = []
    for (const p of meta.participants ?? []) {
      const userId = await deps.canonicalId(p.id, p.phoneNumber ?? p.lid)
      if (userId) members.push({ userId, role: p.admin === 'superadmin' ? 'owner' : p.admin ? 'admin' : 'member' })
    }
    const createdBy = meta.owner || meta.ownerPn ? await deps.canonicalId(meta.owner, meta.ownerPn) : ''
    return {
      chatId: normalize(meta.id) || meta.id,
      subject: meta.subject ?? '',
      ...(meta.desc ? { description: meta.desc } : {}),
      ...(createdBy ? { createdBy } : {}),
      ...(meta.creation ? { createdAt: meta.creation * 1000 } : {}),
      size: meta.size ?? members.length,
      members,
      onlyAdminsSend: meta.announce === true,
      onlyAdminsEdit: meta.restrict === true,
      membersCanAdd: meta.memberAddMode === true,
      approveJoins: meta.joinApprovalMode === true,
    }
  }

  /** Run one member operation: `targets` maps each user to the JID WhatsApp knows them by there. */
  const apply = async (
    chatId: ChatId,
    targets: Array<{ user: string; jid: string | undefined }>,
    run: (sock: Socket, jids: string[]) => Promise<Array<{ jid?: string | undefined; phoneNumber?: string; status: string }>>,
  ): Promise<GroupMemberResult[]> => {
    const jids = targets.flatMap((t) => t.jid ?? [])
    const answers = jids.length ? await change(chatId, (sock) => run(sock, jids)) : []
    const results: GroupMemberResult[] = []
    for (const { user, jid } of targets) {
      const userId = await deps.canonicalId(user)
      if (!jid) {
        results.push({ userId, ok: false, code: NOT_FOUND })
        continue
      }
      const mine = deps.forms(user, jid)
      const answer = answers.find((a) => deps.forms(a.jid, a.phoneNumber).some((form) => mine.includes(form)))
      const code = Number(answer?.status)
      results.push(code === 200 ? { userId, ok: true } : { userId, ok: false, ...(code ? { code } : {}) })
    }
    return results
  }

  /** Pair users with the JIDs a group lists, whichever form (LID or number) each side has. */
  const match = (users: string[], listed: Array<{ jid: string; forms: string[] }>) => users.map((user) => {
    const mine = deps.forms(user)
    return { user, jid: listed.find((entry) => entry.forms.some((form) => mine.includes(form)))?.jid }
  })

  const updateMembers = async (chatId: ChatId, userIds: UserId[], action: 'remove' | 'promote' | 'demote') => {
    const jid = groupJid(chatId)
    const users = userJids(userIds)
    const meta = await read((sock) => sock.groupMetadata(jid))
    const listed = meta.participants.map((p) => ({ jid: p.id, forms: deps.forms(p.id, p.phoneNumber, p.lid) }))
    return apply(jid, match(users, listed), (sock, jids) => sock.groupParticipantsUpdate(jid, jids, action))
  }

  const pendingRequests = (jid: string) => read((sock) => sock.groupRequestParticipantsList(jid) as Promise<Array<Record<string, string | undefined>>>)

  const answerRequests = async (chatId: ChatId, userIds: UserId[], action: 'approve' | 'reject') => {
    const jid = groupJid(chatId)
    const users = userJids(userIds)
    const listed = (await pendingRequests(jid)).flatMap((r) => r.jid ? [{ jid: r.jid, forms: deps.forms(r.jid, r.phone_number) }] : [])
    return apply(jid, match(users, listed), (sock, jids) => sock.groupRequestParticipantsUpdate(jid, jids, action))
  }

  const linkOf = (code: string | undefined): string => {
    if (!code) throw new ProviderError('WhatsApp returned no invite link for the group')
    return INVITE_URL + code
  }

  const info = async (chatId: ChatId): Promise<BaileysGroupInfo> => {
    const jid = groupJid(chatId)
    return toInfo(await read((sock) => sock.groupMetadata(jid)))
  }

  return {
    info,
    async list() {
      const groups = await read((sock) => sock.groupFetchAllParticipating())
      const infos: BaileysGroupInfo[] = []
      for (const meta of Object.values(groups)) infos.push(await toInfo(meta))
      return infos
    },
    async getAdmins(chatId) {
      const { members } = await info(chatId)
      return members.filter((m) => m.role !== 'member').map((m) => m.userId)
    },
    async create(subject, userIds) {
      const name = subjectOf(subject)
      const users = userJids(userIds)
      return toInfo(await change(NO_GROUP, (sock) => sock.groupCreate(name, users)))
    },
    async leave(chatId) {
      const jid = groupJid(chatId)
      await change(jid, (sock) => sock.groupLeave(jid))
    },
    async setSubject(chatId, subject) {
      const jid = groupJid(chatId)
      const name = subjectOf(subject)
      await change(jid, (sock) => sock.groupUpdateSubject(jid, name))
    },
    async setDescription(chatId, description) {
      const jid = groupJid(chatId)
      await change(jid, (sock) => sock.groupUpdateDescription(jid, description || undefined))
    },
    async setSettings(chatId, settings) {
      const jid = groupJid(chatId)
      const { onlyAdminsSend, onlyAdminsEdit, membersCanAdd, approveJoins, disappearing } = settings
      if (disappearing !== undefined && !Object.hasOwn(DISAPPEARING, disappearing)) {
        throw new TypeError("provider.groups: disappearing must be 'off', '24h', '7d' or '90d'")
      }
      if (onlyAdminsSend !== undefined) await change(jid, (sock) => sock.groupSettingUpdate(jid, onlyAdminsSend ? 'announcement' : 'not_announcement'))
      if (onlyAdminsEdit !== undefined) await change(jid, (sock) => sock.groupSettingUpdate(jid, onlyAdminsEdit ? 'locked' : 'unlocked'))
      if (membersCanAdd !== undefined) await change(jid, (sock) => sock.groupMemberAddMode(jid, membersCanAdd ? 'all_member_add' : 'admin_add'))
      if (approveJoins !== undefined) await change(jid, (sock) => sock.groupJoinApprovalMode(jid, approveJoins ? 'on' : 'off'))
      if (disappearing !== undefined) await change(jid, (sock) => sock.groupToggleEphemeral(jid, DISAPPEARING[disappearing]))
    },
    async addParticipants(chatId, userIds) {
      const jid = groupJid(chatId)
      const targets = userJids(userIds).map((user) => ({ user, jid: user }))
      return apply(jid, targets, (sock, jids) => sock.groupParticipantsUpdate(jid, jids, 'add'))
    },
    removeParticipants: (chatId, userIds) => updateMembers(chatId, userIds, 'remove'),
    promote: (chatId, userIds) => updateMembers(chatId, userIds, 'promote'),
    demote: (chatId, userIds) => updateMembers(chatId, userIds, 'demote'),
    async inviteLink(chatId) {
      const jid = groupJid(chatId)
      return linkOf(await read((sock) => sock.groupInviteCode(jid)))
    },
    async revokeInviteLink(chatId) {
      const jid = groupJid(chatId)
      return linkOf(await change(jid, (sock) => sock.groupRevokeInvite(jid)))
    },
    async inviteInfo(link) {
      const code = inviteCode(link)
      return toInfo(await read((sock) => sock.groupGetInviteInfo(code)))
    },
    async join(link) {
      const code = inviteCode(link)
      return change(NO_GROUP, (sock) => sock.groupAcceptInvite(code))
    },
    async joinRequests(chatId) {
      const requests = []
      for (const r of await pendingRequests(groupJid(chatId))) {
        const userId = await deps.canonicalId(r.jid, r.phone_number)
        const requestedAt = Number(r.request_time) * 1000
        if (userId) requests.push({ userId, ...(requestedAt ? { requestedAt } : {}) })
      }
      return requests
    },
    approveJoin: (chatId, userIds) => answerRequests(chatId, userIds, 'approve'),
    rejectJoin: (chatId, userIds) => answerRequests(chatId, userIds, 'reject'),
  }
}
