/**
 * Codama v2 binary codec: encode JS values to bytes and decode bytes to JS values,
 * following the type, transform and count nodes of the spec.
 *
 * Conventions (shared by REST, MCP and decoded account responses):
 *  - integers: inputs may be numbers (safe range), bigints or decimal strings. Decoded
 *    u64/i64 are numbers when safe, decimal strings otherwise; u128/i128 are strings.
 *  - fixedPointTypeNode / dateTimeTypeNode / durationTypeNode: the RAW integer, never
 *    scaled. Clients convert (`raw / base^scale`, ticks per second).
 *  - bytesTypeNode: decoded as base64; inputs as base64 string, byte array, or
 *    `{ encoding, data }`.
 *  - enums: unit variants as the variant identifier string; variants with data as
 *    `{ [identifier]: data }` (inputs also accept `{ __kind, ...fields }`).
 *  - options: null for None.
 *  - maps: objects keyed by the stringified key.
 *
 * Every out-of-range or malformed value is an error. Nothing is truncated silently.
 */
import bs58 from 'bs58'
import type { CodamaV2IDL, V2Node, V2Program, V2TypeNode } from './types'
import { findByIdentifier, getByIdentifier } from './text'
import { base64ToBytes, bytesEqual, bytesToBase64, decodeBytes, encodeBytes, indexOfBytes } from './bytes'

const MAX_DEPTH = 64

// ─── Context / links ──────────────────────────────────────────────────────────

export interface CodecCtx {
  root: CodamaV2IDL
  program: V2Program
}

export function rootCtx(root: CodamaV2IDL): CodecCtx {
  return { root, program: root.program }
}

/** Program referenced by a programLinkNode (or the current one). */
export function resolveProgram(ctx: CodecCtx, link?: V2Node | null): V2Program {
  if (!link) return ctx.program
  const all = [ctx.root.program, ...(ctx.root.additionalPrograms ?? [])]
  const p = findByIdentifier(all, link.identifier)
  if (!p) throw new Error(`Program "${link.identifier}" not found in IDL`)
  return p
}

/** Resolve a definedTypeLinkNode to its definition (and the program it lives in). */
export function resolveDefinedType(link: V2Node, ctx: CodecCtx): { type: V2TypeNode; ctx: CodecCtx } {
  const program = resolveProgram(ctx, link.program)
  const def = findByIdentifier(program.definedTypes ?? [], link.identifier)
  if (!def) throw new Error(`Defined type "${link.identifier}" not found in IDL`)
  return { type: def.type, ctx: program === ctx.program ? ctx : { root: ctx.root, program } }
}

/** Follow definedTypeLinkNodes until a concrete type node (ignores link transforms). */
// ─── Integers / floats ────────────────────────────────────────────────────────

const INT_SPECS: Record<string, { bytes: number; signed: boolean }> = {
  u8: { bytes: 1, signed: false }, u16: { bytes: 2, signed: false }, u32: { bytes: 4, signed: false },
  u64: { bytes: 8, signed: false }, u128: { bytes: 16, signed: false },
  i8: { bytes: 1, signed: true }, i16: { bytes: 2, signed: true }, i32: { bytes: 4, signed: true },
  i64: { bytes: 8, signed: true }, i128: { bytes: 16, signed: true },
}

function toBigIntValue(v: unknown, what: string): bigint {
  if (typeof v === 'bigint') return v
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new Error(`${what}: expected an integer, got ${v}`)
    if (!Number.isSafeInteger(v)) throw new Error(`${what}: ${v} is outside the JS safe integer range — pass it as a decimal string`)
    return BigInt(v)
  }
  if (typeof v === 'string') {
    const s = v.trim()
    if (/^-?\d+$/.test(s)) return BigInt(s)
  }
  throw new Error(`${what}: expected an integer (number or decimal string), got ${JSON.stringify(v)}`)
}

function intRange(format: string): { min: bigint; max: bigint } {
  if (format === 'shortU16') return { min: 0n, max: 65535n }
  const spec = INT_SPECS[format]
  if (!spec) throw new Error(`Unsupported integer format "${format}"`)
  const bits = BigInt(spec.bytes * 8)
  return spec.signed ? { min: -(1n << (bits - 1n)), max: (1n << (bits - 1n)) - 1n } : { min: 0n, max: (1n << bits) - 1n }
}

