/**
 * Transaction explainer — what an unsigned transaction does, before anyone signs it.
 *
 *   decode   → tx-decode.ts (legacy / v0 + lookup tables / v1, ComputeBudget kept)
 *   label    → built-in decoders (System, Token, Token-2022, ATA, ComputeBudget, Memo,
 *              BPF Upgradeable Loader), then public Orquestra IDLs (Anchor, Codama v1, v2)
 *   simulate → simulation-diff.ts (balance changes, inner instructions), optional
 *   judge    → risk signals + a plain-language `signingWarning`
 *
 * Trust rule: risk signals come ONLY from the built-in decoders, the simulated balance diff
 * and the transaction's signer structure — never from IDL instruction names. A manually
 * uploaded IDL can call a drain "deposit"; its names are labelled `nameTrust: 'unverified'`
 * and cannot lower the risk level.
 */

import bs58 from 'bs58'
import type { AnchorIDL, CodamaIDL, CodamaInstruction } from './idl-parser'
import { detectIDLFormat, getCodamaDiscriminatorBytes } from './idl-parser'
import { deserializeAnchorInstructionArgs, deserializeCodamaInstructionArgs } from './account-parser'
import { isCodamaV2 } from './codama-v2/detect'
import type { CodamaV2IDL, V2Instruction, V2Node } from './codama-v2/types'
import { rootCtx, decodeFromBytes, encodeConstant, isPlainValueNode, valueNodeToJs } from './codama-v2/codec'
import { parsePath } from './codama-v2/path'
import {
  decodeTransaction,
  estimateTransactionFee,
  rpcLookupTableResolver,
  COMPUTE_BUDGET_PROGRAM_ID,
  type DecodedTransaction,
  type DecodedComputeBudget,
  type TxEncoding,
} from './tx-decode'
import {
  simulateWithDiffs,
  outflowWarnings,
  formatUnits,
  HIGH_VALUE_THRESHOLDS,
  NATIVE_MINT,
  USDC_MINTS,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  type BalanceChanges,
  type DiffWarning,
  type DiffUnavailableReason,
  type RpcBudget,
  type RpcInnerInstruction,
} from './simulation-diff'
import { decodeTransactionError, type DecodedErrorContext, type DecodedProgramError } from './tx-error-decoder'
import type { ExplorerCluster, ExplorerInspectResult } from './solana-explorer'

export const MAX_RPC_CALLS_PER_EXPLAIN = 4
const MAX_VET_PROGRAMS = 5
const VET_TIMEOUT_MS = 5_000
const MAX_INNER_INSTRUCTIONS = 256

const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const MEMO_PROGRAM_IDS = ['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo']
const BPF_UPGRADEABLE_LOADER_ID = 'BPFLoaderUpgradeab1e11111111111111111111111'

const BUILTIN_PROGRAM_NAMES: Record<string, string> = {
  [SYSTEM_PROGRAM_ID]: 'System Program',
  [TOKEN_PROGRAM_ID]: 'Token Program',
  [TOKEN_2022_PROGRAM_ID]: 'Token-2022 Program',
  [ATA_PROGRAM_ID]: 'Associated Token Account Program',
  [COMPUTE_BUDGET_PROGRAM_ID]: 'Compute Budget Program',
  [MEMO_PROGRAM_IDS[0]]: 'Memo Program',
  [MEMO_PROGRAM_IDS[1]]: 'Memo Program (v1)',
  [BPF_UPGRADEABLE_LOADER_ID]: 'BPF Upgradeable Loader',
  Stake11111111111111111111111111111111111111: 'Stake Program',
  Vote111111111111111111111111111111111111111: 'Vote Program',
  AddressLookupTab1e1111111111111111111111111: 'Address Lookup Table Program',
  Ed25519SigVerify111111111111111111111111111: 'Ed25519 Program',
  KeccakSecp256k11111111111111111111111111111: 'Secp256k1 Program',
}

const U64_MAX = (1n << 64n) - 1n

// ─── Types ───────────────────────────────────────────────────────────────────

export type NameTrust = 'builtin' | 'verified' | 'unverified'

export interface ExplainedAccount {
  name?: string
  pubkey: string
  isSigner: boolean
  isWritable: boolean
}

export interface ExplainedInstruction {
  /** Top-level index; for inner instructions, the top-level instruction they ran under. */
  index: number
  /** 1 = top level; 2+ = CPI depth (inner instructions only). */
  stackHeight?: number
  programId: string
  programName: string | null
  name: string | null
  decoded: boolean
  decoder: 'builtin' | 'anchor' | 'codama' | 'codama-v2' | null
  nameTrust: NameTrust | null
  args: Record<string, unknown> | null
  accounts: ExplainedAccount[]
  /** Raw data (base64), always present so an undecoded instruction can still be inspected. */
  dataBase64: string
  idlSource?: string | null
  /** Why decoding failed, when `decoded` is false. */
  decodeError?: string
}

export interface RiskSignal {
  code: string
  severity: 'info' | 'low' | 'medium' | 'high'
  message: string
  instructionIndex?: number
}

export type ExplainRiskLevel = 'low' | 'medium' | 'high' | 'unknown'

export interface ProgramProvenance {
  programId: string
  programName: string | null
  source: 'builtin' | 'idl' | 'unknown'
  idlSource?: string | null
  nameTrust: NameTrust | null
  vetting?: { status: 'ok' | 'timeout' | 'error' | 'skipped'; summary?: Record<string, unknown>; error?: string }
}

export interface ExplainResult {
  version: DecodedTransaction['version']
  encoding: TxEncoding
  feePayer: string
  recentBlockhash: string
  numSignatures: number
  hasSignatures: boolean
  requiredSigners: string[]
  lookupTableAddresses: string[]
  computeBudget: Record<string, string | number>
  estimatedFeeLamports: string
  instructions: ExplainedInstruction[]
  innerInstructions: ExplainedInstruction[] | null
  /** Programs invoked via CPI, from the logs, when the RPC did not return inner instructions. */
  cpiPrograms: Array<{ instructionIndex: number; programId: string; depth: number }> | null
  programs: ProgramProvenance[]
  simulation: {
    ran: boolean
    success: boolean | null
    err: unknown | null
    logs: string[]
    unitsConsumed: number | null
    unavailableReason?: string
  }
  balanceChanges: BalanceChanges | null
  balanceChangesUnavailableReason?: DiffUnavailableReason | string
  decodedError: DecodedProgramError | null
  decodedErrorContext: DecodedErrorContext | null
  risk: { level: ExplainRiskLevel; signals: RiskSignal[] }
  warnings: DiffWarning[]
  /** Set when the risk is high or a high-value outflow was found: show it before asking for a signature. */
  signingWarning: string | null
}

export interface ResolvedIdl {
  idl: unknown
  idlSource?: string | null
  /** True when the stored IDL no longer matches the on-chain IDL. */
  stale?: boolean
  projectName?: string | null
}

export type ExplainIdlResolver = (programId: string) => Promise<ResolvedIdl | null>

