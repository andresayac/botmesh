/**
 * Automatic acknowledgement of interactions on transports with a hard ack deadline
 * (`capabilities.interactionsRequireAck`, e.g. Discord's ~3 s): exactly one ack per
 * interaction, sent by the first of `ctx.acknowledge()`, the context's first send, a
 * timer shortly before `respondBy`, or the end of the dispatch. Transports without the
 * capability never build one, so their path is unchanged.
 *
 * A deferred command or modal shows a "thinking" placeholder that only a send into the
 * interaction replaces, so the first message of the context to its chat carries the
 * interaction id ({@link InteractionAck.wrap}).
 */

import type { BuildContextDeps } from '../provider.js'

type Send = BuildContextDeps['send']

/** How long before `respondBy` the timer sends a deferred ack. */
export const INTERACTION_ACK_MARGIN_MS = 500

export interface InteractionAckDeps {
  ack(interactionId: string, opts: { text?: string; defer?: boolean }): Promise<void>
  /** A failed automatic ack (never thrown: the reply still goes out). */
  onError(error: unknown): void
}

/** The placeholder a deferred ack leaves: set for the interactions that show one. */
export interface PlaceholderTarget { chatId: string }

export class InteractionAck {
  /** Settled (never rejects) once an ack went out or failed. */
  private sent: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  /** A deferred ack went out and no message has replaced its placeholder yet. */
  private placeholder = false

  constructor(private readonly id: string, private readonly deps: InteractionAckDeps, respondBy?: number, private readonly target?: PlaceholderTarget) {
    if (respondBy !== undefined) {
      this.timer = setTimeout(() => { this.ensure().catch(this.deps.onError) }, Math.max(0, respondBy - INTERACTION_ACK_MARGIN_MS - Date.now()))
      this.timer.unref?.()
    }
  }

  /**
   * `ctx.acknowledge(text)`: sends the ack with `text` and resolves `true`, or resolves
   * `false` when an ack already went out (the caller then delivers `text` as a reply).
   * A failure rejects, as an explicit ack always did.
   */
  async acknowledge(text?: string): Promise<boolean> {
    if (this.sent) { await this.sent; return false }
    this.stopTimer()
    const p = this.deps.ack(this.id, text !== undefined ? { text } : {})
    this.sent = p.then(() => { this.placeholder = text === undefined }, () => undefined)
    await p
    return true
  }

  /** Deferred ack unless one already went out; never rejects. */
  ensure(): Promise<void> {
    if (!this.sent) {
      this.stopTimer()
      this.sent = this.deps.ack(this.id, { defer: true }).then(() => { this.placeholder = true }, (error: unknown) => { this.deps.onError(error) })
    }
    return this.sent
  }

  /** `send` that acks first and, once, answers into the interaction whose placeholder is waiting. */
  wrap<T extends Send | undefined>(send: T): T {
    if (!send) return send
    return (async (chatId, content, opts) => {
      await this.ensure()
      if (!this.placeholder || chatId !== this.target?.chatId || content.kind === 'reaction' || opts?.interactionId !== undefined) return send(chatId, content, opts)
      this.placeholder = false
      try {
        return await send(chatId, content, { ...opts, interactionId: this.id })
      } catch (error) {
        this.placeholder = true
        throw error
      }
    }) as T
  }

  private stopTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
  }
}
