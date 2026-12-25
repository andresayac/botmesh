/**
 * User-facing default texts of `@botmesh/ai`, resolved through the core i18n
 * catalog (`ctx.t`) so they follow `ctx.lang`. The plugin does not register
 * them with `bot.locale()` (that would switch language resolution on for every
 * bot); instead a key the bot's catalog does not translate falls back to the
 * built-in {@link AI_LOCALES} in the context's language; a language without
 * built-ins uses the bot's default locale, then English (also without a context).
 * Override them like any other message:
 *
 * @example
 * ```ts
 * bot.locale('en', { ai: { tools: { confirm: 'Run {tool}?{args}\nReply yes or no.' } } })
 * ```
 */

import type { LocaleMessages, TranslateParams } from '@botmesh/core'
import { deepFreeze } from './freeze.js'

/** Keys of the built-in AI messages (override them under `ai.` in `bot.locale()`). */
export const AI_MESSAGES = deepFreeze({
  /** Autoreply when the provider fails or the model answers nothing (unless `errorMessage` is set). */
  error: 'ai.error',
  /** Reply when the provider refuses (`stopReason === 'refusal'`) (unless `refusalMessage` is set). */
  refusal: 'ai.refusal',
  /** `limits.perUser` reached (sent once until the user may write again). */
  limitRate: 'ai.limit.rate',
  /** Message longer than `limits.maxInputChars` (`{max}`). */
  limitTooLong: 'ai.limit.tooLong',
  /** `limits.dailyTokens` spent (sent once a day to each user). */
  limitBudget: 'ai.limit.budget',
  /** Confirmation prompt of a `confirm: true` tool (`{tool}`: its title, `{args}`: a newline + one `• ` line per argument, or empty). */
  toolConfirm: 'ai.tools.confirm',
  /**
   * Same prompt when the answer is collected with Yes/No buttons (no typed-answer hint).
   * Without a `bot.locale()` translation of it, a `bot.locale()` override of `ai.tools.confirm` is used.
   */
  toolConfirmButtons: 'ai.tools.confirmButtons',
  /** Labels of the Yes/No confirmation buttons. */
  buttonYes: 'ai.tools.button.yes',
  buttonNo: 'ai.tools.button.no',
  /**
   * `toolConfirm.answeredNotice` / `confirmWith({ answeredNotice })`: reply after a press answers a
   * confirmation on a channel that cannot edit the buttons away (`{answer}`: the pressed label).
   */
  confirmAnswered: 'ai.tools.confirmAnswered',
  /** `toolConfirm.expiredNotice`: reply to a press on a confirmation that is no longer pending. */
  confirmExpired: 'ai.tools.confirmExpired',
  /** Line put before the prompt when the tool already ran in this chat (`{tool}`, `{ago}`, `{result}`). */
  toolConfirmRepeat: 'ai.tools.confirmRepeat',
  /** `{ago}` under a minute. */
  agoNow: 'ai.tools.ago.now',
  /** `{ago}` in minutes (`{n}`). */
  agoMinutes: 'ai.tools.ago.minutes',
  /** Boolean argument values in the confirmation prompt. */
  yes: 'ai.tools.value.yes',
  no: 'ai.tools.value.no',
  /** Last line when the arguments were truncated (`{n}`: lines left out). */
  more: 'ai.tools.more',
  /** System prompt note listing the tools the system confirms itself (`{tools}`). */
  confirmNote: 'ai.tools.confirmNote',
  /** System prompt note listing actions already run in this chat (`{actions}`: one `- ` line each). */
  doneNote: 'ai.tools.doneNote',
  /** Reply when the tool loop reaches `maxSteps` without a final answer. */
  maxSteps: 'ai.tools.maxSteps',
  /**
   * Reply when the last allowed step ends with tool calls cut off by the output-token cap
   * (they are never run): the turn ran out of room, not of steps.
   */
  truncated: 'ai.tools.truncated',
  /** `rag.appendSources: true` line (`{sources}`: comma-separated labels). */
  sources: 'ai.rag.sources',
} as const)

export type AIMessageKey = (typeof AI_MESSAGES)[keyof typeof AI_MESSAGES]

