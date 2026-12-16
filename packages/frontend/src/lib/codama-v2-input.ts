/**
 * Codama v2 input helpers. The API takes raw integers; the UI converts human input.
 * All conversions are exact (BigInt), never through floating point.
 */

export type IdlKind = 'anchor' | 'codama-v1' | 'codama-v2'

export function idlKindOf(idlStandard?: string | null, specVersion?: string | null): IdlKind {
  if (idlStandard !== 'codama') return 'anchor'
  const major = specVersion ? parseInt(specVersion.split('.')[0], 10) : NaN
  return Number.isFinite(major) && major >= 2 ? 'codama-v2' : 'codama-v1'
}

export function idlKindLabel(kind: IdlKind): string {
  return kind === 'anchor' ? 'Anchor' : kind === 'codama-v1' ? 'Codama v1' : 'Codama v2'
}

export interface FixedPointMeta {
  scale: number
  base: number
  unit?: string | null
}

const INTEGER_TYPE = /^(u|i)(8|16|32|64|128)$|^shortU16$/

export function isIntegerType(type: string): boolean {
  return INTEGER_TYPE.test(type)
}

function parseDecimal(input: string): { num: bigint; den: bigint } {
  const s = input.trim().replace(/_/g, '')
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s)
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new Error(`"${input}" is not a number`)
  const frac = m[3] ?? ''
  const digits = BigInt((m[2] || '0') + frac)
  return { num: m[1] === '-' ? -digits : digits, den: 10n ** BigInt(frac.length) }
}

/** Human decimal ("1.5") → raw integer string for a fixed-point type (raw = value × base^scale). */
export function decimalToRaw(input: string, fp: FixedPointMeta): string {
  const { num, den } = parseDecimal(input)
  const factor = BigInt(fp.base) ** BigInt(fp.scale)
  const scaled = num * factor
  if (scaled % den !== 0n) {
    throw new Error(`"${input}" has more precision than this field allows (${fp.base === 10 ? `${fp.scale} decimals` : `scale ${fp.scale}, base ${fp.base}`})`)
  }
  return (scaled / den).toString()
}

/** Exact integer string, or throws. */
export function toIntegerString(input: string): string {
  const s = input.trim().replace(/_/g, '')
  if (!/^[+-]?\d+$/.test(s)) throw new Error(`"${input}" is not an integer`)
  return BigInt(s).toString()
}

/** Date/time input → raw ticks. Accepts an integer (raw ticks) or an ISO date. */
export function dateToTicks(input: string, ticksPerSecond: number): string {
  const s = input.trim()
  if (/^[+-]?\d+$/.test(s)) return BigInt(s).toString()
  const ms = Date.parse(s)
  if (Number.isNaN(ms)) throw new Error(`"${input}" is not a date or an integer`)
  return ((BigInt(ms) * BigInt(Math.round(ticksPerSecond))) / 1000n).toString()
}