export function encodeInteger(node: V2Node, value: unknown, what = 'value'): Uint8Array {
  const format = String(node.format)
  const v = toBigIntValue(value, what)
  const { min, max } = intRange(format)
  if (v < min || v > max) throw new Error(`${what}: ${v} is out of range for ${format} (${min}..${max})`)
  if (format === 'shortU16') {
    let n = Number(v)
    const out: number[] = []
    for (;;) {
      let b = n & 0x7f
      n >>= 7
      if (n === 0) { out.push(b); break }
      b |= 0x80
      out.push(b)
    }
    return Uint8Array.from(out)
  }
  const spec = INT_SPECS[format]
  let u = v < 0n ? v + (1n << BigInt(spec.bytes * 8)) : v
  const out = new Uint8Array(spec.bytes)
  for (let i = 0; i < spec.bytes; i++) { out[i] = Number(u & 0xffn); u >>= 8n }
  if (node.endian === 'be') out.reverse()
  return out
}

function decodeIntegerBig(node: V2Node, r: ByteReader): bigint {
  const format = String(node.format)
  if (format === 'shortU16') {
    let result = 0
    for (let i = 0; i < 3; i++) {
      const b = r.read(1)[0]
      result |= (b & 0x7f) << (7 * i)
      if ((b & 0x80) === 0) return BigInt(result)
    }
    throw new Error('Invalid shortU16 encoding')
  }
  const spec = INT_SPECS[format]
  if (!spec) throw new Error(`Unsupported integer format "${format}"`)
  const bytes = Uint8Array.from(r.read(spec.bytes))
  if (node.endian === 'be') bytes.reverse()
  let v = 0n
  for (let i = spec.bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i])
  if (spec.signed && v >= 1n << BigInt(spec.bytes * 8 - 1)) v -= 1n << BigInt(spec.bytes * 8)
  return v
}

/** JS representation of a decoded integer (see module conventions). */
function jsInteger(v: bigint, format: string): number | string {
  if (format === 'u128' || format === 'i128') return v.toString()
  if (format === 'u64' || format === 'i64') {
    return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v.toString()
  }
  return Number(v)
}

function encodeFloat(node: V2Node, value: unknown, what: string): Uint8Array {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (typeof value !== 'number' && Number.isNaN(n) && value !== 'NaN') throw new Error(`${what}: expected a number, got ${JSON.stringify(value)}`)
  const size = node.format === 'f32' ? 4 : node.format === 'f64' ? 8 : 0
  if (!size) throw new Error(`Unsupported float format "${node.format}"`)
  const buf = new ArrayBuffer(size)
  const dv = new DataView(buf)
  const le = node.endian !== 'be'
  if (size === 4) dv.setFloat32(0, n, le)
  else dv.setFloat64(0, n, le)
  return new Uint8Array(buf)
}

function decodeFloat(node: V2Node, r: ByteReader): number {
  const size = node.format === 'f32' ? 4 : node.format === 'f64' ? 8 : 0
  if (!size) throw new Error(`Unsupported float format "${node.format}"`)
  const bytes = r.read(size)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, size)
  const le = node.endian !== 'be'
  return size === 4 ? dv.getFloat32(0, le) : dv.getFloat64(0, le)
}

// ─── Byte writer / reader ─────────────────────────────────────────────────────

class ByteWriter {
  private buf: number[] = []
  cursor = 0

  write(bytes: ArrayLike<number>): void {
    if (this.cursor < 0) throw new Error('Negative write offset')
    while (this.buf.length < this.cursor) this.buf.push(0)
    for (let i = 0; i < bytes.length; i++) this.buf[this.cursor + i] = bytes[i]
    this.cursor += bytes.length
  }

  get length(): number {
    return Math.max(this.buf.length, this.cursor)
  }

  toBytes(): Uint8Array {
    const out = new Uint8Array(this.length)
    for (let i = 0; i < this.buf.length; i++) out[i] = this.buf[i] ?? 0
    return out
  }
}

class ByteReader {
  constructor(public bytes: Uint8Array, public cursor = 0) {}

  get remaining(): number {
    return this.bytes.length - this.cursor
  }

  read(n: number): Uint8Array {
    if (n < 0 || this.cursor + n > this.bytes.length) {
      throw new Error(`Unexpected end of data: needed ${n} byte(s) at offset ${this.cursor}, ${Math.max(0, this.remaining)} available`)
    }
    const out = this.bytes.subarray(this.cursor, this.cursor + n)
    this.cursor += n
    return out
  }

  peek(n: number): Uint8Array {
    return this.bytes.subarray(this.cursor, this.cursor + n)
  }

  seek(pos: number): void {
    if (pos < 0 || pos > this.bytes.length) throw new Error(`Offset ${pos} is outside the data (0..${this.bytes.length})`)
    this.cursor = pos
  }
}

function offsetTarget(strategy: string | undefined, offset: number, cursor: number, length: number, start: number | null): number {
  switch (strategy ?? 'relative') {
    case 'relative':
    case 'padded':
      return cursor + offset
    case 'absolute':
      return offset >= 0 ? offset : length + offset
    case 'preOffset':
      if (start === null) throw new Error('"preOffset" strategy is only valid on postOffsetTransformNode')
      return start + offset
    default:
      throw new Error(`Unsupported offset strategy "${strategy}"`)
  }
}

