/**
 * PDA (Program Derived Address) Service
 * Derives Solana PDAs from IDL seed definitions.
 * Pure Web Crypto + BigInt — no Node.js deps, Workers-compatible.
 */

import type { AnchorIDL, AnchorInstruction, CodamaIDL, CodamaTypeNode } from './idl-parser'
import {
  getDefinedTypeName,
  getInstruction,
  lookupType,
  normalizeField,
  resolveCodamaType,
  resolveType,
} from './idl-parser'
import { fetchAccountInfo } from '../utils/solana-rpc'

// ────────────────────────────────────────────────────────
// Ed25519 curve check  (GF(2^255 − 19))
// ────────────────────────────────────────────────────────

const ED25519_P = 57896044618658097711785492504343953926634992332820282019728792003956564819949n // 2^255 - 19
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n // -121665/121666 mod P

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n
  base = ((base % mod) + mod) % mod
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod
    exp >>= 1n
    base = (base * base) % mod
  }
  return result
}

/**
 * Check whether a 32-byte value is a valid ed25519 curve point.
 * PDA addresses must NOT be on the curve.
 */
function isOnCurve(point: Uint8Array): boolean {
  if (point.length !== 32) return false

  // Decode y (little-endian, lower 255 bits)
  const yBytes = new Uint8Array(point)
  const signBit = (yBytes[31] >> 7) & 1
  yBytes[31] &= 0x7f
  let y = 0n
  for (let i = 0; i < 32; i++) y |= BigInt(yBytes[i]) << BigInt(i * 8)
  if (y >= ED25519_P) return false

  // x² = (y² − 1) / (d·y² + 1)  mod p
  const y2 = (y * y) % ED25519_P
  const num = (y2 - 1n + ED25519_P) % ED25519_P
  const den = ((ED25519_D * y2) % ED25519_P + 1n) % ED25519_P
  const denInv = modPow(den, ED25519_P - 2n, ED25519_P)
  const x2 = (num * denInv) % ED25519_P

  if (x2 === 0n) return signBit === 0

  // Euler criterion: QR iff x2^((p-1)/2) ≡ 1
  return modPow(x2, (ED25519_P - 1n) / 2n, ED25519_P) === 1n
}

// ────────────────────────────────────────────────────────
// createProgramAddress / findProgramAddress
// ────────────────────────────────────────────────────────

const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress')

async function createProgramAddress(
  seeds: Uint8Array[],
  programId: Uint8Array,
): Promise<Uint8Array> {
  for (const seed of seeds) {
    if (seed.length > 32) throw new Error(`Seed exceeds 32 bytes (got ${seed.length})`)
  }

  let totalLen = 0
  for (const s of seeds) totalLen += s.length
  totalLen += programId.length + PDA_MARKER.length

  const buf = new Uint8Array(totalLen)
  let off = 0
  for (const s of seeds) { buf.set(s, off); off += s.length }
  buf.set(programId, off); off += programId.length
  buf.set(PDA_MARKER, off)

  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buf))
  if (isOnCurve(hash)) throw new Error('Point is on the ed25519 curve')
  return hash
}

async function findProgramAddress(
  seeds: Uint8Array[],
  programId: Uint8Array,
): Promise<[Uint8Array, number]> {
  for (let bump = 255; bump >= 0; bump--) {
    try {
      const addr = await createProgramAddress(
        [...seeds, new Uint8Array([bump])],
        programId,
      )
      return [addr, bump]
    } catch {
      continue
    }
  }
  throw new Error('Could not find a valid PDA (exhausted all 256 bumps)')
}

// ────────────────────────────────────────────────────────
// Base58 helpers  (self-contained, no external deps)
// ────────────────────────────────────────────────────────

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function base58Decode(str: string): Uint8Array {
  const bytes: number[] = []
  for (const c of str) {
    const idx = B58.indexOf(c)
    if (idx === -1) throw new Error(`Invalid base58 character: ${c}`)
    let carry = idx
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58
      bytes[j] = carry & 0xff
      carry >>= 8
    }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8 }
  }
  for (const c of str) { if (c !== '1') break; bytes.push(0) }
  return new Uint8Array(bytes.reverse())
}

function base58Encode(bytes: Uint8Array): string {
  let leadingZeros = 0
  for (const b of bytes) { if (b !== 0) break; leadingZeros++ }
  const digits: number[] = []
  for (const byte of bytes) {
    let carry = byte
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0 }
  }
  let result = '1'.repeat(leadingZeros)
  for (let i = digits.length - 1; i >= 0; i--) result += B58[digits[i]]
  return result
}

function isValidBase58Pubkey(str: string): boolean {
  if (!str || str.length < 32 || str.length > 44) return false
  for (const c of str) { if (B58.indexOf(c) === -1) return false }
  return true
}

function toHex(arr: Uint8Array): string {
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('')
}

// ────────────────────────────────────────────────────────
// Seed resolution from IDL
// ────────────────────────────────────────────────────────

/** Unified seed descriptor from both old and new Anchor IDL formats. */
interface RawSeed {
  kind: string
  value?: any       // byte[] (new) or string (old) for const; string for old arg/account
  path?: string     // new format arg/account name
}

