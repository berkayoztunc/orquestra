/**
 * Codama v2 path expressions: `first ( "." identifier | "[" integer "]" )*`,
 * `first := identifier | "[" integer "]"` — e.g. `amount`, `config.fees[0]`,
 * `[0].banana`, `mint.data.decimals` (a `.data` segment after a public key with an
 * `accountLink` continues into the linked account's decoded data).
 */
import type { V2TypeNode } from './types'
import { type CodecCtx, resolveDefinedType } from './codec'
import { findByIdentifier, getByIdentifier } from './text'

export type PathSegment = { field: string } | { index: number }

export function parsePath(path: string): PathSegment[] {
  const segs: PathSegment[] = []
  let rest = String(path ?? '')
  if (!rest) throw new Error('Empty path')
  let first = true
  while (rest.length) {
    let m: RegExpExecArray | null
    if ((m = /^\[(\d+)\]/.exec(rest))) {
      segs.push({ index: Number(m[1]) })
    } else if ((m = (first ? /^([A-Za-z_][A-Za-z0-9_]*)/ : /^\.([A-Za-z_][A-Za-z0-9_]*)/).exec(rest))) {
      segs.push({ field: m[1] })
    } else {
      throw new Error(`Invalid path "${path}"`)
    }
    rest = rest.slice(m[0].length)
    first = false
  }
  return segs
}

/** Loads and decodes the account a public key links to. */
export type LinkedAccountLoader = (
  address: string,
  accountLink: { identifier: string; program?: any },
) => Promise<{ value: unknown; type: V2TypeNode; ctx: CodecCtx }>

/**
 * Walk `segments` through `value`, using `type` (when known) to resolve struct fields,
 * tuple/array items, options, links and `.data` account-link crossings.
 */
export async function evaluatePath(
  value: unknown,
  type: V2TypeNode | null,
  segments: PathSegment[],
  ctx: CodecCtx,
  loadLinked: LinkedAccountLoader | undefined,
  label: string,
): Promise<{ value: unknown; type: V2TypeNode | null; ctx: CodecCtx }> {
  let cur = value
  let curType = type
  let curCtx = ctx
  for (const seg of segments) {
    // unwrap links / options
    for (let i = 0; i < 32 && curType; i++) {
      if (curType.kind === 'definedTypeLinkNode') {
        const r = resolveDefinedType(curType, curCtx)
        curType = r.type
        curCtx = r.ctx
      } else if (['optionTypeNode', 'zeroableOptionTypeNode', 'remainderOptionTypeNode'].includes(curType.kind)) {
        if (cur == null) throw new Error(`${label}: path goes through an empty option`)
        curType = curType.item
      } else break
    }
    if ('field' in seg) {
      if (seg.field === 'data' && curType?.kind === 'publicKeyTypeNode' && curType.accountLink) {
        if (!loadLinked) throw new Error(`${label}: reading linked account data needs an RPC connection`)
        if (typeof cur !== 'string') throw new Error(`${label}: expected an address before ".data"`)
        const loaded = await loadLinked(cur, curType.accountLink)
        cur = loaded.value
        curType = loaded.type
        curCtx = loaded.ctx
        continue
      }
      if (curType && curType.kind === 'structTypeNode') {
        const field = findByIdentifier(curType.fields ?? [], seg.field) as any
        if (!field) throw new Error(`${label}: no field "${seg.field}"`)
        cur = getByIdentifier(cur as Record<string, unknown>, field.identifier).value
        curType = field.type
      } else if (!curType) {
        cur = getByIdentifier(cur as Record<string, unknown>, seg.field).value
      } else {
        throw new Error(`${label}: cannot read field "${seg.field}" of a ${curType.kind}`)
      }
    } else {
      if (!Array.isArray(cur)) throw new Error(`${label}: cannot index a non-list value`)
      if (seg.index >= cur.length) throw new Error(`${label}: index ${seg.index} is out of bounds`)
      const t = curType
      cur = cur[seg.index]
      if (t?.kind === 'tupleTypeNode') curType = t.items?.[seg.index] ?? null
      else if (t && ['arrayTypeNode', 'setTypeNode'].includes(t.kind)) curType = t.item
      else curType = null
    }
    if (cur === undefined) throw new Error(`${label}: value not found`)
  }
  return { value: cur, type: curType, ctx: curCtx }
}
