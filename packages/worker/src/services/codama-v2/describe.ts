/**
 * Human-readable type strings and display metadata for Codama v2 type nodes.
 *
 * Type strings keep the vocabulary the v1/Anchor responses already use (`u64`,
 * `publicKey`, `Option<T>`, `Vec<T>`, …) so existing clients keep working; v2-only
 * meaning (fixed-point scale, units, dates, durations, account links) is exposed as
 * separate metadata fields.
 */
import type { V2Node, V2TypeNode } from './types'
import { type CodecCtx, describeValueNode, resolveDefinedType, valueNodeToJs } from './codec'
import { textOf } from './text'

export function typeToString(type: V2TypeNode | undefined | null, depth = 0): string {
  if (!type || depth > 32) return 'unknown'
  const sub = (t: V2TypeNode) => typeToString(t, depth + 1)
  switch (type.kind) {
    case 'integerTypeNode': case 'floatTypeNode': return String(type.format)
    case 'fixedPointTypeNode': case 'dateTimeTypeNode': case 'durationTypeNode': return sub(type.number)
    case 'publicKeyTypeNode': return 'publicKey'
    case 'booleanTypeNode': return 'bool'
    case 'stringTypeNode': return 'string'
    case 'bytesTypeNode': {
      const fixed = (type.transforms ?? []).find((t: V2Node) => t.kind === 'fixedSizeTransformNode')
      return fixed ? `[u8; ${fixed.size}]` : 'bytes'
    }
    case 'definedTypeLinkNode': return String(type.identifier)
    case 'optionTypeNode': case 'zeroableOptionTypeNode': case 'remainderOptionTypeNode': return `Option<${sub(type.item)}>`
    case 'arrayTypeNode': return type.count?.kind === 'fixedCountNode' ? `[${sub(type.item)}; ${type.count.value}]` : `Vec<${sub(type.item)}>`
    case 'setTypeNode': return `Set<${sub(type.item)}>`
    case 'mapTypeNode': return `Map<${sub(type.key)}, ${sub(type.value)}>`
    case 'tupleTypeNode': return `(${(type.items ?? []).map(sub).join(', ')})`
    case 'structTypeNode': return `{ ${(type.fields ?? []).map((f: V2Node) => `${f.identifier}: ${sub(f.type)}`).join(', ')} }`
    case 'enumTypeNode': return `enum { ${(type.variants ?? []).map((v: V2Node) => (v.data ? `${v.identifier}(${sub(v.data)})` : v.identifier)).join(' | ')} }`
    default: return 'unknown'
  }
}

export interface TypeMeta {
  /** Unit of an integer / float / fixed-point quantity, e.g. "SOL", "USDC", "seconds". */
  unit?: string
  /** Fixed-point quantity: human value = raw / base^scale. The API always takes and returns `raw`. */
  fixedPoint?: { scale: number; base: number; unit?: string }
  /** Integer timestamp: seconds = raw / ticksPerSecond. */
  dateTime?: { ticksPerSecond: number }
  /** Integer duration: seconds = raw / ticksPerSecond. */
  duration?: { ticksPerSecond: number }
  /** Number display hint (amountNumberDisplayNode / unitNumberDisplayNode). */
  display?: { kind: string; decimals?: string; unit?: string }
  /** Account a public key points to (publicKeyTypeNode.accountLink). */
  accountLink?: string
  /** String encoding when it is not utf8. */
  encoding?: string
}

function displayHint(display: V2Node | undefined): TypeMeta['display'] | undefined {
  if (!display) return undefined
  const out: NonNullable<TypeMeta['display']> = { kind: display.kind }
  if (display.decimals) out.decimals = describeValueNode(display.decimals)
  if (display.unit) out.unit = describeValueNode(display.unit)
  return out
}