/** Encode seed bytes from a const IDL seed. */
function constSeedToBytes(seed: RawSeed): { bytes: Uint8Array; description: string } {
  if (Array.isArray(seed.value)) {
    const bytes = new Uint8Array(seed.value)
    let desc: string
    try { desc = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { desc = `0x${toHex(bytes)}` }
    return { bytes, description: desc }
  }
  // Old format: value is a string
  const str = String(seed.value ?? '')
  return { bytes: new TextEncoder().encode(str), description: str }
}

/** A type written on the seed itself (legacy IDLs), as a type string, or undefined. */
function legacySeedType(seed: RawSeed): string | undefined {
  const t = (seed as any).type
  return t === undefined || t === null ? undefined : resolveType(t)
}

/** Name every seed over Solana's 32-byte limit instead of failing generically later. */
function assertSeedLengths(seeds: Uint8Array[], info: Array<{ name?: string; description?: string; kind: string }>): void {
  seeds.forEach((bytes, i) => {
    if (bytes.length > 32) {
      const label = info[i]?.name ?? info[i]?.description ?? info[i]?.kind ?? `#${i}`
      throw new PdaSeedError(`Seed "${label}" is ${bytes.length} bytes; a PDA seed can be at most 32 bytes`)
    }
  })
}

/** Get the name / path for an arg or account seed (works with both IDL formats). */
function seedName(seed: RawSeed): string {
  return seed.path || (typeof seed.value === 'string' ? seed.value : '') || ''
}

/**
 * A seed value that cannot be encoded for its declared type. Thrown instead of falling
 * back to UTF-8 text, which used to produce a valid but wrong address silently.
 */
export class PdaSeedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PdaSeedError'
  }
}

const INT_WIDTHS: Record<string, number> = {
  u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4,
  u64: 8, i64: 8, u128: 16, i128: 16,
}

function seedErr(seed: string, type: string | undefined, msg: string): PdaSeedError {
  return new PdaSeedError(`Seed "${seed}"${type ? ` (${type})` : ''}: ${msg}`)
}

/** Little-endian fixed-width integer, range-checked (two's complement for signed types). */
function encodeIntSeed(value: unknown, format: string, seed: string): Uint8Array {
  const size = INT_WIDTHS[format]
  let v: bigint
  if (typeof value === 'bigint') v = value
  else if (typeof value === 'number' && Number.isInteger(value)) v = BigInt(value)
  else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) v = BigInt(value.trim())
  else throw seedErr(seed, format, `expected an integer (number or decimal string), got ${JSON.stringify(value)}`)
  const bits = BigInt(size * 8)
  const signed = format.startsWith('i')
  const min = signed ? -(1n << (bits - 1n)) : 0n
  const max = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n
  if (v < min || v > max) throw seedErr(seed, format, `${v} is out of range (${min}..${max})`)
  if (v < 0n) v += 1n << bits
  const buf = new Uint8Array(size)
  for (let i = 0; i < size; i++) buf[i] = Number((v >> BigInt(i * 8)) & 0xffn)
  return buf
}

function encodePubkeySeed(value: unknown, seed: string, type = 'pubkey'): Uint8Array {
  if (typeof value !== 'string' || !isValidBase58Pubkey(value)) {
    throw seedErr(seed, type, `expected a base58 public key, got ${JSON.stringify(value)}`)
  }
  const bytes = base58Decode(value)
  if (bytes.length !== 32) throw seedErr(seed, type, `"${value}" does not decode to 32 bytes`)
  return bytes
}

/**
 * Parse a byte-string seed value. Accepted forms: an array of integers 0..255, a
 * 0x-prefixed hex string, base58 (only when exactly `expectedLength` = 32 bytes, i.e.
 * a key-like value), or base64.
 */
function parseBytesSeed(value: unknown, seed: string, type: string, expectedLength?: number): Uint8Array {
  let bytes: Uint8Array | null = null
  if (value instanceof Uint8Array) bytes = value
  else if (Array.isArray(value)) {
    if (!value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
      throw seedErr(seed, type, 'byte arrays must contain integers 0..255')
    }
    bytes = Uint8Array.from(value as number[])
  } else if (typeof value === 'string') {
    const s = value.trim()
    if (/^0x/i.test(s)) {
      const hex = s.slice(2)
      if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw seedErr(seed, type, `"${value}" is not valid hex`)
      bytes = Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16))
    } else {
      if (expectedLength === 32 && isValidBase58Pubkey(s)) {
        const decoded = base58Decode(s)
        if (decoded.length === 32) bytes = decoded
      }
      if (!bytes && s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s)) {
        try { bytes = Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) } catch { bytes = null }
      }
      if (!bytes) {
        throw seedErr(
          seed,
          type,
          `cannot decode "${value}" as bytes — pass a number array, 0x-prefixed hex, base64${expectedLength === 32 ? ' or a base58 32-byte value' : ''}`,
        )
      }
    }
  } else {
    throw seedErr(seed, type, `expected bytes (number array, 0x hex or base64), got ${JSON.stringify(value)}`)
  }
  if (expectedLength !== undefined && bytes.length !== expectedLength) {
    throw seedErr(seed, type, `expected exactly ${expectedLength} bytes, got ${bytes.length}`)
  }
  return bytes
}

