/**
 * Native WhatsApp buttons, lists, cards and carousels: how neutral content maps to them,
 * and the numbered text used when they are off or WhatsApp would not show them.
 *
 * WhatsApp Web refuses a message that mixes reply buttons with link, call or copy buttons, or
 * that has more than {@link MAX_REPLIES} of the former or {@link MAX_ACTIONS} of the latter.
 */
import type { AnyMessageContent, WAMediaUpload } from '@whiskeysockets/baileys'
import { UnsupportedContentError, type Button, type ListSection, type MediaSource, type OutboundContent } from '@botmesh/core'
import type { BaileysButton, BaileysNativePayload, InteractiveMode } from './types.js'

const MAX_REPLIES = 10
const MAX_ACTIONS = 3

export type Upload = (media: MediaSource) => Promise<WAMediaUpload>
type ButtonsLike = { text: string; buttons: Button[]; footer?: string }
type ListLike = { text: string; buttonText: string; sections: ListSection[]; footer?: string }

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const isUnique = (values: string[]): boolean => new Set(values).size === values.length

/** Numbered text of a menu; a link button keeps its address. */
export function buttonsText({ text, buttons, footer }: ButtonsLike): string {
  const menu = buttons.map((b, i) => `${i + 1}) ${b.title}${b.url ? `: ${b.url}` : ''}`)
  return [text, ...menu, footer ? `\n${footer}` : ''].filter(Boolean).join('\n')
}

/** Numbered text of a list, with its section titles and row descriptions. */
export function listText({ text, sections, footer }: ListLike): string {
  let n = 0
  const menu = sections.flatMap((s) => [s.title ?? '', ...s.rows.map((r) => `${++n}) ${r.title}${r.description ? ` — ${r.description}` : ''}`)])
  return [text, ...menu, footer ? `\n${footer}` : ''].filter(Boolean).join('\n')
}

/** Native buttons, or `undefined` when WhatsApp cannot show these. Links next to replies move to the text. */
export function nativeButtons({ text, buttons, footer }: ButtonsLike, image?: WAMediaUpload): AnyMessageContent | undefined {
  if (!buttons.every((b) => filled(b.title))) return undefined
  const links = buttons.filter((b) => b.url)
  const replies = buttons.filter((b) => !b.url)
  const extra = { ...(footer ? { footer } : {}), ...(image ? { header: { image } } : {}) }
  if (replies.length === 0) {
    if (links.length === 0 || links.length > MAX_ACTIONS) return undefined
    return { interactive: { body: text, ...extra, nativeFlow: { buttons: links.map((b) => ({ type: 'cta_url' as const, text: b.title, url: b.url! })) } } }
  }
  if (replies.length > MAX_REPLIES || !replies.every((b) => filled(b.id)) || !isUnique(replies.map((b) => b.id))) return undefined
  const body = links.length ? `${text}\n\n${links.map((b) => `${b.title}: ${b.url}`).join('\n')}` : text
  return { replyButtons: { body, ...extra, buttons: replies.map((b) => ({ id: b.id, text: b.title })) } }
}

/** A native list, or `undefined` when WhatsApp cannot show it. */
export function nativeList({ text, buttonText, sections, footer }: ListLike): AnyMessageContent | undefined {
  const used = sections.filter((s) => s.rows.length > 0)
  const rows = used.flatMap((s) => s.rows)
  if (rows.length === 0 || !filled(buttonText) || !rows.every((r) => filled(r.id) && filled(r.title)) || !isUnique(rows.map((r) => r.id))) return undefined
  return {
    list: {
      body: text, buttonText, ...(footer ? { footer } : {}),
      sections: used.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        rows: s.rows.map((r) => ({ id: r.id, title: r.title, ...(r.description ? { description: r.description } : {}) })),
      })),
    },
  }
}

/** A `card`: its image with the text and buttons, native or in the caption. */
export async function cardContent(content: Extract<OutboundContent, { kind: 'card' }>, mode: InteractiveMode, upload: Upload): Promise<AnyMessageContent> {
  const image = content.imageUrl ? await upload(content.imageUrl) : undefined
  const menu = { text: [content.title, content.body].filter(Boolean).join('\n'), buttons: content.buttons ?? [] }
  const native = mode === 'native' ? nativeButtons(menu, image) : undefined
  if (native) return native
  const text = buttonsText(menu)
  return image ? { image, caption: text } : { text }
}