export interface ExplainOptions {
  rpcUrl: string
  /** null for custom RPCs (Explorer vetting is skipped there). */
  cluster: ExplorerCluster | null
  includeSimulation?: boolean
  includeDiffs?: boolean
  vetPrograms?: boolean
  resolveIdl: ExplainIdlResolver
  /** Injected so tests (and callers without network) can replace Solana Explorer. */
  inspect?: (programId: string, cluster: ExplorerCluster) => Promise<ExplorerInspectResult>
  /** Diffs were requested but the caller's diff rate limit is exhausted. */
  diffRateLimited?: boolean
  /** Overall Explorer vetting deadline. Default VET_TIMEOUT_MS. */
  vetTimeoutMs?: number
}

// ─── Small helpers ───────────────────────────────────────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function u32(d: Uint8Array, off: number): number {
  return (d[off] | (d[off + 1] << 8) | (d[off + 2] << 16)) + d[off + 3] * 0x1000000
}

function u64(d: Uint8Array, off: number): bigint {
  let v = 0n
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[off + i])
  return v
}

function pubkeyAt(d: Uint8Array, off: number): string {
  return bs58.encode(d.subarray(off, off + 32))
}

function need(d: Uint8Array, len: number): void {
  if (d.length < len) throw new Error(`instruction data is ${d.length} bytes, expected at least ${len}`)
}

/** JSON-safe copy: bigint → string, Uint8Array → number[]. */
function toJsonSafe(v: unknown, depth = 0): unknown {
  if (depth > 20) return '[depth limit]'
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Uint8Array) return Array.from(v)
  if (Array.isArray(v)) return v.map((x) => toJsonSafe(x, depth + 1))
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = toJsonSafe(x, depth + 1)
    return out
  }
  return v
}

function named(accounts: ExplainedAccount[], names: string[]): ExplainedAccount[] {
  return accounts.map((a, i) => (names[i] ? { ...a, name: names[i] } : a))
}

// ─── Built-in decoders ───────────────────────────────────────────────────────

interface BuiltinDecoded {
  name: string
  args: Record<string, unknown>
  accountNames: string[]
}

const SYSTEM_IX: Record<number, [string, string[]]> = {
  0: ['createAccount', ['funder', 'newAccount']],
  1: ['assign', ['account']],
  2: ['transfer', ['from', 'to']],
  3: ['createAccountWithSeed', ['funder', 'newAccount', 'base']],
  4: ['advanceNonceAccount', ['nonceAccount', 'recentBlockhashesSysvar', 'nonceAuthority']],
  5: ['withdrawNonceAccount', ['nonceAccount', 'to', 'recentBlockhashesSysvar', 'rentSysvar', 'nonceAuthority']],
  6: ['initializeNonceAccount', ['nonceAccount', 'recentBlockhashesSysvar', 'rentSysvar']],
  7: ['authorizeNonceAccount', ['nonceAccount', 'nonceAuthority']],
  8: ['allocate', ['account']],
  9: ['allocateWithSeed', ['account', 'base']],
  10: ['assignWithSeed', ['account', 'base']],
  11: ['transferWithSeed', ['from', 'base', 'to']],
  12: ['upgradeNonceAccount', ['nonceAccount']],
}

function decodeSystem(d: Uint8Array): BuiltinDecoded {
  need(d, 4)
  const tag = u32(d, 0)
  const spec = SYSTEM_IX[tag]
  if (!spec) throw new Error(`unknown System instruction ${tag}`)
  const [name, accountNames] = spec
  const args: Record<string, unknown> = {}
  switch (tag) {
    case 0:
      need(d, 52)
      args.lamports = u64(d, 4).toString()
      args.space = u64(d, 12).toString()
      args.owner = pubkeyAt(d, 20)
      break
    case 1:
      need(d, 36)
      args.owner = pubkeyAt(d, 4)
      break
    case 2:
    case 5:
      need(d, 12)
      args.lamports = u64(d, 4).toString()
      break
    case 7:
      need(d, 36)
      args.newAuthority = pubkeyAt(d, 4)
      break
    case 8:
      need(d, 12)
      args.space = u64(d, 4).toString()
      break
    case 11:
      need(d, 12)
      args.lamports = u64(d, 4).toString()
      break
  }
  return { name, args, accountNames }
}

const TOKEN_AUTHORITY_TYPES = [
  'MintTokens', 'FreezeAccount', 'AccountOwner', 'CloseAccount', 'TransferFeeConfig', 'WithheldWithdraw',
  'CloseMint', 'InterestRate', 'PermanentDelegate', 'ConfidentialTransferMint', 'TransferHookProgramId',
  'ConfidentialTransferFeeConfig', 'MetadataPointer', 'GroupPointer', 'GroupMemberPointer', 'ScaledUiAmount', 'Pause',
]

const TOKEN_IX: Record<number, [string, string[]]> = {
  0: ['initializeMint', ['mint', 'rentSysvar']],
  1: ['initializeAccount', ['account', 'mint', 'owner', 'rentSysvar']],
  2: ['initializeMultisig', ['multisig', 'rentSysvar']],
  3: ['transfer', ['source', 'destination', 'authority']],
  4: ['approve', ['source', 'delegate', 'owner']],
  5: ['revoke', ['source', 'owner']],
  6: ['setAuthority', ['account', 'currentAuthority']],
  7: ['mintTo', ['mint', 'destination', 'mintAuthority']],
  8: ['burn', ['account', 'mint', 'owner']],
  9: ['closeAccount', ['account', 'destination', 'owner']],
  10: ['freezeAccount', ['account', 'mint', 'freezeAuthority']],
  11: ['thawAccount', ['account', 'mint', 'freezeAuthority']],
  12: ['transferChecked', ['source', 'mint', 'destination', 'authority']],
  13: ['approveChecked', ['source', 'mint', 'delegate', 'owner']],
  14: ['mintToChecked', ['mint', 'destination', 'mintAuthority']],
  15: ['burnChecked', ['account', 'mint', 'owner']],
  16: ['initializeAccount2', ['account', 'mint', 'rentSysvar']],
  17: ['syncNative', ['account']],
  18: ['initializeAccount3', ['account', 'mint']],
  19: ['initializeMultisig2', ['multisig']],
  20: ['initializeMint2', ['mint']],
  21: ['getAccountDataSize', ['mint']],
  22: ['initializeImmutableOwner', ['account']],
  23: ['amountToUiAmount', ['mint']],
  24: ['uiAmountToAmount', ['mint']],
  25: ['initializeMintCloseAuthority', ['mint']],
}

function decodeToken(d: Uint8Array, programId: string): BuiltinDecoded {
  need(d, 1)
  const tag = d[0]
  const spec = TOKEN_IX[tag]
  if (!spec) {
    if (programId === TOKEN_2022_PROGRAM_ID) return { name: `token2022Extension#${tag}`, args: {}, accountNames: [] }
    throw new Error(`unknown Token instruction ${tag}`)
  }
  const [name, accountNames] = spec
  const args: Record<string, unknown> = {}
  switch (tag) {
    case 3:
    case 4:
    case 7:
    case 8:
      need(d, 9)
      args.amount = u64(d, 1).toString()
      break
    case 12:
    case 13:
    case 14:
    case 15:
      need(d, 10)
      args.amount = u64(d, 1).toString()
      args.decimals = d[9]
      break
    case 6: {
      need(d, 3)
      args.authorityType = TOKEN_AUTHORITY_TYPES[d[1]] ?? `type#${d[1]}`
      args.newAuthority = d[2] === 1 && d.length >= 35 ? pubkeyAt(d, 3) : null
      break
    }
  }
  return { name, args, accountNames }
}

