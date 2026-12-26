/**
 * Subject data export / erasure behind `bot.exportSubject()` and `bot.deleteSubject()`
 * (data-protection requests). Everything is scoped to the bot's store namespace.
 *
 * A person's data is found by belonging, never by comparing ids alone: the id of a direct
 * chat is not the user id on every channel (Discord, email, TikTok), so the chats, keys and
 * journal records to erase are derived from what the person wrote.
 */

import type { AIMessage, FlowCheckpoint, StoredChat, StoredContact, StoredMessage, UserId } from './types.js'
import type { ChatId, IProvider, SubjectRef, UserDataEntry } from './provider.js'
import type { IStore } from '../store/IStore.js'
import type { StoreNamespace } from '../store/NamespacedStore.js'
import type { KeyedQueue } from '../utils/keyedQueue.js'

/** Every message of a chat (the store APIs take a limit). */
const ALL = 2_147_483_647

/**
 * Options of `bot.exportSubject()` and `bot.deleteSubject()`.
 *
 * @category Bot
 */
export interface SubjectDataOptions {
  /**
   * Other ids of the same person whose data belongs to the request (an old phone number, a
   * WhatsApp LID). The ids the channel itself knows are added on their own.
   */
  aliases?: Iterable<UserId>
}

/**
 * How a plugin (or any host code) takes part in `bot.exportSubject()` and
 * `bot.deleteSubject()` with the personal data it keeps itself. Register it with
 * `ctx.onSubjectData()` inside `install()`.
 *
 * @category Hooks & plugins
 */
export interface SubjectDataHandler {
  /** What is kept about the person, as JSON-friendly data; `undefined` for nothing. */
  export?(subject: SubjectRef): unknown
  /** Erase it. Resolves with how many records went. */
  erase(subject: SubjectRef): number | Promise<number>
}

/**
 * Everything the bot stores about one user, as returned by `bot.exportSubject(userId)`
 * (for data-subject access requests).
 *
 * @category Bot
 */
export interface SubjectDataExport {
  namespace: Readonly<StoreNamespace>
  userId: UserId
  /** Every id the export covers: `userId`, the aliases given and the ones the channel knows. */
  ids: UserId[]
  contact?: StoredContact
  chats: StoredChat[]
  /** What the person wrote, and the whole log of their direct chats. */
  messages: StoredMessage[]
  /** AI history of the person's direct chat (the first one; see {@link conversations}). */
  conversation?: AIMessage[]
  /** Every AI history of the person, by its store key: direct chats, topics and groups. */
  conversations: Array<[string, AIMessage[]]>
  checkpoints: Array<[string, FlowCheckpoint]>
  /** Live `ctx.user` profile entries (every namespace), sorted by namespace then key. */
  userData: UserDataEntry[]
  /** What each plugin keeps about the person, by plugin name. */
  plugins: Record<string, unknown>
  /** The parts that could not be read, so the export is incomplete. */
  failures: SubjectDataFailure[]
  exportedAt: number
}

/**
 * A part of a subject request that failed (a plugin, the provider or the journals).
 *
 * @category Bot
 */
export interface SubjectDataFailure {
  /** Plugin name, `'provider'` or `'durability'`. */
  source: string
  error: unknown
}

/**
 * How many records of each kind `bot.deleteSubject(userId)` erased.
 *
 * @category Bot
 */
export interface SubjectDeletionResult {
  contacts: number
  chats: number
  messages: number
  conversations: number
  checkpoints: number
  /** Live `ctx.user` profile entries erased (every namespace). */
  userData: number
  /** Records erased from the durable journals (`BotConfig.durability`). */
  journal: number
  /** Records erased by each plugin (by name) and by the channel (`provider`). */
  plugins: Record<string, number>
  /** What could NOT be erased: while it is not empty, repeat the call. */
  failures: SubjectDataFailure[]
}

/** What the export/erasure needs from the Bot. Internal. */
export interface SubjectDataDeps {
  store: IStore
  namespace: Readonly<StoreNamespace>
  runtime: { abortWhere(match: (key: string) => boolean): number }
  handoffs: { forget(chatId: string): Promise<void> }
  /** The Bot's per-chat write queue: a chat is deleted behind any upsert still queued. */
  chatWrites: KeyedQueue
  i18n: { forget(sender: string): boolean }
  welcome: { forget(userId: string, chatIds: Iterable<string>): Promise<void> }
  users: { list(userId: UserId): Promise<UserDataEntry[]>; erase(userId: UserId): Promise<number> }
  provider: Pick<IProvider, 'userAliases' | 'eraseSubject'>
  durable: { forget(match: (record: { chatId?: ChatId; senderId?: UserId }) => boolean): Promise<number> } | null
  subjectHandlers: Iterable<{ source: string; handler: SubjectDataHandler }>
}

/** The person's footprint in the store. */
interface Footprint extends SubjectRef {
  allChats: StoredChat[]
  /** Messages the person wrote, in any chat. */
  written: StoredMessage[]
  /** Direct chats shared with other people (an email thread with a third party). */
  shared: ChatId[]
  /** Whether a conversation or checkpoint key (`keyFor(ctx)`) is the person's. */
  ownsKey(key: string): boolean
}

