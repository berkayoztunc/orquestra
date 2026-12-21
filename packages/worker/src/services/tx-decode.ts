/**
 * Read-only decoder for unsigned (or signed) Solana wire transactions — legacy, v0 (address
 * lookup tables resolved with ONE batched getMultipleAccounts) and v1 (SIMD-0385).
 *
 * Used by the transaction explainer and the simulation diff. Deliberately separate from
 * squads.ts `decodeUnsignedTransaction`, which drops ComputeBudget instructions and the v1
 * config (right for a Squads proposal, wrong for explaining what a user is about to sign).
 * That function and its callers are untouched.
 *
 * Bounded so a hostile payload cannot burn Worker CPU: MAX_TX_BYTES, MAX_INSTRUCTIONS, MAX_ALT.
 */

import bs58 from 'bs58'
import { PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js'
import { rpcFetch, RPC_TIMEOUTS } from '../utils/solana-rpc'

export const MAX_TX_BYTES = 4096 // v1 packet cap; legacy/v0 are smaller
const MAX_INSTRUCTIONS = 64
const MAX_ALT = 8

export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111'

/** Address Lookup Table account header (LOOKUP_TABLE_META_SIZE); addresses follow, 32 bytes each. */
const ALT_META_SIZE = 56

export class TxDecodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TxDecodeError'
  }
}

/** How the input text was read. `json`: a web3.js-style transaction object (plain or base58/base64-wrapped), compiled to a legacy message. */
export type TxEncoding = 'base64' | 'base58' | 'json'

export interface DecodedAccountKey {
  pubkey: string
  isSigner: boolean
  isWritable: boolean
  /** 'static' = in the message; 'lookup' = loaded from an address lookup table. */
  source: 'static' | 'lookup'
}

export interface DecodedInstruction {
  /** Top-level position (matches `InstructionError[0]` from the RPC). */
  index: number
  programId: string
  accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>
  data: Uint8Array
}

export interface DecodedComputeBudget {
  unitLimit?: number
  /** Legacy/v0: micro-lamports per CU (SetComputeUnitPrice). */
  unitPriceMicroLamports?: bigint
  /** v1: TOTAL priority fee in lamports (not per-CU). */
  priorityFeeLamports?: bigint
  loadedAccountsDataSizeLimit?: number
  heapSize?: number
}

export interface DecodedTransaction {
  version: 'legacy' | 'v0' | 'v1'
  encoding: TxEncoding
  /** Raw wire bytes, as received (re-encode for simulation). */
  wireBytes: Uint8Array
  feePayer: string
  recentBlockhash: string
  accountKeys: DecodedAccountKey[]
  instructions: DecodedInstruction[]
  numSignatures: number
  /** True when at least one signature slot is non-zero (the transaction was already signed). */
  hasSignatures: boolean
  /** Signers other than the fee payer that must also sign. */
  requiredSigners: string[]
  lookupTableAddresses: string[]
  /** ComputeBudget instructions (legacy/v0) or the v1 config section. */
  computeBudget: DecodedComputeBudget
}

/** Turns a lookup table address list into its address arrays (null when the table is missing). */
export type LookupTableResolver = (addresses: string[]) => Promise<Array<string[] | null>>

function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

const JSON_OPEN_BRACE = 0x7b // '{' — never a valid first wire byte: 123 signatures would need 7872 bytes