// ─── Value nodes → JS ─────────────────────────────────────────────────────────

const PLAIN_VALUE_KINDS = new Set([
  'arrayValueNode', 'booleanValueNode', 'bytesValueNode', 'constantValueNode', 'enumValueNode', 'floatValueNode',
  'integerValueNode', 'mapValueNode', 'noneValueNode', 'publicKeyValueNode', 'setValueNode', 'someValueNode',
  'stringValueNode', 'structValueNode', 'tupleValueNode',
])

/** True when the node is a value node that needs no instruction context (recursively). */
export function isPlainValueNode(node: V2Node | null | undefined): boolean {
  if (!node || !PLAIN_VALUE_KINDS.has(node.kind)) return false
  switch (node.kind) {
    case 'arrayValueNode': case 'setValueNode': case 'tupleValueNode': return (node.items ?? []).every(isPlainValueNode)
    case 'structValueNode': return (node.fields ?? []).every((f: V2Node) => isPlainValueNode(f.value))
    case 'mapValueNode': return (node.entries ?? []).every((e: V2Node) => isPlainValueNode(e.key) && isPlainValueNode(e.value))
    case 'someValueNode': case 'constantValueNode': return isPlainValueNode(node.value)
    case 'enumValueNode': return node.value == null || isPlainValueNode(node.value)
    default: return true
  }
}

/** Convert a plain value node to the JS value the codec accepts. Throws on contextual nodes. */
export function valueNodeToJs(node: V2Node): any {
  switch (node?.kind) {
    case 'integerValueNode': return String(node.value)
    case 'floatValueNode': return Number(node.value)
    case 'booleanValueNode': return !!node.boolean
    case 'stringValueNode': return String(node.string)
    case 'bytesValueNode': return encodeBytes(String(node.data ?? ''), node.encoding)
    case 'publicKeyValueNode': return String(node.publicKey)
    case 'noneValueNode': return null
    case 'someValueNode': return valueNodeToJs(node.value)
    case 'arrayValueNode': case 'setValueNode': case 'tupleValueNode': return (node.items ?? []).map(valueNodeToJs)
    case 'structValueNode': return Object.fromEntries((node.fields ?? []).map((f: V2Node) => [f.identifier, valueNodeToJs(f.value)]))
    case 'mapValueNode': return Object.fromEntries((node.entries ?? []).map((e: V2Node) => [String(jsKey(valueNodeToJs(e.key))), valueNodeToJs(e.value)]))
    case 'enumValueNode': return node.value == null ? String(node.variant) : { [node.variant]: valueNodeToJs(node.value) }
    case 'constantValueNode': return valueNodeToJs(node.value)
    default: throw new Error(`"${node?.kind}" is not a constant value`)
  }
}

function jsKey(k: any): string {
  return k instanceof Uint8Array ? bytesToBase64(k) : String(k)
}

/** Human-readable rendering of a value node (docs / summaries). */
export function describeValueNode(node: V2Node | null | undefined): string {
  if (!node) return ''
  switch (node.kind) {
    case 'injectedValueNode': return `<${node.key}>`
    case 'accountValueNode': return `accounts.${node.identifier}`
    case 'accountBumpValueNode': return `bump(${node.identifier})`
    case 'accountDataValueNode': return `accounts.${node.account}.data${node.path ? '.' + node.path : ''}`
    case 'dataValueNode': return `data.${node.path}`
    case 'payerValueNode': return 'payer'
    case 'identityValueNode': return 'identity'
    case 'programIdValueNode': return 'programId'
    case 'programLinkNode': return `program(${node.identifier})`
    case 'pdaValueNode': return `pda(${node.pda?.identifier ?? 'inline'})`
    case 'conditionalValueNode': return 'conditional'
    case 'bytesValueNode': return `${node.encoding}:${node.data}`
    default:
      try {
        const v = valueNodeToJs(node)
        return typeof v === 'string' ? v : JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? bytesToBase64(x) : x))
      } catch {
        return node.kind
      }
  }
}

// ─── Encoding ─────────────────────────────────────────────────────────────────

export function encodeConstant(node: V2Node, ctx: CodecCtx): Uint8Array {
  if (node?.kind !== 'constantValueNode') throw new Error(`Expected constantValueNode, got "${node?.kind}"`)
  return encodeToBytes(node.type, valueNodeToJs(node.value), ctx, 'constant')
}

export function encodeToBytes(type: V2TypeNode, value: unknown, ctx: CodecCtx, path = 'value'): Uint8Array {
  const w = new ByteWriter()
  encodeNode(type, value, w, ctx, path, 0)
  return w.toBytes()
}