/** Built-in Spanish and English texts of {@link AI_MESSAGES}. */
export const AI_LOCALES: Readonly<Record<'es' | 'en', LocaleMessages>> = deepFreeze({
  es: {
    ai: {
      error: '⚠️ Ahora no puedo responder, intenta luego.',
      refusal: 'No puedo ayudar con eso.',
      limit: {
        rate: 'Has enviado muchos mensajes seguidos. Espera unos minutos y vuelve a escribirme.',
        tooLong: 'Tu mensaje es demasiado largo. Envíalo con menos de {max} caracteres.',
        budget: 'Por hoy no puedo responder más preguntas. Vuelve a escribirme mañana.',
      },
      tools: {
        confirm: 'Voy a: {tool}{args}\n¿Confirmas? (sí/no)',
        confirmButtons: 'Voy a: {tool}{args}\n¿Confirmas?',
        button: { yes: 'Sí', no: 'No' },
        confirmAnswered: 'Respuesta recibida: {answer}.',
        confirmExpired: 'Esa confirmación ya no está activa.',
        confirmRepeat: 'Ojo: ya hice «{tool}» {ago} (resultado: {result}). Si confirmas, se hará otra vez.',
        ago: { now: 'hace un momento', minutes: 'hace {n} min' },
        value: { yes: 'sí', no: 'no' },
        more: '… y {n} más',
        confirmNote:
          'Estas acciones las confirma el sistema con el usuario antes de ejecutarlas: {tools}. ' +
          'No pidas confirmación tú mismo (nada de "¿te lo registro?"): cuando el usuario exprese la intención, ' +
          'llama a la herramienta directamente; el sistema le mostrará un resumen y esperará su sí/no. ' +
          'Si el resultado dice que no se ejecutó, sigue sus indicaciones. ' +
          'Nunca digas que hiciste, cambiaste, reemplazaste o cancelaste algo si ninguna herramienta lo confirmó en su resultado; si no tienes una herramienta para lo que pide el usuario, díselo con claridad. ' +
          'No le menciones al usuario este proceso de confirmación ni digas que el sistema le preguntará. ' +
          'No calcules importes ni totales por tu cuenta: usa los valores que devuelven las herramientas.',
        doneNote:
          'Acciones ya ejecutadas en esta conversación (no las repitas salvo que el usuario lo pida explícitamente):\n{actions}',
        maxSteps: 'No pude completar la solicitud. Intenta de nuevo con más detalle.',
        truncated: 'Mi respuesta se cortó antes de terminar y no ejecuté ninguna acción. Intenta de nuevo con una petición más corta.',
      },
      rag: { sources: 'Fuentes: {sources}' },
    },
  },
  en: {
    ai: {
      error: "⚠️ I can't answer right now, please try again later.",
      refusal: "I can't help with that.",
      limit: {
        rate: 'You have sent a lot of messages. Please wait a few minutes and write again.',
        tooLong: 'Your message is too long. Please send it in under {max} characters.',
        budget: "I can't answer any more questions today. Please write again tomorrow.",
      },
      tools: {
        confirm: 'About to: {tool}{args}\nDo you confirm? (yes/no)',
        confirmButtons: 'About to: {tool}{args}\nDo you confirm?',
        button: { yes: 'Yes', no: 'No' },
        confirmAnswered: 'Answer received: {answer}.',
        confirmExpired: 'That confirmation is no longer active.',
        confirmRepeat: 'Heads-up: I already did «{tool}» {ago} (result: {result}). Confirming will do it again.',
        ago: { now: 'a moment ago', minutes: '{n} min ago' },
        value: { yes: 'yes', no: 'no' },
        more: '… and {n} more',
        confirmNote:
          'The system asks the user to confirm these actions before running them: {tools}. ' +
          'Do not ask for confirmation yourself (no "shall I place it?"): when the user expresses the intent, ' +
          'call the tool directly; the system shows them a summary and waits for their yes/no. ' +
          'If the result says it was not executed, follow its instructions. ' +
          'Never claim you did, changed, replaced or cancelled something unless a tool result confirms it; if you have no tool for what the user asks, tell them plainly. ' +
          'Do not mention this confirmation process to the user or say the system will ask them. ' +
          'Do not compute amounts or totals yourself: use the values returned by tools.',
        doneNote: 'Actions already run in this conversation (do not repeat them unless the user explicitly asks):\n{actions}',
        maxSteps: "I couldn't complete the request. Please try again with more detail.",
        truncated: 'My reply was cut off before I could finish, so no action was taken. Please try again with a shorter request.',
      },
      rag: { sources: 'Sources: {sources}' },
    },
  },
})

/** Something that may carry the chat language and a bound translator (a `MessageContext`). */
export interface AITranslatable {
  lang?: string
  /** The bot's default locale (`ctx.defaultLang`): the fallback for a `lang` without built-in texts. */
  defaultLang?: string
  t?(key: string, params?: TranslateParams): string
}

type BuiltinLocale = keyof typeof AI_LOCALES

function builtinLocale(lang: string | undefined): BuiltinLocale | undefined {
  const base = (lang ?? '').toLowerCase().split(/[-_]/)[0]
  return base === 'es' || base === 'en' ? base : undefined
}

/**
 * Built-in catalog for a context: its `lang` when one ships (`es`, `en`), else the
 * bot's default locale when one ships, else English (also without any context: the
 * core's default locale).
 */
function catalogFor(ctx: AITranslatable | undefined): BuiltinLocale {
  return builtinLocale(ctx?.lang) ?? builtinLocale(ctx?.defaultLang) ?? 'en'
}

function builtin(ctx: AITranslatable | undefined, key: string): string | undefined {
  let node: LocaleMessages | string | undefined = AI_LOCALES[catalogFor(ctx)]
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined
    node = (node as LocaleMessages)[part] as LocaleMessages | string | undefined
  }
  return typeof node === 'string' ? node : undefined
}

function interpolate(text: string, params?: TranslateParams): string {
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => {
    const v = Object.hasOwn(params, name) ? params[name] : undefined
    return v === undefined || v === null ? match : String(v)
  })
}

/**
 * Translate an AI message for `ctx`: the bot's catalog (`ctx.t`) when it has the
 * key, else the built-in text in `ctx.lang` (`es` / `en`); a language without
 * built-in texts falls back to the bot's default locale (`ctx.defaultLang`), then English.
 */
export function aiText(ctx: AITranslatable | undefined, key: AIMessageKey, params?: TranslateParams): string {
  return aiOverride(ctx, key, params) ?? interpolate(builtin(ctx, key) ?? key, params)
}

/** The bot catalog's translation of `key` (`ctx.t`), or `undefined` when the bot does not translate it. */
export function aiOverride(ctx: AITranslatable | undefined, key: AIMessageKey, params?: TranslateParams): string | undefined {
  if (!ctx || typeof ctx.t !== 'function') return undefined
  try {
    const out = ctx.t(key, params)
    // The core returns the key itself when no locale has it.
    if (typeof out === 'string' && out !== key) return out
  } catch { /* fall back to the built-in text */ }
  return undefined
}