/**
 * Encode a user-supplied value into seed bytes based on its DECLARED type.
 * For PDA seeds, strings are raw UTF-8 (no length prefix), integers are LE at their
 * declared width, byte arrays/vectors are their raw bytes. A type that cannot be a
 * seed, or a value that does not fit its type, throws a `PdaSeedError` naming the seed.
 */
function encodeSeedValue(value: any, argType: string | undefined, seed: string): Uint8Array {
  const t = typeof argType === 'string' ? argType.trim() : ''
  if (!t) {
    throw seedErr(seed, undefined, 'the IDL does not declare a type for this seed, so it cannot be encoded safely')
  }

  if (t === 'string') {
    if (typeof value !== 'string' && typeof value !== 'number') throw seedErr(seed, t, `expected a string, got ${JSON.stringify(value)}`)
    return new TextEncoder().encode(String(value))
  }
  if (t === 'publicKey' || t === 'pubkey') return encodePubkeySeed(value, seed, t)
  if (INT_WIDTHS[t]) return encodeIntSeed(value, t, seed)
  if (t === 'bool') {
    if (value === true || value === 'true' || value === 1) return new Uint8Array([1])
    if (value === false || value === 'false' || value === 0) return new Uint8Array([0])
    throw seedErr(seed, t, `expected true or false, got ${JSON.stringify(value)}`)
  }
  if (t === 'bytes' || t === 'Vec<u8>') return parseBytesSeed(value, seed, t)
  const fixed = /^\[u8;\s*(\d+)\]$/.exec(t)
  if (fixed) return parseBytesSeed(value, seed, t, Number(fixed[1]))

  throw seedErr(seed, t, 'this type cannot be encoded as a PDA seed (supported: string, pubkey, integers, bool, bytes, Vec<u8>, [u8; N])')
}

// ────────────────────────────────────────────────────────
// On-chain account field helpers (for dot-notation seeds)
// ────────────────────────────────────────────────────────

/**
 * Return the byte size of a primitive borsh type, or null for variable/complex types.
 * Used to advance the field offset while scanning an account to reach the target field.
 */
function primitiveByteSize(type: unknown): number | null {
  // Fixed-length arrays of primitives (e.g. `[u8; 32]`) have a fixed width too.
  if (type && typeof type === 'object' && Array.isArray((type as any).array)) {
    const [inner, count] = (type as any).array
    const size = primitiveByteSize(inner)
    return size === null || typeof count !== 'number' ? null : size * count
  }
  if (typeof type !== 'string') return null
  const table: Record<string, number> = {
    bool: 1, u8: 1, i8: 1,
    u16: 2, i16: 2,
    u32: 4, i32: 4, f32: 4,
    u64: 8, i64: 8, f64: 8,
    u128: 16, i128: 16,
    publicKey: 32, pubkey: 32,
  }
  return table[type as string] ?? null
}

/**
 * Find an IDL account definition whose explicit discriminator array matches the
 * first 8 bytes of rawData. Handles Steel-style numeric discriminators and
 * new Anchor-format discriminator arrays.
 */
function matchAccountDefByDiscriminator(rawData: Uint8Array, idl: AnchorIDL): { name: string; type?: { kind: string; fields?: Array<{ name: string; type: any }> }; discriminator?: number[] } | null {
  if (rawData.length < 8 || !idl.accounts?.length) return null
  for (const account of idl.accounts) {
    const disc = account.discriminator
    if (!Array.isArray(disc) || disc.length < 8) continue
    let match = true
    for (let i = 0; i < 8; i++) {
      if (disc[i] !== rawData[i]) { match = false; break }
    }
    if (match) return account
  }
  return null
}

/**
 * Fetch a specific field from an on-chain account, returning raw bytes for use as a PDA seed.
 *
 * Only fixed-size primitive field types are supported:
 *   u8/i8, u16/i16, u32/i32, u64/i64, u128/i128, publicKey/pubkey
 *
 * Fields are scanned sequentially (after the 8-byte discriminator) so all fields
 * preceding the target must also be primitive.
 */
async function fetchAccountFieldBytes(
  parentAddress: string,
  rpcUrl: string,
  idl: AnchorIDL,
  fieldName: string,
): Promise<{ bytes: Uint8Array; type: string }> {
  const info = await fetchAccountInfo(parentAddress, rpcUrl)
  if (!info) throw new Error(`Account ${parentAddress} not found on-chain`)

  const rawData = Uint8Array.from(atob(info.data), (c) => c.charCodeAt(0))
  const accountDef = matchAccountDefByDiscriminator(rawData, idl)
  if (!accountDef) {
    throw new Error(
      `Could not match on-chain discriminator [${Array.from(rawData.slice(0, 8)).join(', ')}] to any IDL account type for ${parentAddress}`,
    )
  }

  const fields: Array<{ name: string; type: any }> = accountStructFields(idl, accountDef.name)
  let offset = 8 // skip 8-byte discriminator

  for (const field of fields) {
    const size = primitiveByteSize(field.type)
    if (size === null) {
      throw new Error(
        `Field "${field.name}" in account "${accountDef.name}" has a non-primitive type — cannot scan past it to reach "${fieldName}". Only fixed-size primitive fields are supported before the target field.`,
      )
    }
    if (field.name === fieldName) {
      return {
        bytes: rawData.slice(offset, offset + size),
        type: resolveType(field.type),
      }
    }
    offset += size
  }

  throw new Error(
    `Field "${fieldName}" not found in IDL account type "${accountDef.name}" (available: ${fields.map((f) => f.name).join(', ')})`,
  )
}