function encodeNode(type: V2TypeNode, value: unknown, w: ByteWriter, ctx: CodecCtx, path: string, depth: number): void {
  if (depth > MAX_DEPTH) throw new Error('Type nesting too deep')
  if (!type || typeof type.kind !== 'string') throw new Error(`${path}: missing type node`)
  const transforms: V2Node[] = Array.isArray(type.transforms) ? type.transforms : []
  encodeTransformed(type, transforms, transforms.length - 1, value, w, ctx, path, depth)
}

function encodeTransformed(
  type: V2TypeNode, ts: V2Node[], i: number, value: unknown, w: ByteWriter, ctx: CodecCtx, path: string, depth: number,
): void {
  if (i < 0) return encodeBase(type, value, w, ctx, path, depth)
  const t = ts[i]
  const inner = (ww: ByteWriter) => encodeTransformed(type, ts, i - 1, value, ww, ctx, path, depth)
  switch (t.kind) {
    case 'fixedSizeTransformNode': {
      const sub = new ByteWriter()
      inner(sub)
      const bytes = sub.toBytes()
      const size = Number(t.size)
      if (bytes.length > size) throw new Error(`${path}: encoded value is ${bytes.length} bytes, larger than its fixed size of ${size}`)
      const out = new Uint8Array(size)
      out.set(bytes)
      w.write(out)
      return
    }
    case 'sizePrefixTransformNode': {
      const sub = new ByteWriter()
      inner(sub)
      const bytes = sub.toBytes()
      w.write(encodeInteger(t.prefix, bytes.length, `${path} (size prefix)`))
      w.write(bytes)
      return
    }
    case 'sentinelTransformNode': {
      const sub = new ByteWriter()
      inner(sub)
      const bytes = sub.toBytes()
      const sentinel = encodeConstant(t.sentinel, ctx)
      if (indexOfBytes(bytes, sentinel) !== -1) throw new Error(`${path}: encoded value contains its own sentinel bytes`)
      w.write(bytes)
      w.write(sentinel)
      return
    }
    case 'hiddenPrefixTransformNode':
      for (const c of t.prefix ?? []) w.write(encodeConstant(c, ctx))
      inner(w)
      return
    case 'hiddenSuffixTransformNode':
      inner(w)
      for (const c of t.suffix ?? []) w.write(encodeConstant(c, ctx))
      return
    case 'preOffsetTransformNode':
      w.cursor = offsetTarget(t.strategy, Number(t.offset), w.cursor, w.length, null)
      if (w.cursor < 0) throw new Error(`${path}: pre-offset moves before the start of the data`)
      inner(w)
      return
    case 'postOffsetTransformNode': {
      const start = w.cursor
      inner(w)
      w.cursor = offsetTarget(t.strategy, Number(t.offset), w.cursor, w.length, start)
      if (w.cursor < 0) throw new Error(`${path}: post-offset moves before the start of the data`)
      return
    }
    default:
      throw new Error(`${path}: unsupported transform "${t.kind}"`)
  }
}

function toByteInput(value: unknown, path: string): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (Array.isArray(value)) {
    if (!value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) throw new Error(`${path}: byte arrays must contain integers 0..255`)
    return Uint8Array.from(value as number[])
  }
  if (typeof value === 'string') {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) throw new Error(`${path}: expected base64 bytes`)
    return base64ToBytes(value)
  }
  if (value && typeof value === 'object' && typeof (value as any).data === 'string') {
    return encodeBytes((value as any).data, (value as any).encoding ?? 'base64')
  }
  throw new Error(`${path}: expected bytes (base64 string, byte array or { encoding, data })`)
}

function zeros(n: number): Uint8Array {
  return new Uint8Array(n)
}

function encodeCount(count: V2Node, n: number, w: ByteWriter, path: string): void {
  switch (count?.kind) {
    case 'fixedCountNode':
      if (n !== Number(count.value)) throw new Error(`${path}: expected exactly ${count.value} item(s), got ${n}`)
      return
    case 'prefixedCountNode':
      w.write(encodeInteger(count.prefix, n, `${path} (length prefix)`))
      return
    case 'remainderCountNode':
    case 'sentinelCountNode':
      return
    default:
      throw new Error(`${path}: unsupported count node "${count?.kind}"`)
  }
}

function finishCount(count: V2Node, w: ByteWriter, ctx: CodecCtx): void {
  if (count?.kind === 'sentinelCountNode' && (count.strategy ?? 'required') !== 'omitted') {
    w.write(encodeConstant(count.sentinel, ctx))
  }
}