const isBots = (m: StoredMessage): boolean => m.fromMe === true || m.direction === 'outbound'
/** A conversation key without its topic (`<chat>:t/<topic>` → `<chat>`). */
const withoutThread = (key: string): string => key.replace(/:t\/.*$/s, '')

async function resolveIds(deps: SubjectDataDeps, userId: UserId, options: SubjectDataOptions): Promise<UserId[]> {
  const ids = new Set<UserId>([userId, ...(options.aliases ?? [])].filter((id) => typeof id === 'string' && id !== ''))
  for (const id of [...ids]) for (const alias of (await deps.provider.userAliases?.(id)) ?? []) ids.add(alias)
  return [...ids]
}

async function footprint(deps: SubjectDataDeps, userId: UserId, options: SubjectDataOptions): Promise<Footprint> {
  const { store } = deps
  const ids = await resolveIds(deps, userId, options)
  const known = new Set(ids)
  const allChats = await store.listChats()
  let written: StoredMessage[] = []
  if (store.getMessagesBySender) {
    for (const id of ids) written.push(...(await store.getMessagesBySender(id)))
  } else {
    for (const chat of allChats) {
      written.push(...(await store.getMessagesByChat(chat.id, ALL)).filter((m) => m.senderId !== undefined && known.has(m.senderId)))
    }
  }
  // The bot can hold the same account as the person (a self chat): its replies are not theirs.
  written = written.filter((m) => !isBots(m))
  const wroteIn = new Set(written.map((m) => m.chatId))
  const chatIds: ChatId[] = []
  const shared: ChatId[] = []
  for (const chat of allChats) {
    if (known.has(chat.id)) { chatIds.push(chat.id); continue }
    if (chat.kind !== 'dm' || !wroteIn.has(chat.id)) continue
    const others = (await store.getMessagesByChat(chat.id, ALL))
      .some((m) => !isBots(m) && m.senderId !== undefined && !known.has(m.senderId))
    ;(others ? shared : chatIds).push(chat.id)
  }
  const chatKeys = new Set(allChats.map((chat) => chat.id))
  const direct = new Set([...ids, ...chatIds, ...shared])
  const ownsKey = (key: string): boolean => {
    if (direct.has(key) || direct.has(withoutThread(key))) return true
    // A key that is itself another chat is that chat's (`whatsapp:+1555…` ends with `:+1555…`).
    if (chatKeys.has(key)) return false
    // Group scope: `<chat>[:t/<topic>]:<user>`. A topic's own key (`<chat>:t/<topic>`) is shared.
    return ids.some((id) => {
      if (!key.endsWith(`:${id}`)) return false
      const chat = key.slice(0, -id.length - 1)
      return chatKeys.has(withoutThread(chat)) || !chatKeys.has(withoutThread(key))
    })
  }
  return { userId, ids, chatIds, allChats, written, shared, ownsKey }
}

/** Keys of the AI histories that belong to the person. */
async function conversationKeys(store: IStore, subject: Footprint): Promise<string[]> {
  if (store.listConversations) return (await store.listConversations()).filter(subject.ownsKey)
  // Without a listing: every key the person can have, from the chats and topics the store knows.
  const keys = new Set<string>([...subject.ids, ...subject.chatIds, ...subject.shared])
  for (const { id: chatId } of subject.allChats) for (const id of subject.ids) keys.add(`${chatId}:${id}`)
  for (const m of subject.written) {
    if (m.threadId === undefined) continue
    keys.add(`${m.chatId}:t/${m.threadId}`)
    for (const id of subject.ids) keys.add(`${m.chatId}:t/${m.threadId}:${id}`)
  }
  return [...keys].filter(subject.ownsKey)
}

const refOf = ({ userId, ids, chatIds }: Footprint): SubjectRef => ({ userId, ids: [...ids], chatIds: [...chatIds] })

