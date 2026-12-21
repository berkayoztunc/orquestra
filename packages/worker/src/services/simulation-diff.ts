/**
 * Simulation balance diffs: what a transaction would change, account by account.
 *
 *   pre-state  — ONE getMultipleAccounts (writable accounts + fee payer, ≤ MAX_DIFF_ACCOUNTS)
 *   post-state — simulateTransaction with `accounts.addresses` (+ innerInstructions), pinned
 *                to the pre-state slot with `minContextSlot`
 *   diff       — SOL (fee separated), SPL Token / Token-2022, created/closed accounts, owner changes
 *
 * Opt-in only. Callers that do not ask for diffs never reach this module, so their RPC calls
 * are unchanged. Everything here fails open: a diff problem returns `balanceChanges: null` with
 * a reason, never a failed simulation. 429s are never retried (they would extend the shared
 * per-isolate cooldown in rpc-guard.ts for every other caller); the only retry is ONE call
 * without `innerInstructions` when the RPC answers -32602 (invalid params).
 */

import bs58 from 'bs58'
import { rpcFetch, RPC_TIMEOUTS, rpcUrlHost } from '../utils/solana-rpc'
import { isRpcRateLimitedError, rpcCooldownRemainingSec } from '../utils/rpc-guard'
import { MemoCache } from '../utils/memo-cache'
import { bytesToBase64, estimateTransactionFee, type DecodedTransaction } from './tx-decode'

export const MAX_DIFF_ACCOUNTS = 64
const MAX_MINT_LOOKUPS = 16

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111'
export const NATIVE_MINT = 'So11111111111111111111111111111111111111112'
export const USDC_MINTS: Record<string, 'mainnet' | 'devnet'> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'mainnet',
  '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU': 'devnet',
}

/** Outflows from the signers' own accounts at or above these amounts produce a warning. */
export const HIGH_VALUE_THRESHOLDS = { SOL: 5, USDC: 100 } as const

const LAMPORTS_PER_SOL = 1_000_000_000n
const TOKEN_ACCOUNT_LEN = 165
const MINT_LEN = 82
const ACCOUNT_TYPE_MINT = 1
const ACCOUNT_TYPE_ACCOUNT = 2
const EXT_CONFIDENTIAL_TRANSFER_ACCOUNT = 5

/** Mint decimals never change: cache them for the life of the isolate (bounded). */
const decimalsMemo = new MemoCache<number>(500, 6 * 60 * 60_000)

// ─── Types ───────────────────────────────────────────────────────────────────

export interface RpcAccount {
  lamports: number
  owner: string
  data: [string, string] | string[]
  executable?: boolean
  space?: number
}

export interface DiffWarning {
  code: string
  severity: 'info' | 'warning' | 'critical'
  message: string
}

export interface SolChange {
  address: string
  preLamports: string
  postLamports: string
  /** post − pre, as the RPC reports it. */
  deltaLamports: string
  /** delta with the transaction fee added back (fee payer only) — what the instructions themselves moved. */
  netDeltaLamports: string
  /** netDeltaLamports in SOL, decimal string. */
  netDeltaSol: string
  isSigner: boolean
  isFeePayer: boolean
}

export interface TokenChange {
  /** Token account address. */
  address: string
  mint: string
  /** Token account owner (wallet / authority). */
  owner: string
  programId: string
  preAmount: string
  postAmount: string
  rawDelta: string
  /** Decimal string; null when decimals are unknown. */
  uiDelta: string | null
  decimals: number | null
  /** Owner of the token account signs this transaction. */
  ownerIsSigner: boolean
  isNative: boolean
  /** Token-2022 confidential transfer extension present: the visible amount may not tell the whole story. */
  confidential: boolean
}

export interface BalanceChanges {
  feeLamports: string
  /** False when the priority fee had to assume the default compute-unit limit. */
  feeExact: boolean
  sol: SolChange[]
  tokens: TokenChange[]
  createdAccounts: Array<{ address: string; owner: string; lamports: string; space: number }>
  closedAccounts: Array<{ address: string; previousOwner: string; lamports: string }>
  ownerChanges: Array<{ address: string; from: string; to: string }>
  /** More than MAX_DIFF_ACCOUNTS writable accounts: only the first ones were diffed. */
  truncated: boolean
  /** The simulation ran at a later slot than the pre-state read: other transactions may be mixed in. */
  approximate: boolean
  slotGap: number | null
  preSlot: number | null
  simulationSlot: number | null
  warnings: DiffWarning[]
}

