/**
 * SessionStore: where a transport keeps the credentials of its own login when they do not
 * live in a folder (`@botmesh/baileys` with `sessionStore`). The core never reads one; the
 * contract is here so every store package can implement it without knowing the transport.
 */

/**
 * Named sessions, each one a set of string records plus an owner token.
 *
 * Exactly one process may use a session at a time. `claim()` makes the caller its owner and
 * returns a token greater than every earlier one; from then on, writes that carry an older
 * token are refused. The last process that claimed a session is therefore the only one that
 * can change it, even when a previous owner is slow, paused or cut off from the others.
 *
 * Rules every implementation follows (`test-utils/session-store-conformance.ts`):
 * - `write()` and `clear()` check the token and apply their changes in ONE atomic step, and
 *   resolve only once the changes are stored. A failed call changes nothing.
 * - What `claim()` returns is ordered with writes: a read made after a claim sees every write
 *   accepted before it.
 * - `clear()` keeps the token, so a session that is deleted and created again never reuses one.
 * - Session names and keys are opaque and compared exactly (case, accents, trailing spaces).
 *
 * Values are secrets: an implementation never puts one in a log line or an error message.
 *
 * @category Store
 */
export interface SessionStore {
  /** Prepare the backend (create its tables). Idempotent. Called before the session is opened. */
  start?(): Promise<void>
  /** Become the owner of `session`. Returns its new token: a positive safe integer. */
  claim(session: string): Promise<number>
  /** The stored values of `keys`; a key without a record is absent from the map. */
  read(session: string, keys: readonly string[]): Promise<Map<string, string>>
  /** The keys that start with `prefix` (`''` = all), in any order. */
  keys(session: string, prefix: string): Promise<string[]>
  /**
   * Apply `changes` (`null` deletes the record) if `token` is still the session's token.
   * Returns `false`, having written nothing, when it is not. With no changes it only checks.
   */
  write(session: string, token: number, changes: ReadonlyMap<string, string | null>): Promise<boolean>
  /** Delete every record of `session` if `token` is still its token; `false` when it is not. */
  clear(session: string, token: number): Promise<boolean>
}