function invalid(why: string): never {
  throw new UnsupportedContentError('native', `Baileys native content: ${why}`)
}

function nativeFlowButton(b: BaileysButton) {
  if (!b || typeof b !== 'object' || !filled(b.title)) invalid('every button needs a title')
  const need = (value: unknown, field: string): string => (filled(value) ? value : invalid(`a '${b.type}' button needs ${field}`))
  switch (b.type) {
    case 'reply': return { type: 'quick_reply' as const, id: need(b.id, 'id'), text: b.title }
    case 'url': return { type: 'cta_url' as const, text: b.title, url: need(b.url, 'url') }
    case 'call': return { type: 'cta_call' as const, text: b.title, phoneNumber: need(b.phoneNumber, 'phoneNumber') }
    case 'copy': return { type: 'cta_copy' as const, text: b.title, code: need(b.code, 'code') }
    default: return invalid(`unknown button type ${JSON.stringify((b as { type?: unknown }).type)}`)
  }
}

function nativeFlowButtons(buttons: BaileysButton[] | undefined) {
  const list = buttons ?? []
  if (!Array.isArray(list)) invalid('buttons must be an array')
  const out = list.map(nativeFlowButton)
  const replies = out.filter((b) => b.type === 'quick_reply')
  if (replies.length > 0 && replies.length < out.length) invalid("'reply' buttons cannot be mixed with the other types")
  if (out.length > (replies.length ? MAX_REPLIES : MAX_ACTIONS)) invalid(`at most ${MAX_REPLIES} 'reply' buttons, or ${MAX_ACTIONS} of the other types`)
  if (!isUnique(replies.map((b) => b.id))) invalid('button ids must be unique')
  return out
}

/** Map the payload of `ctx.sendNative('baileys', …)`. Rejects what WhatsApp would not show. */
export async function nativeContent(content: Extract<OutboundContent, { kind: 'native' }>, upload: Upload): Promise<AnyMessageContent> {
  if (content.provider !== 'baileys') invalid(`this payload is for '${content.provider}'`)
  const it = (content.payload as Partial<BaileysNativePayload> | null | undefined)?.interactive
  if (!it || typeof it !== 'object') invalid('the payload must be { interactive: { … } }')
  const media = async (from: { image?: MediaSource; video?: MediaSource }) => {
    if (from.image && from.video) invalid('use an image or a video, not both')
    if (from.image) return { image: await upload(from.image) }
    return from.video ? { video: await upload(from.video) } : {}
  }
  const texts = (from: { body?: string; footer?: string }) => ({
    ...(from.body !== undefined ? { body: from.body } : {}), ...(from.footer !== undefined ? { footer: from.footer } : {}),
  })
  const header = async () => {
    const h = { ...(it.title ? { title: it.title } : {}), ...(await media(it)) }
    return Object.keys(h).length ? { header: h } : {}
  }

  if (it.cards !== undefined) {
    if (it.buttons || it.offer) invalid('use cards, or buttons and offer, not both')
    if (!Array.isArray(it.cards) || it.cards.length === 0) invalid('a carousel needs at least one card')
    // Everything is checked before the first download.
    const checked = it.cards.map((card) => {
      if (!card?.image && !card?.video) invalid('every card needs an image or a video')
      return { card, buttons: nativeFlowButtons(card.buttons) }
    })
    const cards = []
    for (const { card, buttons } of checked) cards.push({ header: await media(card), ...texts(card), buttons })
    return { interactive: { ...texts(it), ...(await header()), carousel: { cards } } }
  }

  const buttons = nativeFlowButtons(it.buttons)
  const { offer } = it
  if (buttons.length === 0 && !offer) invalid('it needs buttons, an offer or cards')
  if (offer && !filled(offer.text)) invalid('an offer needs text')
  return {
    interactive: {
      ...texts(it), ...(await header()),
      nativeFlow: {
        buttons,
        ...(offer ? { limitedTimeOffer: {
          text: offer.text,
          ...(offer.code ? { copyCode: offer.code } : {}), ...(offer.url ? { url: offer.url } : {}),
          ...(offer.expiresAt !== undefined ? { expirationTime: offer.expiresAt } : {}),
        } } : {}),
      },
    },
  }
}