function bytesFromJsonData(data: unknown): Uint8Array {
  if (typeof data === 'string') {
    try {
      return bs58.decode(data)
    } catch {
      return base64ToBytes(data)
    }
  }
  if (Array.isArray(data) && data.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return Uint8Array.from(data as number[])
  const buf = data as { type?: string; data?: unknown } | null
  if (buf && buf.type === 'Buffer' && Array.isArray(buf.data)) return Uint8Array.from(buf.data as number[])
  throw new TxDecodeError('instruction data must be a base58/base64 string or a byte array')
}

/**
 * Some tools hand out the transaction as a web3.js-style object instead of wire bytes:
 * `{ feePayer, recentBlockhash, instructions: [{ programId, keys: [{ pubkey, isSigner, isWritable }], data }] }`
 * (as plain JSON, or base58/base64 of that JSON). Compile it to an unsigned legacy transaction.
 * Returns null when the text is not such an object.
 */
function wireFromTransactionJson(json: string): Uint8Array | null {
  let obj: unknown
  try {
    obj = JSON.parse(json)
  } catch {
    return null
  }
  const t = obj as { feePayer?: unknown; recentBlockhash?: unknown; instructions?: unknown }
  if (!t || typeof t !== 'object' || !Array.isArray(t.instructions)) return null
  if (typeof t.feePayer !== 'string') throw new TxDecodeError('transaction JSON has no feePayer')
  if (t.instructions.length === 0) throw new TxDecodeError('transaction JSON has no instructions')
  if (t.instructions.length > MAX_INSTRUCTIONS) throw new TxDecodeError(`transaction JSON has more than ${MAX_INSTRUCTIONS} instructions`)
  try {
    const tx = new Transaction({
      feePayer: new PublicKey(t.feePayer),
      // replaceRecentBlockhash swaps it at simulation time; any 32-byte value compiles.
      recentBlockhash: typeof t.recentBlockhash === 'string' ? t.recentBlockhash : '11111111111111111111111111111111',
    })
    for (const raw of t.instructions as Array<{ programId?: unknown; keys?: unknown; data?: unknown }>) {
      if (typeof raw?.programId !== 'string' || !Array.isArray(raw.keys)) throw new TxDecodeError('each instruction needs programId and keys')
      tx.add(
        new TransactionInstruction({
          programId: new PublicKey(raw.programId),
          keys: (raw.keys as Array<{ pubkey?: unknown; isSigner?: unknown; isWritable?: unknown }>).map((k) => ({
            pubkey: new PublicKey(String(k?.pubkey)),
            isSigner: k?.isSigner === true,
            isWritable: k?.isWritable === true,
          })),
          data: Buffer.from(bytesFromJsonData(raw.data ?? '')),
        }),
      )
    }
    return new Uint8Array(tx.serialize({ requireAllSignatures: false, verifySignatures: false }))
  } catch (e) {
    if (e instanceof TxDecodeError) throw e
    throw new TxDecodeError(`transaction JSON could not be compiled: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * Parse the wire text into bytes. `auto`: a character outside the base58 alphabet means base64;
 * otherwise base58 is tried first (a transaction rarely parses both ways), then base64.
 */
function parseWireTransaction(
  serialized: string,
  encoding: TxEncoding | 'auto' = 'auto',
): { bytes: Uint8Array; encoding: TxEncoding } {
  const text = serialized.trim()
  if (!text) throw new TxDecodeError('serializedTransaction is empty')
  // base64 of 4096 bytes is ~5.5k chars, base58 ~5.6k: anything far beyond is not a transaction.
  if (text.length > 8192) throw new TxDecodeError(`transaction text is ${text.length} characters — larger than any Solana transaction`)

  if (text.startsWith('{')) {
    const wire = wireFromTransactionJson(text)
    if (!wire) throw new TxDecodeError('JSON input must be a transaction object: { feePayer, recentBlockhash, instructions }')
    return finish(wire, 'json')
  }

  const tryDecode = (enc: 'base64' | 'base58'): Uint8Array => {
    try {
      return enc === 'base64' ? base64ToBytes(text) : bs58.decode(text)
    } catch {
      throw new TxDecodeError(`transaction is not valid ${enc}`)
    }
  }

  let bytes: Uint8Array
  let used: 'base64' | 'base58'
  if (encoding === 'auto') {
    if (/[^1-9A-HJ-NP-Za-km-z]/.test(text)) {
      bytes = tryDecode('base64')
      used = 'base64'
    } else {
      try {
        bytes = tryDecode('base58')
        used = 'base58'
      } catch {
        bytes = tryDecode('base64')
        used = 'base64'
      }
    }
  } else {
    bytes = tryDecode(encoding === 'json' ? 'base64' : encoding)
    used = encoding === 'json' ? 'base64' : encoding
  }
  // base58/base64 of a transaction JSON object (not wire bytes)
  if (bytes[0] === JSON_OPEN_BRACE) {
    const wire = wireFromTransactionJson(new TextDecoder().decode(bytes))
    if (wire) return finish(wire, 'json')
  }
  return finish(bytes, used)
}

function finish(bytes: Uint8Array, encoding: TxEncoding): { bytes: Uint8Array; encoding: TxEncoding } {
  if (bytes.length > MAX_TX_BYTES) throw new TxDecodeError(`transaction is ${bytes.length} bytes — over the ${MAX_TX_BYTES}-byte limit`)
  if (bytes.length < 4) throw new TxDecodeError('transaction is too short')
  return { bytes, encoding }
}

/** Parse an Address Lookup Table account's data into its addresses. */
function parseLookupTableData(data: Uint8Array): string[] {
  if (data.length < ALT_META_SIZE || (data.length - ALT_META_SIZE) % 32 !== 0) {
    throw new TxDecodeError('account data is not an address lookup table')
  }
  const out: string[] = []
  for (let off = ALT_META_SIZE; off < data.length; off += 32) out.push(bs58.encode(data.subarray(off, off + 32)))
  return out
}

/** Resolve lookup tables with ONE getMultipleAccounts call (squads.ts issues one call per table). */
export function rpcLookupTableResolver(rpcUrl: string): LookupTableResolver {
  return async (addresses) => {
    if (addresses.length === 0) return []
    const res = await rpcFetch(
      rpcUrl,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getMultipleAccounts',
        params: [addresses, { encoding: 'base64', commitment: 'confirmed' }],
      }),
      RPC_TIMEOUTS.accountInfo,
    )
    const json = (await res.json()) as {
      result?: { value?: Array<{ data: [string, string] } | null> }
      error?: { message?: string }
    }
    if (!json.result?.value) throw new Error(json.error?.message ?? 'getMultipleAccounts returned no value')
    return json.result.value.map((acc) => {
      if (!acc) return null
      try {
        return parseLookupTableData(base64ToBytes(acc.data[0]))
      } catch {
        return null
      }
    })
  }
}

function readU32LE(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16)) + b[off + 3] * 0x1000000
}

function readU64LE(b: Uint8Array, off: number): bigint {
  let v = 0n
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i])
  return v
}

/** Read the ComputeBudget instructions of a legacy/v0 message. Malformed ones are ignored. */
function readComputeBudget(instructions: DecodedInstruction[]): DecodedComputeBudget {
  const out: DecodedComputeBudget = {}
  for (const ix of instructions) {
    if (ix.programId !== COMPUTE_BUDGET_PROGRAM_ID || ix.data.length === 0) continue
    const d = ix.data
    switch (d[0]) {
      case 1: // RequestHeapFrame(u32)
        if (d.length >= 5) out.heapSize = readU32LE(d, 1)
        break
      case 2: // SetComputeUnitLimit(u32)
        if (d.length >= 5) out.unitLimit = readU32LE(d, 1)
        break
      case 3: // SetComputeUnitPrice(u64 micro-lamports)
        if (d.length >= 9) out.unitPriceMicroLamports = readU64LE(d, 1)
        break
      case 4: // SetLoadedAccountsDataSizeLimit(u32)
        if (d.length >= 5) out.loadedAccountsDataSizeLimit = readU32LE(d, 1)
        break
    }
  }
  return out
}

interface CompiledMessage {
  version: 'legacy' | number
  header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number }
  staticAccounts: string[]
  lifetimeToken: string
  instructions?: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[]
  instructionHeaders?: { programAccountIndex: number }[]
  instructionPayloads?: { instructionAccountIndices?: number[]; instructionData?: Uint8Array }[]
  addressTableLookups?: {
    lookupTableAddress: string
    writableIndexes?: number[]
    readonlyIndexes?: number[]
    writableIndices?: number[]
    readonlyIndices?: number[]
  }[]
  configMask?: number
  configValues?: unknown[]
}

/**
 * Decode a wire transaction. Lookup tables (v0) are resolved through `resolveLookupTables`;
 * without one, a v0 transaction that uses lookup tables is rejected.
 */
export async function decodeTransaction(
  serialized: string,
  encoding: TxEncoding | 'auto',
  opts: { resolveLookupTables?: LookupTableResolver } = {},
): Promise<DecodedTransaction> {
  const { bytes, encoding: used } = parseWireTransaction(serialized, encoding)
  return decodeTransactionBytes(bytes, used, opts)
}

export async function decodeTransactionBytes(
  bytes: Uint8Array,
  encoding: TxEncoding,
  opts: { resolveLookupTables?: LookupTableResolver } = {},
): Promise<DecodedTransaction> {
  const kit = await import('@solana/kit')
  let compiled: CompiledMessage
  let signatures: Record<string, Uint8Array | null>
  try {
    const tx = kit.getTransactionDecoder().decode(bytes)
    signatures = tx.signatures as unknown as Record<string, Uint8Array | null>
    compiled = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as CompiledMessage
  } catch (e) {
    throw new TxDecodeError(`Could not parse the transaction (${encoding}): ${e instanceof Error ? e.message : String(e)}`)
  }

  const { header } = compiled
  const staticAccounts = compiled.staticAccounts.map(String)
  if (staticAccounts.length === 0) throw new TxDecodeError('transaction has no accounts')

  const keys: DecodedAccountKey[] = staticAccounts.map((pubkey, i) => {
    const isSigner = i < header.numSignerAccounts
    const isWritable = isSigner
      ? i < header.numSignerAccounts - header.numReadonlySignerAccounts
      : i < staticAccounts.length - header.numReadonlyNonSignerAccounts
    return { pubkey, isSigner, isWritable, source: 'static' }
  })

  // v0: lookup-table accounts follow the static ones — every table's writable entries, then every table's readonly entries.
  const lookups = compiled.addressTableLookups ?? []
  const lookupTableAddresses = lookups.map((l) => String(l.lookupTableAddress))
  if (lookups.length > MAX_ALT) throw new TxDecodeError(`transaction uses ${lookups.length} lookup tables — over the limit of ${MAX_ALT}`)
  if (lookups.length > 0) {
    if (!opts.resolveLookupTables) throw new TxDecodeError('transaction uses address lookup tables but no RPC is available to resolve them')
    const tables = await opts.resolveLookupTables(lookupTableAddresses)
    const pick = (field: 'writable' | 'readonly'): DecodedAccountKey[] =>
      lookups.flatMap((l, t) => {
        const idx = (field === 'writable' ? (l.writableIndexes ?? l.writableIndices) : (l.readonlyIndexes ?? l.readonlyIndices)) ?? []
        const table = tables[t]
        if (!table) throw new TxDecodeError(`Lookup table ${lookupTableAddresses[t]} was not found`)
        return idx.map((i) => {
          const address = table[i]
          if (!address) throw new TxDecodeError(`Lookup table ${lookupTableAddresses[t]} has no entry ${i}`)
          return { pubkey: address, isSigner: false, isWritable: field === 'writable', source: 'lookup' as const }
        })
      })
    keys.push(...pick('writable'), ...pick('readonly'))
  }

  const raw = compiled.instructionHeaders
    ? compiled.instructionHeaders.map((h, i) => ({
        programIndex: h.programAccountIndex,
        accountIndices: compiled.instructionPayloads?.[i]?.instructionAccountIndices ?? [],
        data: compiled.instructionPayloads?.[i]?.instructionData ?? new Uint8Array(),
      }))
    : (compiled.instructions ?? []).map((ix) => ({
        programIndex: ix.programAddressIndex,
        accountIndices: ix.accountIndices ?? [],
        data: ix.data ?? new Uint8Array(),
      }))
  if (raw.length > MAX_INSTRUCTIONS) throw new TxDecodeError(`transaction has ${raw.length} instructions — over the limit of ${MAX_INSTRUCTIONS}`)

  const keyAt = (i: number): DecodedAccountKey => {
    const k = keys[i]
    if (!k) throw new TxDecodeError(`instruction references account index ${i}, but the transaction has ${keys.length} accounts`)
    return k
  }
  const instructions: DecodedInstruction[] = raw.map((ix, index) => ({
    index,
    programId: keyAt(ix.programIndex).pubkey,
    accounts: ix.accountIndices.map((i) => {
      const k = keyAt(i)
      return { pubkey: k.pubkey, isSigner: k.isSigner, isWritable: k.isWritable }
    }),
    data: new Uint8Array(ix.data),
  }))

  const version = compiled.version === 'legacy' ? 'legacy' : compiled.version === 0 ? 'v0' : 'v1'

  let computeBudget: DecodedComputeBudget
  if (version === 'v1') {
    computeBudget = {}
    try {
      const cfg = (kit as any).decompileTransactionConfig(compiled.configMask ?? 0, compiled.configValues ?? []) as {
        priorityFeeLamports?: bigint
        computeUnitLimit?: number
        loadedAccountsDataSizeLimit?: number
        heapSize?: number
      }
      if (cfg.priorityFeeLamports != null) computeBudget.priorityFeeLamports = BigInt(cfg.priorityFeeLamports)
      if (cfg.computeUnitLimit != null) computeBudget.unitLimit = Number(cfg.computeUnitLimit)
      if (cfg.loadedAccountsDataSizeLimit != null) computeBudget.loadedAccountsDataSizeLimit = Number(cfg.loadedAccountsDataSizeLimit)
      if (cfg.heapSize != null) computeBudget.heapSize = Number(cfg.heapSize)
    } catch {
      // An unreadable config is reported as empty; the RPC will reject the transaction anyway.
    }
  } else {
    computeBudget = readComputeBudget(instructions)
  }

  const sigValues = Object.values(signatures)
  const hasSignatures = sigValues.some((s) => s != null && s.some((b) => b !== 0))
  const feePayer = staticAccounts[0]

  return {
    version,
    encoding,
    wireBytes: bytes,
    feePayer,
    recentBlockhash: String(compiled.lifetimeToken),
    accountKeys: keys,
    instructions,
    numSignatures: header.numSignerAccounts,
    hasSignatures,
    requiredSigners: keys.filter((k) => k.isSigner && k.pubkey !== feePayer).map((k) => k.pubkey),
    lookupTableAddresses,
    computeBudget,
  }
}

/** Base fee per signature (lamports). */
const LAMPORTS_PER_SIGNATURE = 5000n

/**
 * Transaction fee computed locally (no RPC): 5000 lamports per signature plus the priority fee —
 * legacy/v0: ceil(unitPrice × unitLimit / 1e6); v1: the config's total priorityFeeLamports.
 * When no CU limit is set the runtime default (200k per non-builtin instruction) applies, so the
 * legacy/v0 priority fee is an estimate in that case.
 */
export function estimateTransactionFee(tx: DecodedTransaction): { feeLamports: bigint; exact: boolean } {
  const base = LAMPORTS_PER_SIGNATURE * BigInt(tx.numSignatures)
  if (tx.version === 'v1') return { feeLamports: base + (tx.computeBudget.priorityFeeLamports ?? 0n), exact: true }
  const price = tx.computeBudget.unitPriceMicroLamports ?? 0n
  if (price === 0n) return { feeLamports: base, exact: true }
  const nonBudgetIxs = tx.instructions.filter((ix) => ix.programId !== COMPUTE_BUDGET_PROGRAM_ID).length
  const limit = BigInt(tx.computeBudget.unitLimit ?? Math.min(1_400_000, 200_000 * Math.max(1, nonBudgetIxs)))
  const priority = (price * limit + 999_999n) / 1_000_000n
  return { feeLamports: base + priority, exact: tx.computeBudget.unitLimit != null }
}