/** Export normalized data associated with one subject. */
export async function exportSubjectData(deps: SubjectDataDeps, userId: UserId, options: SubjectDataOptions = {}): Promise<SubjectDataExport> {
  const { store } = deps
  const subject = await footprint(deps, userId, options)
  const own = new Set(subject.chatIds)
  const messages = subject.written.filter((m) => !own.has(m.chatId))
  for (const chatId of subject.chatIds) messages.push(...(await store.getMessagesByChat(chatId, ALL)))
  const chatsWithMessages = new Set(messages.map((message) => message.chatId))

  const conversations: Array<[string, AIMessage[]]> = []
  for (const key of await conversationKeys(store, subject)) {
    const history = await store.getConversation(key)
    if (history) conversations.push([key, history])
  }
  const contacts: StoredContact[] = []
  const userData: UserDataEntry[] = []
  for (const id of subject.ids) {
    const contact = await store.getContact(id)
    if (contact) contacts.push(contact)
    userData.push(...(await deps.users.list(id)))
  }
  const plugins: Record<string, unknown> = {}
  const failures: SubjectDataFailure[] = []
  for (const { source, handler } of deps.subjectHandlers) {
    try {
      const data = await handler.export?.(refOf(subject))
      // Several instances of one plugin export a list.
      if (data !== undefined) plugins[source] = Object.hasOwn(plugins, source) ? [plugins[source], data].flat() : data
    } catch (error) {
      failures.push({ source, error })
    }
  }
  const direct = new Set([...subject.ids, ...subject.chatIds])
  return {
    namespace: deps.namespace,
    userId,
    ids: subject.ids,
    contact: contacts[0],
    chats: subject.allChats.filter((chat) => own.has(chat.id) || chatsWithMessages.has(chat.id)),
    messages,
    conversation: conversations.find(([key]) => direct.has(key))?.[1],
    conversations,
    checkpoints: (await store.listCheckpoints()).filter(([key]) => subject.ownsKey(key)),
    userData,
    plugins,
    failures,
    exportedAt: Date.now(),
  }
}

/** Delete the subject's data everywhere the bot keeps it. Safe to repeat. */
export async function deleteSubjectData(deps: SubjectDataDeps, userId: UserId, options: SubjectDataOptions = {}): Promise<SubjectDeletionResult> {
  const { store } = deps
  const subject = await footprint(deps, userId, options)
  const { ids, chatIds, ownsKey } = subject
  const result: SubjectDeletionResult = {
    contacts: 0, chats: 0, messages: 0, conversations: 0, checkpoints: 0, userData: 0, journal: 0, plugins: {}, failures: [],
  }
  const attempt = async (source: string, erase: () => number | Promise<number>, count: (n: number) => void): Promise<void> => {
    try {
      count(await erase())
    } catch (error) {
      result.failures.push({ source, error })
    }
  }
  // Live and dormant conversations of the subject go first: a running flow would
  // otherwise keep writing its checkpoint, and an in-memory dormant one would resume
  // the erased state on the subject's next message.
  deps.runtime.abortWhere(ownsKey)
  // Then the journals, before the store: a replay would write the erased rows back.
  const known = new Set(ids)
  const own = new Set(chatIds)
  if (deps.durable) {
    const { durable } = deps
    await attempt('durability', () => durable.forget((r) => (r.chatId !== undefined && own.has(r.chatId)) || (r.senderId !== undefined && known.has(r.senderId))),
      (n) => { result.journal = n })
  }
  for (const id of ids) {
    if (!(await store.getContact(id))) continue
    await store.deleteContact(id)
    result.contacts++
  }
  for (const chatId of new Set([...ids, ...chatIds])) {
    // The chat's handoff (and its host meta) goes too — silently, without
    // rewriting the chat record we are about to delete.
    await deps.handoffs.forget(chatId)
    if (!own.has(chatId)) continue
    result.messages += (await store.getMessagesByChat(chatId, ALL)).length
    // Behind any upsert of this chat still queued, so none can recreate the record.
    await deps.chatWrites.run(chatId, () => store.deleteChat(chatId))
    result.chats++
  }
  // Groups and shared threads: what the person wrote, and the replies of the bot that quote it.
  const erased = new Map<ChatId, Set<string>>()
  for (const message of subject.written) {
    if (own.has(message.chatId)) continue
    await store.deleteMessage(message.ref)
    result.messages++
    erased.set(message.chatId, (erased.get(message.chatId) ?? new Set()).add(message.ref.id))
  }
  for (const [chatId, refs] of erased) {
    for (const message of await store.getMessagesByChat(chatId, ALL)) {
      if (!isBots(message) || message.quoted === undefined || !refs.has(message.quoted.id)) continue
      await store.deleteMessage(message.ref)
      result.messages++
    }
  }
  for (const key of await conversationKeys(store, subject)) {
    if (!store.listConversations && !(await store.getConversation(key))) continue
    await store.clearConversation(key)
    result.conversations++
  }
  for (const [key] of await store.listCheckpoints()) {
    if (!ownsKey(key)) continue
    await store.clearCheckpoint(key)
    result.checkpoints++
  }
  const everyChat = subject.allChats.map((chat) => chat.id)
  for (const id of ids) {
    // The language remembered from the provider's reports (in memory) goes as well.
    deps.i18n.forget(id)
    // WELCOME markers (hashed keys): a returning erased subject is a first contact again.
    await deps.welcome.forget(id, everyChat)
    result.userData += await deps.users.erase(id)
  }
  for (const chatId of chatIds) if (!known.has(chatId)) await deps.welcome.forget(chatId, [])

  const add = (source: string) => (n: number): void => { result.plugins[source] = (result.plugins[source] ?? 0) + n }
  for (const { source, handler } of deps.subjectHandlers) await attempt(source, () => handler.erase(refOf(subject)), add(source))
  const { provider } = deps
  if (provider.eraseSubject) await attempt('provider', () => provider.eraseSubject!(refOf(subject)), add('provider'))
  return result
}