// ────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────

/** Describes one PDA-enabled account for the listing endpoint. */
export interface PdaAccountInfo {
  instruction: string
  account: string
  seeds: Array<{
    kind: string
    name?: string
    description?: string
    type?: string
  }>
  customProgram: string | null
}

/** The struct fields of an IDL account, across both IDL generations.
 *
 * Anchor IDL spec 0.1.0 (0.30+) writes `accounts[]` entries carrying ONLY `name` and
 * `discriminator` — the struct itself lives in `idl.types`. Reading `account.type.fields`
 * therefore yields nothing on any modern IDL. `resolveAccountFields` in idl-parser already
 * has this fallback; these two call sites did not.
 */
function accountStructFields(idl: AnchorIDL, accountName: string): any[] {
  const account = idl.accounts?.find((a) => a.name.toLowerCase() === accountName.toLowerCase())
  const inline = (account as any)?.type?.fields
  if (Array.isArray(inline) && inline.length) return inline
  const typeDef = lookupType(idl, account?.name ?? accountName)
  const fields = (typeDef?.type as any)?.fields
  return Array.isArray(fields) ? fields : []
}

/**
 * The declared type of ONE seed, for `arg` and `account` seeds alike.
 *
 * The IDL records a seed's PATH and never its width, and Anchor encodes a numeric seed
 * little-endian at its DECLARED width — so a caller who cannot see the type cannot derive
 * the address. Resolving it is the whole job of this function, and it exists once so that
 * `listPdaAccounts` (which advertises the type) and `derivePda` (which encodes with it)
 * can never disagree.
 *
 * Dotted paths are walked component by component: Anchor emits every subfield it sees
 * (`anchor-syn` `IdlSeed::path()`), so `params.inner.id` is a real shape, not a two-part
 * one. Anything that cannot be resolved returns `undefined` rather than a guess.
 */
function resolveSeedType(
  idl: AnchorIDL,
  ix: AnchorInstruction,
  seed: RawSeed,
): string | undefined {
  const [head, ...fieldPath] = seedName(seed).split('.')

  let current: any
  if (seed.kind === 'arg') {
    current = ix.args?.find((a: any) => a.name === head)?.type
    if (current === undefined) return undefined
  } else {
    // An `account` seed with no subfield is the account's own 32-byte key — Anchor strips
    // a lone `key`/`key()` subfield, so the bare form always means the pubkey.
    if (fieldPath.length === 0) return 'pubkey'
    // With a subfield, the head is an INSTRUCTION account name. Anchor names the struct
    // explicitly on the seed (`IdlSeedAccount.account`); fall back to matching by name.
    const structName =
      (seed as any).account ??
      idl.accounts?.find((a) => a.name.toLowerCase() === head.toLowerCase())?.name
    if (!structName) return undefined
    const first = fieldPath.shift() as string
    const match = accountStructFields(idl, structName)
      .map((f: any, i: number) => normalizeField(f, i))
      .find((f) => f.name === first)
    if (!match) return undefined
    current = match.type
  }

  for (const field of fieldPath) {
    const structName = getDefinedTypeName(current)
    const fields = (lookupType(idl, structName ?? '')?.type as any)?.fields
    if (!Array.isArray(fields)) return undefined
    const match = fields
      .map((f: any, i: number) => normalizeField(f, i))
      .find((f) => f.name === field)
    if (!match) return undefined
    current = match.type
  }

  return current === undefined ? undefined : resolveType(current)
}

/** Scan the IDL and return every account that has PDA seed metadata. */
export function listPdaAccounts(idl: AnchorIDL): PdaAccountInfo[] {
  const results: PdaAccountInfo[] = []

  for (const ix of idl.instructions) {
    for (const acc of ix.accounts as any[]) {
      if (!acc.pda?.seeds || acc.pda.seeds.length === 0) continue

      const seeds = (acc.pda.seeds as RawSeed[]).map((s) => {
        if (s.kind === 'const') {
          const { description } = constSeedToBytes(s)
          return { kind: 'const' as const, description }
        }
        if (s.kind === 'arg') {
          return { kind: 'arg' as const, name: seedName(s), type: resolveSeedType(idl, ix, s) }
        }
        if (s.kind === 'account') {
          const name = seedName(s)
          return {
            kind: name.includes('.') ? ('account_field' as const) : ('account' as const),
            name,
            type: resolveSeedType(idl, ix, s),
          }
        }
        if (s.kind === 'account_field') {
          const name = seedName(s)
          const type = (s as any).type
          return { kind: 'account_field' as const, name, type }
        }
        return { kind: s.kind }
      })

      // Custom program (cross-program PDA, e.g. ATA)
      let customProgram: string | null = null
      if (acc.pda.program) {
        const prog = acc.pda.program
        if (Array.isArray(prog.value)) {
          customProgram = base58Encode(new Uint8Array(prog.value))
        } else if (typeof prog.value === 'string') {
          customProgram = prog.value
        }
      }

      results.push({
        instruction: ix.name,
        account: acc.name,
        seeds,
        customProgram,
      })
    }
  }

  return results
}