function decodeAta(d: Uint8Array): BuiltinDecoded {
  const names = ['payer', 'associatedTokenAccount', 'wallet', 'mint', 'systemProgram', 'tokenProgram']
  if (d.length === 0 || d[0] === 0) return { name: 'create', args: {}, accountNames: names }
  if (d[0] === 1) return { name: 'createIdempotent', args: {}, accountNames: names }
  if (d[0] === 2) {
    return {
      name: 'recoverNested',
      args: {},
      accountNames: ['nestedAccount', 'nestedMint', 'destinationAccount', 'ownerAccount', 'ownerMint', 'wallet', 'tokenProgram'],
    }
  }
  throw new Error(`unknown Associated Token instruction ${d[0]}`)
}

function decodeComputeBudget(d: Uint8Array): BuiltinDecoded {
  need(d, 1)
  switch (d[0]) {
    case 1:
      need(d, 5)
      return { name: 'requestHeapFrame', args: { bytes: u32(d, 1) }, accountNames: [] }
    case 2:
      need(d, 5)
      return { name: 'setComputeUnitLimit', args: { units: u32(d, 1) }, accountNames: [] }
    case 3:
      need(d, 9)
      return { name: 'setComputeUnitPrice', args: { microLamports: u64(d, 1).toString() }, accountNames: [] }
    case 4:
      need(d, 5)
      return { name: 'setLoadedAccountsDataSizeLimit', args: { bytes: u32(d, 1) }, accountNames: [] }
  }
  throw new Error(`unknown ComputeBudget instruction ${d[0]}`)
}

const LOADER_IX: Record<number, [string, string[]]> = {
  0: ['initializeBuffer', ['buffer', 'authority']],
  1: ['write', ['buffer', 'authority']],
  2: ['deployWithMaxDataLen', ['payer', 'programData', 'program', 'buffer', 'rentSysvar', 'clockSysvar', 'systemProgram', 'authority']],
  3: ['upgrade', ['programData', 'program', 'buffer', 'spill', 'rentSysvar', 'clockSysvar', 'authority']],
  4: ['setAuthority', ['account', 'currentAuthority', 'newAuthority']],
  5: ['close', ['account', 'recipient', 'authority', 'program']],
  6: ['extendProgram', ['programData', 'program', 'systemProgram', 'payer']],
  7: ['setAuthorityChecked', ['account', 'currentAuthority', 'newAuthority']],
}

function decodeLoader(d: Uint8Array): BuiltinDecoded {
  need(d, 4)
  const tag = u32(d, 0)
  const spec = LOADER_IX[tag]
  if (!spec) throw new Error(`unknown BPF Upgradeable Loader instruction ${tag}`)
  return { name: spec[0], args: tag === 6 && d.length >= 8 ? { additionalBytes: u32(d, 4) } : {}, accountNames: spec[1] }
}

/** Decode a built-in program's instruction. Returns undefined when the program is not built in. */
export function decodeBuiltin(programId: string, data: Uint8Array): BuiltinDecoded | undefined {
  if (programId === SYSTEM_PROGRAM_ID) return decodeSystem(data)
  if (programId === TOKEN_PROGRAM_ID || programId === TOKEN_2022_PROGRAM_ID) return decodeToken(data, programId)
  if (programId === ATA_PROGRAM_ID) return decodeAta(data)
  if (programId === COMPUTE_BUDGET_PROGRAM_ID) return decodeComputeBudget(data)
  if (MEMO_PROGRAM_IDS.includes(programId)) {
    return { name: 'memo', args: { text: new TextDecoder('utf-8', { fatal: false }).decode(data.subarray(0, 566)) }, accountNames: [] }
  }
  if (programId === BPF_UPGRADEABLE_LOADER_ID) return decodeLoader(data)
  return undefined
}

function isBuiltinProgram(programId: string): boolean {
  return programId in BUILTIN_PROGRAM_NAMES
}

// ─── IDL decoders ────────────────────────────────────────────────────────────

interface IdlDecoded {
  name: string
  args: Record<string, unknown>
  accountNames: string[]
  decoder: 'anchor' | 'codama' | 'codama-v2'
}

function startsWith(data: Uint8Array, prefix: Uint8Array, offset = 0): boolean {
  if (prefix.length === 0 || data.length < offset + prefix.length) return false
  for (let i = 0; i < prefix.length; i++) if (data[offset + i] !== prefix[i]) return false
  return true
}

const anchorDiscMemo = new Map<string, Uint8Array>()

async function anchorDiscriminator(ix: AnchorIDL['instructions'][number]): Promise<Uint8Array> {
  const disc = (ix as { discriminator?: unknown }).discriminator
  if (Array.isArray(disc) && disc.length > 0 && disc.every((b) => typeof b === 'number')) return new Uint8Array(disc as number[])
  if (disc && typeof disc === 'object' && !Array.isArray(disc)) {
    const o = disc as { type?: string; value?: number | number[] }
    if (Array.isArray(o.value)) return new Uint8Array(o.value)
    if (typeof o.value === 'number') {
      const sizes: Record<string, number> = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8 }
      const size = sizes[o.type ?? 'u8'] ?? 1
      const buf = new Uint8Array(size)
      for (let i = 0; i < size; i++) buf[i] = (o.value >> (i * 8)) & 0xff
      return buf
    }
  }
  const key = `global:${ix.name}`
  const hit = anchorDiscMemo.get(key)
  if (hit) return hit
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))).slice(0, 8)
  if (anchorDiscMemo.size < 5000) anchorDiscMemo.set(key, hash)
  return hash
}

function flattenAnchorAccounts(accounts: unknown[], prefix = ''): string[] {
  const out: string[] = []
  for (const a of accounts as Array<{ name: string; accounts?: unknown[] }>) {
    if (Array.isArray(a.accounts)) out.push(...flattenAnchorAccounts(a.accounts, `${prefix}${a.name}.`))
    else out.push(`${prefix}${a.name}`)
  }
  return out
}

async function decodeAnchorIx(idl: AnchorIDL, data: Uint8Array): Promise<IdlDecoded | null> {
  for (const ix of idl.instructions ?? []) {
    const disc = await anchorDiscriminator(ix)
    if (!startsWith(data, disc)) continue
    const { args } = deserializeAnchorInstructionArgs(data, disc.length, (ix.args ?? []) as Array<{ name: string; type: unknown }>, idl)
    return { name: ix.name, args, accountNames: flattenAnchorAccounts(ix.accounts ?? []), decoder: 'anchor' }
  }
  return null
}

