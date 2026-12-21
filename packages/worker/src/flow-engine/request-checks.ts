/**
 * Checks that run BEFORE a flow is executed, plus the shaping of a finished run for
 * callers. Shared by the REST endpoint (`POST /flows/:slug/estimate`) and the MCP
 * `estimate_flow` / `simulate_flow` tools so both reject the same bad requests the
 * same way.
 *
 * Why this exists: without it, a missing or malformed input only failed deep inside
 * a node (e.g. "Cannot read properties of undefined (reading '_bn')"), and an unknown
 * network name silently ran on mainnet.
 */

import bs58 from 'bs58'

import type { FlowPlan } from './compiler'
import type { FlowInputSpec, FlowMeta } from './fdl-schema'

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** One missing or invalid flow input. */
export interface FlowInputIssue {
  /** Declared input name. */
  name: string
  /** The declared FDL input type, e.g. "pubkey" or "u64". */
  expected: string
  problem: 'missing' | 'invalid'
  message: string
}

/** An input is optional when it declares a `default` or `optional: true`. */
function isRequiredInput(spec: FlowInputSpec): boolean {
  return spec.default === undefined && (spec as { optional?: unknown }).optional !== true
}

const INT_RANGES: Record<string, { min: bigint; max: bigint; label: string }> = {
  u8: { min: 0n, max: 255n, label: 'an integer from 0 to 255' },
  u16: { min: 0n, max: 65535n, label: 'an integer from 0 to 65535' },
  u32: { min: 0n, max: 4294967295n, label: 'an integer from 0 to 4294967295' },
  u64: { min: 0n, max: 18446744073709551615n, label: 'a non-negative integer up to 2^64-1 (number or decimal string)' },
  i32: { min: -2147483648n, max: 2147483647n, label: 'a 32-bit signed integer' },
  i64: { min: -9223372036854775808n, max: 9223372036854775807n, label: 'a 64-bit signed integer (number or decimal string)' },
  bps: { min: 0n, max: 65535n, label: 'basis points, a non-negative integer' },
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return value.length > 48 ? `"${value.slice(0, 45)}..."` : JSON.stringify(value)
  if (Array.isArray(value)) return 'an array'
  if (value === null) return 'null'
  if (typeof value === 'object') return 'an object'
  return String(value)
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim())
  return null
}

