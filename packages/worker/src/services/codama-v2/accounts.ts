/**
 * Codama v2 accounts: identification (discriminators), decoding, and the byte layout
 * used to build getProgramAccounts filters.
 *
 * v2 account data describes the WHOLE account, including any discriminator field
 * (e.g. Anchor's 8-byte `discriminator`), so decoding always starts at offset 0.
 * Fields that only serve as discriminators are left out of decoded output, matching
 * what Anchor and Codama v1 responses return.
 */
import type { CodamaV2IDL, V2Account, V2Node, V2TypeNode } from './types'
import { typeToString } from './describe'
import {
  type CodecCtx,
  decodeFromBytes,
  encodeConstant,
  encodeToBytes,
  fixedSizeOf,
  isPlainValueNode,
  resolveDefinedType,
  rootCtx,
  valueNodeToJs,
} from './codec'
import { bytesEqual } from './bytes'
import { findByIdentifier } from './text'
import { fieldDisplay, structFieldsOf } from './describe'
import { parsePath } from './path'

export function findAccount(idl: CodamaV2IDL, name: string): V2Account | undefined {
  return findByIdentifier(idl.program.accounts ?? [], name)
}

/** The struct field a discriminator path points to (nested struct fields allowed). */
function fieldAtPath(type: V2TypeNode, path: string, ctx: CodecCtx): { field: V2Node; ctx: CodecCtx } | null {
  let segs
  try { segs = parsePath(path) } catch { return null }
  let curType: V2TypeNode = type
  let curCtx = ctx
  let field: V2Node | null = null
  for (const seg of segs) {
    if (!('field' in seg)) return null
    const s = structFieldsOf(curType, curCtx)
    if (!s) return null
    field = findByIdentifier(s.fields as any[], seg.field) ?? null
    if (!field) return null
    curType = field.type
    curCtx = s.ctx
  }
  return field ? { field, ctx: curCtx } : null
}

export interface DiscriminatorCheck {
  kind: 'constant' | 'field' | 'size'
  offset: number
  bytes?: Uint8Array
  size?: number
  /** Field path for field discriminators. */
  path?: string
}

/** Concrete byte checks for a node's discriminators. Unresolvable ones are skipped. */
export function discriminatorChecks(discriminators: V2Node[] | undefined, dataType: V2TypeNode | undefined, ctx: CodecCtx): DiscriminatorCheck[] {
  const out: DiscriminatorCheck[] = []
  for (const d of discriminators ?? []) {
    try {
      if (d.kind === 'constantDiscriminatorNode') {
        out.push({ kind: 'constant', offset: Number(d.offset ?? 0), bytes: encodeConstant(d.constant, ctx) })
      } else if (d.kind === 'sizeDiscriminatorNode') {
        out.push({ kind: 'size', offset: 0, size: Number(d.size) })
      } else if (d.kind === 'fieldDiscriminatorNode' && dataType) {
        const f = fieldAtPath(dataType, d.path, ctx)
        if (f && f.field.defaultValue && isPlainValueNode(f.field.defaultValue)) {
          out.push({
            kind: 'field',
            offset: Number(d.offset ?? 0),
            bytes: encodeToBytes(f.field.type, valueNodeToJs(f.field.defaultValue), f.ctx, d.path),
            path: d.path,
          })
        }
      }
    } catch {
      // A discriminator we cannot evaluate never matches anything; skip it.
    }
  }
  return out
}

function matchesDiscriminators(raw: Uint8Array, checks: DiscriminatorCheck[]): boolean {
  if (!checks.length) return false
  return checks.every((c) => {
    if (c.kind === 'size') return raw.length === c.size
    const bytes = c.bytes!
    return raw.length >= c.offset + bytes.length && bytesEqual(raw.subarray(c.offset, c.offset + bytes.length), bytes)
  })
}

/** First account type whose discriminators all match the raw data. */
export function detectAccountV2(raw: Uint8Array, idl: CodamaV2IDL): V2Account | null {
  const ctx = rootCtx(idl)
  for (const acc of idl.program.accounts ?? []) {
    if (matchesDiscriminators(raw, discriminatorChecks(acc.discriminators, acc.data, ctx))) return acc
  }
  return null
}

/** Top-level field identifiers that exist only to discriminate. */
function discriminatorFieldNames(acc: V2Account): Set<string> {
  const names = new Set<string>()
  for (const d of acc.discriminators ?? []) {
    if (d.kind === 'fieldDiscriminatorNode' && typeof d.path === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(d.path)) names.add(d.path)
  }
  return names
}