function decodeCodamaV1Ix(idl: CodamaIDL, data: Uint8Array): IdlDecoded | null {
  for (const ix of idl.program.instructions as CodamaInstruction[]) {
    const disc = getCodamaDiscriminatorBytes(ix)
    if (!disc || !startsWith(data, disc)) continue
    const { args } = deserializeCodamaInstructionArgs(data, 0, ix.arguments, idl)
    return { name: ix.name, args, accountNames: ix.accounts.map((a) => a.name), decoder: 'codama' }
  }
  return null
}

/** Value comparison that ignores number vs bigint vs numeric-string representation. */
function canonical(v: unknown): string {
  return JSON.stringify(toJsonSafe(v), (_k, x) => (typeof x === 'number' ? String(x) : x))
}

function v2DiscriminatorsMatch(ix: V2Instruction, data: Uint8Array, decoded: Record<string, unknown> | null, idl: CodamaV2IDL): boolean {
  const discs = (ix.discriminators ?? []) as V2Node[]
  if (discs.length === 0) return false
  const ctx = rootCtx(idl)
  for (const d of discs) {
    if (d.kind === 'constantDiscriminatorNode') {
      const expected = encodeConstant(d.constant as V2Node, ctx)
      if (!startsWith(data, expected, Number(d.offset ?? 0))) return false
    } else if (d.kind === 'sizeDiscriminatorNode') {
      if (data.length !== Number(d.size)) return false
    } else if (d.kind === 'fieldDiscriminatorNode') {
      if (!decoded) return false
      // v2 names the field by `path` (first segment); tolerate a plain `name` too.
      let fieldName: string | undefined = typeof d.name === 'string' ? d.name : undefined
      if (!fieldName && typeof d.path === 'string') {
        try {
          const first = parsePath(d.path)[0]
          if (first && 'field' in first) fieldName = first.field
        } catch {
          return false
        }
      }
      if (!fieldName) return false
      const fields = ((ix.data as V2Node | undefined)?.fields ?? []) as V2Node[]
      const field = fields.find((f) => f.identifier === fieldName)
      const def = field?.defaultValue as V2Node | undefined
      if (!def || !isPlainValueNode(def)) return false
      if (canonical(valueNodeToJs(def)) !== canonical(decoded[fieldName])) return false
    } else {
      return false
    }
  }
  return true
}

function decodeCodamaV2Ix(idl: CodamaV2IDL, data: Uint8Array): IdlDecoded | null {
  const ctx = rootCtx(idl)
  for (const ix of idl.program.instructions ?? []) {
    if (!ix.data) continue
    let decoded: Record<string, unknown> | null = null
    try {
      const r = decodeFromBytes(ix.data, data, ctx)
      if (r.end === data.length) decoded = r.value as Record<string, unknown>
    } catch {
      decoded = null
    }
    if (!decoded || !v2DiscriminatorsMatch(ix, data, decoded, idl)) continue
    return { name: ix.identifier, args: decoded, accountNames: ix.accounts.map((a) => a.identifier), decoder: 'codama-v2' }
  }
  return null
}

async function decodeWithIdl(idl: unknown, data: Uint8Array): Promise<IdlDecoded | null> {
  if (isCodamaV2(idl)) return decodeCodamaV2Ix(idl as CodamaV2IDL, data)
  if (detectIDLFormat(idl) === 'codama') return decodeCodamaV1Ix(idl as CodamaIDL, data)
  return decodeAnchorIx(idl as AnchorIDL, data)
}

// ─── Instruction explanation ─────────────────────────────────────────────────

function trustOf(r: ResolvedIdl): NameTrust {
  return r.idlSource === 'manual' || r.stale ? 'unverified' : 'verified'
}

async function explainInstruction(
  programId: string,
  data: Uint8Array,
  accounts: ExplainedAccount[],
  index: number,
  resolve: (programId: string) => Promise<ResolvedIdl | null>,
  stackHeight?: number,
): Promise<ExplainedInstruction> {
  const base: ExplainedInstruction = {
    index,
    ...(stackHeight != null ? { stackHeight } : {}),
    programId,
    programName: BUILTIN_PROGRAM_NAMES[programId] ?? null,
    name: null,
    decoded: false,
    decoder: null,
    nameTrust: null,
    args: null,
    accounts,
    dataBase64: bytesToBase64(data),
  }
  try {
    const builtin = decodeBuiltin(programId, data)
    if (builtin) {
      return {
        ...base,
        name: builtin.name,
        decoded: true,
        decoder: 'builtin',
        nameTrust: 'builtin',
        args: builtin.args,
        accounts: named(accounts, builtin.accountNames),
      }
    }
  } catch (err) {
    return { ...base, decodeError: (err as Error).message }
  }

  let resolved: ResolvedIdl | null = null
  try {
    resolved = await resolve(programId)
  } catch {
    resolved = null
  }
  if (!resolved) return { ...base, decodeError: 'no public Orquestra IDL for this program' }
  const withIdl = { ...base, programName: resolved.projectName ?? null, idlSource: resolved.idlSource ?? null }
  try {
    const d = await decodeWithIdl(resolved.idl, data)
    if (!d) return { ...withIdl, decodeError: 'no instruction in the IDL matches this data' }
    return {
      ...withIdl,
      name: d.name,
      decoded: true,
      decoder: d.decoder,
      nameTrust: trustOf(resolved),
      args: toJsonSafe(d.args) as Record<string, unknown>,
      accounts: named(accounts, d.accountNames),
    }
  } catch (err) {
    return { ...withIdl, decodeError: `IDL decode failed: ${(err as Error).message}` }
  }
}

/** Programs invoked via CPI, read from the `Program <id> invoke [N]` log lines (depth ≥ 2). */
function cpiProgramsFromLogs(logs: string[]): Array<{ instructionIndex: number; programId: string; depth: number }> {
  const out: Array<{ instructionIndex: number; programId: string; depth: number }> = []
  let top = -1
  for (const line of logs) {
    const m = line.match(/^Program (\S+) invoke \[(\d+)\]/)
    if (!m) continue
    const depth = parseInt(m[2], 10)
    if (depth === 1) top++
    else out.push({ instructionIndex: Math.max(0, top), programId: m[1], depth })
  }
  return out
}

// ─── Risk ────────────────────────────────────────────────────────────────────

/**
 * Inner instruction the RPC already parsed (jsonParsed: System, Token, ATA, loaders…). There is no raw
 * data, so the parsed `info` becomes the args, and its address fields become named accounts. Field names
 * are mapped onto the ones the built-in decoders use, so instructionSignals reads both the same way.
 */
const PARSED_ACCOUNT_ALIASES: Record<string, Record<string, string>> = {
  setAuthority: { authority: 'currentAuthority', multisigAuthority: 'currentAuthority', mint: 'account' },
  upgrade: { programAccount: 'program' },
  approve: { multisigOwner: 'owner' },
  approveChecked: { multisigOwner: 'owner' },
  closeAccount: { multisigOwner: 'owner' },
}
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

