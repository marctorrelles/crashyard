// `mechanism.meta` as labels, apart from event.ts so the dashboard's bundle doesn't take the scrubber with it
import type { ExceptionValue } from './event'

/** A number, or a string's first line to 100 characters, as a meta value is shown: never a boolean or empty text */
export function shown(v: unknown): string | number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  const line = typeof v === 'string' ? v.trim().split('\n')[0].trim() : ''
  return line ? (line.length > 100 ? `${line.slice(0, 99)}…` : line) : undefined
}

/** What `mechanism.meta` says, as short labels for the dashboard and the MCP tools: "signal: SIGSEGV (11)" */
export function metaOf(e: ExceptionValue): string[] {
  const named = (name: unknown, n: unknown) =>
    name !== undefined && n !== undefined ? `${name} (${n})` : String(name ?? n)
  const out: string[] = []
  const { nsError: ns, signal: s, machException: m, errno } = e
  if (shown(ns?.domain) !== undefined) out.push(`NSError domain: ${shown(ns?.domain)}`)
  if (shown(ns?.code) !== undefined) out.push(`NSError code: ${shown(ns?.code)}`)
  if (s?.name !== undefined || s?.number !== undefined) out.push(`signal: ${named(s.name, s.number)}`)
  if (s?.code_name !== undefined || s?.code !== undefined) out.push(`signal code: ${named(s.code_name, s.code)}`)
  if (m?.name !== undefined || m?.exception !== undefined) out.push(`Mach exception: ${named(m.name, m.exception)}`)
  if (m?.code !== undefined) out.push(`Mach code: ${m.code}`)
  if (m?.subcode !== undefined)
    // An address, in hex as Sentry shows it; one past 2^53 has already lost its low bits in JSON.parse
    out.push(
      `Mach subcode: ${Number.isSafeInteger(m.subcode) && Number(m.subcode) >= 0 ? `0x${m.subcode.toString(16)}` : m.subcode}`,
    )
  if (errno?.name !== undefined || errno?.number !== undefined) out.push(`errno: ${named(errno.name, errno.number)}`)
  return out
}