/** Result from a PDA derivation. */
export interface PdaDerivationResult {
  pda: string
  bump: number
  programId: string
  seeds: Array<{
    kind: string
    name?: string
    description?: string
    value?: any
    hex: string
  }>
}

/**
 * Derive a PDA for a specific instruction account.
 *
 * @param idl           Parsed IDL
 * @param programId     Program address (base58)
 * @param instruction   Instruction name
 * @param accountName   Account name within the instruction
 * @param seedValues    User-supplied values keyed by arg/account name
 */
export async function derivePda(
  idl: AnchorIDL,
  programId: string,
  instruction: string,
  accountName: string,
  seedValues: Record<string, any>,
  rpcUrl?: string,
): Promise<PdaDerivationResult> {
  const ix = getInstruction(idl, instruction)
  if (!ix) throw new Error(`Instruction "${instruction}" not found in IDL`)

  const acc = (ix.accounts as any[]).find((a: any) => a.name === accountName)
  if (!acc) throw new Error(`Account "${accountName}" not found in instruction "${instruction}"`)
  if (!acc.pda?.seeds?.length) throw new Error(`Account "${accountName}" has no PDA seeds`)

  const rawSeeds: RawSeed[] = acc.pda.seeds
  const seedBuffers: Uint8Array[] = []
  const seedInfo: PdaDerivationResult['seeds'] = []

  for (const s of rawSeeds) {
    if (s.kind === 'const') {
      const { bytes, description } = constSeedToBytes(s)
      seedBuffers.push(bytes)
      seedInfo.push({ kind: 'const', description, hex: toHex(bytes) })
      continue
    }

    if (s.kind === 'arg') {
      const name = seedName(s)
      const val = seedValues[name]
      if (val === undefined || val === null || val === '') {
        throw new Error(`Missing seed value for arg "${name}"`)
      }
      // The SAME resolver the listing uses. Looking the arg up by its whole dotted name
      // here found nothing, so a seed the listing correctly advertises as `u64` was
      // encoded as UTF-8 text — a different, perfectly valid, silently wrong address.
      // Legacy IDLs carry the type on the seed itself; prefer the resolved arg type.
      const bytes = encodeSeedValue(val, resolveSeedType(idl, ix, s) ?? legacySeedType(s), name)
      seedBuffers.push(bytes)
      seedInfo.push({ kind: 'arg', name, value: val, hex: toHex(bytes) })
      continue
    }

    if (s.kind === 'account') {
      const name = seedName(s)
      const dotIdx = name.indexOf('.')
      if (dotIdx !== -1) {
        // Dot-notation: e.g. "board.round_id" — fetch `board` account from chain and read `round_id`.
        const parentName = name.slice(0, dotIdx)
        const fieldName = name.slice(dotIdx + 1)
        const parentAddress = seedValues[parentName]
        if (!parentAddress || typeof parentAddress !== 'string') {
          throw new Error(
            `Seed "${name}" requires the on-chain address of account "${parentName}" — provide it in seedValues as "${parentName}".`,
          )
        }
        if (!rpcUrl) {
          throw new Error(
            `Seed "${name}" requires fetching on-chain data from account "${parentName}" but no RPC URL was configured.`,
          )
        }
        const { bytes, type } = await fetchAccountFieldBytes(parentAddress, rpcUrl, idl, fieldName)
        seedBuffers.push(bytes)
        seedInfo.push({ kind: 'account', name, value: `on-chain ${parentName}.${fieldName} (${type})`, hex: toHex(bytes) })
        continue
      }

      const val = seedValues[name]
      const seedType = (s as any).type
      const NUMERIC_TYPES = ['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'u128', 'i128']
      if (seedType && NUMERIC_TYPES.includes(seedType)) {
        // Numeric account seed (e.g. { kind: 'account', path: 'round_id', type: 'u64' })
        if (val === undefined || val === null || val === '') {
          throw new Error(`Missing seed value for account "${name}" (expected ${seedType})`)
        }
        const bytes = encodeSeedValue(val, seedType, name)
        seedBuffers.push(bytes)
        seedInfo.push({ kind: 'account', name, value: val, hex: toHex(bytes) })
      } else {
        // Standard pubkey account seed
        if (!val || typeof val !== 'string') {
          throw new Error(`Missing seed value for account "${name}" (expected base58 public key)`)
        }
        if (!isValidBase58Pubkey(val)) {
          throw new PdaSeedError(`Invalid public key for account seed "${name}": ${val}`)
        }
        const bytes = encodePubkeySeed(val, name)
        seedBuffers.push(bytes)
        seedInfo.push({ kind: 'account', name, value: val, hex: toHex(bytes) })
      }
      continue
    }

    // account_field: a field inside an account used as a seed (e.g. board.round_id as u64 LE).
    // Callers pass the field value directly; the `type` on the seed tells us how to encode it.
    if (s.kind === 'account_field') {
      const name = seedName(s)
      const val = seedValues[name]
      if (val === undefined || val === null || val === '') {
        throw new Error(`Missing seed value for account_field "${name}"`)
      }
      // `type` may live on the seed itself (new IDL) or be inferred from arg defs
      const bytes = encodeSeedValue(val, legacySeedType(s), name)
      seedBuffers.push(bytes)
      seedInfo.push({ kind: 'account_field', name, value: val, hex: toHex(bytes) })
      continue
    }

    throw new Error(`Unknown seed kind: ${s.kind}`)
  }

  // Determine the program to derive against
  let deriveProgramId = programId
  if (acc.pda.program) {
    const prog = acc.pda.program
    if (Array.isArray(prog.value)) {
      deriveProgramId = base58Encode(new Uint8Array(prog.value))
    } else if (typeof prog.value === 'string') {
      deriveProgramId = prog.value
    }
  }

  assertSeedLengths(seedBuffers, seedInfo)
  const programBytes = base58Decode(deriveProgramId)
  const [pdaBytes, bump] = await findProgramAddress(seedBuffers, programBytes)

  return {
    pda: base58Encode(pdaBytes),
    bump,
    programId: deriveProgramId,
    seeds: seedInfo,
  }
}

// ────────────────────────────────────────────────────────
// Codama PDA support
// ────────────────────────────────────────────────────────

/**
 * Encode a Codama variable PDA seed value to bytes based on CodamaTypeNode.
 * Reuses encodeSeedValue for numeric/primitive types via the resolved type string.
 */
function encodeCodamaSeedValue(value: any, type: CodamaTypeNode | undefined, seed: string, idl?: CodamaIDL, depth = 0): Uint8Array {
  if (!type) {
    throw seedErr(seed, undefined, 'the IDL does not declare a type for this seed, so it cannot be encoded safely')
  }
  if (depth > 8) throw seedErr(seed, type.kind, 'type nesting too deep')
  switch (type.kind) {
    case 'publicKeyTypeNode': return encodePubkeySeed(value, seed)
    case 'stringTypeNode': return encodeSeedValue(value, 'string', seed)
    case 'booleanTypeNode': return encodeSeedValue(value, 'bool', seed)
    case 'numberTypeNode': {
      if (!INT_WIDTHS[type.format]) throw seedErr(seed, type.format, 'floating-point seeds are not supported')
      const bytes = encodeIntSeed(value, type.format, seed)
      return type.endian === 'be' ? bytes.reverse() : bytes
    }
    case 'bytesTypeNode': return parseBytesSeed(value, seed, 'bytes')
    case 'fixedSizeTypeNode': {
      if (type.type.kind === 'bytesTypeNode') return parseBytesSeed(value, seed, `bytes[${type.size}]`, type.size)
      const inner = encodeCodamaSeedValue(value, type.type, seed, idl, depth + 1)
      if (inner.length > type.size) throw seedErr(seed, `fixed(${type.size})`, `encoded value is ${inner.length} bytes, larger than ${type.size}`)
      const out = new Uint8Array(type.size)
      out.set(inner)
      return out
    }
    case 'arrayTypeNode': {
      const isU8 = type.item.kind === 'numberTypeNode' && type.item.format === 'u8'
      if (isU8 && type.count.kind === 'fixedCountNode') return parseBytesSeed(value, seed, `[u8; ${type.count.value}]`, type.count.value)
      if (isU8 && type.count.kind === 'remainderCountNode') return parseBytesSeed(value, seed, 'u8[]')
      break
    }
    case 'definedTypeLinkNode': {
      const def = (idl?.program.definedTypes || []).find((t) => t.name === type.name)
      if (def) return encodeCodamaSeedValue(value, def.type, seed, idl, depth + 1)
      break
    }
  }
  throw seedErr(seed, resolveCodamaType(type), 'this type cannot be encoded as a PDA seed')
}

/**
 * List all PDA definitions from a Codama IDL.
 * Collects from two sources:
 *   1. program.pdas — explicit top-level PDA definitions
 *   2. Instruction account nodes whose defaultValue is a pdaValueNode — these
 *      encode PDA-derivable accounts inline on the instruction (common in programs
 *      that omit program.pdas and rely on instruction-level PDA hints instead).
 */
export function listCodamaPdaAccounts(idl: CodamaIDL): PdaAccountInfo[] {
  const results: PdaAccountInfo[] = []

  // ── 1. Explicit program.pdas ───────────────────────────────────────────────
  for (const pda of (idl.program.pdas || [])) {
    const seeds: PdaAccountInfo['seeds'] = (pda.seeds || []).map((s) => {
      if (s.kind === 'constantPdaSeedNode') {
        let description = ''
        if (s.value) {
          const v = s.value as any
          if (v.kind === 'stringValueNode') description = v.string
          else if (v.kind === 'bytesValueNode') description = v.data || ''
          else description = JSON.stringify(v)
        } else if ((s as any).bytes) {
          description = (s as any).bytes
        }
        return { kind: 'const', description }
      }
      if (s.kind === 'variablePdaSeedNode') {
        return { kind: 'arg', name: s.name, type: s.type ? resolveCodamaType(s.type) : undefined }
      }
      if (s.kind === 'programIdPdaSeedNode') {
        return { kind: 'const', description: 'program_id' }
      }
      return { kind: s.kind, name: s.name }
    })
    results.push({ instruction: '', account: pda.name, seeds, customProgram: null })
  }

  // ── 2. Instruction accounts with pdaValueNode ──────────────────────────────
  for (const ix of (idl.program.instructions || [])) {
    for (const acc of (ix.accounts || [])) {
      if ((acc as any).defaultValue?.kind !== 'pdaValueNode') continue
      const pdaValue = (acc as any).defaultValue

      // Resolve the linked program.pdas entry if present
      const linkedPdaName = pdaValue.pda?.kind === 'pdaLinkNode' ? pdaValue.pda.name : null
      const linkedPdaDef = linkedPdaName
        ? (idl.program.pdas || []).find((p) => p.name === linkedPdaName)
        : null

      // Seeds come from the pdaValueNode overrides first, then the linked definition
      const rawSeeds: any[] = (pdaValue.seeds?.length ? pdaValue.seeds : null) || linkedPdaDef?.seeds || []
      const seeds: PdaAccountInfo['seeds'] = rawSeeds.map((s: any) => {
        if (s.kind === 'pdaSeedValueNode') {
          const argDef = (ix.arguments || []).find((a: any) => a.name === s.name)
          return {
            kind: argDef ? 'arg' : 'account',
            name: s.name as string,
            type: argDef ? resolveCodamaType(argDef.type) : undefined,
          }
        }
        if (s.kind === 'constantPdaSeedNode') {
          const v = s.value as any
          const description = v?.kind === 'stringValueNode' ? v.string : (v?.kind === 'bytesValueNode' ? v.data || '' : '')
          return { kind: 'const', description }
        }
        if (s.kind === 'variablePdaSeedNode') {
          const argDef = (ix.arguments || []).find((a: any) => a.name === s.name)
          return {
            kind: 'arg',
            name: s.name as string,
            type: s.type ? resolveCodamaType(s.type) : (argDef ? resolveCodamaType(argDef.type) : undefined),
          }
        }
        if (s.kind === 'programIdPdaSeedNode') {
          return { kind: 'const', description: 'program_id' }
        }
        return { kind: s.kind, name: s.name as string }
      })

      // Skip if already present from program.pdas (by account name + instruction)
      if (!results.some((r) => r.account === acc.name && r.instruction === ix.name)) {
        results.push({ instruction: ix.name, account: acc.name, seeds, customProgram: null })
      }
    }
  }

  return results
}

/** Encode a raw Codama seed entry (constantPdaSeedNode / variablePdaSeedNode / programIdPdaSeedNode)
 *  into a buffer and a description. Used by deriveCodamaPda for both program.pdas and pdaValueNode seeds. */
async function resolveCodamaSeedBuffers(
  seeds: any[],
  programId: string,
  seedValues: Record<string, any>,
  opts: { idl?: CodamaIDL; instructionArgs?: any[]; linkedSeeds?: any[]; aliases?: Record<string, string> } = {},
): Promise<{ buffers: Uint8Array[]; info: PdaDerivationResult['seeds'] }> {
  const buffers: Uint8Array[] = []
  const info: PdaDerivationResult['seeds'] = []
  const lookup = (name: string): any => {
    const direct = seedValues[name]
    if (direct !== undefined && direct !== null && direct !== '') return direct
    const alias = opts.aliases?.[name]
    return alias ? seedValues[alias] : direct
  }

  for (const s of seeds) {
    // constantPdaSeedNode
    if (s.kind === 'constantPdaSeedNode') {
      let bytes: Uint8Array
      if (s.value) {
        const v = s.value as any
        if (v.kind === 'stringValueNode') bytes = new TextEncoder().encode(v.string)
        else if (v.kind === 'bytesValueNode') bytes = Uint8Array.from(atob(v.data || ''), (c) => c.charCodeAt(0))
        else if (v.kind === 'programIdValueNode') bytes = base58Decode(programId)
        else if (v.kind === 'publicKeyValueNode') bytes = base58Decode(v.publicKey)
        else if (v.kind === 'numberValueNode' && s.type) bytes = encodeCodamaSeedValue(v.number, s.type, 'constant', opts.idl)
        else throw new PdaSeedError(`Constant seed value of kind "${v.kind}" is not supported`)
      } else if (s.bytes) {
        bytes = Uint8Array.from(atob(s.bytes), (c) => c.charCodeAt(0))
      } else {
        bytes = new Uint8Array(0)
      }
      let desc: string
      try { desc = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { desc = `0x${toHex(bytes)}` }
      buffers.push(bytes)
      info.push({ kind: 'const', description: desc, hex: toHex(bytes) })
      continue
    }

    // variablePdaSeedNode
    if (s.kind === 'variablePdaSeedNode') {
      const name = s.name || ''
      const val = lookup(name)
      if (val === undefined || val === null || val === '') {
        throw new Error(`Missing seed value for "${name}"`)
      }
      const bytes = encodeCodamaSeedValue(val, s.type, name, opts.idl)
      buffers.push(bytes)
      info.push({ kind: 'arg', name, value: val, hex: toHex(bytes) })
      continue
    }

    // pdaSeedValueNode (from pdaValueNode.seeds — links a named seed to an account/arg value)
    if (s.kind === 'pdaSeedValueNode') {
      const name = s.name || ''
      const val = lookup(name)
      if (val === undefined || val === null || val === '') {
        throw new Error(`Missing seed value for "${name}"`)
      }
      // Encoding comes from a DECLARED type: the instruction argument, the linked PDA's
      // seed definition, or an account reference (a public key). Never a UTF-8 guess.
      const argDef = (opts.instructionArgs || []).find((a: any) => a.name === name || a.name === s.value?.name)
      const linked = (opts.linkedSeeds || []).find((d: any) => d.kind === 'variablePdaSeedNode' && d.name === name)
      let bytes: Uint8Array
      if (argDef?.type) bytes = encodeCodamaSeedValue(val, argDef.type, name, opts.idl)
      else if (linked?.type) bytes = encodeCodamaSeedValue(val, linked.type, name, opts.idl)
      else if (s.value?.kind === 'accountValueNode' || isValidBase58Pubkey(String(val))) bytes = encodePubkeySeed(val, name)
      else throw seedErr(name, undefined, 'the IDL does not declare a type for this seed, so it cannot be encoded safely')
      buffers.push(bytes)
      info.push({ kind: 'arg', name, value: val, hex: toHex(bytes) })
      continue
    }

    // programIdPdaSeedNode
    if (s.kind === 'programIdPdaSeedNode') {
      const bytes = base58Decode(programId)
      buffers.push(bytes)
      info.push({ kind: 'const', description: 'program_id', hex: toHex(bytes) })
      continue
    }
    throw new PdaSeedError(`Unsupported PDA seed kind "${s.kind}"`)
  }

  assertSeedLengths(buffers, info)
  return { buffers, info }
}

/**
 * Derive a PDA from a Codama IDL.
 *
 * Lookup order for `pdaName`:
 *   1. program.pdas — explicit top-level PDA definitions
 *   2. Instruction account nodes with `defaultValue.kind === 'pdaValueNode'`
 *      where the account name matches `pdaName` (from any instruction)
 *
 * `seedValues` is a map of seed-name → value for all variable/arg seeds.
 */
export async function deriveCodamaPda(
  idl: CodamaIDL,
  programId: string,
  pdaName: string,
  seedValues: Record<string, any>,
): Promise<PdaDerivationResult> {
  // ── 1. program.pdas ──────────────────────────────────────────────────────
  const pdaDef = (idl.program.pdas || []).find((p) => p.name === pdaName)
  if (pdaDef) {
    const { buffers, info } = await resolveCodamaSeedBuffers(pdaDef.seeds || [], programId, seedValues, { idl })
    const [pdaBytes, bump] = await findProgramAddress(buffers, base58Decode(programId))
    return { pda: base58Encode(pdaBytes), bump, programId, seeds: info }
  }

  // ── 2. Instruction account pdaValueNode ───────────────────────────────────
  for (const ix of (idl.program.instructions || [])) {
    const acc = (ix.accounts || []).find(
      (a: any) => a.name === pdaName && a.defaultValue?.kind === 'pdaValueNode',
    )
    if (!acc) continue

    const pdaValue = (acc as any).defaultValue

    // Resolve linked program.pdas if referenced
    const linkedPdaName = pdaValue.pda?.kind === 'pdaLinkNode' ? pdaValue.pda.name : null
    const linkedPdaDef = linkedPdaName
      ? (idl.program.pdas || []).find((p) => p.name === linkedPdaName)
      : null

    // A linked PDA definition is authoritative for the seed LIST (constants included);
    // pdaValueNode.seeds only bind values to its variable seeds. Using the value list on
    // its own dropped every constant seed and derived a different address.
    const valueSeeds: any[] = pdaValue.seeds || []
    const aliases: Record<string, string> = {}
    for (const v of valueSeeds) {
      if (v?.name && typeof v.value?.name === 'string') aliases[v.name] = v.value.name
    }
    const rawSeeds: any[] = linkedPdaDef?.seeds?.length ? linkedPdaDef.seeds : valueSeeds
    const { buffers, info } = await resolveCodamaSeedBuffers(rawSeeds, programId, seedValues, {
      idl,
      instructionArgs: ix.arguments,
      linkedSeeds: linkedPdaDef?.seeds,
      aliases,
    })
    const [pdaBytes, bump] = await findProgramAddress(buffers, base58Decode(programId))
    return { pda: base58Encode(pdaBytes), bump, programId, seeds: info }
  }

  throw new Error(`PDA "${pdaName}" not found in IDL (checked program.pdas and instruction pdaValueNode accounts)`)
}