function explainParsedInner(
  programId: string,
  ix: { program?: string; parsed?: { type?: string; info?: Record<string, unknown> } | string; stackHeight?: number | null },
  index: number,
  toAccount: (ref: string) => ExplainedAccount,
): ExplainedInstruction {
  const parsed = typeof ix.parsed === 'object' && ix.parsed !== null ? ix.parsed : null
  const name = parsed?.type ?? null
  const info = parsed?.info ?? {}
  const aliases = (name && PARSED_ACCOUNT_ALIASES[name]) || {}
  const args: Record<string, unknown> = {}
  const accounts: ExplainedAccount[] = []
  for (const [key, value] of Object.entries(info)) {
    if (typeof value === 'string' && BASE58_ADDRESS.test(value) && key !== 'owner' && key !== 'newAuthority') {
      accounts.push({ ...toAccount(value), name: aliases[key] ?? key })
    } else if (key === 'owner' && typeof value === 'string' && name !== 'assign' && name !== 'assignWithSeed' && name !== 'createAccount') {
      // Token instructions: `owner` is the signing owner account; System: `owner` is the new program owner (an arg).
      accounts.push({ ...toAccount(value), name: 'owner' })
    } else {
      args[key] = value
    }
  }
  // approveChecked / transferChecked carry { tokenAmount: { amount, decimals, … } }
  const tokenAmount = info.tokenAmount as { amount?: unknown } | undefined
  if (args.amount === undefined && tokenAmount?.amount !== undefined) args.amount = String(tokenAmount.amount)
  return {
    index,
    stackHeight: ix.stackHeight ?? 2,
    programId,
    programName: BUILTIN_PROGRAM_NAMES[programId] ?? ix.program ?? null,
    name,
    decoded: name !== null,
    decoder: name !== null ? 'builtin' : null,
    nameTrust: name !== null ? 'builtin' : null,
    args: name !== null ? args : null,
    accounts,
    dataBase64: '',
    ...(name === null ? { decodeError: typeof ix.parsed === 'string' ? ix.parsed : 'RPC returned no parsed form' } : {}),
  }
}

const SEVERITY_RANK: Record<RiskSignal['severity'], number> = { info: 0, low: 1, medium: 2, high: 3 }

function accountNamed(ix: ExplainedInstruction, name: string): ExplainedAccount | undefined {
  return ix.accounts.find((a) => a.name === name)
}

/** Risk signals from built-in decoded instructions (top-level and CPI). Never from IDL names. */
function instructionSignals(ixs: ExplainedInstruction[], tx: { feePayer: string; signers: Set<string> }): RiskSignal[] {
  const out: RiskSignal[] = []
  for (const ix of ixs) {
    if (ix.decoder !== 'builtin' || !ix.name) continue
    const where = ix.stackHeight && ix.stackHeight > 1 ? ` (via CPI in instruction #${ix.index})` : ` (instruction #${ix.index})`
    const isToken = ix.programId === TOKEN_PROGRAM_ID || ix.programId === TOKEN_2022_PROGRAM_ID
    if (isToken && ix.name === 'setAuthority') {
      const current = accountNamed(ix, 'currentAuthority')?.pubkey
      const type = String(ix.args?.authorityType ?? '')
      const newAuth = ix.args?.newAuthority as string | null
      const yours = current ? tx.signers.has(current) : false
      out.push({
        code: 'token_set_authority',
        severity: yours ? 'high' : 'medium',
        message: `Changes the ${type} authority of token account/mint ${accountNamed(ix, 'account')?.pubkey ?? '?'} to ${newAuth ?? 'none'}${where}.`,
        instructionIndex: ix.index,
      })
    }
    if (isToken && (ix.name === 'approve' || ix.name === 'approveChecked')) {
      const amount = BigInt(String(ix.args?.amount ?? '0'))
      const unlimited = amount === U64_MAX
      out.push({
        code: 'token_approve',
        severity: 'high',
        message: `Lets ${accountNamed(ix, 'delegate')?.pubkey ?? '?'} spend ${unlimited ? 'UNLIMITED' : amount.toString()} (raw units) from token account ${accountNamed(ix, 'source')?.pubkey ?? '?'}${where}.`,
        instructionIndex: ix.index,
      })
    }
    if (isToken && ix.name === 'closeAccount') {
      const dest = accountNamed(ix, 'destination')?.pubkey
      const owner = accountNamed(ix, 'owner')?.pubkey
      const toSigner = dest ? tx.signers.has(dest) : false
      out.push({
        code: 'token_close_account',
        severity: toSigner ? 'low' : owner && tx.signers.has(owner) ? 'high' : 'medium',
        message: `Closes token account ${accountNamed(ix, 'account')?.pubkey ?? '?'} and sends its rent to ${dest ?? '?'}${toSigner ? '' : ' — NOT one of the signers'}${where}.`,
        instructionIndex: ix.index,
      })
    }
    if (ix.programId === SYSTEM_PROGRAM_ID && (ix.name === 'assign' || ix.name === 'assignWithSeed')) {
      const acc = accountNamed(ix, 'account')?.pubkey
      out.push({
        code: 'system_assign',
        severity: acc === tx.feePayer ? 'high' : 'medium',
        message: `Gives ownership of account ${acc ?? '?'} to program ${String(ix.args?.owner ?? '?')}${acc === tx.feePayer ? ' — this is YOUR WALLET (fee payer)' : ''}${where}.`,
        instructionIndex: ix.index,
      })
    }
    if (ix.programId === SYSTEM_PROGRAM_ID && ix.name === 'authorizeNonceAccount') {
      out.push({
        code: 'nonce_authority_change',
        severity: 'high',
        message: `Changes the authority of durable nonce account ${accountNamed(ix, 'nonceAccount')?.pubkey ?? '?'}${where}.`,
        instructionIndex: ix.index,
      })
    }
    if (ix.programId === BPF_UPGRADEABLE_LOADER_ID && ['upgrade', 'setAuthority', 'setAuthorityChecked', 'close'].includes(ix.name)) {
      out.push({
        code: `program_${ix.name}`,
        severity: 'high',
        message: `BPF Upgradeable Loader ${ix.name} on ${accountNamed(ix, 'program')?.pubkey ?? accountNamed(ix, 'account')?.pubkey ?? '?'}${where}.`,
        instructionIndex: ix.index,
      })
    }
  }
  return out
}

/** Without a simulation: SOL / USDC leaving the signers, read from top-level built-in transfers. */
function staticOutflowWarnings(ixs: ExplainedInstruction[], signers: Set<string>): DiffWarning[] {
  let sol = 0n
  let usdc = 0n
  for (const ix of ixs) {
    if (ix.decoder !== 'builtin' || (ix.stackHeight ?? 1) > 1) continue
    if (ix.programId === SYSTEM_PROGRAM_ID && (ix.name === 'transfer' || ix.name === 'transferWithSeed')) {
      const from = accountNamed(ix, 'from')?.pubkey
      const to = accountNamed(ix, 'to')?.pubkey
      if (from && signers.has(from) && !(to && signers.has(to))) sol += BigInt(String(ix.args?.lamports ?? '0'))
    }
    if ((ix.programId === TOKEN_PROGRAM_ID || ix.programId === TOKEN_2022_PROGRAM_ID) && ix.name === 'transferChecked') {
      const auth = accountNamed(ix, 'authority')?.pubkey
      const mint = accountNamed(ix, 'mint')?.pubkey
      if (!auth || !signers.has(auth) || !mint) continue
      if (USDC_MINTS[mint]) usdc += BigInt(String(ix.args?.amount ?? '0'))
      if (mint === NATIVE_MINT) sol += BigInt(String(ix.args?.amount ?? '0'))
    }
  }
  return outflowWarnings(sol, usdc).map((w) => ({ ...w, message: `${w.message} (estimated from the instructions — no simulation)` }))
}