export type DiffUnavailableReason =
  | 'rpc_cooling_down'
  | 'rpc_rate_limited'
  | 'rpc_budget'
  | 'pre_state_failed'
  | 'simulation_failed'
  | 'simulation_error'
  | 'no_accounts_returned'
  | 'invalid_params'
  | 'diff_rate_limited'
  | 'diff_error'

/**
 * simulateTransaction returns inner instructions jsonParsed (Agave), so one group can mix:
 *  - parsed:            { program, programId, parsed: { type, info } | string, stackHeight }  (System, Token, ATA, …)
 *  - partially decoded: { programId, accounts: string[], data (base58), stackHeight }
 *  - compiled:          { programIdIndex, accounts: number[], data (base58), stackHeight }   (older / other RPCs)
 */
export type RpcInnerInstructionItem = {
  programIdIndex?: number
  programId?: string
  program?: string
  parsed?: { type?: string; info?: Record<string, unknown> } | string
  accounts?: Array<number | string>
  data?: string
  stackHeight?: number | null
}

export interface RpcInnerInstruction {
  index: number
  instructions: RpcInnerInstructionItem[]
}

/** Same shape as tx-builder's simulateTransactionRpc result, plus the extras this module reads. */
export interface DiffSimulation {
  err: unknown | null
  logs: string[]
  unitsConsumed?: number | null
  loadedAccountsDataSize?: number | null
  returnData?: { programId: string; data: string } | null
  innerInstructions?: RpcInnerInstruction[] | null
}

export interface DiffResult {
  /** False when the RPC call itself failed (rate limit, budget, network) — `simulation.err` is then that error. */
  simulated: boolean
  simulation: DiffSimulation
  balanceChanges: BalanceChanges | null
  balanceChangesUnavailableReason?: DiffUnavailableReason
}

/** Counts RPC calls for one request so optional steps stop before they pile up. */
export interface RpcBudget {
  remaining: number
}

/** JSON-RPC error: the node is behind the requested minContextSlot. */
const MIN_CONTEXT_SLOT_NOT_REACHED = -32016

class RpcJsonError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = 'RpcJsonError'
  }
}

// ─── RPC ─────────────────────────────────────────────────────────────────────

function spend(budget: RpcBudget | undefined): boolean {
  if (!budget) return true
  if (budget.remaining <= 0) return false
  budget.remaining--
  return true
}

/** getMultipleAccounts with its context slot. Throws RpcRateLimitedError / RpcJsonError / network errors. */
export async function getMultipleAccountsRpc(
  rpcUrl: string,
  addresses: string[],
  commitment: 'processed' | 'confirmed' = 'processed',
): Promise<{ slot: number | null; accounts: Array<RpcAccount | null> }> {
  const res = await rpcFetch(
    rpcUrl,
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [addresses, { encoding: 'base64', commitment }] }),
    RPC_TIMEOUTS.accountInfo,
  )
  const json = (await res.json()) as {
    result?: { context?: { slot?: number }; value?: Array<RpcAccount | null> }
    error?: { code?: number; message?: string }
  }
  if (json.error || !json.result?.value) {
    throw new RpcJsonError(json.error?.code ?? 0, json.error?.message ?? 'getMultipleAccounts returned no value')
  }
  return { slot: json.result.context?.slot ?? null, accounts: json.result.value }
}

/**
 * simulateTransaction with post-state accounts. A NEW function, separate from tx-builder's
 * simulateTransactionRpc (whose callers must not change): this one does not swallow errors —
 * RpcRateLimitedError and JSON-RPC errors (RpcJsonError, with the code) are thrown.
 */
