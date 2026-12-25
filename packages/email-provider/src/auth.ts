/**
 * Opt-in sender authentication via `Authentication-Results` (RFC 8601).
 *
 * `From` is not authenticated by email itself: anyone can send mail claiming to
 * be anyone. The receiving MTA usually checks SPF/DKIM/DMARC and stamps the
 * verdict in an `Authentication-Results` header. Only headers whose authserv-id
 * is the operator's own MTA count, because a sender can add any number of
 * forged ones before the message reaches it.
 */

import { domainOf, parseAddressList } from './address.js'
import type { ParsedEmail } from './mime.js'

/**
 * Split a header into `;`-separated groups of whitespace-separated tokens, dropping comments.
 * A `;` or a space inside quotes separates nothing: the SMTP sender address is copied into this
 * header, quoted, and an attacker chooses it. Undefined when a quote or comment never closes.
 */
function tokenize(value: string): string[][] | undefined {
  const groups: string[][] = [[]]
  let token = ''
  let depth = 0
  let quoted = false
  const endToken = () => {
    if (token) groups[groups.length - 1]!.push(token)
    token = ''
  }
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch === '\\' && (quoted || depth > 0)) {
      i++
      if (quoted) token += value[i] ?? ''
      continue
    }
    if (depth > 0) {
      if (ch === '(') depth++
      else if (ch === ')') depth--
      continue
    }
    if (ch === '"') quoted = !quoted
    else if (quoted) token += ch
    else if (ch === '(') { endToken(); depth = 1 }
    else if (ch === ';') { endToken(); groups.push([]) }
    else if (/\s/.test(ch)) endToken()
    else token += ch
  }
  if (quoted || depth > 0) return undefined
  endToken()
  return groups
}

interface ResInfo {
  method: string
  result: string
  props: Map<string, string>
}

function parseResults(value: string): { authservId: string; results: ResInfo[] } | undefined {
  const groups = tokenize(value)
  const authservId = groups?.shift()?.[0]?.toLowerCase()
  if (!groups || !authservId) return undefined
  const results: ResInfo[] = []
  for (const [head, ...tokens] of groups) {
    const eq = head?.indexOf('=') ?? -1
    if (!head || eq <= 0) continue
    const props = new Map<string, string>()
    for (const t of tokens) {
      const i = t.indexOf('=')
      const name = t.slice(0, i).toLowerCase()
      if (i > 0 && !props.has(name)) props.set(name, t.slice(i + 1).toLowerCase())
    }
    results.push({ method: head.slice(0, eq).toLowerCase().split('/')[0]!, result: head.slice(eq + 1).toLowerCase(), props })
  }
  return { authservId, results }
}

/** Relaxed DMARC alignment: same domain or one is a subdomain of the other. A bare TLD aligns with nothing. */
function aligned(a: string, b: string): boolean {
  if (!a.includes('.') || !b.includes('.')) return false
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)
}

/**
 * True when the MTA identified by `authservId` recorded `dmarc=pass` for the From domain, or
 * `dkim=pass` with a signing domain aligned to it. A `dmarc=fail` from that MTA always wins,
 * and a message with more than one From address is never authenticated.
 */
export function isAuthenticated(email: ParsedEmail, authservId: string): boolean {
  if ((email.headers.get('from') ?? []).flatMap((v) => parseAddressList(v)).length !== 1) return false
  const fromDomain = email.from ? domainOf(email.from.address)?.toLowerCase() : undefined
  if (!fromDomain) return false
  const trusted = authservId.trim().toLowerCase()
  let pass = false
  // Milters add one header each (OpenDKIM, OpenDMARC), so all the trusted ones are read.
  for (const value of email.headers.get('authentication-results') ?? []) {
    const parsed = parseResults(value)
    if (!parsed || parsed.authservId !== trusted) continue
    for (const r of parsed.results) {
      if (r.method === 'dmarc' && r.result === 'fail') return false
      if (r.result !== 'pass') continue
      if (r.method === 'dmarc') pass ||= aligned(r.props.get('header.from') ?? '', fromDomain)
      if (r.method === 'dkim') pass ||= aligned(r.props.get('header.d') ?? domainOf(r.props.get('header.i') ?? '') ?? '', fromDomain)
    }
  }
  return pass
}