function parseEnumInput(value: unknown, type: V2Node, path: string): { variant: V2Node; index: number; data: unknown } {
  const variants: V2Node[] = type.variants ?? []
  const byName = (name: string) => {
    const v = findByIdentifier(variants as any[], name)
    if (!v) throw new Error(`${path}: unknown enum variant "${name}" (expected one of ${variants.map((x) => x.identifier).join(', ')})`)
    return v
  }
  let variant: V2Node
  let data: unknown
  if (typeof value === 'string') {
    variant = byName(value)
  } else if (typeof value === 'number') {
    const found = variants.find((v, i) => (v.discriminator ?? i) === value)
    if (!found) throw new Error(`${path}: no enum variant with discriminator ${value}`)
    variant = found
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    if (typeof obj.__kind === 'string') {
      variant = byName(obj.__kind)
      const rest = { ...obj }
      delete rest.__kind
      const isStruct = variant.data?.kind === 'structTypeNode'
      data = isStruct ? rest : (rest.value ?? rest.fields ?? rest[0])
    } else {
      const keys = Object.keys(obj)
      if (keys.length !== 1) throw new Error(`${path}: enum value must be a variant name, { "<variant>": data } or { "__kind": "<variant>", ... }`)
      variant = byName(keys[0])
      data = obj[keys[0]]
    }
  } else {
    throw new Error(`${path}: expected an enum variant`)
  }
  return { variant, index: variants.indexOf(variant), data }
}