export async function simulateWithAccountsRpc(
  rpcUrl: string,
  wireBase64: string,
  opts: { addresses: string[]; innerInstructions: boolean; minContextSlot?: number | null; replaceRecentBlockhash?: boolean },
): Promise<DiffSimulation & { accounts: Array<RpcAccount | null> | null; slot: number | null }> {
  const config: Record<string, unknown> = {
    encoding: 'base64',
    sigVerify: false,
    commitment: 'processed',
  }
  if (opts.addresses.length > 0) config.accounts = { encoding: 'base64', addresses: opts.addresses }
  if (opts.innerInstructions) config.innerInstructions = true
  if (opts.minContextSlot != null) config.minContextSlot = opts.minContextSlot
  if (opts.replaceRecentBlockhash) config.replaceRecentBlockhash = true

  const res = await rpcFetch(
    rpcUrl,
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: [wireBase64, config] }),
    RPC_TIMEOUTS.simulate,
  )
  const json = (await res.json()) as {
    result?: {
      context?: { slot?: number }
      value?: {
        err: unknown
        logs?: string[] | null
        unitsConsumed?: number
        loadedAccountsDataSize?: number
        returnData?: { programId?: string; data?: [string, string] } | null
        accounts?: Array<RpcAccount | null> | null
        innerInstructions?: RpcInnerInstruction[] | null
      }
    }
    error?: { code?: number; message?: string }
  }
  const value = json.result?.value
  if (json.error || !value) {
    throw new RpcJsonError(json.error?.code ?? 0, json.error?.message ?? 'simulateTransaction RPC error')
  }
  return {
    err: value.err ?? null,
    logs: value.logs ?? [],
    unitsConsumed: value.unitsConsumed ?? null,
    loadedAccountsDataSize: value.loadedAccountsDataSize ?? null,
    returnData:
      value.returnData?.programId && Array.isArray(value.returnData.data)
        ? { programId: value.returnData.programId, data: value.returnData.data[0] ?? '' }
        : null,
    innerInstructions: value.innerInstructions ?? null,
    accounts: value.accounts ?? null,
    slot: json.result?.context?.slot ?? null,
  }
}

// ─── Account parsing (pure) ──────────────────────────────────────────────────

function accountBytes(acc: RpcAccount): Uint8Array {
  const b64 = Array.isArray(acc.data) ? acc.data[0] ?? '' : String(acc.data ?? '')
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function readU64(b: Uint8Array, off: number): bigint {
  let v = 0n
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[off + i])
  return v
}

function readU32(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16)) + b[off + 3] * 0x1000000
}

function isTokenProgram(owner: string): boolean {
  return owner === TOKEN_PROGRAM_ID || owner === TOKEN_2022_PROGRAM_ID
}

/** 'account' | 'mint' | null — by length, and Token-2022's AccountType byte for extended accounts. */
export function tokenAccountKind(owner: string, data: Uint8Array): 'account' | 'mint' | null {
  if (!isTokenProgram(owner)) return null
  if (data.length === TOKEN_ACCOUNT_LEN) return 'account'
  if (data.length === MINT_LEN) return 'mint'
  if (owner === TOKEN_2022_PROGRAM_ID && data.length > TOKEN_ACCOUNT_LEN) {
    if (data[TOKEN_ACCOUNT_LEN] === ACCOUNT_TYPE_ACCOUNT) return 'account'
    if (data[TOKEN_ACCOUNT_LEN] === ACCOUNT_TYPE_MINT) return 'mint'
  }
  return null
}

export interface ParsedTokenAccount {
  mint: string
  owner: string
  amount: bigint
  isNative: boolean
  confidential: boolean
}

/** Parse an SPL Token / Token-2022 token account. Returns null for mints and anything else. */
export function parseTokenAccount(programOwner: string, data: Uint8Array): ParsedTokenAccount | null {
  if (tokenAccountKind(programOwner, data) !== 'account') return null
  const isNative = readU32(data, 109) === 1
  let confidential = false
  if (data.length > TOKEN_ACCOUNT_LEN + 1) {
    // Token-2022 TLV extensions start after the AccountType byte: u16 type, u16 length, value.
    let off = TOKEN_ACCOUNT_LEN + 1
    while (off + 4 <= data.length) {
      const type = data[off] | (data[off + 1] << 8)
      const len = data[off + 2] | (data[off + 3] << 8)
      if (type === EXT_CONFIDENTIAL_TRANSFER_ACCOUNT) {
        confidential = true
        break
      }
      if (type === 0) break
      off += 4 + len
    }
  }
  return {
    mint: bs58.encode(data.subarray(0, 32)),
    owner: bs58.encode(data.subarray(32, 64)),
    amount: readU64(data, 64),
    isNative,
    confidential,
  }
}

/** Mint decimals (offset 44) — null when the data is not a mint. */
function parseMintDecimals(programOwner: string, data: Uint8Array): number | null {
  if (tokenAccountKind(programOwner, data) !== 'mint') return null
  return data[44]
}