function rank(level: ExplainRiskLevel | RiskSignal['severity']): number {
  return level === 'unknown' ? 2 : SEVERITY_RANK[level as RiskSignal['severity']] ?? 0
}

function riskLevelFrom(signals: RiskSignal[], unknownState: boolean): ExplainRiskLevel {
  let level: ExplainRiskLevel = 'low'
  for (const s of signals) {
    if (s.severity === 'high') return 'high'
    if (s.severity === 'medium') level = 'medium'
  }
  // Nothing high, but an undecodable program ran unsimulated: we cannot say what it does.
  if (unknownState) return 'unknown'
  return level
}

function buildSigningWarning(level: ExplainRiskLevel, signals: RiskSignal[], warnings: DiffWarning[]): string | null {
  const parts: string[] = []
  if (level === 'high') {
    const reasons = signals.filter((s) => s.severity === 'high').map((s) => s.message)
    parts.push(`⚠️ HIGH RISK — review before signing: ${reasons.join(' ')}`)
  }
  for (const w of warnings) if (w.code === 'high_value_outflow') parts.push(`⚠️ ${w.message}`)
  return parts.length ? parts.join('\n') : null
}

// ─── Orchestration ───────────────────────────────────────────────────────────

function compactBudget(cb: DecodedComputeBudget): Record<string, string | number> {
  const out: Record<string, string | number> = {}
  if (cb.unitLimit != null) out.computeUnitLimit = cb.unitLimit
  if (cb.unitPriceMicroLamports != null) out.computeUnitPriceMicroLamports = cb.unitPriceMicroLamports.toString()
  if (cb.priorityFeeLamports != null) out.priorityFeeLamports = cb.priorityFeeLamports.toString()
  if (cb.loadedAccountsDataSizeLimit != null) out.loadedAccountsDataSizeLimit = cb.loadedAccountsDataSizeLimit
  if (cb.heapSize != null) out.heapSize = cb.heapSize
  return out
}

async function vetProgramIds(
  programIds: string[],
  cluster: ExplorerCluster,
  inspect: NonNullable<ExplainOptions['inspect']>,
  timeoutMs: number,
): Promise<Map<string, NonNullable<ProgramProvenance['vetting']>>> {
  const out = new Map<string, NonNullable<ProgramProvenance['vetting']>>()
  const ids = programIds.slice(0, MAX_VET_PROGRAMS)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  await Promise.all(
    ids.map(async (id) => {
      try {
        const r = await Promise.race([inspect(id, cluster), deadline])
        if (r === 'timeout') {
          out.set(id, { status: 'timeout' })
          return
        }
        const summary: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(r.entity ?? {})) {
          if (/verif|upgrad|authority|multisig|security|^idl$|kind/i.test(k)) summary[k] = v
        }
        out.set(id, { status: 'ok', summary })
      } catch (err) {
        out.set(id, { status: 'error', error: (err as Error).message })
      }
    }),
  )
  if (timer) clearTimeout(timer)
  for (const id of programIds.slice(MAX_VET_PROGRAMS)) out.set(id, { status: 'skipped' })
  return out
}

