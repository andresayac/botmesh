/** The chat key with the core's formula (per-participant scope in groups, the default). */
export function chatKeyOf(ctx: { from: string; sender: string; isGroup: boolean; threadId?: string }): string {
  const chat = ctx.threadId !== undefined ? `${ctx.from}:t/${ctx.threadId}` : ctx.from
  return ctx.isGroup ? `${chat}:${ctx.sender}` : chat
}