/** Format a raw integer amount with `decimals` places: (−1234567n, 6) → "-1.234567". */
export function formatUnits(raw: bigint, decimals: number): string {
  const neg = raw < 0n
  const abs = neg ? -raw : raw
  if (decimals === 0) return `${neg ? '-' : ''}${abs}`
  const base = 10n ** BigInt(decimals)
  const whole = abs / base
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`
}

// ─── Diff (pure) ─────────────────────────────────────────────────────────────

export interface DiffInput {
  addresses: string[]
  pre: Array<RpcAccount | null>
  post: Array<RpcAccount | null>
  feePayer: string
  feeLamports: bigint
  feeExact: boolean
  signers: Set<string>
  /** Mint → decimals already known (cache, or mints read in the same pre/post state). */
  decimals: Map<string, number>
  truncated: boolean
  preSlot: number | null
  simulationSlot: number | null
}

export function computeBalanceChanges(input: DiffInput): BalanceChanges {
  const sol: SolChange[] = []
  const tokens: TokenChange[] = []
  const createdAccounts: BalanceChanges['createdAccounts'] = []
  const closedAccounts: BalanceChanges['closedAccounts'] = []
  const ownerChanges: BalanceChanges['ownerChanges'] = []
  const warnings: DiffWarning[] = []

  // Decimals of mints the transaction itself touches — free, no RPC. Read before the token pass.
  input.addresses.forEach((address, i) => {
    for (const acc of [input.pre[i], input.post[i]]) {
      if (!acc) continue
      const d = parseMintDecimals(acc.owner, accountBytes(acc))
      if (d != null && !input.decimals.has(address)) input.decimals.set(address, d)
    }
  })

  input.addresses.forEach((address, i) => {
    const pre = input.pre[i] ?? null
    const post = input.post[i] ?? null
    const preExists = !!pre && (pre.lamports > 0 || pre.owner !== SYSTEM_PROGRAM_ID)
    const postExists = !!post && (post.lamports > 0 || post.owner !== SYSTEM_PROGRAM_ID)
    const preData = pre ? accountBytes(pre) : new Uint8Array()
    const postData = post ? accountBytes(post) : new Uint8Array()

    if (!preExists && postExists && post) {
      createdAccounts.push({ address, owner: post.owner, lamports: String(post.lamports), space: postData.length })
    }
    if (preExists && !postExists && pre) {
      closedAccounts.push({ address, previousOwner: pre.owner, lamports: String(pre.lamports) })
    }
    if (preExists && postExists && pre && post && pre.owner !== post.owner) {
      ownerChanges.push({ address, from: pre.owner, to: post.owner })
    }

    const preToken = pre ? parseTokenAccount(pre.owner, preData) : null
    const postToken = post ? parseTokenAccount(post.owner, postData) : null

    if (preToken || postToken) {
      // Closed token accounts keep their mint/owner from the pre-state.
      const ref = (postToken ?? preToken)!
      const preAmount = preToken?.amount ?? 0n
      const postAmount = postToken?.amount ?? 0n
      const rawDelta = postAmount - preAmount
      if (rawDelta !== 0n) {
        // USDC's decimals are fixed (6): known without a mint read.
        const decimals = ref.isNative ? 9 : input.decimals.get(ref.mint) ?? (USDC_MINTS[ref.mint] ? 6 : null)
        tokens.push({
          address,
          mint: ref.mint,
          owner: (preToken ?? postToken)!.owner,
          programId: (post ?? pre)!.owner,
          preAmount: String(preAmount),
          postAmount: String(postAmount),
          rawDelta: String(rawDelta),
          uiDelta: decimals != null ? formatUnits(rawDelta, decimals) : null,
          decimals,
          ownerIsSigner: input.signers.has((preToken ?? postToken)!.owner),
          isNative: ref.isNative,
          confidential: !!(preToken?.confidential || postToken?.confidential),
        })
      }
      if (preToken?.confidential || postToken?.confidential) {
        warnings.push({
          code: 'confidential_balance',
          severity: 'info',
          message: `Token account ${address} uses Token-2022 confidential transfers: encrypted balances are not visible in this diff.`,
        })
      }
      // A token account's own lamports are rent, shown via created/closed — not as a SOL change (no wSOL double count).
      return
    }

    const preLamports = BigInt(pre?.lamports ?? 0)
    const postLamports = BigInt(post?.lamports ?? 0)
    const delta = postLamports - preLamports
    const isFeePayer = address === input.feePayer
    const net = isFeePayer ? delta + input.feeLamports : delta
    if (delta !== 0n || (isFeePayer && net !== 0n)) {
      sol.push({
        address,
        preLamports: String(preLamports),
        postLamports: String(postLamports),
        deltaLamports: String(delta),
        netDeltaLamports: String(net),
        netDeltaSol: formatUnits(net, 9),
        isSigner: input.signers.has(address),
        isFeePayer,
      })
    }
  })

  // Either direction counts: a simulation on a node BEHIND the pre-state read (possible after the
  // -32016 retry) compares two different states just as much as one ahead of it.
  const slotGap = input.preSlot != null && input.simulationSlot != null ? Math.abs(input.simulationSlot - input.preSlot) : null
  const approximate = slotGap != null && slotGap > 0
  if (approximate) {
    warnings.push({
      code: 'approximate_diff',
      severity: 'info',
      message: `The simulation and the balance read were ${slotGap} slot(s) apart; busy accounts may include other transactions' changes.`,
    })
  }
  if (input.truncated) {
    warnings.push({
      code: 'diff_truncated',
      severity: 'info',
      message: `Only the first ${MAX_DIFF_ACCOUNTS} writable accounts were compared.`,
    })
  }

  const changes: BalanceChanges = {
    feeLamports: String(input.feeLamports),
    feeExact: input.feeExact,
    sol,
    tokens,
    createdAccounts,
    closedAccounts,
    ownerChanges,
    truncated: input.truncated,
    approximate,
    slotGap,
    preSlot: input.preSlot,
    simulationSlot: input.simulationSlot,
    warnings,
  }
  changes.warnings.push(...highValueWarnings(changes))
  return changes
}

