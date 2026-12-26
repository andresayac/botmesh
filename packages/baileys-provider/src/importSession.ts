/**
 * One-time copy of a session folder into a session store, so moving to a database does not
 * need a new QR.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { migrateAuthState, useMultiFileAuthState } from '@whiskeysockets/baileys'
import type { SessionStore } from '@botmesh/core/spi'
import { assertSessionDirectorySafe } from './sessionPath.js'
import { StoredSession } from './storedSession.js'

/** Options of {@link importSession}. */
export interface ImportSessionOptions {
  /** Where to copy the session to (started: `await store.start()` first when it comes from a store). */
  sessionStore: SessionStore
  /** Session name, the same in the folder and in the store. Default `'default'`. */
  session?: string
  /** Folder that holds the session folders. Default `'./sessions'`. */
  sessionsDir?: string
}

/**
 * Copy the session folder `<sessionsDir>/<session>` into `sessionStore`.
 *
 * **Stop the bot first**, and never use the folder to connect again afterwards: from the first
 * message on, the two copies differ and the old one breaks the conversations. The folder is
 * only read, so deleting it, once the bot works from the store, is up to you.
 *
 * It refuses to touch a session the store already has. A copy that fails leaves nothing behind.
 *
 * @returns how many key records were copied.
 *
 * @example
 * ```ts
 * const store = new PostgresStore({ url: process.env.DATABASE_URL })
 * await store.start()
 * await importSession({ session: 'my-bot', sessionStore: store.sessions() })
 * await store.stop()
 * ```
 */
export async function importSession(options: ImportSessionOptions): Promise<{ records: number }> {
  const { sessionStore: store, session = 'default', sessionsDir } = options
  const folder = assertSessionDirectorySafe(sessionsDir, session)
  // Checked here because Baileys would create a missing folder and invent new credentials.
  if (!existsSync(join(folder, 'creds.json')) && !existsSync(join(folder, 'creds.json.bak'))) {
    throw new Error(`importSession: there is no session "${session}" in that folder`)
  }
  const from = await useMultiFileAuthState(folder)
  if (!from.state.creds.me?.id) throw new Error(`importSession: the session "${session}" in that folder is not linked to a phone; link the bot with a QR instead`)

  await store.start?.()
  if ((await store.keys(session, 'creds')).includes('creds')) {
    throw new Error(`importSession: the store already has a session "${session}"; nothing was copied`)
  }
  const target = await StoredSession.open(store, session, () => {})
  try {
    const result = await migrateAuthState({ from: from.state, to: target.auth.state, batchSize: 500 })
    // The warnings name records, and those names contain phone numbers: only their number is told.
    if (!result.verified || result.warnings.length > 0) throw new Error(`importSession: the copy of "${session}" is not complete (${result.warnings.length} problems)`)
    // Last, because a session without credentials does not exist yet for the provider.
    await target.auth.saveCreds()
    return { records: Object.values(result.counts).reduce((sum, count) => sum + (count ?? 0), 0) }
  } catch (err) {
    await target.wipe().catch(() => undefined)
    throw err
  }
}
