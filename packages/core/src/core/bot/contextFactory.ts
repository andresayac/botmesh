/**
 * Builds the {@link MessageContext} of an inbound message — real, a projected call or the
 * synthetic one of `bot.trigger()` — wired to every seam the bot offers (sends through
 * the hook pipeline, typing, handoff, `ctx.user`, i18n, pacing, edits, streaming,
 * native forms).
 */
import { buildMessageContext } from '../context.js'
import type { BuildContextDeps } from '../provider.js'
import type { ChatId, InboundMessage, MessageContext } from '../types.js'
import type { HandoffOptions } from '../../gates/handoff.js'
import type { BotKernel } from './kernel.js'
import type { OutboundPipeline } from './outbound.js'

/**
 * `extra` adds the seams that only make sense for a real inbound message. `wrapSend`
 * wraps each new message the context sends (the interaction auto-ack).
 */
export type ContextFactory = (inbound: InboundMessage, extra?: Partial<BuildContextDeps>, wrapSend?: SendWrapper) => MessageContext

type Sender = BuildContextDeps['send']

export type SendWrapper = <T extends Sender | undefined>(send: T) => T

export function createContextFactory(
  k: BotKernel,
  out: OutboundPipeline,
  /** Late-bound `bot.handoff` (`ctx.handoff()`). */
  handoff: (chatId: ChatId, opts?: HandoffOptions) => Promise<boolean>,
): ContextFactory {
  return (inbound, extra = {}, wrapSend) => {
    const stream = out.streamDeps()
    const send: Sender = (chatId, content, opts) => out.send(chatId, content, opts, chatId === inbound.from ? 'ctx' : 'api')
    return buildMessageContext({
      inbound,
      tools: k.tools,
      send: wrapSend ? wrapSend(send) : send,
      canRenderForm: k.provider.canRenderForm ? (d, o) => k.provider.canRenderForm!(d, o) : undefined,
      typing: (chatId, state, options) => out.typing(chatId, state, options),
      handoff: (chatId, opts) => handoff(chatId, opts),
      user: k.users.for(inbound.senderId),
      i18n: k.i18n,
      ...out.messagingDeps(),
      ...stream,
      ...(wrapSend && stream.streamSend ? { streamSend: wrapSend(stream.streamSend) } : {}),
      ...extra,
    })
  }
}
