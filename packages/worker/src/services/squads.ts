/**
 * Squads v4 multisig — turn ordinary instructions into a Squads *proposal*.
 *
 * A Squads vault (a PDA) cannot sign a normal transaction. To make it act, a
 * multisig member submits the instructions to the Squads program, which stores
 * them on-chain as a "vault transaction"; a "proposal" is opened on it; members
 * vote; once the threshold is reached anyone with Execute permission runs it and
 * the program signs for the vault via CPI.
 *
 * This service builds the member-side half of that: given the inner instructions
 * (built with the VAULT PDA as their signer/authority), it returns the Squads
 * instructions a member signs to put them up for a vote:
 *
 *   1. vault_transaction_create  — stores the inner message under the next index
 *   2. proposal_create           — opens voting on that index
 *   3. proposal_approve          — optional: the creator's own approval vote
 *
 * Nothing here signs anything. The member's wallet signs the composed transaction,
 * and the vault can only move once the multisig's own threshold approves.
 *
 * Wire formats are taken from the Squads v4 program (SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf,
 * Anchor 0.29, IDL 2.1.0) and its TypeScript SDK (@sqds/multisig `transactionMessageBeet`):
 * the inner message is NOT Borsh — it uses Squads' compact "small vec" encoding
 * (u8 length prefixes, u16 for instruction data). Hand-rolled here to keep
 * @sqds/multisig (web3.js v1 + beet) out of the Worker bundle.
 */

import { PublicKey, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount } from '@solana/web3.js'
import bs58 from 'bs58'
import type { FlowInstruction } from '../flow-engine/types'
import { fetchAccountInfo, rpcFetch, RPC_TIMEOUTS } from '../utils/solana-rpc'
import { createRpcConnection } from '../utils/rpc-connection'
import { LEGACY_MAX_TX_BYTES, MAX_COMPUTE_UNIT_LIMIT, MAX_LOADED_ACCOUNTS_DATA_SIZE, V1_MAX_TX_BYTES, buildUnsignedV1Transaction } from './tx-v1'

export const SQUADS_V4_PROGRAM_ID = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf'
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111'
const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111'

// Anchor discriminators: sha256("global:<ix>")[0..8] / sha256("account:Multisig")[0..8].
const DISC_VAULT_TRANSACTION_CREATE = [48, 250, 78, 168, 208, 226, 218, 211]
const DISC_PROPOSAL_CREATE = [220, 60, 73, 224, 30, 108, 79, 159]
const DISC_PROPOSAL_APPROVE = [144, 37, 164, 136, 188, 216, 42, 248]
const DISC_MULTISIG_ACCOUNT = [224, 116, 121, 186, 68, 161, 79, 236]
const DISC_TRANSACTION_BUFFER_CREATE = [245, 201, 113, 108, 37, 63, 29, 89]
const DISC_TRANSACTION_BUFFER_EXTEND = [230, 157, 67, 56, 5, 238, 245, 146]
const DISC_VAULT_TRANSACTION_CREATE_FROM_BUFFER = [222, 54, 149, 68, 87, 246, 48, 231]

/** Squads v4 `MAX_BUFFER_SIZE`: the largest inner message a transaction buffer can hold. */
const SQUADS_MAX_BUFFER_BYTES = 10128
/**
 * Heap for the Squads instruction that materializes a large inner message (it clones and
 * deserializes the whole message): the 32 KiB default runs out around ~8 KB
 * (ProgramFailedToComplete). Requested whenever the message is over SQUADS_HEAP_THRESHOLD.
 */
const SQUADS_HEAP_BYTES = 256 * 1024
const SQUADS_HEAP_THRESHOLD = 2048
/** Buffer slots probed per creator when picking a free buffer index. */
const BUFFER_INDEX_PROBE = 16

/** Squads member permission bits (Permissions.mask). */
const SQUADS_PERMISSION = { initiate: 1, vote: 2, execute: 4 } as const

const enc = new TextEncoder()
const SEED_PREFIX = enc.encode('multisig')
const SEED_VAULT = enc.encode('vault')
const SEED_TRANSACTION = enc.encode('transaction')
const SEED_PROPOSAL = enc.encode('proposal')
const SEED_EPHEMERAL_SIGNER = enc.encode('ephemeral_signer')
const SEED_TRANSACTION_BUFFER = enc.encode('transaction_buffer')

/** How many ephemeral signer slots auto-detection probes. Squads stores the count as a u8. */
const MAX_AUTO_EPHEMERAL_SIGNERS = 16
/** How many vault indexes vault auto-detection probes. */
const MAX_AUTO_VAULTS = 16

class SquadsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SquadsError'
  }
}

// ─── PDAs ─────────────────────────────────────────────────────────────────────

function u64Le(value: bigint): Uint8Array {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, value, true)
  return out
}

function programKey(programId?: string): PublicKey {
  return new PublicKey(programId ?? SQUADS_V4_PROGRAM_ID)
}

export function getSquadsVaultPda(multisig: string, vaultIndex = 0, programId?: string): string {
  if (!Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255) {
    throw new SquadsError(`vaultIndex must be an integer 0-255, got ${vaultIndex}`)
  }
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, new PublicKey(multisig).toBytes(), SEED_VAULT, Uint8Array.of(vaultIndex)],
    programKey(programId),
  )[0].toBase58()
}

export function getSquadsTransactionPda(multisig: string, transactionIndex: bigint, programId?: string): string {
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, new PublicKey(multisig).toBytes(), SEED_TRANSACTION, u64Le(transactionIndex)],
    programKey(programId),
  )[0].toBase58()
}

export function getSquadsProposalPda(multisig: string, transactionIndex: bigint, programId?: string): string {
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, new PublicKey(multisig).toBytes(), SEED_TRANSACTION, u64Le(transactionIndex), SEED_PROPOSAL],
    programKey(programId),
  )[0].toBase58()
}

/**
 * Ephemeral signer PDA `index` of a vault transaction. The Squads program signs for
 * these at execution, so inner instructions can use them where a fresh keypair would
 * normally sign (e.g. the new account in SystemProgram.createAccount).
 */
export function getSquadsEphemeralSignerPda(transactionPda: string, index: number, programId?: string): string {
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, new PublicKey(transactionPda).toBytes(), SEED_EPHEMERAL_SIGNER, Uint8Array.of(index)],
    programKey(programId),
  )[0].toBase58()
}