/** Decode account data (from offset 0). Non-struct data is returned as `{ value }`. */
export function decodeAccountV2(raw: Uint8Array, acc: V2Account, idl: CodamaV2IDL, ctx: CodecCtx = rootCtx(idl)): Record<string, unknown> {
  const { value } = decodeFromBytes(acc.data, raw, ctx)
  if (value && typeof value === 'object' && !Array.isArray(value) && structFieldsOf(acc.data, ctx)) {
    const out = { ...(value as Record<string, unknown>) }
    for (const name of discriminatorFieldNames(acc)) delete out[name]
    return out
  }
  return { value }
}

/** Labels from `structFieldDisplayNode.valueLabels` that match decoded top-level fields. */
export function valueLabelsFor(acc: V2Account, decoded: Record<string, unknown>, ctx: CodecCtx): Record<string, string> {
  const out: Record<string, string> = {}
  const s = structFieldsOf(acc.data, ctx)
  if (!s) return out
  for (const field of s.fields) {
    const labels = fieldDisplay(field)?.valueLabels
    if (!labels?.length || !(field.identifier in decoded)) continue
    const actual = JSON.stringify(decoded[field.identifier])
    const hit = labels.find((l) => JSON.stringify(l.value) === actual || String(l.value) === String(decoded[field.identifier]))
    if (hit) out[field.identifier] = hit.label
  }
  return out
}

// ─── Layout for getProgramAccounts filters ────────────────────────────────────

export interface AccountLayoutV2 {
  account: V2Account
  /** Total byte size when fixed (account.size, size discriminator or computed), else null. */
  size: number | null
  /** Byte offset of each offset-resolvable field (dot paths for nested structs). */
  fieldOffsets: Record<string, number>
  /** memcmp checks that identify this account type. */
  memcmp: Array<{ offset: number; bytes: Uint8Array }>
  sizeDiscriminator?: number
  /** Every field path the layout knows about, offset-resolvable or not. */
  fieldPaths: string[]
  /** The first variable-size field; fields after it have no fixed offset. */
  variableField?: VariableFieldV2
}

/** The first field whose size varies between accounts: every field after it has no fixed offset. */
export interface VariableFieldV2 {
  field: string
  type: string
  offset: number
}

function collectFieldOffsets(
  fields: V2Node[],
  ctx: CodecCtx,
  start: number | null,
  prefix: string,
  out: Record<string, number>,
  depth = 0,
  walk: { paths: string[]; variable?: VariableFieldV2 } = { paths: [] },
): number | null {
  let offset = start
  for (const field of fields) {
    const path = prefix ? `${prefix}.${field.identifier}` : field.identifier
    walk.paths.push(path)
    if ((field.type?.transforms ?? []).length === 0) {
      const nested = structFieldsOf(field.type, ctx)
      if (nested && depth < 16) {
        if (offset !== null) out[path] = offset
        offset = collectFieldOffsets(nested.fields, nested.ctx, offset, path, out, depth + 1, walk)
        continue
      }
    }
    if (offset === null) continue
    const size = fixedSizeOf(field.type, ctx)
    if (size === null) {
      walk.variable ??= { field: path, type: typeToString(field.type), offset }
      offset = null
      continue
    }
    out[path] = offset
    offset += size
  }
  return offset
}

export function accountLayoutV2(idl: CodamaV2IDL, accountType: string): AccountLayoutV2 | null {
  const account = findAccount(idl, accountType)
  if (!account) return null
  const ctx = rootCtx(idl)
  const checks = discriminatorChecks(account.discriminators, account.data, ctx)
  const sizeCheck = checks.find((c) => c.kind === 'size')
  const fieldOffsets: Record<string, number> = {}
  const walk: { paths: string[]; variable?: VariableFieldV2 } = { paths: [] }
  let computed: number | null = null
  let dataType: V2TypeNode = account.data
  let dataCtx = ctx
  try {
    if (dataType?.kind === 'definedTypeLinkNode' && !(dataType.transforms ?? []).length) {
      const r = resolveDefinedType(dataType, ctx)
      dataType = r.type
      dataCtx = r.ctx
    }
  } catch { /* unresolved link: no offsets */ }
  if (dataType?.kind === 'structTypeNode' && !(dataType.transforms ?? []).length) {
    computed = collectFieldOffsets(dataType.fields ?? [], dataCtx, 0, '', fieldOffsets, 0, walk)
  } else {
    computed = fixedSizeOf(account.data, ctx)
  }
  return {
    account,
    size: typeof account.size === 'number' ? account.size : sizeCheck?.size ?? computed,
    fieldOffsets,
    memcmp: checks.filter((c) => c.kind !== 'size').map((c) => ({ offset: c.offset, bytes: c.bytes! })),
    sizeDiscriminator: sizeCheck?.size,
    fieldPaths: walk.paths,
    ...(walk.variable ? { variableField: walk.variable } : {}),
  }
}