function isPubkey(value: unknown): boolean {
  if (typeof value !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false
  try {
    return bs58.decode(value).length === 32
  } catch {
    return false
  }
}

/** Why `value` does not fit `type`, or null when it does. */
function typeProblem(type: string, value: unknown): string | null {
  if (type === 'pubkey') return isPubkey(value) ? null : 'a base58 public key (32 bytes)'
  if (type === 'string') return typeof value === 'string' ? null : 'a string'
  if (type === 'bool') return typeof value === 'boolean' || value === 'true' || value === 'false' ? null : 'true or false'
  const range = INT_RANGES[type]
  if (range) {
    const n = toBigInt(value)
    return n !== null && n >= range.min && n <= range.max ? null : range.label
  }
  return null // unknown type: the FDL schema rejects these at compile time
}

/**
 * Every missing required input and every provided input whose value does not fit its
 * declared type. `null`/`undefined` count as missing (the interpreter substitutes a
 * declared `default` for them). Inputs the flow does not declare are ignored.
 */
export function validateFlowInputs(
  specs: Record<string, FlowInputSpec>,
  inputs: Record<string, unknown>,
): FlowInputIssue[] {
  const issues: FlowInputIssue[] = []
  for (const [name, spec] of Object.entries(specs)) {
    const value = inputs[name]
    if (value === undefined || value === null) {
      if (isRequiredInput(spec)) {
        issues.push({ name, expected: spec.type, problem: 'missing', message: `"${name}" is required (${spec.type}).` })
      }
      continue
    }
    const want = typeProblem(spec.type, value)
    if (want) {
      issues.push({
        name,
        expected: spec.type,
        problem: 'invalid',
        message: `"${name}" must be ${want}; got ${describeValue(value)}.`,
      })
    }
  }
  return issues
}

/** One-line summary of `validateFlowInputs` issues, for `reason` fields and MCP text. */
export function inputIssuesReason(issues: FlowInputIssue[]): string {
  const missing = issues.filter((i) => i.problem === 'missing').map((i) => `${i.name} (${i.expected})`)
  const invalid = issues.filter((i) => i.problem === 'invalid').map((i) => `${i.name} (${i.expected})`)
  const parts: string[] = []
  if (missing.length) parts.push(`missing required input${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`)
  if (invalid.length) parts.push(`invalid input${invalid.length > 1 ? 's' : ''}: ${invalid.join(', ')}`)
  return `Flow inputs rejected — ${parts.join('; ')}. See \`errors\` for each input.`
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

const FLOW_NETWORKS = ['mainnet-beta', 'devnet', 'testnet'] as const
export type FlowNetwork = (typeof FLOW_NETWORKS)[number]

type ParsedFlowNetwork =
  | { ok: true; network: FlowNetwork | 'custom' }
  | { ok: false; reason: string }

/**
 * Parses a caller's `network`. Omitted means mainnet-beta; "mainnet" is an alias of
 * "mainnet-beta"; an https URL is a custom RPC (validated against the allowlist later).
 * Anything else is rejected instead of silently falling back to mainnet.
 */
export function parseFlowNetwork(raw: unknown): ParsedFlowNetwork {
  if (raw === undefined || raw === null) return { ok: true, network: 'mainnet-beta' }
  if (typeof raw !== 'string') return { ok: false, reason: '`network` must be a string.' }
  const lower = raw.trim().toLowerCase()
  if (lower === '' || lower === 'mainnet' || lower === 'mainnet-beta') return { ok: true, network: 'mainnet-beta' }
  if (lower === 'devnet' || lower === 'testnet') return { ok: true, network: lower }
  if (lower.startsWith('https://')) return { ok: true, network: 'custom' }
  return {
    ok: false,
    reason: `Unknown network "${raw}". Use one of: mainnet-beta (alias mainnet), devnet, testnet — or pass an https RPC URL in rpcUrlOverride.`,
  }
}

/**
 * Null when the flow may run on `network`, else the reason it may not. A flow with no
 * `meta.networks` runs anywhere; a custom RPC URL cannot be checked and is allowed.
 */
export function flowNetworkProblem(meta: Pick<FlowMeta, 'slug' | 'networks'>, network: FlowNetwork | 'custom'): string | null {
  if (network === 'custom' || !meta.networks || meta.networks.length === 0) return null
  const supported = meta.networks.map((n) => (n.toLowerCase() === 'mainnet' ? 'mainnet-beta' : n.toLowerCase()))
  if (supported.includes(network)) return null
  return `Flow "${meta.slug}" does not support network "${network}". Supported: ${meta.networks.join(', ')}.`
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const COMPOSE_TYPE = 'solana.compose_transaction@1'

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Maps each declared output name to its value from a finished run. FDL outputs carry no
 * explicit binding, so each name is resolved as follows (first match wins):
 *   1. a node whose id equals the output name → that node's whole output;
 *   2. the LAST executed node whose output object has a field of that name → that field
 *      (e.g. `transactions` → `$tx.transactions`);
 *   3. a `transaction[]` / `transaction` output → the last compose node's `transactions`
 *      (the array, or its first entry for `transaction`).
 * An output that matches none of these is `null`.
 */
export function resolveDeclaredOutputs(
  plan: Pick<FlowPlan, 'outputs' | 'strata'>,
  nodeOutputs: Record<string, unknown>,
): Record<string, unknown> {
  const executed = plan.strata.flat().filter((n) => n.id in nodeOutputs)
  const result: Record<string, unknown> = {}
  for (const [name, spec] of Object.entries(plan.outputs)) {
    if (name in nodeOutputs) {
      result[name] = nodeOutputs[name]
      continue
    }
    let value: unknown = undefined
    for (let i = executed.length - 1; i >= 0 && value === undefined; i--) {
      const out = nodeOutputs[executed[i].id]
      if (isRecord(out) && name in out) value = out[name]
    }
    if (value === undefined && (spec.type === 'transaction[]' || spec.type === 'transaction')) {
      const compose = [...executed].reverse().find((n) => n.type === COMPOSE_TYPE)
      const txs = compose ? (nodeOutputs[compose.id] as { transactions?: unknown[] } | undefined)?.transactions : undefined
      if (Array.isArray(txs)) value = spec.type === 'transaction' ? txs[0] : txs
    }
    result[name] = value === undefined ? null : value
  }
  return result
}

/**
 * When balance diffs were requested but refused by the 60/min diff budget, mark every
 * simulation entry in the run's outputs (not only the response's top level), so a
 * caller reading one transaction's `simulation` sees why `balanceChanges` is absent.
 * Mutates `nodeOutputs` in place; leaves an existing reason untouched.
 */
export function markDiffsUnavailable(nodeOutputs: unknown, reason = 'diff_rate_limited'): void {
  const seen = new Set<unknown>()
  const walk = (v: unknown, depth: number): void => {
    if (v === null || typeof v !== 'object' || depth > 10 || seen.has(v)) return
    seen.add(v)
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1)
      return
    }
    const o = v as Record<string, unknown>
    if (isRecord(o.simulation) && o.simulation.balanceChangesUnavailableReason === undefined) {
      o.simulation.balanceChangesUnavailableReason = reason
    }
    for (const x of Object.values(o)) walk(x, depth + 1)
  }
  walk(nodeOutputs, 0)
}