/** Ephemeral signer addresses for the multisig's NEXT vault transaction (read the index first). */
export function getNextEphemeralSigners(multisig: string, lastTransactionIndex: bigint, count: number, programId?: string): string[] {
  const transactionPda = getSquadsTransactionPda(multisig, lastTransactionIndex + 1n, programId)
  return Array.from({ length: count }, (_, i) => getSquadsEphemeralSignerPda(transactionPda, i, programId))
}

/** Transaction buffer PDA: `["multisig", multisig, "transaction_buffer", creator, u8 index]`. */
function getSquadsTransactionBufferPda(multisig: string, creator: string, bufferIndex: number, programId?: string): string {
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, new PublicKey(multisig).toBytes(), SEED_TRANSACTION_BUFFER, new PublicKey(creator).toBytes(), Uint8Array.of(bufferIndex)],
    programKey(programId),
  )[0].toBase58()
}

// ─── Multisig account ────────────────────────────────────────────────────────

export interface SquadsMember {
  key: string
  mask: number
  permissions: { initiate: boolean; vote: boolean; execute: boolean }
}

export interface SquadsMultisig {
  address: string
  createKey: string
  configAuthority: string
  threshold: number
  timeLock: number
  /** Last used transaction index (0 = none yet). The next proposal uses transactionIndex + 1. */
  transactionIndex: bigint
  staleTransactionIndex: bigint
  rentCollector: string | null
  members: SquadsMember[]
}

function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

/** Decode a Squads v4 `Multisig` account (Anchor layout, IDL 2.1.0). */
export function decodeSquadsMultisig(address: string, data: Uint8Array): SquadsMultisig {
  if (data.length < 8 || DISC_MULTISIG_ACCOUNT.some((b, i) => data[i] !== b)) {
    throw new SquadsError(`${address} is not a Squads v4 multisig account (discriminator mismatch)`)
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let o = 8
  const key = () => {
    const k = new PublicKey(data.subarray(o, o + 32)).toBase58()
    o += 32
    return k
  }
  const createKey = key()
  const configAuthority = key()
  const threshold = view.getUint16(o, true); o += 2
  const timeLock = view.getUint32(o, true); o += 4
  const transactionIndex = view.getBigUint64(o, true); o += 8
  const staleTransactionIndex = view.getBigUint64(o, true); o += 8
  const hasRentCollector = data[o]; o += 1
  const rentCollector = hasRentCollector ? key() : null
  o += 1 // bump
  const memberCount = view.getUint32(o, true); o += 4
  const members: SquadsMember[] = []
  for (let i = 0; i < memberCount; i++) {
    const k = key()
    const mask = data[o]; o += 1
    members.push({
      key: k,
      mask,
      permissions: {
        initiate: (mask & SQUADS_PERMISSION.initiate) !== 0,
        vote: (mask & SQUADS_PERMISSION.vote) !== 0,
        execute: (mask & SQUADS_PERMISSION.execute) !== 0,
      },
    })
  }
  return { address, createKey, configAuthority, threshold, timeLock, transactionIndex, staleTransactionIndex, rentCollector, members }
}

export async function fetchSquadsMultisig(multisig: string, rpcUrl: string, programId?: string): Promise<SquadsMultisig> {
  try {
    new PublicKey(multisig)
  } catch {
    throw new SquadsError(`multisig is not a valid public key: ${multisig}`)
  }
  const info = await fetchAccountInfo(multisig, rpcUrl)
  if (!info) throw new SquadsError(`Squads multisig account ${multisig} not found on this cluster`)
  const owner = programKey(programId).toBase58()
  if (info.owner !== owner) {
    throw new SquadsError(`${multisig} is owned by ${info.owner}, not the Squads v4 program ${owner}. Pass the multisig address (not the vault address).`)
  }
  return decodeSquadsMultisig(multisig, base64ToBytes(info.data))
}

// ─── Inner message (Squads compact encoding) ─────────────────────────────────

function toWeb3Instructions(instructions: FlowInstruction[]) {
  return instructions.map((ix) => ({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(base64ToBytes(ix.data)),
  }))
}

class ByteWriter {
  private parts: number[] = []
  u8(v: number) { this.parts.push(v & 0xff) }
  u16(v: number) { this.parts.push(v & 0xff, (v >> 8) & 0xff) }
  u32(v: number) { this.parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff) }
  u64(v: bigint) { for (let i = 0n; i < 8n; i++) this.parts.push(Number((v >> (8n * i)) & 0xffn)) }
  bytes(b: ArrayLike<number>) { for (let i = 0; i < b.length; i++) this.parts.push(b[i]) }
  bool(v: boolean) { this.u8(v ? 1 : 0) }
  optionString(s: string | undefined) {
    if (s === undefined || s === '') return this.u8(0)
    const b = enc.encode(s)
    this.u8(1); this.u32(b.length); this.bytes(b)
  }
  done(): Uint8Array { return Uint8Array.from(this.parts) }
}

/**
 * Compile the inner instructions (vault = payer + signer) and serialize them in
 * Squads' `TransactionMessage` format — what `vault_transaction_create` expects in
 * its `transaction_message` bytes. Mirrors @sqds/multisig
 * `transactionMessageToMultisigTransactionMessageBytes`. With lookup tables, accounts
 * found in a table are loaded from it (smaller message, and a smaller execute
 * transaction later); program ids always stay static, which Squads accepts.
 */