function encodeBase(type: V2TypeNode, value: unknown, w: ByteWriter, ctx: CodecCtx, path: string, depth: number): void {
  const next = (t: V2TypeNode, v: unknown, p: string, c: CodecCtx = ctx) => encodeNode(t, v, w, c, p, depth + 1)
  switch (type.kind) {
    case 'integerTypeNode':
      w.write(encodeInteger(type, value, path))
      return
    case 'floatTypeNode':
      w.write(encodeFloat(type, value, path))
      return
    case 'fixedPointTypeNode':
    case 'dateTimeTypeNode':
    case 'durationTypeNode':
      next(type.number, value, path)
      return
    case 'booleanTypeNode': {
      let b: boolean
      if (typeof value === 'boolean') b = value
      else if (value === 'true' || value === 1 || value === '1') b = true
      else if (value === 'false' || value === 0 || value === '0') b = false
      else throw new Error(`${path}: expected a boolean, got ${JSON.stringify(value)}`)
      next(type.size ?? { kind: 'integerTypeNode', format: 'u8' }, b ? 1 : 0, path)
      return
    }
    case 'publicKeyTypeNode': {
      if (typeof value !== 'string') throw new Error(`${path}: expected a base58 public key`)
      let bytes: Uint8Array
      try { bytes = bs58.decode(value) } catch { throw new Error(`${path}: "${value}" is not valid base58`) }
      if (bytes.length !== 32) throw new Error(`${path}: "${value}" is not a 32-byte public key`)
      w.write(bytes)
      return
    }
    case 'stringTypeNode': {
      if (value == null || typeof value === 'object') throw new Error(`${path}: expected a string`)
      w.write(encodeBytes(String(value), type.encoding ?? 'utf8'))
      return
    }
    case 'bytesTypeNode':
      w.write(toByteInput(value, path))
      return
    case 'optionTypeNode': {
      const prefix = type.prefix ?? { kind: 'integerTypeNode', format: 'u8' }
      if (value === null || value === undefined) {
        w.write(encodeInteger(prefix, 0, `${path} (option prefix)`))
        if (type.fixed) {
          const size = fixedSizeOf(type.item, ctx)
          if (size === null) throw new Error(`${path}: fixed option item has no fixed size`)
          w.write(zeros(size))
        }
        return
      }
      w.write(encodeInteger(prefix, 1, `${path} (option prefix)`))
      next(type.item, value, path)
      return
    }
    case 'zeroableOptionTypeNode': {
      if (value === null || value === undefined) {
        if (type.zeroValue) w.write(encodeConstant(type.zeroValue, ctx))
        else {
          const size = fixedSizeOf(type.item, ctx)
          if (size === null) throw new Error(`${path}: zeroable option item has no fixed size`)
          w.write(zeros(size))
        }
        return
      }
      next(type.item, value, path)
      return
    }
    case 'remainderOptionTypeNode':
      if (value === null || value === undefined) return
      next(type.item, value, path)
      return
    case 'arrayTypeNode':
    case 'setTypeNode': {
      if (!Array.isArray(value)) throw new Error(`${path}: expected an array`)
      encodeCount(type.count, value.length, w, path)
      value.forEach((item, i) => next(type.item, item, `${path}[${i}]`))
      finishCount(type.count, w, ctx)
      return
    }
    case 'mapTypeNode': {
      let entries: Array<[unknown, unknown]>
      if (Array.isArray(value)) entries = value as Array<[unknown, unknown]>
      else if (value && typeof value === 'object') entries = Object.entries(value as Record<string, unknown>)
      else throw new Error(`${path}: expected an object or an array of [key, value] pairs`)
      encodeCount(type.count, entries.length, w, path)
      for (const [k, v] of entries) {
        next(type.key, k, `${path}.<key>`)
        next(type.value, v, `${path}[${String(k)}]`)
      }
      finishCount(type.count, w, ctx)
      return
    }
    case 'tupleTypeNode': {
      const items: V2Node[] = type.items ?? []
      if (!Array.isArray(value) || value.length !== items.length) throw new Error(`${path}: expected a tuple of ${items.length} item(s)`)
      items.forEach((t, i) => next(t, value[i], `${path}[${i}]`))
      return
    }
    case 'structTypeNode': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path}: expected an object`)
      for (const field of type.fields ?? []) {
        const fieldPath = path === 'value' ? field.identifier : `${path}.${field.identifier}`
        let { found, value: v } = getByIdentifier(value as Record<string, unknown>, field.identifier)
        if (!found || v === undefined) {
          if (field.defaultValue && isPlainValueNode(field.defaultValue)) {
            v = valueNodeToJs(field.defaultValue)
            found = true
          } else if (field.defaultValue) {
            throw new Error(`${fieldPath}: has a contextual default (${field.defaultValue.kind}) that must be resolved before encoding`)
          } else {
            throw new Error(`Missing value for "${fieldPath}"`)
          }
        }
        next(field.type, v, fieldPath)
      }
      return
    }
    case 'enumTypeNode': {
      const { variant, index, data } = parseEnumInput(value, type, path)
      next(type.size ?? { kind: 'integerTypeNode', format: 'u8' }, variant.discriminator ?? index, `${path} (enum discriminator)`)
      if (variant.data) next(variant.data, data, `${path}.${variant.identifier}`)
      return
    }
    case 'definedTypeLinkNode': {
      const resolved = resolveDefinedType(type, ctx)
      next(resolved.type, value, path, resolved.ctx)
      return
    }
    default:
      throw new Error(`${path}: unsupported Codama type node "${type.kind}"`)
  }
}

// ─── Decoding ─────────────────────────────────────────────────────────────────

export function decodeFromBytes(type: V2TypeNode, bytes: Uint8Array, ctx: CodecCtx, start = 0): { value: unknown; end: number } {
  const r = new ByteReader(bytes, start)
  const value = decodeNode(type, r, ctx, 'value', 0)
  return { value, end: r.cursor }
}

function decodeNode(type: V2TypeNode, r: ByteReader, ctx: CodecCtx, path: string, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error('Type nesting too deep')
  if (!type || typeof type.kind !== 'string') throw new Error(`${path}: missing type node`)
  const transforms: V2Node[] = Array.isArray(type.transforms) ? type.transforms : []
  return decodeTransformed(type, transforms, transforms.length - 1, r, ctx, path, depth)
}

function decodeTransformed(type: V2TypeNode, ts: V2Node[], i: number, r: ByteReader, ctx: CodecCtx, path: string, depth: number): unknown {
  if (i < 0) return decodeBase(type, r, ctx, path, depth)
  const t = ts[i]
  const inner = (rr: ByteReader) => decodeTransformed(type, ts, i - 1, rr, ctx, path, depth)
  switch (t.kind) {
    case 'fixedSizeTransformNode':
      return inner(new ByteReader(r.read(Number(t.size))))
    case 'sizePrefixTransformNode': {
      const len = decodeIntegerBig(t.prefix, r)
      return inner(new ByteReader(r.read(Number(len))))
    }
    case 'sentinelTransformNode': {
      const sentinel = encodeConstant(t.sentinel, ctx)
      const idx = indexOfBytes(r.bytes, sentinel, r.cursor)
      if (idx === -1) throw new Error(`${path}: sentinel not found`)
      const sub = new ByteReader(r.bytes.subarray(r.cursor, idx))
      r.seek(idx + sentinel.length)
      return inner(sub)
    }
    case 'hiddenPrefixTransformNode':
      for (const c of t.prefix ?? []) {
        const expected = encodeConstant(c, ctx)
        if (!bytesEqual(r.read(expected.length), expected)) throw new Error(`${path}: hidden prefix mismatch`)
      }
      return inner(r)
    case 'hiddenSuffixTransformNode': {
      const v = inner(r)
      for (const c of t.suffix ?? []) {
        const expected = encodeConstant(c, ctx)
        if (!bytesEqual(r.read(expected.length), expected)) throw new Error(`${path}: hidden suffix mismatch`)
      }
      return v
    }
    case 'preOffsetTransformNode':
      r.seek(offsetTarget(t.strategy, Number(t.offset), r.cursor, r.bytes.length, null))
      return inner(r)
    case 'postOffsetTransformNode': {
      const start = r.cursor
      const v = inner(r)
      r.seek(offsetTarget(t.strategy, Number(t.offset), r.cursor, r.bytes.length, start))
      return v
    }
    default:
      throw new Error(`${path}: unsupported transform "${t.kind}"`)
  }
}

function decodeCountedItems(type: V2Node, r: ByteReader, ctx: CodecCtx, path: string, decodeItem: (p: string) => unknown): unknown[] {
  const count = type.count
  const out: unknown[] = []
  switch (count?.kind) {
    case 'fixedCountNode': {
      const n = Number(count.value)
      for (let i = 0; i < n; i++) out.push(decodeItem(`${path}[${i}]`))
      return out
    }
    case 'prefixedCountNode': {
      const n = Number(decodeIntegerBig(count.prefix, r))
      if (n > r.remaining) throw new Error(`${path}: length prefix ${n} exceeds the remaining data`)
      for (let i = 0; i < n; i++) out.push(decodeItem(`${path}[${i}]`))
      return out
    }
    case 'remainderCountNode': {
      while (r.remaining > 0) {
        const before = r.cursor
        out.push(decodeItem(`${path}[${out.length}]`))
        if (r.cursor === before) throw new Error(`${path}: zero-size items cannot use a remainder count`)
      }
      return out
    }
    case 'sentinelCountNode': {
      const sentinel = encodeConstant(count.sentinel, ctx)
      const strategy = count.strategy ?? 'required'
      for (;;) {
        if (r.remaining < sentinel.length) {
          if (strategy === 'required') throw new Error(`${path}: missing sentinel`)
          return out
        }
        if (bytesEqual(r.peek(sentinel.length), sentinel)) {
          r.read(sentinel.length)
          return out
        }
        if (r.remaining === 0) return out
        out.push(decodeItem(`${path}[${out.length}]`))
      }
    }
    default:
      throw new Error(`${path}: unsupported count node "${count?.kind}"`)
  }
}

function decodeBase(type: V2TypeNode, r: ByteReader, ctx: CodecCtx, path: string, depth: number): unknown {
  const next = (t: V2TypeNode, p: string, rr: ByteReader = r, c: CodecCtx = ctx) => decodeNode(t, rr, c, p, depth + 1)
  switch (type.kind) {
    case 'integerTypeNode':
      return jsInteger(decodeIntegerBig(type, r), String(type.format))
    case 'floatTypeNode':
      return decodeFloat(type, r)
    case 'fixedPointTypeNode':
    case 'dateTimeTypeNode':
    case 'durationTypeNode':
      return next(type.number, path)
    case 'booleanTypeNode': {
      const size = type.size ?? { kind: 'integerTypeNode', format: 'u8' }
      return decodeIntegerBig(size, r) !== 0n
    }
    case 'publicKeyTypeNode':
      return bs58.encode(r.read(32))
    case 'stringTypeNode': {
      const s = decodeBytes(r.read(r.remaining), type.encoding ?? 'utf8')
      return (type.encoding ?? 'utf8') === 'utf8' ? s.split('\u0000').join('') : s
    }
    case 'bytesTypeNode':
      return bytesToBase64(r.read(r.remaining))
    case 'optionTypeNode': {
      const prefix = type.prefix ?? { kind: 'integerTypeNode', format: 'u8' }
      const tag = decodeIntegerBig(prefix, r)
      if (tag === 0n) {
        if (type.fixed) {
          const size = fixedSizeOf(type.item, ctx)
          if (size === null) throw new Error(`${path}: fixed option item has no fixed size`)
          r.read(size)
        }
        return null
      }
      return next(type.item, path)
    }
    case 'zeroableOptionTypeNode': {
      const zero = type.zeroValue ? encodeConstant(type.zeroValue, ctx) : null
      const size = zero ? zero.length : fixedSizeOf(type.item, ctx)
      if (size === null) throw new Error(`${path}: zeroable option item has no fixed size`)
      const peek = r.peek(size)
      const isNone = zero ? bytesEqual(peek, zero) : peek.length === size && peek.every((b) => b === 0)
      if (isNone) {
        r.read(size)
        return null
      }
      return next(type.item, path)
    }
    case 'remainderOptionTypeNode':
      return r.remaining > 0 ? next(type.item, path) : null
    case 'arrayTypeNode':
    case 'setTypeNode':
      return decodeCountedItems(type, r, ctx, path, (p) => next(type.item, p))
    case 'mapTypeNode': {
      const pairs = decodeCountedItems(type, r, ctx, path, (p) => [next(type.key, `${p}.<key>`), next(type.value, p)]) as Array<[unknown, unknown]>
      const primitiveKeys = pairs.every(([k]) => ['string', 'number', 'boolean'].includes(typeof k))
      return primitiveKeys ? Object.fromEntries(pairs.map(([k, v]) => [String(k), v])) : pairs
    }
    case 'tupleTypeNode':
      return (type.items ?? []).map((t: V2Node, i: number) => next(t, `${path}[${i}]`))
    case 'structTypeNode': {
      const obj: Record<string, unknown> = {}
      for (const field of type.fields ?? []) obj[field.identifier] = next(field.type, path === 'value' ? field.identifier : `${path}.${field.identifier}`)
      return obj
    }
    case 'enumTypeNode': {
      const size = type.size ?? { kind: 'integerTypeNode', format: 'u8' }
      const disc = Number(decodeIntegerBig(size, r))
      const variants: V2Node[] = type.variants ?? []
      const variant = variants.find((v, i) => (v.discriminator ?? i) === disc)
      if (!variant) throw new Error(`${path}: unknown enum discriminator ${disc}`)
      if (!variant.data) return variant.identifier
      return { [variant.identifier]: next(variant.data, `${path}.${variant.identifier}`) }
    }
    case 'definedTypeLinkNode': {
      const resolved = resolveDefinedType(type, ctx)
      return next(resolved.type, path, r, resolved.ctx)
    }
    default:
      throw new Error(`${path}: unsupported Codama type node "${type.kind}"`)
  }
}

// ─── Static sizes ─────────────────────────────────────────────────────────────

/** Byte size of a type when it is the same for every value, else null. */
export function fixedSizeOf(type: V2TypeNode, ctx: CodecCtx, depth = 0): number | null {
  if (!type || depth > MAX_DEPTH) return null
  let size = baseFixedSize(type, ctx, depth)
  for (const t of (type.transforms ?? []) as V2Node[]) {
    switch (t.kind) {
      case 'fixedSizeTransformNode': size = Number(t.size); break
      case 'sizePrefixTransformNode': case 'sentinelTransformNode': size = null; break
      case 'hiddenPrefixTransformNode': case 'hiddenSuffixTransformNode': {
        if (size === null) break
        for (const c of (t.prefix ?? t.suffix ?? []) as V2Node[]) {
          try { size += encodeConstant(c, ctx).length } catch { size = null; break }
        }
        break
      }
      case 'preOffsetTransformNode': case 'postOffsetTransformNode':
        size = size !== null && (t.strategy ?? 'relative') === 'padded' ? size + Number(t.offset) : null
        break
      default: size = null
    }
  }
  return size
}

function baseFixedSize(type: V2TypeNode, ctx: CodecCtx, depth: number): number | null {
  const sub = (t: V2TypeNode, c: CodecCtx = ctx) => fixedSizeOf(t, c, depth + 1)
  switch (type.kind) {
    case 'integerTypeNode':
      return type.format === 'shortU16' ? null : INT_SPECS[type.format]?.bytes ?? null
    case 'floatTypeNode':
      return type.format === 'f32' ? 4 : type.format === 'f64' ? 8 : null
    case 'fixedPointTypeNode': case 'dateTimeTypeNode': case 'durationTypeNode':
      return sub(type.number)
    case 'booleanTypeNode':
      return type.size ? sub(type.size) : 1
    case 'publicKeyTypeNode':
      return 32
    case 'optionTypeNode': {
      if (!type.fixed) return null
      const p = sub(type.prefix ?? { kind: 'integerTypeNode', format: 'u8' })
      const item = sub(type.item)
      return p === null || item === null ? null : p + item
    }
    case 'zeroableOptionTypeNode':
      return sub(type.item)
    case 'arrayTypeNode': case 'setTypeNode': {
      if (type.count?.kind !== 'fixedCountNode') return null
      const item = sub(type.item)
      return item === null ? null : item * Number(type.count.value)
    }
    case 'mapTypeNode': {
      if (type.count?.kind !== 'fixedCountNode') return null
      const k = sub(type.key)
      const v = sub(type.value)
      return k === null || v === null ? null : (k + v) * Number(type.count.value)
    }
    case 'tupleTypeNode': {
      let total = 0
      for (const t of type.items ?? []) { const s = sub(t); if (s === null) return null; total += s }
      return total
    }
    case 'structTypeNode': {
      let total = 0
      for (const f of type.fields ?? []) { const s = sub(f.type); if (s === null) return null; total += s }
      return total
    }
    case 'enumTypeNode': {
      const d = sub(type.size ?? { kind: 'integerTypeNode', format: 'u8' })
      if (d === null) return null
      let dataSize: number | null | undefined
      for (const v of type.variants ?? []) {
        const s = v.data ? sub(v.data) : 0
        if (s === null) return null
        if (dataSize === undefined) dataSize = s
        else if (dataSize !== s) return null
      }
      return d + (dataSize ?? 0)
    }
    case 'definedTypeLinkNode': {
      try {
        const resolved = resolveDefinedType(type, ctx)
        return sub(resolved.type, resolved.ctx)
      } catch {
        return null
      }
    }
    default:
      return null
  }
}
