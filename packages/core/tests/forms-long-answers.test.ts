/** A huge answer to a form field must be refused at once: the validators run on the event loop. */
import { describe, expect, it } from 'vitest'
import { parseFieldAnswer, validateFormValues } from '../src/forms/validate.js'
import type { FormField } from '../src/forms/types.js'

const N = 65_536
const email: FormField = { type: 'email', name: 'mail', label: 'Mail' }
const number: FormField = { type: 'number', name: 'n', label: 'N' }
const multi: FormField = { type: 'multiselect', name: 'm', label: 'M', options: ['Red', 'Blue'] }

const hostile: Array<[string, FormField, string]> = [
  ['email', email, 'a@' + '.'.repeat(N) + '@'],
  ['number', number, '1'.repeat(N) + 'x'],
  ['multiselect', multi, 'a' + ' '.repeat(N) + 'b'],
]

describe('forms — very long answers', () => {
  it.each(hostile)('%s: refused without blocking the event loop (typed answer)', (_type, field, answer) => {
    const started = performance.now()
    const result = parseFieldAnswer(field, answer)
    expect(performance.now() - started).toBeLessThan(250)
    expect(result.ok).toBe(false)
    // The answer must not be echoed back whole.
    if (!result.ok) expect(JSON.stringify(result).length).toBeLessThan(1000)
  })

  it.each(hostile.slice(0, 2))('%s: refused without blocking the event loop (native form)', (_type, field, answer) => {
    const started = performance.now()
    const result = validateFormValues({ id: 'f', title: 'T', fields: [field] }, { [field.name]: answer })
    expect(performance.now() - started).toBeLessThan(250)
    expect(JSON.stringify(result)).not.toContain(answer)
  })

  it('normal answers keep working', () => {
    expect(parseFieldAnswer(email, 'ana.perez+x@mail.example.co')).toEqual({ ok: true, value: 'ana.perez+x@mail.example.co' })
    for (const bad of ['a@b', 'a@@b.co', 'a b@c.co', '@b.co', 'a@.', 'a@b.']) expect(parseFieldAnswer(email, bad).ok, bad).toBe(false)
    for (const [text, value] of [['12', 12], ['12.', 12], ['12.5', 12.5], ['.5', 0.5], ['-3,25', -3.25], ['+7', 7]] as const) {
      expect(parseFieldAnswer(number, text)).toEqual({ ok: true, value })
    }
    for (const bad of ['.', '-', '1.2.3', '1e5', 'x']) expect(parseFieldAnswer(number, bad).ok, bad).toBe(false)
    expect(parseFieldAnswer(multi, 'red   and   blue')).toEqual({ ok: true, value: ['Red', 'Blue'] })
    expect(parseFieldAnswer(multi, '1 2')).toEqual({ ok: true, value: ['Red', 'Blue'] })
  })
})