export function encodeSquadsTransactionMessage(
  vaultPda: string,
  instructions: FlowInstruction[],
  lookupTables: AddressLookupTableAccount[] = [],
): Uint8Array {
  const compiled = new TransactionMessage({
    payerKey: new PublicKey(vaultPda),
    // The blockhash is not part of Squads' encoding; any valid value compiles.
    recentBlockhash: SYSTEM_PROGRAM_ID,
    instructions: toWeb3Instructions(instructions),
  }).compileToV0Message(lookupTables)

  const { header, staticAccountKeys, compiledInstructions, addressTableLookups } = compiled
  if (staticAccountKeys.length > 255) throw new SquadsError('Too many accounts for a Squads vault transaction (max 255)')

  const w = new ByteWriter()
  w.u8(header.numRequiredSignatures)
  w.u8(header.numRequiredSignatures - header.numReadonlySignedAccounts)
  w.u8(staticAccountKeys.length - header.numRequiredSignatures - header.numReadonlyUnsignedAccounts)
  w.u8(staticAccountKeys.length)
  for (const k of staticAccountKeys) w.bytes(k.toBytes())
  w.u8(compiledInstructions.length)
  for (const ix of compiledInstructions) {
    if (ix.accountKeyIndexes.length > 255) throw new SquadsError('An inner instruction has more than 255 accounts')
    if (ix.data.length > 0xffff) throw new SquadsError('An inner instruction has more than 65535 bytes of data')
    w.u8(ix.programIdIndex)
    w.u8(ix.accountKeyIndexes.length)
    w.bytes(ix.accountKeyIndexes)
    w.u16(ix.data.length)
    w.bytes(ix.data)
  }
  if (addressTableLookups.length > 255) throw new SquadsError('Too many address lookup tables (max 255)')
  w.u8(addressTableLookups.length)
  for (const lookup of addressTableLookups) {
    w.bytes(lookup.accountKey.toBytes())
    w.u8(lookup.writableIndexes.length)
    w.bytes(lookup.writableIndexes)
    w.u8(lookup.readonlyIndexes.length)
    w.bytes(lookup.readonlyIndexes)
  }
  return w.done()
}

/** Fetch address lookup tables. Unlike compose_transaction, a missing table is an error: the proposal could never execute. */
async function fetchLookupTableAccounts(addresses: string[], rpcUrl: string): Promise<AddressLookupTableAccount[]> {
  if (addresses.length === 0) return []
  const connection = createRpcConnection(rpcUrl)
  return Promise.all(
    addresses.map(async (address) => {
      let key: PublicKey
      try {
        key = new PublicKey(address)
      } catch {
        throw new SquadsError(`lookup table address is not a valid public key: ${address}`)
      }
      const { value } = await connection.getAddressLookupTable(key)
      if (!value) throw new SquadsError(`${address} is not an address lookup table on this cluster`)
      return value
    }),
  )
}

// ─── Squads instructions ─────────────────────────────────────────────────────

function ixOut(programId: string, keys: [string, boolean, boolean][], data: Uint8Array): FlowInstruction {
  return {
    programId,
    keys: keys.map(([pubkey, isSigner, isWritable]) => ({ pubkey, isSigner, isWritable })),
    data: Buffer.from(data).toString('base64'),
  }
}

export function buildVaultTransactionCreateIx(p: {
  multisig: string; transactionPda: string; creator: string; rentPayer: string
  vaultIndex: number; ephemeralSigners?: number; message: Uint8Array; memo?: string; programId?: string
}): FlowInstruction {
  const w = new ByteWriter()
  w.bytes(DISC_VAULT_TRANSACTION_CREATE)
  w.u8(p.vaultIndex)
  w.u8(p.ephemeralSigners ?? 0)
  w.u32(p.message.length)
  w.bytes(p.message)
  w.optionString(p.memo)
  return ixOut(programKey(p.programId).toBase58(), [
    [p.multisig, false, true],
    [p.transactionPda, false, true],
    [p.creator, true, false],
    [p.rentPayer, true, true],
    [SYSTEM_PROGRAM_ID, false, false],
  ], w.done())
}

export function buildProposalCreateIx(p: {
  multisig: string; proposalPda: string; creator: string; rentPayer: string
  transactionIndex: bigint; draft?: boolean; programId?: string
}): FlowInstruction {
  const w = new ByteWriter()
  w.bytes(DISC_PROPOSAL_CREATE)
  w.u64(p.transactionIndex)
  w.bool(p.draft ?? false)
  return ixOut(programKey(p.programId).toBase58(), [
    [p.multisig, false, false],
    [p.proposalPda, false, true],
    [p.creator, true, false],
    [p.rentPayer, true, true],
    [SYSTEM_PROGRAM_ID, false, false],
  ], w.done())
}

export function buildProposalApproveIx(p: {
  multisig: string; proposalPda: string; member: string; memo?: string; programId?: string
}): FlowInstruction {
  const w = new ByteWriter()
  w.bytes(DISC_PROPOSAL_APPROVE)
  w.optionString(p.memo)
  return ixOut(programKey(p.programId).toBase58(), [
    [p.multisig, false, false],
    [p.member, true, true],
    [p.proposalPda, false, true],
  ], w.done())
}

// ─── Transaction buffer (large proposals over several transactions) ─────────

function buildTransactionBufferCreateIx(p: {
  multisig: string; bufferPda: string; creator: string; rentPayer: string
  bufferIndex: number; vaultIndex: number; finalBufferHash: Uint8Array; finalBufferSize: number; chunk: Uint8Array; programId?: string
}): FlowInstruction {
  const w = new ByteWriter()
  w.bytes(DISC_TRANSACTION_BUFFER_CREATE)
  w.u8(p.bufferIndex)
  w.u8(p.vaultIndex)
  w.bytes(p.finalBufferHash)
  w.u16(p.finalBufferSize)
  w.u32(p.chunk.length)
  w.bytes(p.chunk)
  return ixOut(programKey(p.programId).toBase58(), [
    [p.multisig, false, false],
    [p.bufferPda, false, true],
    [p.creator, true, false],
    [p.rentPayer, true, true],
    [SYSTEM_PROGRAM_ID, false, false],
  ], w.done())
}

function buildTransactionBufferExtendIx(p: {
  multisig: string; bufferPda: string; creator: string; chunk: Uint8Array; programId?: string
}): FlowInstruction {
  const w = new ByteWriter()
  w.bytes(DISC_TRANSACTION_BUFFER_EXTEND)
  w.u32(p.chunk.length)
  w.bytes(p.chunk)
  return ixOut(programKey(p.programId).toBase58(), [
    [p.multisig, false, false],
    [p.bufferPda, false, true],
    [p.creator, true, false],
  ], w.done())
}

/**
 * vault_transaction_create_from_buffer: the program requires the inline message to be the
 * 6-byte empty TransactionMessage and takes the real one from the (hash-checked) buffer,
 * then closes the buffer back to the creator.
 */