/**
 * Net outflow from the signers' own SOL and token balances. SOL counts system-account
 * net deltas (fee excluded) plus wSOL token deltas, so wrapping/unwrapping nets to zero.
 */
function signerOutflows(changes: Pick<BalanceChanges, 'sol' | 'tokens'>): { solLamports: bigint; usdcRaw: bigint } {
  let sol = 0n
  for (const s of changes.sol) if (s.isSigner) sol += BigInt(s.netDeltaLamports)
  let usdc = 0n
  for (const t of changes.tokens) {
    if (!t.ownerIsSigner) continue
    if (t.isNative || t.mint === NATIVE_MINT) sol += BigInt(t.rawDelta)
    else if (USDC_MINTS[t.mint]) usdc += BigInt(t.rawDelta)
  }
  return { solLamports: sol < 0n ? -sol : 0n, usdcRaw: usdc < 0n ? -usdc : 0n }
}

/** Warnings for signer outflows at or above HIGH_VALUE_THRESHOLDS (inflows never warn). */
function highValueWarnings(changes: Pick<BalanceChanges, 'sol' | 'tokens'>): DiffWarning[] {
  const { solLamports, usdcRaw } = signerOutflows(changes)
  return outflowWarnings(solLamports, usdcRaw)
}

/** Warnings for outflow amounts (SOL lamports, USDC raw 6-decimal units) at or above the thresholds. */
export function outflowWarnings(solLamports: bigint, usdcRaw: bigint): DiffWarning[] {
  const out: DiffWarning[] = []
  if (solLamports >= BigInt(HIGH_VALUE_THRESHOLDS.SOL) * LAMPORTS_PER_SOL) {
    out.push({
      code: 'high_value_outflow',
      severity: 'warning',
      message: `High value: this transaction sends ${formatUnits(solLamports, 9)} SOL out of your wallet (threshold: ${HIGH_VALUE_THRESHOLDS.SOL} SOL, fee excluded).`,
    })
  }
  if (usdcRaw >= BigInt(HIGH_VALUE_THRESHOLDS.USDC) * 1_000_000n) {
    out.push({
      code: 'high_value_outflow',
      severity: 'warning',
      message: `High value: this transaction sends ${formatUnits(usdcRaw, 6)} USDC out of your wallet (threshold: ${HIGH_VALUE_THRESHOLDS.USDC} USDC).`,
    })
  }
  return out
}

// ─── Orchestration ───────────────────────────────────────────────────────────