/** Decode, label, optionally simulate and judge a transaction. Throws TxDecodeError for unreadable input. */
export async function explainTransaction(
  serialized: string,
  encoding: TxEncoding | 'auto',
  opts: ExplainOptions,
): Promise<ExplainResult> {
  const budget: RpcBudget = { remaining: MAX_RPC_CALLS_PER_EXPLAIN }

  // One IDL lookup per program per request.
  const idlCache = new Map<string, Promise<ResolvedIdl | null>>()
  const resolve = (programId: string): Promise<ResolvedIdl | null> => {
    if (isBuiltinProgram(programId)) return Promise.resolve(null)
    let p = idlCache.get(programId)
    if (!p) {
      p = opts.resolveIdl(programId).catch(() => null)
      idlCache.set(programId, p)
    }
    return p
  }

  const tx = await decodeTransaction(serialized, encoding, {
    resolveLookupTables: async (addresses) => {
      if (budget.remaining <= 0) throw new Error('RPC call budget exhausted')
      budget.remaining--
      return rpcLookupTableResolver(opts.rpcUrl)(addresses)
    },
  })
  const signers = new Set(tx.accountKeys.filter((k) => k.isSigner).map((k) => k.pubkey))

  const instructions = await Promise.all(
    tx.instructions.map((ix) => explainInstruction(ix.programId, ix.data, ix.accounts, ix.index, resolve)),
  )

  // ── simulation (+ diffs) ──
  const includeSimulation = opts.includeSimulation !== false
  const includeDiffs = includeSimulation && opts.includeDiffs !== false && !opts.diffRateLimited
  const simulation: ExplainResult['simulation'] = { ran: false, success: null, err: null, logs: [], unitsConsumed: null }
  let balanceChanges: BalanceChanges | null = null
  let balanceChangesUnavailableReason: string | undefined
  let rpcInner: RpcInnerInstruction[] | null = null
  if (includeSimulation) {
    const r = await simulateWithDiffs(tx, opts.rpcUrl, {
      replaceRecentBlockhash: true, // user-supplied transactions often carry a stale blockhash
      innerInstructions: true,
      budget,
      skipDiff: !includeDiffs,
    })
    if (!r.simulated) {
      simulation.unavailableReason = r.balanceChangesUnavailableReason
      simulation.err = r.simulation.err
    } else {
      simulation.ran = true
      simulation.success = r.simulation.err == null
      simulation.err = r.simulation.err
      simulation.logs = r.simulation.logs
      simulation.unitsConsumed = r.simulation.unitsConsumed ?? null
      rpcInner = r.simulation.innerInstructions ?? null
    }
    if (includeDiffs) {
      balanceChanges = r.balanceChanges
      balanceChangesUnavailableReason = r.balanceChangesUnavailableReason
    } else {
      balanceChangesUnavailableReason = opts.diffRateLimited ? 'diff_rate_limited' : 'not_requested'
    }
  } else {
    simulation.unavailableReason = 'not_requested'
    balanceChangesUnavailableReason = 'not_requested'
  }

  // ── CPI ──
  let innerInstructions: ExplainedInstruction[] | null = null
  let cpiPrograms: ExplainResult['cpiPrograms'] = null
  if (rpcInner) {
    const flat: Array<{ index: number; ix: RpcInnerInstruction['instructions'][number] }> = []
    for (const group of rpcInner) for (const ix of group.instructions) flat.push({ index: group.index, ix })
    const keyByPubkey = new Map(tx.accountKeys.map((k) => [k.pubkey, k]))
    const toAccount = (ref: number | string): ExplainedAccount => {
      const k = typeof ref === 'number' ? tx.accountKeys[ref] : keyByPubkey.get(ref)
      return { pubkey: k?.pubkey ?? (typeof ref === 'string' ? ref : 'unknown'), isSigner: !!k?.isSigner, isWritable: !!k?.isWritable }
    }
    innerInstructions = await Promise.all(
      flat.slice(0, MAX_INNER_INSTRUCTIONS).map(({ index, ix }) => {
        const programId =
          ix.programId ?? (typeof ix.programIdIndex === 'number' ? tx.accountKeys[ix.programIdIndex]?.pubkey : undefined) ?? 'unknown'
        if (ix.parsed !== undefined) return Promise.resolve(explainParsedInner(programId, ix, index, toAccount))
        let data: Uint8Array
        try {
          data = bs58.decode(ix.data ?? '')
        } catch {
          data = new Uint8Array()
        }
        const accounts = (ix.accounts ?? []).map(toAccount)
        return explainInstruction(programId, data, accounts, index, resolve, ix.stackHeight ?? 2)
      }),
    )
  } else if (simulation.logs.length > 0) {
    cpiPrograms = cpiProgramsFromLogs(simulation.logs)
  }

  // ── error ──
  let decodedError: DecodedProgramError | null = null
  let decodedErrorContext: DecodedErrorContext | null = null
  if (simulation.ran && simulation.err != null) {
    const r = await decodeTransactionError(
      simulation.err,
      simulation.logs,
      tx.instructions.map((ix) => ix.programId),
      async (programId) => {
        const x = await resolve(programId)
        return x ? { idl: x.idl, idlSource: x.idlSource } : null
      },
    )
    decodedError = r.decodedError
    decodedErrorContext = r.decodedErrorContext
  }

  // ── provenance ──
  const programIds: string[] = []
  for (const id of [...instructions.map((i) => i.programId), ...(innerInstructions ?? []).map((i) => i.programId), ...(cpiPrograms ?? []).map((c) => c.programId)]) {
    if (!programIds.includes(id)) programIds.push(id)
  }
  const programs: ProgramProvenance[] = await Promise.all(
    programIds.map(async (programId) => {
      if (isBuiltinProgram(programId)) {
        return { programId, programName: BUILTIN_PROGRAM_NAMES[programId], source: 'builtin' as const, nameTrust: 'builtin' as const }
      }
      const r = await resolve(programId)
      if (!r) return { programId, programName: null, source: 'unknown' as const, nameTrust: null }
      return { programId, programName: r.projectName ?? null, source: 'idl' as const, idlSource: r.idlSource ?? null, nameTrust: trustOf(r) }
    }),
  )
  if (opts.vetPrograms && opts.cluster && opts.inspect) {
    const toVet = programs.filter((p) => p.source !== 'builtin').map((p) => p.programId)
    if (toVet.length > 0) {
      const vetted = await vetProgramIds(toVet, opts.cluster, opts.inspect, opts.vetTimeoutMs ?? VET_TIMEOUT_MS)
      for (const p of programs) {
        const v = vetted.get(p.programId)
        if (v) p.vetting = v
      }
    }
  }

  // ── risk ──
  const all = [...instructions, ...(innerInstructions ?? [])]
  const signals: RiskSignal[] = instructionSignals(all, { feePayer: tx.feePayer, signers })

  if (balanceChanges) {
    for (const oc of balanceChanges.ownerChanges) {
      const yours = signers.has(oc.address)
      signals.push({
        code: 'owner_change',
        severity: yours ? 'high' : 'medium',
        message: `Account ${oc.address} changes owner from ${oc.from} to ${oc.to}${yours ? ' — this is one of YOUR signing accounts' : ''}.`,
      })
    }
  }
  if (tx.requiredSigners.length > 0) {
    signals.push({
      code: 'extra_signers',
      severity: 'medium',
      message: `${tx.requiredSigners.length} signer(s) besides the fee payer must sign: ${tx.requiredSigners.join(', ')}.`,
    })
  }
  const unknownTop = programs.filter((p) => p.source === 'unknown' && instructions.some((i) => i.programId === p.programId))
  for (const p of unknownTop) {
    signals.push({ code: 'unknown_program', severity: 'medium', message: `Program ${p.programId} has no public IDL in Orquestra — its instructions cannot be decoded.` })
  }
  const unknownCpi = programs.filter((p) => p.source === 'unknown' && !instructions.some((i) => i.programId === p.programId))
  for (const p of unknownCpi) {
    signals.push({ code: 'unknown_cpi_program', severity: 'low', message: `Program ${p.programId} is called via CPI and has no public IDL in Orquestra.` })
  }
  for (const p of programs.filter((x) => x.nameTrust === 'unverified')) {
    signals.push({
      code: 'unverified_idl',
      severity: 'medium',
      message: `Instruction names for ${p.programName ?? p.programId} come from an unverified IDL (${p.idlSource === 'manual' ? 'uploaded manually' : 'out of date with the chain'}) — do not rely on them.`,
    })
  }
  if (simulation.ran && simulation.success === false) {
    signals.push({ code: 'simulation_failed', severity: 'info', message: 'The transaction fails in simulation; it would not succeed if sent now.' })
  }
  if (tx.hasSignatures) {
    signals.push({ code: 'already_signed', severity: 'info', message: 'The transaction already carries at least one signature.' })
  }

  const warnings: DiffWarning[] = []
  if (balanceChanges) warnings.push(...balanceChanges.warnings)
  else warnings.push(...staticOutflowWarnings(all, signers))

  const highValue = warnings.some((w) => w.code === 'high_value_outflow')
  if (highValue) {
    const dangerous = signals.some((s) => s.severity === 'high')
    signals.push({
      code: 'high_value_outflow',
      severity: dangerous ? 'high' : 'medium',
      message: warnings.filter((w) => w.code === 'high_value_outflow').map((w) => w.message).join(' '),
    })
  }

  const unknownState = !simulation.ran && unknownTop.length > 0
  const level = riskLevelFrom(signals, unknownState)
  signals.sort((a, b) => rank(b.severity) - rank(a.severity))

  const fee = estimateTransactionFee(tx)
  return {
    version: tx.version,
    encoding: tx.encoding,
    feePayer: tx.feePayer,
    recentBlockhash: tx.recentBlockhash,
    numSignatures: tx.numSignatures,
    hasSignatures: tx.hasSignatures,
    requiredSigners: tx.requiredSigners,
    lookupTableAddresses: tx.lookupTableAddresses,
    computeBudget: compactBudget(tx.computeBudget),
    estimatedFeeLamports: fee.feeLamports.toString(),
    instructions,
    innerInstructions,
    cpiPrograms,
    programs,
    simulation,
    balanceChanges,
    ...(balanceChangesUnavailableReason ? { balanceChangesUnavailableReason } : {}),
    decodedError,
    decodedErrorContext,
    risk: { level, signals },
    warnings,
    signingWarning: buildSigningWarning(level, signals, warnings),
  }
}