function buildVaultTransactionCreateFromBufferIx(p: {
  multisig: string; transactionPda: string; bufferPda: string; creator: string; rentPayer: string
  vaultIndex: number; ephemeralSigners?: number; memo?: string; programId?: string
}): FlowInstruction {
  const w = new ByteWriter()
  w.bytes(DISC_VAULT_TRANSACTION_CREATE_FROM_BUFFER)
  w.u8(p.vaultIndex)
  w.u8(p.ephemeralSigners ?? 0)
  w.u32(6)
  w.bytes([0, 0, 0, 0, 0, 0])
  w.optionString(p.memo)
  return ixOut(programKey(p.programId).toBase58(), [
    [p.multisig, false, true],
    [p.transactionPda, false, true],
    [p.creator, true, false],
    [p.rentPayer, true, true],
    [SYSTEM_PROGRAM_ID, false, false],
    [p.bufferPda, false, true],
    [p.creator, true, true],
  ], w.done())
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes)))
}

/** First buffer index (0..15) with no existing buffer account for this creator. */
async function findFreeBufferIndex(multisig: string, creator: string, rpcUrl: string, programId?: string): Promise<number> {
  const pdas = Array.from({ length: BUFFER_INDEX_PROBE }, (_, i) => new PublicKey(getSquadsTransactionBufferPda(multisig, creator, i, programId)))
  const infos = await createRpcConnection(rpcUrl).getMultipleAccountsInfo(pdas)
  const free = infos.findIndex((info) => info === null)
  if (free === -1) {
    throw new SquadsError(`All ${BUFFER_INDEX_PROBE} transaction buffer slots of ${creator} are in use — close old buffers in Squads first`)
  }
  return free
}

/** ComputeBudget RequestHeapFrame. Compute-budget instructions apply to the whole transaction wherever they sit. */
function requestHeapFrameIx(bytes: number): FlowInstruction {
  const data = new Uint8Array(5)
  data[0] = 1
  new DataView(data.buffer).setUint32(1, bytes, true)
  return { programId: COMPUTE_BUDGET_PROGRAM_ID, keys: [], data: Buffer.from(data).toString('base64') }
}

/**
 * Which vault the instructions were built for: the vault index whose PDA signs them
 * (or, failing that, pays for the source transaction). Probes indexes 0-15; 0 when
 * nothing points at a vault.
 */
function detectVaultIndex(multisig: string, instructions: FlowInstruction[], feePayer: string | undefined, programId?: string): number {
  const vaults = new Map<string, number>()
  for (let i = 0; i < MAX_AUTO_VAULTS; i++) vaults.set(getSquadsVaultPda(multisig, i, programId), i)
  const signing = new Set<number>()
  for (const ix of instructions) {
    for (const k of ix.keys) {
      const i = k.isSigner ? vaults.get(k.pubkey) : undefined
      if (i !== undefined) signing.add(i)
    }
  }
  if (signing.size > 1) {
    throw new SquadsError(`The instructions are signed by several vaults of this multisig (indexes ${[...signing].join(', ')}); a proposal runs as one vault — split them.`)
  }
  if (signing.size === 1) return [...signing][0]
  const payer = feePayer ? vaults.get(feePayer) : undefined
  return payer ?? 0
}

// ─── Inner simulation ────────────────────────────────────────────────────────

export interface InnerSimulation {
  success: boolean
  err: unknown | null
  logs: string[]
  computeUnits: number | null
}

/**
 * Preflight the inner instructions as if the vault had already executed them:
 * vault as fee payer, signature verification off. A pass means "would execute
 * against current state"; it says nothing about future state at execution time.
 */
async function simulateVaultInstructions(
  vaultPda: string,
  instructions: FlowInstruction[],
  rpcUrl: string,
  lookupTables: AddressLookupTableAccount[] = [],
): Promise<InnerSimulation> {
  const message = new TransactionMessage({
    payerKey: new PublicKey(vaultPda),
    recentBlockhash: SYSTEM_PROGRAM_ID, // replaced by the RPC (replaceRecentBlockhash)
    instructions: toWeb3Instructions(instructions),
  }).compileToV0Message(lookupTables)
  let wire: string
  try {
    wire = Buffer.from(new VersionedTransaction(message).serialize()).toString('base64')
  } catch {
    // Over 1232 bytes as v0: preflight as Transaction v1 (4096 bytes, accounts inline) with
    // explicit maximum limits — v1 limits left unset are zero on-chain and would fail every run.
    const v1 = await buildUnsignedV1Transaction({
      feePayer: vaultPda,
      blockhash: SYSTEM_PROGRAM_ID,
      config: { computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT, loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA_SIZE },
      instructions: instructions.map((ix) => ({ programId: ix.programId, keys: ix.keys, data: base64ToBytes(ix.data) })),
    })
    wire = v1.base64
  }
  const response = await rpcFetch(
    rpcUrl,
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateTransaction',
      params: [wire, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed' }],
    }),
    RPC_TIMEOUTS.simulate,
  )
  const json = (await response.json()) as {
    result?: { value?: { err: unknown; logs?: string[]; unitsConsumed?: number } }
    error?: { message?: string }
  }
  if (json.error) return { success: false, err: json.error.message ?? json.error, logs: [], computeUnits: null }
  const v = json.result?.value
  return {
    success: (v?.err ?? null) === null,
    err: v?.err ?? null,
    logs: v?.logs ?? [],
    computeUnits: v?.unitsConsumed ?? null,
  }
}

// ─── Unsigned tx → instructions ─────────────────────────────────────────────

function decodeBase58(s: string): Uint8Array {
  try {
    return bs58.decode(s)
  } catch {
    throw new SquadsError('transaction is not valid base58')
  }
}

export interface DecodedUnsignedTransaction {
  instructions: FlowInstruction[]
  /** Lookup tables the transaction loaded accounts from — reuse them for the proposal. */
  lookupTableAddresses: string[]
  version: 'legacy' | 'v0' | 'v1'
  /** The source transaction's fee payer — normally the vault it was built for. */
  feePayer: string
  encoding: 'base58' | 'base64'
}