/** Writable accounts + fee payer, de-duplicated, capped at MAX_DIFF_ACCOUNTS. */
export function diffTargets(tx: DecodedTransaction): { addresses: string[]; truncated: boolean } {
  const seen = new Set<string>()
  const all: string[] = []
  for (const k of [{ pubkey: tx.feePayer, isWritable: true }, ...tx.accountKeys]) {
    if (!k.isWritable || seen.has(k.pubkey)) continue
    seen.add(k.pubkey)
    all.push(k.pubkey)
  }
  return { addresses: all.slice(0, MAX_DIFF_ACCOUNTS), truncated: all.length > MAX_DIFF_ACCOUNTS }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Simulate a decoded transaction and diff its writable accounts.
 *
 * The returned `simulation` mirrors tx-builder's simulateTransactionRpc contract: RPC failures
 * become `{ err: message, logs: [] }`, never a throw — so it can stand in for that function.
 */
export async function simulateWithDiffs(
  tx: DecodedTransaction,
  rpcUrl: string,
  opts: {
    replaceRecentBlockhash?: boolean
    innerInstructions?: boolean
    budget?: RpcBudget
    /** Simulate only: no pre-state read, no post-state accounts, no diff. */
    skipDiff?: boolean
  } = {},
): Promise<DiffResult> {
  const wireBase64 = bytesToBase64(tx.wireBytes)
  const budget = opts.budget
  const failed = (err: unknown, reason: DiffUnavailableReason): DiffResult => ({
    simulated: false,
    simulation: { err: errMessage(err), logs: [] },
    balanceChanges: null,
    balanceChangesUnavailableReason: reason,
  })

  if (rpcCooldownRemainingSec(rpcUrl) > 0) {
    // Do not touch an endpoint that is cooling down: that would only extend the cooldown
    // for every other caller in this isolate.
    return failed('RPC endpoint is rate limited — try again shortly', 'rpc_cooling_down')
  }

  const { addresses, truncated } = diffTargets(tx)

  // 1. pre-state
  let pre: Array<RpcAccount | null> | null = null
  let preSlot: number | null = null
  let reason: DiffUnavailableReason | undefined
  if (opts.skipDiff) {
    reason = undefined
  } else if (budget && budget.remaining < 2) {
    // Keep the last call for the simulation itself: a simulation without a diff beats a diff without a simulation.
    reason = 'rpc_budget'
  } else {
    spend(budget)
    try {
      const r = await getMultipleAccountsRpc(rpcUrl, addresses)
      pre = r.accounts
      preSlot = r.slot
    } catch (err) {
      if (isRpcRateLimitedError(err)) return failed(err, 'rpc_rate_limited')
      console.warn(`[simulation-diff] pre-state read failed on ${rpcUrlHost(rpcUrl)}: ${errMessage(err)}`)
      reason = 'pre_state_failed'
    }
  }

  // 2. simulate (post-state only when the pre-state is there to compare against)
  if (!spend(budget)) return failed('RPC call budget exhausted', 'rpc_budget')
  const wantAccounts = pre !== null
  let innerInstructions = opts.innerInstructions ?? true
  let sim: Awaited<ReturnType<typeof simulateWithAccountsRpc>>
  try {
    try {
      try {
        sim = await simulateWithAccountsRpc(rpcUrl, wireBase64, {
          addresses: wantAccounts ? addresses : [],
          innerInstructions,
          minContextSlot: preSlot,
          replaceRecentBlockhash: opts.replaceRecentBlockhash,
        })
      } catch (err) {
        // -32016 "Minimum context slot has not been reached": a load-balanced RPC sent the
        // simulation to a node behind the one that served the pre-state read. ONE retry without
        // minContextSlot; the slot difference is then reported as approximate.
        if (!(err instanceof RpcJsonError) || err.code !== MIN_CONTEXT_SLOT_NOT_REACHED || preSlot == null || !spend(budget)) throw err
        console.warn(`[simulation-diff] -32016 from ${rpcUrlHost(rpcUrl)}, retrying without minContextSlot`)
        sim = await simulateWithAccountsRpc(rpcUrl, wireBase64, {
          addresses: wantAccounts ? addresses : [],
          innerInstructions,
          minContextSlot: null,
          replaceRecentBlockhash: opts.replaceRecentBlockhash,
        })
      }
    } catch (err) {
      // -32602: an RPC that does not support `innerInstructions` (or rejects the accounts list).
      // ONE retry without innerInstructions; never for 429 or timeouts.
      if (!(err instanceof RpcJsonError) || err.code !== -32602 || !innerInstructions || !spend(budget)) throw err
      console.warn(`[simulation-diff] -32602 from ${rpcUrlHost(rpcUrl)}, retrying without innerInstructions: ${err.message}`)
      innerInstructions = false
      sim = await simulateWithAccountsRpc(rpcUrl, wireBase64, {
        addresses: wantAccounts ? addresses : [],
        innerInstructions: false,
        minContextSlot: preSlot,
        replaceRecentBlockhash: opts.replaceRecentBlockhash,
      })
    }
  } catch (err) {
    if (isRpcRateLimitedError(err)) return failed(err, 'rpc_rate_limited')
    if (err instanceof RpcJsonError && err.code === -32602) return failed(err, 'invalid_params')
    console.warn(`[simulation-diff] simulation failed on ${rpcUrlHost(rpcUrl)}: ${errMessage(err)}`)
    return failed(err, 'simulation_error')
  }

  const simulation: DiffSimulation = {
    err: sim.err,
    logs: sim.logs,
    unitsConsumed: sim.unitsConsumed,
    loadedAccountsDataSize: sim.loadedAccountsDataSize,
    returnData: sim.returnData,
    innerInstructions: sim.innerInstructions,
  }
  if (opts.skipDiff) return { simulated: true, simulation, balanceChanges: null }
  if (!pre) return { simulated: true, simulation, balanceChanges: null, balanceChangesUnavailableReason: reason ?? 'pre_state_failed' }
  if (sim.err != null) return { simulated: true, simulation, balanceChanges: null, balanceChangesUnavailableReason: 'simulation_failed' }
  if (!sim.accounts || sim.accounts.length !== addresses.length) {
    return { simulated: true, simulation, balanceChanges: null, balanceChangesUnavailableReason: 'no_accounts_returned' }
  }

  // 3. decimals for the mints whose token balances changed (cache first, then ONE batch read)
  try {
    const decimals = new Map<string, number>()
    const mints = new Set<string>()
    for (let i = 0; i < addresses.length; i++) {
      for (const acc of [pre[i], sim.accounts[i]]) {
        if (!acc) continue
        const t = parseTokenAccount(acc.owner, accountBytes(acc))
        if (t && !t.isNative) mints.add(t.mint)
      }
    }
    const missing: string[] = []
    for (const m of mints) {
      const cached = decimalsMemo.get(m)
      if (cached != null) decimals.set(m, cached)
      else if (!addresses.includes(m)) missing.push(m)
    }
    if (missing.length > 0 && spend(budget)) {
      try {
        const r = await getMultipleAccountsRpc(rpcUrl, missing.slice(0, MAX_MINT_LOOKUPS), 'confirmed')
        r.accounts.forEach((acc, i) => {
          if (!acc) return
          const d = parseMintDecimals(acc.owner, accountBytes(acc))
          if (d != null) {
            decimals.set(missing[i], d)
            decimalsMemo.set(missing[i], d)
          }
        })
      } catch (err) {
        // Decimals are cosmetic: raw deltas still stand. Do not retry.
        console.warn(`[simulation-diff] mint decimals read failed on ${rpcUrlHost(rpcUrl)}: ${errMessage(err)}`)
      }
    }

    const fee = estimateTransactionFee(tx)
    const balanceChanges = computeBalanceChanges({
      addresses,
      pre,
      post: sim.accounts,
      feePayer: tx.feePayer,
      feeLamports: fee.feeLamports,
      feeExact: fee.exact,
      signers: new Set(tx.accountKeys.filter((k) => k.isSigner).map((k) => k.pubkey)),
      decimals,
      truncated,
      preSlot,
      simulationSlot: sim.slot,
    })
    for (const [mint, d] of decimals) decimalsMemo.set(mint, d)
    return { simulated: true, simulation, balanceChanges }
  } catch (err) {
    console.warn(`[simulation-diff] diff failed: ${errMessage(err)}`)
    return { simulated: true, simulation, balanceChanges: null, balanceChangesUnavailableReason: 'diff_error' }
  }
}

/** Test hook: forget cached mint decimals. */
export function clearDecimalsCache(): void {
  decimalsMemo.clear()
}