// ─── Markdown (MCP) ──────────────────────────────────────────────────────────

function short(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr
}

function argsLine(args: Record<string, unknown> | null): string {
  if (!args || Object.keys(args).length === 0) return ''
  const s = JSON.stringify(args)
  return ` \`${s.length > 200 ? `${s.slice(0, 200)}…` : s}\``
}

function ixLine(ix: ExplainedInstruction, indent = ''): string {
  const prog = ix.programName ?? short(ix.programId)
  const trust = ix.nameTrust === 'unverified' ? ' ⚠️ unverified IDL' : ''
  const label = ix.decoded ? `\`${ix.name}\`${trust}${argsLine(ix.args)}` : `undecoded (${ix.decodeError ?? 'unknown'})`
  return `${indent}- #${ix.index} **${prog}** — ${label}`
}

/**
 * Markdown block for balance changes (shared by explain_transaction and the simulate tools).
 * High-value warnings come first, as blockquotes.
 */
export function renderBalanceChangesMarkdown(bc: BalanceChanges | null | undefined, unavailableReason?: string): string[] {
  const lines: string[] = []
  if (!bc) {
    if (unavailableReason && unavailableReason !== 'not_requested') lines.push('', `Balance changes unavailable: ${unavailableReason}`)
    return lines
  }
  lines.push('', `**Balance changes**${bc.approximate ? ' (approximate)' : ''} — fee ${formatUnits(BigInt(bc.feeLamports), 9)} SOL:`)
  for (const s of bc.sol) lines.push(`- SOL \`${s.address}\`${s.isSigner ? ' (signer)' : ''}: ${s.netDeltaSol}`)
  for (const t of bc.tokens) {
    const label = USDC_MINTS[t.mint] ? 'USDC' : t.isNative ? 'wSOL' : short(t.mint)
    lines.push(`- ${label} \`${t.address}\` (owner \`${short(t.owner)}\`${t.ownerIsSigner ? ', signer' : ''}): ${t.uiDelta ?? `${t.rawDelta} raw`}`)
  }
  for (const c of bc.createdAccounts) lines.push(`- created \`${c.address}\` (owner \`${short(c.owner)}\`, ${c.space} bytes)`)
  for (const c of bc.closedAccounts) lines.push(`- closed \`${c.address}\` (${formatUnits(BigInt(c.lamports), 9)} SOL released)`)
  for (const o of bc.ownerChanges) lines.push(`- owner change \`${o.address}\`: \`${short(o.from)}\` → \`${short(o.to)}\``)
  if (!bc.sol.length && !bc.tokens.length && !bc.createdAccounts.length && !bc.closedAccounts.length) lines.push('- none besides the fee')
  return lines
}

/** Signing warnings derived from a balance diff alone (simulate tools): high-value outflows. */
export function balanceWarningLines(bc: BalanceChanges | null | undefined): string[] {
  if (!bc) return []
  const w = bc.warnings.filter((x) => x.code === 'high_value_outflow')
  return w.length ? [...w.map((x) => `> ⚠️ ${x.message}`), ''] : []
}

/** Markdown summary for the MCP tool. The signing warning, when present, is the FIRST line. */
export function renderExplainMarkdown(r: ExplainResult): string {
  const lines: string[] = []
  if (r.signingWarning) {
    lines.push(...r.signingWarning.split('\n').map((l) => `> ${l}`), '')
  }
  lines.push(`**Transaction explanation** — risk: \`${r.risk.level}\``, '')
  lines.push(
    `Version: \`${r.version}\` · Fee payer: \`${r.feePayer}\` · Signatures: ${r.numSignatures}${r.hasSignatures ? ' (already signed)' : ''}`,
    `Estimated fee: ${formatUnits(BigInt(r.estimatedFeeLamports), 9)} SOL${Object.keys(r.computeBudget).length ? ` · Compute budget: \`${JSON.stringify(r.computeBudget)}\`` : ''}`,
  )
  if (r.requiredSigners.length) lines.push(`Other required signers: ${r.requiredSigners.map((s) => `\`${s}\``).join(', ')}`)
  lines.push('', '**Instructions:**', ...r.instructions.map((ix) => ixLine(ix)))
  if (r.innerInstructions?.length) {
    lines.push('', '**Inner instructions (CPI):**', ...r.innerInstructions.slice(0, 40).map((ix) => ixLine(ix, '  '.repeat(Math.max(0, (ix.stackHeight ?? 2) - 2)))))
    if (r.innerInstructions.length > 40) lines.push(`  … ${r.innerInstructions.length - 40} more`)
  } else if (r.cpiPrograms?.length) {
    lines.push('', '**CPI programs (from logs):**', ...r.cpiPrograms.map((c) => `- #${c.instructionIndex} → \`${c.programId}\` (depth ${c.depth})`))
  }

  lines.push('', '**Simulation:**')
  if (r.simulation.ran) {
    lines.push(`${r.simulation.success ? '✅ success' : '❌ failure'}${r.simulation.unitsConsumed != null ? ` · ${r.simulation.unitsConsumed} CU` : ''}`)
    if (!r.simulation.success) {
      if (r.decodedError) {
        const ctx = r.decodedErrorContext
        lines.push(`Error: \`${r.decodedError.name}\` (code ${r.decodedError.code}) — ${r.decodedError.msg}${ctx?.programId ? ` · program \`${ctx.programId}\`${ctx.viaCpi ? ' (CPI)' : ''}` : ''}`)
      } else {
        lines.push(`Error: \`${JSON.stringify(r.simulation.err)}\``)
      }
    }
  } else {
    lines.push(`not run (${r.simulation.unavailableReason ?? 'unknown'})`)
  }

  lines.push(...renderBalanceChangesMarkdown(r.balanceChanges, r.balanceChangesUnavailableReason))

  if (r.risk.signals.length) {
    lines.push('', '**Risk signals:**', ...r.risk.signals.map((s) => `- [${s.severity}] ${s.message}`))
  }
  const otherWarnings = r.warnings.filter((w) => w.code !== 'high_value_outflow')
  if (otherWarnings.length) lines.push('', '**Notes:**', ...otherWarnings.map((w) => `- ${w.message}`))

  lines.push('', '**Programs:**')
  for (const p of r.programs) {
    const src = p.source === 'builtin' ? 'built-in' : p.source === 'idl' ? `IDL (${p.idlSource ?? 'unknown source'}${p.nameTrust === 'unverified' ? ', unverified' : ''})` : 'no IDL'
    const vet = p.vetting ? ` · explorer: ${p.vetting.status}${p.vetting.summary ? ` ${JSON.stringify(p.vetting.summary)}` : ''}` : ''
    lines.push(`- \`${p.programId}\`${p.programName ? ` ${p.programName}` : ''} — ${src}${vet}`)
  }
  lines.push('', `Thresholds for high-value warnings: ${HIGH_VALUE_THRESHOLDS.SOL} SOL, ${HIGH_VALUE_THRESHOLDS.USDC} USDC.`)
  return lines.join('\n')
}