/** Metadata of a type, following definedTypeLinkNodes and option wrappers. */
export function typeMeta(type: V2TypeNode | undefined | null, ctx: CodecCtx, depth = 0): TypeMeta {
  if (!type || depth > 32) return {}
  switch (type.kind) {
    case 'integerTypeNode': case 'floatTypeNode': {
      const m: TypeMeta = {}
      if (type.unit) m.unit = type.unit
      const d = displayHint(type.display)
      if (d) m.display = d
      return m
    }
    case 'fixedPointTypeNode': {
      const m: TypeMeta = { fixedPoint: { scale: Number(type.scale), base: Number(type.base ?? 10) } }
      if (type.unit) { m.unit = type.unit; m.fixedPoint!.unit = type.unit }
      const d = displayHint(type.display)
      if (d) m.display = d
      return m
    }
    case 'dateTimeTypeNode': return { dateTime: { ticksPerSecond: Number(type.ticksPerSecond ?? 1) } }
    case 'durationTypeNode': return { duration: { ticksPerSecond: Number(type.ticksPerSecond ?? 1) } }
    case 'publicKeyTypeNode': return type.accountLink?.identifier ? { accountLink: type.accountLink.identifier } : {}
    case 'stringTypeNode': return type.encoding && type.encoding !== 'utf8' ? { encoding: type.encoding } : {}
    case 'optionTypeNode': case 'zeroableOptionTypeNode': case 'remainderOptionTypeNode': return typeMeta(type.item, ctx, depth + 1)
    case 'definedTypeLinkNode': {
      try {
        const r = resolveDefinedType(type, ctx)
        return typeMeta(r.type, r.ctx, depth + 1)
      } catch {
        return {}
      }
    }
    default: return {}
  }
}

/** Display metadata of a struct field (label, value labels, skip/flatten flags). */
export function fieldDisplay(field: V2Node): { label?: string; valueLabels?: Array<{ label: string; value: unknown }>; skip?: string } | undefined {
  const d = field?.display
  if (!d) return undefined
  const out: { label?: string; valueLabels?: Array<{ label: string; value: unknown }>; skip?: string } = {}
  if (d.label) out.label = textOf(d.label)
  if (d.skip) out.skip = d.skip
  if (Array.isArray(d.valueLabels) && d.valueLabels.length) {
    out.valueLabels = d.valueLabels.map((vl: V2Node) => {
      let value: unknown
      try { value = valueNodeToJs(vl.value) } catch { value = describeValueNode(vl.value) }
      return { label: textOf(vl.label), value }
    })
  }
  return Object.keys(out).length ? out : undefined
}

/** Struct fields of a type (following links), or null when it is not a struct. */
export function structFieldsOf(type: V2TypeNode | undefined | null, ctx: CodecCtx): { fields: V2Node[]; ctx: CodecCtx } | null {
  let cur: { type: V2TypeNode | undefined | null; ctx: CodecCtx } = { type, ctx }
  for (let i = 0; i < 32 && cur.type?.kind === 'definedTypeLinkNode'; i++) {
    try { cur = resolveDefinedType(cur.type, cur.ctx) } catch { return null }
  }
  return cur.type?.kind === 'structTypeNode' ? { fields: cur.type.fields ?? [], ctx: cur.ctx } : null
}

/** "struct" | "enum" | ... kind label of a (possibly linked) type. */
export function typeKindLabel(type: V2TypeNode | undefined | null, ctx: CodecCtx): string {
  let cur: { type: V2TypeNode | undefined | null; ctx: CodecCtx } = { type, ctx }
  for (let i = 0; i < 32 && cur.type?.kind === 'definedTypeLinkNode'; i++) {
    try { cur = resolveDefinedType(cur.type, cur.ctx) } catch { break }
  }
  const k = cur.type?.kind
  if (k === 'structTypeNode') return 'struct'
  if (k === 'enumTypeNode') return 'enum'
  if (k === 'tupleTypeNode') return 'tuple'
  return k ? k.replace(/TypeNode$/, '') : 'unknown'
}