/**
 * Decompile an unsigned transaction — legacy, v0 (lookup tables are fetched and
 * resolved) or v1 (SIMD-0385); base64 or base58 wire bytes — back into instructions.
 * Lets callers build with any Orquestra tool (authority = vault) and hand the result to
 * proposeToSquads(). ComputeBudget instructions (and v1's config section) are dropped:
 * fees and limits belong to the member's outer transaction, not the vault's.
 */
export async function decodeUnsignedTransaction(
  serialized: string,
  encoding: 'base64' | 'base58' | 'auto',
  rpcUrl: string,
): Promise<DecodedUnsignedTransaction> {
  const text = serialized.trim()
  if (encoding === 'auto') {
    // A character outside the base58 alphabet (+ / = 0 O I l) can only be base64. Otherwise try
    // base58 first and fall back to base64: a valid transaction rarely parses both ways.
    if (/[^1-9A-HJ-NP-Za-km-z]/.test(text)) return decodeUnsignedTransaction(text, 'base64', rpcUrl)
    try {
      return await decodeUnsignedTransaction(text, 'base58', rpcUrl)
    } catch (e58) {
      try {
        return await decodeUnsignedTransaction(text, 'base64', rpcUrl)
      } catch {
        throw e58
      }
    }
  }
  let bytes: Uint8Array
  try {
    bytes = encoding === 'base64' ? base64ToBytes(text) : decodeBase58(text)
  } catch (e) {
    throw new SquadsError(`Could not parse the transaction (${encoding}): ${e instanceof Error ? e.message : String(e)}`)
  }
  const kit = await import('@solana/kit')
  let compiled: {
    version: 'legacy' | number
    header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number }
    staticAccounts: string[]
    // legacy / v0
    instructions?: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[]
    // v1 (SIMD-0385): headers and payloads are split
    instructionHeaders?: { programAccountIndex: number }[]
    instructionPayloads?: { instructionAccountIndices?: number[]; instructionData?: Uint8Array }[]
    addressTableLookups?: { lookupTableAddress: string; writableIndexes?: number[]; readonlyIndexes?: number[]; writableIndices?: number[]; readonlyIndices?: number[] }[]
  }
  try {
    const tx = kit.getTransactionDecoder().decode(bytes)
    compiled = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as typeof compiled
  } catch (e) {
    throw new SquadsError(`Could not parse the transaction (${encoding}): ${e instanceof Error ? e.message : String(e)}`)
  }

  const { header, staticAccounts } = compiled
  const keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[] = staticAccounts.map((pubkey, i) => {
    const isSigner = i < header.numSignerAccounts
    const isWritable = isSigner
      ? i < header.numSignerAccounts - header.numReadonlySignerAccounts
      : i < staticAccounts.length - header.numReadonlyNonSignerAccounts
    return { pubkey: String(pubkey), isSigner, isWritable }
  })

  // Lookup-table accounts follow the static ones: every table's writable entries, then every table's readonly entries.
  const lookups = compiled.addressTableLookups ?? []
  const lookupTableAddresses = lookups.map((l) => String(l.lookupTableAddress))
  if (lookups.length > 0) {
    const tables = await fetchLookupTableAccounts(lookupTableAddresses, rpcUrl)
    const pick = (field: 'writable' | 'readonly') =>
      lookups.flatMap((l, t) => {
        const idx = (field === 'writable' ? (l.writableIndexes ?? l.writableIndices) : (l.readonlyIndexes ?? l.readonlyIndices)) ?? []
        return idx.map((i) => {
          const address = tables[t].state.addresses[i]
          if (!address) throw new SquadsError(`Lookup table ${lookupTableAddresses[t]} has no entry ${i}`)
          return { pubkey: address.toBase58(), isSigner: false, isWritable: field === 'writable' }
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
  const instructions = raw
    .map((ix) => ({
      programId: keys[ix.programIndex].pubkey,
      keys: ix.accountIndices.map((i) => ({ ...keys[i] })),
      data: Buffer.from(ix.data).toString('base64'),
    }))
    .filter((ix) => ix.programId !== COMPUTE_BUDGET_PROGRAM_ID)

  const version = compiled.version === 'legacy' ? 'legacy' : compiled.version === 0 ? 'v0' : 'v1'
  return { instructions, lookupTableAddresses, version, feePayer: String(staticAccounts[0]), encoding }
}

const KNOWN_PROGRAMS: Record<string, string> = {
  [SYSTEM_PROGRAM_ID]: 'System',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'Token',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'Token-2022',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token',
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'Memo',
  BPFLoaderUpgradeab1e11111111111111111111111: 'BPF Loader',
  Stake11111111111111111111111111111111111111: 'Stake',
  [SQUADS_V4_PROGRAM_ID]: 'Squads',
}

/**
 * A short default memo for a proposal: what it runs, by program, in order —
 * e.g. "Orquestra: System, Token (3 ix)". Unknown programs show as abbreviated addresses.
 */
export function describeProposal(instructions: FlowInstruction[]): string {
  const names: string[] = []
  for (const ix of instructions) {
    const name = KNOWN_PROGRAMS[ix.programId] ?? `${ix.programId.slice(0, 4)}…${ix.programId.slice(-4)}`
    if (!names.includes(name)) names.push(name)
  }
  const list = names.length > 4 ? `${names.slice(0, 4).join(', ')} +${names.length - 4}` : names.join(', ')
  return `Orquestra: ${list} (${instructions.length} ix)`
}

/**
 * Size of the member's outer transaction compiled as v0 (one signature + message).
 * Squads instructions reference only ~6 accounts; nearly all bytes are the inner
 * message, carried as instruction data — exactly what a bigger packet helps with.
 */
function estimateMemberTransactionBytes(feePayer: string, instructions: FlowInstruction[]): number {
  // Counted by hand: web3.js serialize() uses a fixed 1232-byte buffer and throws past it.
  const m = new TransactionMessage({
    payerKey: new PublicKey(feePayer),
    recentBlockhash: SYSTEM_PROGRAM_ID,
    instructions: toWeb3Instructions(instructions),
  }).compileToV0Message()
  const compactLen = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3)
  let bytes = compactLen(m.header.numRequiredSignatures) + 64 * m.header.numRequiredSignatures
  bytes += 1 /* version */ + 3 /* header */ + compactLen(m.staticAccountKeys.length) + 32 * m.staticAccountKeys.length + 32 /* blockhash */
  bytes += compactLen(m.compiledInstructions.length)
  for (const ix of m.compiledInstructions) {
    bytes += 1 + compactLen(ix.accountKeyIndexes.length) + ix.accountKeyIndexes.length + compactLen(ix.data.length) + ix.data.length
  }
  return bytes + compactLen(0) /* no lookups */
}

// ─── High-level: propose ─────────────────────────────────────────────────────

export interface ProposeToSquadsInput {
  multisig: string
  /** Member wallet that creates (and pays rent for) the proposal. Signs the resulting transaction. */
  creator: string
  /** Inner instructions the vault will execute once approved. Signers must be the vault or this transaction's ephemeral signers. */
  instructions: FlowInstruction[]
  /** Default: detected from the inner signers / `vaultHint` (vault indexes 0-15), else 0. */
  vaultIndex?: number
  /** The source transaction's fee payer, used to detect the vault when no inner instruction is signed by one. */
  vaultHint?: string
  memo?: string
  /** Add the creator's own approval vote in the same transaction (requires Vote permission). */
  autoApprove?: boolean
  /** Create the proposal as Draft (members cannot vote until it is activated). */
  draft?: boolean
  /** Preflight the inner instructions as the vault. Default true. */
  simulateInner?: boolean
  /**
   * Existing address lookup tables to compress the inner message with. Accounts found
   * in them are stored as table indexes: a smaller proposal, and a smaller execute
   * transaction for whoever runs it later.
   */
  lookupTableAddresses?: string[]
  /**
   * Number of Squads ephemeral signers (PDAs the program signs for at execution, used
   * where a fresh keypair would sign — e.g. a new account). Omitted → detected from the
   * inner signers. Their addresses depend on the transaction index: see getNextEphemeralSigners().
   */
  ephemeralSigners?: number
  /** TX_V1_DISABLED kill switch: when set, Transaction v1 is never used. */
  txV1Disabled?: boolean
  /** Largest member transaction format to use. Default 'v1' (4096 bytes) unless v1 is disabled, then 'v0'. */
  maxTxVersion?: 'v0' | 'v1'
  /**
   * 'auto' (default): one member transaction when it fits maxTxVersion, else the
   * transaction-buffer route over several transactions (inner message up to 10,128 bytes).
   * 'single': never split (error when too big). 'buffer': always use the buffer route.
   */
  strategy?: 'auto' | 'single' | 'buffer'
  /** Throw (instead of warning) when the inner instructions fail simulation as the vault. */
  failOnInnerSimulation?: boolean
  rpcUrl: string
  /** Override for forks/self-deployed Squads programs. Default: Squads v4 mainnet/devnet program. */
  programId?: string
}

export interface ProposeToSquadsResult {
  /** Squads instructions, in order — compose them into one transaction with feePayer = creator. */
  instructions: FlowInstruction[]
  multisig: string
  /** Memo stored with the vault transaction (shown in Squads), or null. */
  memo: string | null
  vault: string
  vaultIndex: number
  transactionIndex: string
  transactionPda: string
  proposalPda: string
  /** Ephemeral signer PDAs of this vault transaction (empty when none are used). */
  ephemeralSigners: string[]
  lookupTableAddresses: string[]
  threshold: number
  timeLock: number
  memberCount: number
  creatorPermissions: SquadsMember['permissions']
  innerInstructionCount: number
  innerMessageBytes: number
  /** v0-compiled size of the member transaction (one signature). */
  memberTransactionBytes: number
  /** Wire it into compose_transaction's txVersion: 'v0' when everything fits 1232-byte packets, else 'v1'. */
  recommendedTxVersion: 'v0' | 'v1'
  /** 'single': one member transaction. 'buffer': create buffer → extend… → create from buffer + propose; sign and send IN ORDER. */
  strategy: 'single' | 'buffer'
  /** Expected number of member transactions (compose_transaction packs the instructions into this many). */
  transactionCount: number
  /** Buffer route only. */
  buffer?: { address: string; index: number; chunks: number }
  /**
   * Pass to compose_transaction's txConfig (v1 only; null otherwise): a larger heap for big
   * inner messages. For v0 the equivalent ComputeBudget instruction is already in `instructions`.
   */
  recommendedTxConfig: { heapSize: number } | null
  innerSimulation?: InnerSimulation
  warnings: string[]
}

export async function proposeToSquads(input: ProposeToSquadsInput): Promise<ProposeToSquadsResult> {
  const inner = (input.instructions ?? []).filter(Boolean)
  if (inner.length === 0) throw new SquadsError('instructions is empty — nothing to propose')
  try {
    new PublicKey(input.creator)
  } catch {
    throw new SquadsError(`creator is not a valid public key: ${input.creator}`)
  }
  if (input.ephemeralSigners !== undefined && (!Number.isInteger(input.ephemeralSigners) || input.ephemeralSigners < 0 || input.ephemeralSigners > 255)) {
    throw new SquadsError(`ephemeralSigners must be an integer 0-255, got ${input.ephemeralSigners}`)
  }

  const ms = await fetchSquadsMultisig(input.multisig, input.rpcUrl, input.programId)
  const warnings: string[] = []
  const vaultIndex = input.vaultIndex ?? detectVaultIndex(input.multisig, inner, input.vaultHint, input.programId)
  const vault = getSquadsVaultPda(input.multisig, vaultIndex, input.programId)
  if (input.vaultHint && input.vaultHint !== vault && input.vaultHint !== input.creator) {
    warnings.push(`The source transaction's fee payer ${input.vaultHint} is not vault ${vaultIndex} (${vault}); its fee payer is ignored, the vault pays inside the proposal.`)
  }

  const member = ms.members.find((m) => m.key === input.creator)
  if (!member) {
    throw new SquadsError(`${input.creator} is not a member of multisig ${input.multisig}. Only members can create proposals.`)
  }
  if (!member.permissions.initiate) {
    throw new SquadsError(`Member ${input.creator} lacks the Initiate permission required to create a vault transaction`)
  }
  if (input.autoApprove && !member.permissions.vote) {
    throw new SquadsError(`autoApprove requested but member ${input.creator} lacks the Vote permission`)
  }
  if (input.autoApprove && input.draft) {
    throw new SquadsError('autoApprove cannot be combined with draft (a draft proposal cannot be voted on)')
  }
  if (ms.configAuthority !== SYSTEM_PROGRAM_ID) {
    warnings.push(`Controlled multisig: config authority is ${ms.configAuthority}. Vault transactions still go through normal voting.`)
  }

  const transactionIndex = ms.transactionIndex + 1n
  const transactionPda = getSquadsTransactionPda(input.multisig, transactionIndex, input.programId)
  const proposalPda = getSquadsProposalPda(input.multisig, transactionIndex, input.programId)

  // Every inner signer must be something the Squads program can sign for at execution:
  // the vault, or one of this transaction's ephemeral signer PDAs.
  const probe = input.ephemeralSigners ?? MAX_AUTO_EPHEMERAL_SIGNERS
  const ephemeralByAddress = new Map<string, number>()
  for (let i = 0; i < probe; i++) ephemeralByAddress.set(getSquadsEphemeralSignerPda(transactionPda, i, input.programId), i)
  const foreignSigners = new Set<string>()
  let highestEphemeral = -1
  for (const ix of inner) {
    for (const k of ix.keys) {
      if (!k.isSigner || k.pubkey === vault) continue
      const e = ephemeralByAddress.get(k.pubkey)
      if (e === undefined) foreignSigners.add(k.pubkey)
      else highestEphemeral = Math.max(highestEphemeral, e)
    }
  }
  if (foreignSigners.size > 0) {
    const list = [...foreignSigners].join(', ')
    const hint = foreignSigners.has(input.creator)
      ? ` The creator wallet appears as a signer: rebuild the instructions with the vault ${vault} as authority/payer instead.`
      : ` For a new account that must sign, use an ephemeral signer of transaction #${transactionIndex}: ${getSquadsEphemeralSignerPda(transactionPda, 0, input.programId)} (index 0). If another proposal lands first the index moves — rebuild.`
    throw new SquadsError(`Inner instructions need signers other than the vault ${vault}: ${list}.${hint}`)
  }
  const ephemeralCount = input.ephemeralSigners ?? highestEphemeral + 1
  const ephemeralSigners = [...ephemeralByAddress.entries()].filter(([, i]) => i < ephemeralCount).sort((a, b) => a[1] - b[1]).map(([a]) => a)

  const lookupTableAddresses = [...new Set(input.lookupTableAddresses ?? [])]
  const lookupTables = await fetchLookupTableAccounts(lookupTableAddresses, input.rpcUrl)
  const message = encodeSquadsTransactionMessage(vault, inner, lookupTables)

  const proposalIxs: FlowInstruction[] = [
    buildProposalCreateIx({
      multisig: input.multisig, proposalPda, creator: input.creator, rentPayer: input.creator,
      transactionIndex, draft: input.draft, programId: input.programId,
    }),
  ]
  if (input.autoApprove) {
    proposalIxs.push(buildProposalApproveIx({ multisig: input.multisig, proposalPda, member: input.creator, programId: input.programId }))
  }
  const needsHeap = message.length > SQUADS_HEAP_THRESHOLD
  // v0 gets the heap as a ComputeBudget instruction right after the Squads create instruction
  // (same transaction); v1 gets it through txConfig instead (no ComputeBudget instructions in v1).
  const heapFor = (version: 'v0' | 'v1'): FlowInstruction[] => (needsHeap && version === 'v0' ? [requestHeapFrameIx(SQUADS_HEAP_BYTES)] : [])
  const singleFor = (version: 'v0' | 'v1'): FlowInstruction[] => [
    buildVaultTransactionCreateIx({
      multisig: input.multisig, transactionPda, creator: input.creator, rentPayer: input.creator,
      vaultIndex, ephemeralSigners: ephemeralCount, message, memo: input.memo, programId: input.programId,
    }),
    ...heapFor(version),
    ...proposalIxs,
  ]

  const maxTxVersion: 'v0' | 'v1' = input.txV1Disabled ? 'v0' : (input.maxTxVersion ?? 'v1')
  const strategyIn = input.strategy ?? 'auto'
  // v1's wire format differs from v0 by a few bytes (config section); keep a margin under 4096.
  const V1_MARGIN = 96
  const packetLimit = maxTxVersion === 'v1' ? V1_MAX_TX_BYTES - V1_MARGIN : LEGACY_MAX_TX_BYTES
  const singleV0 = singleFor('v0')
  const singleV0Bytes = estimateMemberTransactionBytes(input.creator, singleV0)
  const singleV1Bytes = estimateMemberTransactionBytes(input.creator, singleFor('v1'))
  const memberTransactionBytes = singleV0Bytes <= LEGACY_MAX_TX_BYTES ? singleV0Bytes : singleV1Bytes

  let instructions: FlowInstruction[] = []
  let strategy: 'single' | 'buffer'
  let recommendedTxVersion: 'v0' | 'v1'
  let transactionCount: number
  let buffer: ProposeToSquadsResult['buffer']

  if (strategyIn !== 'buffer' && memberTransactionBytes <= packetLimit) {
    strategy = 'single'
    recommendedTxVersion = singleV0Bytes <= LEGACY_MAX_TX_BYTES ? 'v0' : 'v1'
    instructions = recommendedTxVersion === 'v0' ? singleV0 : singleFor('v1')
    transactionCount = 1
    if (recommendedTxVersion === 'v1') {
      warnings.push(`The member transaction is ~${memberTransactionBytes} bytes, over the ${LEGACY_MAX_TX_BYTES}-byte v0 limit: it is a Transaction v1 (${V1_MAX_TX_BYTES} bytes). The signing wallet must support v1; send it with base64.`)
    }
  } else if (strategyIn === 'single') {
    throw new SquadsError(`The proposal needs ~${memberTransactionBytes} bytes, over the ${maxTxVersion} limit, and strategy is "single". Use strategy "auto"/"buffer", lookup tables, or split it.`)
  } else {
    if (message.length > SQUADS_MAX_BUFFER_BYTES) {
      throw new SquadsError(`The inner message is ${message.length} bytes, over the Squads transaction-buffer maximum of ${SQUADS_MAX_BUFFER_BYTES}. Use lookup tables or split it into several proposals.`)
    }
    strategy = 'buffer'
    recommendedTxVersion = maxTxVersion
    const bufferIndex = await findFreeBufferIndex(input.multisig, input.creator, input.rpcUrl, input.programId)
    const bufferPda = getSquadsTransactionBufferPda(input.multisig, input.creator, bufferIndex, input.programId)
    const finalBufferHash = await sha256(message)
    const base = { multisig: input.multisig, bufferPda, creator: input.creator, programId: input.programId }
    // Room for data in a transaction = packet limit - (that transaction with an empty chunk) - slack for length prefixes.
    const room = (ix: FlowInstruction) => packetLimit - estimateMemberTransactionBytes(input.creator, [ix]) - 8
    const firstRoom = room(buildTransactionBufferCreateIx({ ...base, rentPayer: input.creator, bufferIndex, vaultIndex, finalBufferHash, finalBufferSize: message.length, chunk: new Uint8Array() }))
    const extendRoom = room(buildTransactionBufferExtendIx({ ...base, chunk: new Uint8Array() }))
    const chunks: Uint8Array[] = [message.subarray(0, firstRoom)]
    // Each extend chunk is one byte shorter than the one before: two extends with identical bytes
    // (repetitive data) would be identical transactions under one blockhash, and the second would
    // be dropped as already processed. Distinct lengths make every extend transaction unique.
    for (let o = firstRoom, room = extendRoom; o < message.length; o += room, room--) chunks.push(message.subarray(o, o + room))
    const head = [
      buildTransactionBufferCreateIx({ ...base, rentPayer: input.creator, bufferIndex, vaultIndex, finalBufferHash, finalBufferSize: message.length, chunk: chunks[0] }),
      ...chunks.slice(1).map((chunk) => buildTransactionBufferExtendIx({ ...base, chunk })),
    ]
    const fromBuffer = buildVaultTransactionCreateFromBufferIx({
      multisig: input.multisig, transactionPda, bufferPda, creator: input.creator, rentPayer: input.creator,
      vaultIndex, ephemeralSigners: ephemeralCount, memo: input.memo, programId: input.programId,
    })
    // Same greedy, order-preserving packing compose_transaction does (v0 sizes are exact).
    const pack = (ixs: FlowInstruction[]): FlowInstruction[][] => {
      const batches: FlowInstruction[][] = [[]]
      for (const ix of ixs) {
        const cur = batches[batches.length - 1]
        if (cur.length > 0 && estimateMemberTransactionBytes(input.creator, [...cur, ix]) > packetLimit) batches.push([ix])
        else cur.push(ix)
      }
      return batches
    }
    let packed: FlowInstruction[][] | undefined
    const heap = heapFor(maxTxVersion)
    if (heap.length === 0) {
      instructions = [...head, fromBuffer, ...proposalIxs]
      packed = pack(instructions)
    } else {
      // The heap request must share a transaction with create-from-buffer and never appear twice in
      // one transaction. Try [heap, fromBuffer] then [heap, fromBuffer, heap] (the second heap catches
      // the case where the first one was packed into the previous transaction).
      const isHeap = (ix: FlowInstruction) => ix.programId === COMPUTE_BUDGET_PROGRAM_ID
      for (const middle of [[heap[0], fromBuffer], [heap[0], fromBuffer, heap[0]]]) {
        const candidate = [...head, ...middle, ...proposalIxs]
        const batches = pack(candidate)
        const ok = batches.every((b) => b.filter(isHeap).length <= 1) && batches.some((b) => b.includes(fromBuffer) && b.some(isHeap))
        if (ok) {
          instructions = candidate
          packed = batches
          break
        }
      }
      if (!packed) throw new SquadsError('Could not place the heap request next to vault_transaction_create_from_buffer — please report this proposal size')
    }
    transactionCount = packed.length
    buffer = { address: bufferPda, index: bufferIndex, chunks: chunks.length }
    warnings.push(
      `Large proposal: ${transactionCount} member transactions via a Squads transaction buffer (${message.length}-byte inner message). ` +
      'Sign and send them IN ORDER, each after the previous one confirms. Simulation of transaction 2+ runs against current state, ' +
      'so it reports the buffer as missing until the earlier ones land — expected. If the run stops halfway, the buffer can be closed in Squads to reclaim its rent.',
    )
  }

  if (ms.threshold <= 1 && input.autoApprove) {
    warnings.push('Threshold is 1 and autoApprove is on: the proposal will be immediately executable by any member with Execute permission.')
  }
  if (ms.timeLock > 0) warnings.push(`Time lock: execution is possible ${ms.timeLock}s after the proposal is approved.`)
  if (ephemeralCount > 0) {
    warnings.push(`Uses ${ephemeralCount} ephemeral signer(s) tied to transaction #${transactionIndex}. If another proposal lands first this one fails — rebuild the inner instructions with the new addresses.`)
  }

  let innerSimulation: InnerSimulation | undefined
  if (input.simulateInner !== false) {
    try {
      innerSimulation = await simulateVaultInstructions(vault, inner, input.rpcUrl, lookupTables)
    } catch (e) {
      warnings.push(`Inner simulation could not run: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (innerSimulation && !innerSimulation.success) {
      if (input.failOnInnerSimulation) {
        const tail = innerSimulation.logs.slice(-6).join(' | ')
        throw new SquadsError(`The vault could not execute these instructions as things stand (inner simulation failed: ${JSON.stringify(innerSimulation.err)}). ${tail}`)
      }
      warnings.push('Inner instructions failed simulation as the vault against current state — the proposal can be created, but execution would fail as things stand. See innerSimulation.')
    }
  }

  return {
    instructions,
    multisig: input.multisig,
    vault,
    vaultIndex,
    transactionIndex: transactionIndex.toString(),
    transactionPda,
    proposalPda,
    ephemeralSigners,
    lookupTableAddresses,
    threshold: ms.threshold,
    timeLock: ms.timeLock,
    memberCount: ms.members.length,
    creatorPermissions: member.permissions,
    innerInstructionCount: inner.length,
    innerMessageBytes: message.length,
    memberTransactionBytes,
    recommendedTxVersion,
    memo: input.memo ?? null,
    recommendedTxConfig: needsHeap && recommendedTxVersion === 'v1' ? { heapSize: SQUADS_HEAP_BYTES } : null,
    strategy,
    transactionCount,
    buffer,
    innerSimulation,
    warnings,
  }
}
