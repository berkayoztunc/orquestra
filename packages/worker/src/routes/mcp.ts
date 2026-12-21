/**
 * MCP (Model Context Protocol) Server
 * Exposes orquestra tools for AI agents via Cloudflare's Streamable HTTP transport.
 * Uses createMcpHandler (stateless) — no Durable Objects required.
 *
 * Endpoint: GET|POST /mcp
 *
 * Tools:
 *   1. search_programs        — search the registry by text or Solana programId
 *   2. list_instructions      — list all instructions (args + accounts) for a project
 *   3. build_instruction      — build a serialized Solana transaction (includes riskLevel + decodedError)
 *   4. list_pda_accounts      — list PDA-derivable accounts with seed schemas
 *   5. derive_pda             — derive a PDA address
 *   6. read_llms_txt          — fetch the full AI-ready markdown docs for a project
 *   7. get_ai_analysis        — get AI analysis summary (tags, description, stats)
 *   8. simulate_instruction   — preflight an instruction against the RPC, no signing required
 *   9. get_program_data       — query program-owned accounts with dataSize/memcmp filters
 *  10. simulate_transaction   — simulate a raw base64/base58 wire transaction (no IDL required)
 *  11. fetch_pda_data         — fetch and decode a PDA's on-chain data
 *  12. get_squads_multisig    — read a Squads v4 multisig (members, threshold, vault)
 *  13. propose_to_squads      — wrap a transaction into a Squads v4 proposal
 *  14. inspect_entity         — Solana Explorer's decoded view of any address or signature
 *  15. explain_transaction    — decode + label + simulate an unsigned transaction; risk signals before signing
 *  16. ensure_token_accounts  — check a wallet's ATAs for given mints; unsigned create tx for the missing ones
 *  17. read_docs              — the orquestra.dev documentation (index, search, page, section); also orquestra://docs/* resources
 *
 * Flow Engine (registered from routes/flow-mcp.ts via registerFlowTools):
 *   list_flows, get_flow_metadata, estimate_flow, get_flow_schema, validate_flow,
 *   simulate_flow, publish_flow
 *
 * This is the one documented Orquestra MCP. /flow/mcp still serves the flow
 * tools alone for clients configured before the merge.
 */

import {
  absolutizeLinks,
  docPageText,
  docsIndexText,
  DOCS_RESOURCE_PREFIX,
  DOCS_SITE,
  findDocPage,
  findSection,
  listDocPages,
  searchDocs,
  splitSections,
} from '../services/docs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import {
  expandInstructionArgs,
  normalizeAccountMeta,
  detectIDLFormat,
  getCodamaUserArgs,
  resolveCodamaType,
} from '../services/idl-parser'
import type { AnchorIDL, CodamaIDL } from '../services/idl-parser'
import { buildTransaction, simulateInstruction, simulateRawTransaction, composeTransaction, setBlockhashCacheDisabled, buildCreateAtasTransaction } from '../services/tx-builder'
import { checkTokenAccounts, missingAccountHint, MAX_ENSURE_MINTS, TOKEN_2022_PROGRAM, type AtaRef } from '../services/ata'
import { decodeUnsignedTransaction, fetchSquadsMultisig, getNextEphemeralSigners, getSquadsVaultPda, proposeToSquads } from '../services/squads'
import { resolveSolanaRpcUrl, rpcUrlHost, fetchAccountInfo } from '../utils/solana-rpc'
import { listPdaAccounts, derivePda, listCodamaPdaAccounts, deriveCodamaPda } from '../services/pda'
import { isCodamaV2 } from '../services/codama-v2/detect'
import type { CodamaV2IDL } from '../services/codama-v2/types'
import { listPdasV2, derivePdaV2 } from '../services/codama-v2/pda'
import { buildCodamaV2SummaryParts } from '../services/codama-v2/summary'
import { decodeAccountV2, detectAccountV2, valueLabelsFor } from '../services/codama-v2/accounts'
import { rootCtx } from '../services/codama-v2/codec'
import { detectAccountType, deserializeAccountData } from '../services/account-parser'
import { queryProgramAccounts } from '../services/program-accounts'
import { generateDocumentation } from '../services/doc-generator'
import { searchProjects } from '../services/search'
import { incrementEvent, EVENT_TYPE, MCP_TOOL } from '../services/analytics'
import { fetchIDL } from '../services/idl-fetch'
import { PROGRAM_ACCOUNTS_SELECTOR_ERROR, hasProgramAccountsSelector } from '../services/validation'
import { validateTxOptions, describeWireFormat, isTxV1Disabled } from '../services/tx-v1'
import { inspectSolanaEntity } from '../services/solana-explorer'
import { registerFlowTools } from './flow-mcp'
import { explainTransaction, renderExplainMarkdown, renderBalanceChangesMarkdown, balanceWarningLines } from '../services/tx-explainer'
import { TxDecodeError } from '../services/tx-decode'
import { fetchIDLByProgramId } from '../services/idl-fetch'
import { consumeRateLimit, clientIdentifier, DIFF_RATE_LIMIT } from '../middleware/rate-limit'
import { provenanceBanner, latestIdlSource, NOT_MANUAL_IDL_SQL, parseSecure, SECURE_FALSE_HINT } from '../services/idl-provenance'

// ── Env type (re-declared per project convention) ────────────────────────────

type Bindings = {
  DB: any
  IDLS: any
  CACHE: any
  API_BASE_URL: string
  SOLANA_RPC_URL?: string
  SOLANA_MAINNET_RPC_URL?: string
  SOLANA_DEVNET_RPC_URL?: string
  SOLANA_TESTNET_RPC_URL?: string
  BLOCKHASH_CACHE_DISABLED?: string
  /** '1' makes txVersion "v1" an error (kill switch, see services/tx-v1.ts). */
  TX_V1_DISABLED?: string
  /** Used by publish_flow (flow tools). */
  INGEST_API_KEY?: string
  SOLANA_FALLBACK_RPC_URLS?: string
  SOLANA_MAINNET_FALLBACK_RPC_URLS?: string
}

// ── Helper: fetch IDL from KV with D1 fallback ───────────────────────────────
// Implementation lives in services/idl-fetch.ts so the FlowAuthorAgent Durable
// Object shares the same resolution path + warm-isolate memo.

// ── Tool input schemas (module scope — built once per isolate, not per request) ──

const secureSchema = z
  .boolean()
  .default(true)
  .describe(
    'Default true: programs whose IDL was uploaded manually (no verified on-chain IDL) are hidden/blocked because they may be malicious. ' +
      'Set false ONLY if the user explicitly asked for such a program and trusts the uploader.',
  )

const searchProgramsSchema = {
  secure: secureSchema,
  query: z
    .string()
    .max(100)
    .optional()
    .describe('Free-text search term to match against program name or description'),
  programId: z
    .string()
    .optional()
    .describe('Exact Solana program ID (base58 public key) to look up'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(10)
    .describe('Maximum number of results to return (1–20)'),
}

const listInstructionsSchema = {
  projectId: z.string().describe('The orquestra project ID (from search_programs)'),
}

const projectIdOnlySchema = {
  projectId: z.string().describe('The orquestra project ID'),
}

const txVersionSchema = z
  .enum(['legacy', 'v0', 'v1'])
  .optional()
  .describe(
    'OPTIONAL transaction format. Omit for the default (legacy). "v0" = versioned message (1232-byte limit). ' +
      '"v1" = Transaction v1 (SIMD-0385): 4096-byte limit, max 64 inline accounts, no address lookup tables; ' +
      'compute/loaded-accounts limits are measured via simulation unless set in `txConfig`; encoding defaults to base64. ' +
      'The signer/wallet must support v1.',
  )

const txConfigSchema = z
  .object({
    priorityFeeLamports: z.union([z.number().int().nonnegative(), z.string()]).optional().describe('TOTAL priority fee in lamports (not micro-lamports per CU).'),
    computeUnitLimit: z.number().int().min(0).max(1_400_000).optional(),
    loadedAccountsDataSizeLimit: z.number().int().min(0).optional(),
    heapSize: z.number().int().optional().describe('Multiple of 1024 between 32768 and 262144.'),
  })
  .strict()
  .optional()
  .describe('OPTIONAL, only with txVersion "v1": message-config fields. Unset limits are measured automatically. Rejected for any other txVersion.')

const accountMetaSchema = z.object({
  pubkey: z.string(),
  isSigner: z.boolean().optional(),
  isWritable: z.boolean().optional(),
})

const remainingAccountsSchema = z
  .array(accountMetaSchema)
  .optional()
  .describe('OPTIONAL extra account metas appended after the instruction accounts, in order (remaining accounts).')

const namedRemainingAccountsSchema = z
  .record(z.array(z.union([z.string(), accountMetaSchema])))
  .optional()
  .describe('OPTIONAL, Codama v2 only: named remaining-account groups listed by list_instructions (group name → pubkeys or account metas).')

const ensureAtasSchema = z
  .boolean()
  .optional()
  .describe(
    'Default true. If an account of the instruction is the associated token account (ATA) of a signer / the fee payer ' +
      'and it does not exist yet, an idempotent create-ATA instruction (rent paid by the fee payer, ~0.002 SOL each) is ' +
      'put in front of the instruction in the same transaction, so a first swap/transfer from a fresh wallet does not fail. ' +
      'Pass false to get only the requested instruction (e.g. when the program creates the ATA itself with `init`).',
  )

const buildInstructionSchema = {
  secure: secureSchema,
  projectId: z.string().describe('The orquestra project ID'),
  instruction: z.string().describe('Instruction name (exact or camelCase/snake_case variant)'),
  accounts: z
    .record(z.string())
    .describe('Map of account name → base58 public key for each required account'),
  args: z
    .record(z.unknown())
    .default({})
    .describe('Map of argument name → value. Omit or pass {} for instructions with no args.'),
  feePayer: z.string().describe('Base58 public key of the transaction fee payer'),
  recentBlockhash: z
    .string()
    .optional()
    .describe(
      'Recent blockhash (base58). If omitted, fetched from the RPC for `network` / `rpcUrl`.',
    ),
  network: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe(
      'Solana cluster for blockhash + simulation RPC. Defaults to mainnet-beta when omitted.',
    ),
  rpcUrl: z
    .string()
    .optional()
    .describe(
      'Optional full RPC URL (e.g. Helius devnet). When set, overrides the default RPC for this cluster. ' +
      'Must be an https URL on an allowlisted RPC provider (api.*.solana.com, helius-rpc.com, quiknode.pro, rpcpool.com).',
    ),
  simulate: z
    .boolean()
    .optional()
    .describe(
      'If true, runs simulateTransaction on the same RPC after building (preflight, unsigned).',
    ),
  encoding: z
    .enum(['base58', 'base64'])
    .optional()
    .describe(
      'Encoding for the serializedTransaction in the response. Defaults to base58 (base64 when txVersion is "v1"). Use base64 for the modern Solana standard (recommended for sendTransaction with encoding: base64). base58 is rejected for transactions over 1232 bytes.',
    ),
  txVersion: txVersionSchema,
  txConfig: txConfigSchema,
  remainingAccounts: remainingAccountsSchema,
  namedRemainingAccounts: namedRemainingAccountsSchema,
  ensureAtas: ensureAtasSchema,
}

const includeDiffsSchema = z
  .boolean()
  .optional()
  .describe(
    'Optional, default false. Also return balance changes: SOL and token deltas per account (fee shown separately), ' +
      'created/closed accounts and owner changes, plus a warning when ≥ 5 SOL or ≥ 100 USDC leaves the signer. ' +
      'Costs extra RPC calls; limited to 60 diff requests per minute.',
  )

const explainTransactionSchema = {
  serializedTransaction: z
    .string()
    .min(1)
    .max(8192)
    .describe('Unsigned (or signed) Solana wire transaction: legacy, v0 (lookup tables are resolved) or v1. base64 or base58.'),
  encoding: z.enum(['auto', 'base64', 'base58']).default('auto').describe('Encoding of serializedTransaction. Default auto-detect.'),
  network: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe('Solana cluster for lookup tables and simulation. Defaults to mainnet-beta.'),
  rpcUrl: z
    .string()
    .optional()
    .describe('Optional full RPC URL override. Must be an https URL on an allowlisted RPC provider.'),
  includeSimulation: z.boolean().default(true).describe('Simulate the transaction (sigVerify off, blockhash replaced). Default true.'),
  includeDiffs: z.boolean().default(true).describe('With simulation: compute balance changes. Default true.'),
  vetPrograms: z
    .boolean()
    .default(false)
    .describe('Also check up to 5 non-built-in programs with Solana Explorer (verified build, upgrade authority). Adds up to 5s. Default false.'),
}

const simulateInstructionSchema = {
  secure: secureSchema,
  projectId: z.string().describe('The orquestra project ID'),
  instruction: z.string().describe('Instruction name'),
  accounts: z.record(z.string()).describe('Map of account name → base58 public key'),
  args: z.record(z.unknown()).default({}).describe('Map of argument name → value'),
  feePayer: z.string().describe('Base58 public key of the fee payer (still required for the message header even though no signature is produced)'),
  network: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe('Solana cluster for the simulation RPC. Defaults to mainnet-beta.'),
  rpcUrl: z
    .string()
    .optional()
    .describe('Optional full RPC URL override (e.g. Helius). Takes precedence over `network`. Must be an https URL on an allowlisted RPC provider (api.*.solana.com, helius-rpc.com, quiknode.pro, rpcpool.com).'),
  txVersion: txVersionSchema,
  txConfig: txConfigSchema,
  remainingAccounts: remainingAccountsSchema,
  namedRemainingAccounts: namedRemainingAccountsSchema,
  ensureAtas: ensureAtasSchema,
  includeDiffs: includeDiffsSchema,
}

const readDocsSchema = {
  page: z.string().max(200).optional().describe('Page slug from the index, e.g. "api/build", "api/simulate", "mcp" (a /docs/... path or URL also works).'),
  section: z.string().max(200).optional().describe('A "## " heading on that page, e.g. "Missing token accounts (ATAs)". Partial match is fine.'),
  query: z.string().max(200).optional().describe('Search terms across all pages, e.g. "ensureAtas", "rate limit", "v1 txConfig".'),
}

const ensureTokenAccountsSchema = {
  owner: z.string().describe('Wallet (base58) whose associated token accounts are checked.'),
  mints: z.array(z.string()).min(1).max(10).describe('Token mints (base58), up to 10. Token vs Token-2022 is detected from each mint.'),
  feePayer: z.string().optional().describe('Pays the rent of the created accounts. Defaults to owner.'),
  network: z.enum(['mainnet-beta', 'devnet', 'testnet']).optional().describe('Solana cluster. Defaults to mainnet-beta.'),
  rpcUrl: z.string().optional().describe('Optional full RPC URL override. Must be an https URL on an allowlisted RPC provider.'),
  encoding: z.enum(['base58', 'base64']).optional().describe('Encoding of the returned transaction. Default base64.'),
}

const derivePdaSchema = {
  projectId: z.string().describe('The orquestra project ID'),
  instruction: z.string().describe('Instruction name that contains the PDA account'),
  account: z.string().describe('Account name to derive the PDA for'),
  seedValues: z
    .record(z.unknown())
    .describe(
      'Map of seed name → value. For pubkey seeds, pass a base58 string. For string/bytes seeds, pass the plain string. For account_field seeds (dot-notation like "board.round_id"), provide the resolved address of the parent account (e.g. "board": "<base58>"). Check list_pda_accounts for required seed names.',
    ),
  network: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe('Solana cluster to query when a seed requires fetching on-chain data (account_field seeds). Defaults to mainnet-beta.'),
}

const fetchPdaDataSchema = {
  projectId: z.string().describe('The orquestra project ID'),
  address: z.string().describe('The Solana account address to fetch (base58 public key)'),
  cluster: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe('Solana cluster to query. Defaults to mainnet-beta.'),
}

const getProgramDataSchema = {
  projectId: z.string().describe('The orquestra project ID'),
  accountType: z
    .string()
    .optional()
    .describe('Optional IDL account type name. Adds the account discriminator filter and infers dataSize when fixed.'),
  network: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe('Solana cluster to query. Defaults to mainnet-beta.'),
  rpcUrl: z
    .string()
    .optional()
    .describe('Optional full RPC URL override. Takes precedence over network. Must be an https URL on an allowlisted RPC provider (api.*.solana.com, helius-rpc.com, quiknode.pro, rpcpool.com).'),
  dataSize: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Optional Solana getProgramAccounts dataSize filter.'),
  memcmp: z
    .array(z.object({ offset: z.number().int().min(0), bytes: z.string().min(1) }))
    .max(10)
    .optional()
    .describe('Optional raw memcmp filters with byte offset and Solana RPC bytes string.'),
  fieldFilters: z
    .array(z.object({ field: z.string().min(1), bytes: z.string().min(1) }))
    .max(10)
    .optional()
    .describe('Optional IDL field filters. Requires accountType; only fixed-offset fields can be used.'),
  paginationKey: z
    .string()
    .optional()
    .describe('Optional Helius getProgramAccountsV2 pagination cursor returned by a previous get_program_data call.'),
  changedSinceSlot: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Optional Helius getProgramAccountsV2 incremental update slot.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(25)
    .describe('Maximum returned accounts after RPC response limiting. Defaults to 25, max 100.'),
  includeRaw: z
    .boolean()
    .optional()
    .describe('If true, include raw base64 account data in each result. Raw is also included for unknown or parse-failed accounts.'),
}

const simulateTransactionSchema = {
  serializedTransaction: z
    .string()
    .describe(
      'The serialized Solana wire transaction (legacy format). ' +
      'Accepts base64 (modern standard, recommended) or base58 encoding.',
    ),
  encoding: z
    .enum(['base64', 'base58'])
    .default('base64')
    .describe('Encoding of serializedTransaction. Defaults to base64.'),
  network: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe('Solana cluster for the simulation RPC. Defaults to mainnet-beta.'),
  rpcUrl: z
    .string()
    .optional()
    .describe('Optional full RPC URL override (e.g. Helius). Takes precedence over network. Must be an https URL on an allowlisted RPC provider (api.*.solana.com, helius-rpc.com, quiknode.pro, rpcpool.com).'),
  includeDiffs: includeDiffsSchema,
}

const squadsNetworkFields = {
  network: z
    .enum(['mainnet-beta', 'devnet', 'testnet'])
    .optional()
    .describe('Solana cluster. Defaults to mainnet-beta. The Squads v4 program has the same address on mainnet and devnet.'),
  rpcUrl: z
    .string()
    .optional()
    .describe('Optional full RPC URL override. Must be an https URL on an allowlisted RPC provider (api.*.solana.com, helius-rpc.com, quiknode.pro, rpcpool.com).'),
}

const getSquadsMultisigSchema = {
  multisig: z.string().describe('Base58 address of the Squads v4 multisig account (the multisig, not a vault).'),
  vaultIndex: z.number().int().min(0).max(255).optional().describe('Vault index to report. Default 0 (the main vault).'),
  ephemeralSigners: z
    .number().int().min(0).max(16).optional()
    .describe('Also list this many ephemeral signer addresses for the NEXT proposal — use them where a new account must sign (e.g. createAccount). Default 0.'),
  ...squadsNetworkFields,
}

const flowInstructionSchema = z.object({
  programId: z.string(),
  keys: z.array(z.object({ pubkey: z.string(), isSigner: z.boolean(), isWritable: z.boolean() })),
  data: z.string().describe('base64 instruction data'),
})

const proposeToSquadsSchema = {
  multisig: z.string().describe('Base58 address of the Squads v4 multisig account (NOT the vault).'),
  member: z
    .string()
    .describe('Base58 wallet of a multisig member with Initiate permission. It creates the proposal, pays rent + fees, and is the only signer of the returned transaction.'),
  transaction: z
    .string()
    .optional()
    .describe(
      'An unsigned transaction whose instructions the VAULT should execute — e.g. the output of build_instruction called with ' +
      'the vault address as authority/owner and feePayer. Legacy, v0 (lookup tables are resolved and reused) or v1. Either this or `instructions`.',
    ),
  encoding: z.enum(['base64', 'base58']).optional().describe('Encoding of `transaction`. Detected when omitted.'),
  instructions: z
    .array(flowInstructionSchema)
    .optional()
    .describe('Alternative to `transaction`: inner instructions as { programId, keys, data(base64) }. Signer keys must be the vault.'),
  vaultIndex: z.number().int().min(0).max(255).optional().describe('Vault index. Detected when omitted: the vault (0-15) that signs the instructions or pays the source transaction, else 0.'),
  memo: z.string().max(200).optional().describe('Memo stored with the vault transaction (shown in Squads).'),
  autoApprove: z.boolean().optional().describe('Also cast the member\'s approval vote in the same transaction (needs Vote permission). Default false.'),
  draft: z.boolean().optional().describe('Create the proposal as Draft. Default false.'),
  lookupTableAddresses: z
    .array(z.string()).max(16).optional()
    .describe('Existing address lookup tables to compress the inner message (also shrinks the later execute transaction). Tables used by `transaction` are added automatically.'),
  ephemeralSigners: z
    .number().int().min(0).max(255).optional()
    .describe('Number of Squads ephemeral signers the inner instructions use. Default: detected (get their addresses from get_squads_multisig).'),
  txVersion: z
    .enum(['auto', 'v0', 'v1'])
    .optional()
    .describe('Member transaction format. auto (default): v0 when it fits 1232 bytes, else Transaction v1 (4096 bytes; the wallet must support v1). "v0" keeps every transaction v0 — a large proposal then uses more of them.'),
  strategy: z
    .enum(['auto', 'single', 'buffer'])
    .optional()
    .describe('auto (default): one transaction when it fits, else the Squads transaction buffer over several. single: never split. buffer: always use the buffer.'),
  strict: z.boolean().optional().describe('Fail instead of warn when the inner instructions fail simulation as the vault. Default false.'),
  ...squadsNetworkFields,
}

// ── MCP server factory ────────────────────────────────────────────────────────

/** Sent to every client on initialize: workflow hints the tool list alone does not convey. */
const MCP_SERVER_INSTRUCTIONS = [
  'Orquestra builds unsigned Solana transactions from program IDLs; signing and sending stay with the user.',
  'Workflow: search_programs → list_instructions → (list_pda_accounts / derive_pda) → simulate_instruction → build_instruction. If list_flows has a published flow for the task, estimate_flow is shorter.',
  'Token accounts (ATAs): a wallet that never held a token has no associated token account for it, and swaps/transfers that use it fail in simulation (AccountNotInitialized and similar). Do not improvise: build_instruction and simulate_instruction add an idempotent create-ATA instruction in front by default (ensureAtas) when a signer\'s ATA is one of the instruction accounts. When the ATA is not an account of the instruction, or you want to set up accounts first, call ensure_token_accounts (owner + mints) and have the user sign the returned transaction before the swap.',
  'Before asking a user to sign anything you did not build, run explain_transaction and show its warning line first.',
  'Documentation: read_docs returns the Orquestra docs (REST API reference, MCP tools, flows, signing). Call it with no arguments for the index, with { query } to search, or { page, section } for one section — use it when unsure how a parameter, limit or error works instead of guessing.',
].join('\n')

function ataCreatedLines(created: AtaRef[] | undefined): string[] {
  if (!created?.length) return []
  return [
    `**Creates token accounts first (${created.length}):** ` +
      created.map((c) => `\`${c.ata}\` (owner \`${c.owner}\`, mint \`${c.mint}\`)`).join(', ') +
      ' — idempotent; rent ≈ 0.002 SOL each, paid by the fee payer. Pass ensureAtas: false to leave them out.',
  ]
}

function createServer(env: Bindings, ctx: ExecutionContext, scopeKey?: string, clientId = 'unknown'): McpServer {
  setBlockhashCacheDisabled(env.BLOCKHASH_CACHE_DISABLED === '1')
  const server = new McpServer({ name: 'orquestra', version: '1.0.0' }, { instructions: MCP_SERVER_INSTRUCTIONS })
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p)

  /** Opt-in balance diffs: 60/min per caller (shared with REST). Over budget → run without diffs. */
  const allowDiffs = async (requested: boolean | undefined): Promise<{ include: boolean; limited: boolean }> => {
    if (!requested) return { include: false, limited: false }
    const ok = await consumeRateLimit(env.CACHE, clientId, DIFF_RATE_LIMIT, waitUntil)
    return ok ? { include: true, limited: false } : { include: false, limited: true }
  }

  // ── Tool 1: search_programs ──────────────────────────────────────────────────

  server.tool(
    'search_programs',
    'Search the orquestra registry for Solana programs. Supply either a text query (matches name/description/category) or a Solana programId (base58 public key). Results are sorted by weekly active users descending — prefer programs near the top as they are more widely used and validated. Each result includes weeklyUsers, weeklyTxCount, and weeklyFeesSol (7-day Solana Compass data) so you can assess program activity before interacting.',
    searchProgramsSchema,
    async ({ query, programId, limit, secure }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.search_programs })
        const hideManual = parseSecure(secure)
        const manualCond = hideManual ? ` AND ${NOT_MANUAL_IDL_SQL}` : ''
        const searchFilters = { includeManual: !hideManual }
        const db = env.DB
        let results: any[] = []

        // ── Scope key resolution ────────────────────────────────────────────
        // If a scope key was provided in the X-Scope-Key header, restrict
        // results to programs that belong to that list.
        let scopeListId: string | null = null
        if (scopeKey) {
          const scopeRow = await db
            ?.prepare('SELECT id FROM program_lists WHERE scope_key = ?')
            .bind(scopeKey)
            .first()
          if (!scopeRow) {
            return {
              isError: true,
              content: [{ type: 'text', text: 'Invalid scope key. Please check your X-Scope-Key header.' }],
            }
          }
          scopeListId = scopeRow.id as string
        }

        if (programId) {
          // Exact lookup by program ID
          const baseQuery = scopeListId
            ? `SELECT p.id, p.name, p.program_id, p.description, p.updated_at, u.username,
                      pm.unique_users_7d, pm.tx_count_7d, pm.fees_sol_7d
               FROM projects p LEFT JOIN users u ON p.user_id = u.id
               LEFT JOIN program_metrics pm ON p.program_id = pm.program_id
               JOIN program_list_items pli ON pli.project_id = p.id AND pli.list_id = ?
               WHERE p.program_id = ? AND p.is_public = 1${manualCond}
               LIMIT 1`
            : `SELECT p.id, p.name, p.program_id, p.description, p.updated_at, u.username,
                      pm.unique_users_7d, pm.tx_count_7d, pm.fees_sol_7d
               FROM projects p LEFT JOIN users u ON p.user_id = u.id
               LEFT JOIN program_metrics pm ON p.program_id = pm.program_id
               WHERE p.program_id = ? AND p.is_public = 1${manualCond}
               LIMIT 1`
          const row = scopeListId
            ? await db?.prepare(baseQuery).bind(scopeListId, programId).first()
            : await db?.prepare(baseQuery).bind(programId).first()
          if (row) results = [row]
        } else if (query) {
          if (scopeListId) {
            // Scoped text search — filter FTS results by list membership; preserve metrics from FTS
            const { results: searchResults } = await searchProjects(db, query, limit, 0, undefined, searchFilters)
            const projectIds = searchResults.map((r) => r.id)
            if (projectIds.length > 0) {
              const placeholders = projectIds.map(() => '?').join(',')
              const { results: scopedRows } = await db
                .prepare(
                  `SELECT p.id FROM projects p
                   JOIN program_list_items pli ON pli.project_id = p.id AND pli.list_id = ?
                   WHERE p.id IN (${placeholders}) AND p.is_public = 1${manualCond}`,
                )
                .bind(scopeListId, ...projectIds)
                .all()
              const scopedIds = new Set((scopedRows ?? []).map((r: any) => r.id))
              results = searchResults
                .filter((r) => scopedIds.has(r.id))
                .map((r) => ({
                  id: r.id, name: r.name, program_id: r.program_id, description: r.description,
                  updated_at: r.updated_at, username: r.username, is_verified: r.is_verified,
                  unique_users_7d: r.unique_users_7d, tx_count_7d: r.tx_count_7d, fees_sol_7d: r.fees_sol_7d,
                }))
            }
          } else {
            // Use FTS search for text queries
            const { results: searchResults } = await searchProjects(db, query, limit, 0, undefined, searchFilters)
            results = searchResults.map((r) => ({
              id: r.id,
              name: r.name,
              program_id: r.program_id,
              description: r.description,
              updated_at: r.updated_at,
              username: r.username,
              is_verified: r.is_verified,
              unique_users_7d: r.unique_users_7d,
              tx_count_7d: r.tx_count_7d,
              fees_sol_7d: r.fees_sol_7d,
            }))
          }
        } else {
          if (scopeListId) {
            // Return all programs in the scoped list, sorted by usage
            const { results: rows } = await db
              .prepare(
                `SELECT p.id, p.name, p.program_id, p.description, p.updated_at, u.username,
                        pm.unique_users_7d, pm.tx_count_7d, pm.fees_sol_7d
                 FROM projects p LEFT JOIN users u ON p.user_id = u.id
                 LEFT JOIN program_metrics pm ON p.program_id = pm.program_id
                 JOIN program_list_items pli ON pli.project_id = p.id AND pli.list_id = ?
                 WHERE p.is_public = 1${manualCond}
                 ORDER BY COALESCE(pm.unique_users_7d, 0) DESC, COALESCE(pm.tx_count_7d, 0) DESC, pli.added_at DESC
                 LIMIT ?`,
              )
              .bind(scopeListId, limit)
              .all()
            results = rows ?? []
          } else {
            // Return most-used public programs
            const { results: rows } = await db
              .prepare(
                `SELECT p.id, p.name, p.program_id, p.description, p.updated_at, u.username,
                        pm.unique_users_7d, pm.tx_count_7d, pm.fees_sol_7d
                 FROM projects p LEFT JOIN users u ON p.user_id = u.id
                 LEFT JOIN program_metrics pm ON p.program_id = pm.program_id
                 WHERE p.is_public = 1${manualCond}
                 ORDER BY COALESCE(pm.unique_users_7d, 0) DESC, COALESCE(pm.tx_count_7d, 0) DESC, p.updated_at DESC
                 LIMIT ?`,
              )
              .bind(limit)
              .all()
            results = rows ?? []
          }
        }

        if (results.length === 0) {
          let hint = ''
          if (hideManual && programId) {
            const hidden = await db
              ?.prepare(`SELECT 1 AS x FROM projects p WHERE p.program_id = ? AND p.is_public = 1 AND NOT (${NOT_MANUAL_IDL_SQL}) LIMIT 1`)
              .bind(programId)
              .first()
            if (hidden) hint = `\n\n${SECURE_FALSE_HINT}`
          }
          return { content: [{ type: 'text', text: 'No programs found matching your query.' + hint }] }
        }

        const lines = results.map((r: any) => {
          const verified = r.is_verified ? ' ✓ verified build' : ''
          const users = r.unique_users_7d != null ? ` · ${Number(r.unique_users_7d).toLocaleString()} weekly users` : ''
          const txs = r.tx_count_7d != null ? ` · ${Number(r.tx_count_7d).toLocaleString()} weekly txs` : ''
          const fees = r.fees_sol_7d != null && r.fees_sol_7d > 0 ? ` · ${Number(r.fees_sol_7d).toFixed(2)} SOL fees` : ''
          const usage = users || txs ? `\n  Usage (7d):${users}${txs}${fees}` : ''
          return `- **${r.name}**${verified} (projectId: \`${r.id}\`)\n  Program: \`${r.program_id}\`${r.description ? `\n  ${r.description}` : ''}${usage}${r.username ? `\n  Author: ${r.username}` : ''}`
        })
        return {
          content: [
            {
              type: 'text',
              text: `Found ${results.length} program(s) — sorted by weekly active users:\n\n${lines.join('\n\n')}`,
            },
          ],
        }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 2: list_instructions ────────────────────────────────────────────────

  server.tool(
    'list_instructions',
    'List all instructions for a given project, including their arguments (with types) and accounts (with mutability/signer flags). Use this before build_instruction to understand what inputs are required.',
    listInstructionsSchema,
    async ({ projectId }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.list_instructions, projectId })
        const data = await fetchIDL(projectId, env)
        if (!data) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found or is private.` }],
          }
        }

        const { idl, programId, projectName } = data
        const lines: string[] = [
          `# ${projectName} — Instructions`,
          `Program ID: \`${programId}\``,
          '',
        ]

        // ── Codama v2 branch ───────────────────────────────────────────────
        if (isCodamaV2(data.idl)) {
          lines.push(...renderCodamaV2Instructions(data.idl as unknown as CodamaV2IDL))
          return { content: [{ type: 'text', text: provenanceBanner(data.idlSource, data.idlStaleness) + lines.join('\n') }] }
        }

        // ── Codama branch ──────────────────────────────────────────────────
        if (detectIDLFormat(data.idl as unknown) === 'codama') {
          const codamaIdl = data.idl as unknown as CodamaIDL
          for (const ix of codamaIdl.program.instructions) {
            lines.push(`## ${ix.name}`)
            if ((ix as any).docs?.length) lines.push(`> ${(ix as any).docs.join(' ')}`)
            lines.push('')
            const userArgs = getCodamaUserArgs(ix)
            if (userArgs.length > 0) {
              lines.push('**Arguments:**')
              for (const arg of userArgs) {
                lines.push(`  - \`${arg.name}\`: ${resolveCodamaType(arg.type)}`)
              }
              lines.push('')
            }
            if (ix.accounts.length > 0) {
              lines.push('**Accounts:**')
              for (const acc of ix.accounts) {
                const flags = [
                  acc.isWritable ? 'writable' : 'readonly',
                  acc.isSigner ? 'signer' : '',
                  (acc as any).isOptional ? 'optional' : '',
                ].filter(Boolean).join(', ')
                lines.push(`  - \`${acc.name}\` [${flags}]`)
              }
              lines.push('')
            }
          }
          return { content: [{ type: 'text', text: provenanceBanner(data.idlSource, data.idlStaleness) + lines.join('\n') }] }
        }

        // ── Anchor branch ──────────────────────────────────────────────────
        for (const ix of idl.instructions) {
          lines.push(`## ${ix.name}`)
          if (ix.docs?.length) lines.push(`> ${ix.docs.join(' ')}`)
          lines.push('')

          if (ix.args.length > 0) {
            const expanded = expandInstructionArgs(idl, ix.args)
            lines.push('**Arguments:**')
            for (const arg of expanded) {
              lines.push(`  - \`${arg.name}\`: ${arg.typeStr}`)
              if (arg.isDefinedType && arg.fields?.length) {
                for (const f of arg.fields) {
                  lines.push(`    - \`${f.name}\`: ${f.typeStr}`)
                }
              }
            }
            lines.push('')
          }

          if (ix.accounts.length > 0) {
            lines.push('**Accounts:**')
            for (const raw of ix.accounts) {
              const acc = normalizeAccountMeta(raw)
              const flags = [
                acc.isMut ? 'writable' : 'readonly',
                acc.isSigner ? 'signer' : '',
                acc.isOptional ? 'optional' : '',
              ]
                .filter(Boolean)
                .join(', ')
              lines.push(`  - \`${acc.name}\` [${flags}]`)
            }
            lines.push('')
          }
        }

        return { content: [{ type: 'text', text: provenanceBanner(data.idlSource, data.idlStaleness) + lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 3: build_instruction ────────────────────────────────────────────────

  server.tool(
    'build_instruction',
      'Build a serialized Solana transaction for a specific instruction. Returns a base58 legacy transaction string by default (pass `encoding: "base64"` for the modern Solana standard; pass the optional `txVersion` "v0" or "v1" for a versioned / Transaction v1 message). The result can be signed and submitted. Use list_instructions first to get the required accounts and args. IMPORTANT: For devnet/testnet you must set `network` (or pass `rpcUrl`) so the blockhash is fetched from the correct cluster — omitting both defaults to mainnet-beta and will embed a mainnet blockhash. If you omit `recentBlockhash`, the server fetches it via `network`/`rpcUrl`.',
    buildInstructionSchema,
    async ({ secure, projectId, instruction, accounts, args, feePayer, recentBlockhash, network, rpcUrl, simulate, encoding, txVersion, txConfig, remainingAccounts, namedRemainingAccounts, ensureAtas }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.build_instruction, projectId })
        // Opt-in only: invalid combinations / the TX_V1_DISABLED kill switch fail fast with a clear message.
        const tx = validateTxOptions({ txVersion, txConfig, env })
        const data = await fetchIDL(projectId, env)
        if (!data) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found or is private.` }],
          }
        }
        if (parseSecure(secure) && data.idlSource === 'manual') {
          return { isError: true, content: [{ type: 'text', text: SECURE_FALSE_HINT }] }
        }

        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({
          network: network ?? 'mainnet-beta',
          rpcUrlOverride: rpcUrl,
          env,
        })

        const result = await buildTransaction(
          data.idl,
          instruction,
          {
            accounts,
            args: args as Record<string, any>,
            feePayer,
            recentBlockhash,
            simulate,
            encoding,
            txVersion: tx.txVersion,
            txConfig: tx.txConfig,
            ...(remainingAccounts ? { remainingAccounts } : {}),
            ...(namedRemainingAccounts ? { namedRemainingAccounts } : {}),
            ...(ensureAtas === false ? { ensureAtas: false } : {}),
          },
          data.programId,
          resolvedRpc,
          { cluster, rpcUrlHost: rpcUrlHost(resolvedRpc) },
        )

        const output = [
          `**Transaction built for \`${instruction}\`**`,
          '',
          `Serialized transaction (${result.encoding}):`,
          `\`${result.serializedTransaction}\``,
          '',
          `**Cluster / RPC:** \`${result.network}\` — \`${result.rpcUrlHost}\` (blockhash source: ${result.blockhashSource})`,
          `**Embedded blockhash:** \`${result.recentBlockhash}\``,
          ...(result.lastValidBlockHeight != null
            ? [`**lastValidBlockHeight:** ${result.lastValidBlockHeight}`]
            : []),
          `**Wire format:** \`${result.wireFormat}\` (${describeWireFormat(result.wireFormat)})`,
          '',
          `Message: ${result.message}`,
          ...(result.resolvedArgs && Object.keys(result.resolvedArgs).length
            ? [`**Resolved arguments (raw values):** \`${JSON.stringify(result.resolvedArgs)}\``]
            : []),
          `Estimated fee: ${result.estimatedFee} lamports`,
          ...ataCreatedLines(result.createdAssociatedTokenAccounts),
          `**Risk level:** \`${result.riskLevel}\` — ${result.riskReasons.join('; ')}`,
          ...(simulate
            ? [
                '',
                '**Simulation (preflight):**',
                result.simulationError != null
                  ? `\`err:\` ${JSON.stringify(result.simulationError)}`
                  : '`err:` null (success)',
                ...(result.decodedError
                  ? [
                      `**Decoded program error:** \`${result.decodedError.name}\` (code ${result.decodedError.code}) — ${result.decodedError.msg}`,
                    ]
                  : []),
                ...(result.simulationReturnData
                  ? [`**Return data (base64):** \`${result.simulationReturnData.data}\``]
                  : []),
                ...(result.simulationError != null && missingAccountHint(result.simulationLogs)
                  ? [`**Hint:** ${missingAccountHint(result.simulationLogs)}`]
                  : []),
                ...(result.simulationLogs?.length
                  ? ['Logs:', ...result.simulationLogs.map((l) => `  ${l}`)]
                  : ['Logs: (none)']),
              ]
            : []),
          '',
          '**Accounts used:**',
          ...result.accounts.map(
            (a) =>
              `  - \`${a.name}\`: \`${a.pubkey}\` [${a.isWritable ? 'writable' : 'readonly'}${a.isSigner ? ', signer' : ''}]`,
          ),
        ]

        // Manually uploaded IDL (no on-chain IDL): say so up front, right where the agent is about to sign.
        return { content: [{ type: 'text', text: provenanceBanner(data.idlSource, data.idlStaleness) + output.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 8: simulate_instruction ─────────────────────────────────────────────

  server.tool(
    'simulate_instruction',
    'Preflight an instruction against the Solana RPC without signing. Builds the transaction internally (same as build_instruction), runs simulateTransaction with sigVerify=false, and returns success/failure, compute units, raw logs, and a decoded Anchor error (when the on-chain log matches the IDL `errors[]` table). Use this BEFORE asking the user to sign — it catches missing seeds, bad account states, and program-side guards without any wallet involvement.',
    simulateInstructionSchema,
    async ({ secure, projectId, instruction, accounts, args, feePayer, network, rpcUrl, txVersion, txConfig, remainingAccounts, namedRemainingAccounts, ensureAtas, includeDiffs }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.simulate_instruction, projectId })
        const tx = validateTxOptions({ txVersion, txConfig, env })
        const data = await fetchIDL(projectId, env)
        if (!data) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found or is private.` }],
          }
        }
        if (parseSecure(secure) && data.idlSource === 'manual') {
          return { isError: true, content: [{ type: 'text', text: SECURE_FALSE_HINT }] }
        }

        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({
          network: network ?? 'mainnet-beta',
          rpcUrlOverride: rpcUrl,
          env,
        })

        const diffs = await allowDiffs(includeDiffs)
        const sim = await simulateInstruction(
          data.idl,
          instruction,
          {
            accounts,
            args: args as Record<string, any>,
            feePayer,
            txVersion: tx.txVersion,
            txConfig: tx.txConfig,
            ...(remainingAccounts ? { remainingAccounts } : {}),
            ...(namedRemainingAccounts ? { namedRemainingAccounts } : {}),
            ...(ensureAtas === false ? { ensureAtas: false } : {}),
          },
          data.programId,
          resolvedRpc,
          { cluster, rpcUrlHost: rpcUrlHost(resolvedRpc) },
          diffs.include ? { includeDiffs: true } : undefined,
        )

        const lines = [
          ...balanceWarningLines(sim.balanceChanges),
          `**Simulation: \`${instruction}\` on ${data.projectName}**`,
          '',
          `Result: ${sim.success ? '✅ success' : '❌ failure'}`,
          ...(sim.computeUnits != null ? [`Compute units consumed: \`${sim.computeUnits}\``] : []),
          `Cluster: \`${sim.build.network}\` — \`${sim.build.rpcUrlHost}\``,
          `Wire format: \`${sim.build.wireFormat}\``,
          `Risk level: \`${sim.build.riskLevel}\` — ${sim.build.riskReasons.join('; ')}`,
          ...ataCreatedLines(sim.build.createdAssociatedTokenAccounts),
          '',
        ]
        if (!sim.success) {
          lines.push('**Error:**')
          if (sim.decodedError) {
            lines.push(
              `Anchor: \`${sim.decodedError.name}\` (code ${sim.decodedError.code}) — ${sim.decodedError.msg}`,
            )
          } else {
            lines.push(`Raw: ${JSON.stringify(sim.err)}`)
          }
          const hint = missingAccountHint(sim.logs)
          if (hint) lines.push(`**Hint:** ${hint}`)
        }
        if (sim.returnData) {
          lines.push('', `**Return data** (program \`${sim.returnData.programId}\`, base64): \`${sim.returnData.data}\``)
          if (sim.decodedReturnData !== undefined) lines.push(`Decoded: \`${JSON.stringify(sim.decodedReturnData)}\``)
        }
        if (diffs.include) lines.push(...renderBalanceChangesMarkdown(sim.balanceChanges, sim.balanceChangesUnavailableReason))
        if (diffs.limited) lines.push('', 'Balance changes skipped: diff rate limit (60/min) reached.')
        if (sim.logs.length > 0) {
          lines.push('', '**RPC logs:**', ...sim.logs.map((l) => `  ${l}`))
        }
        if (sim.success) {
          lines.push('', 'Next: call `build_instruction` with the same args, then sign and send.')
        }

        return { content: [{ type: 'text', text: provenanceBanner(data.idlSource, data.idlStaleness) + lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 4: list_pda_accounts ────────────────────────────────────────────────

  server.tool(
    'list_pda_accounts',
    'List all PDA-derivable accounts for a project, including the seed schemas needed to derive each one. Use this before derive_pda to understand which accounts can be derived and what seed values are required.',
    projectIdOnlySchema,
    async ({ projectId }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.list_pda_accounts, projectId })
        const data = await fetchIDL(projectId, env)
        if (!data) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found or is private.` }],
          }
        }

        const isCodama = detectIDLFormat(data.idl as unknown) === 'codama'
        const pdaAccounts = isCodamaV2(data.idl)
          ? listPdasV2(data.idl as unknown as CodamaV2IDL)
          : isCodama
            ? listCodamaPdaAccounts(data.idl as unknown as CodamaIDL)
            : listPdaAccounts(data.idl)

        if (pdaAccounts.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: `No PDA-derivable accounts found in the ${data.projectName} IDL.`,
              },
            ],
          }
        }

        const lines: string[] = [
          `# ${data.projectName} — PDA Accounts`,
          `Program ID: \`${data.programId}\``,
          `Found ${pdaAccounts.length} derivable account(s):`,
          '',
        ]

        for (const pda of pdaAccounts) {
          lines.push(`## \`${pda.account}\` (instruction: \`${pda.instruction}\`)`)
          if (pda.customProgram) lines.push(`Program: \`${pda.customProgram}\``)
          if (pda.seeds.length > 0) {
            lines.push('Seeds:')
            for (const seed of pda.seeds) {
              const desc = seed.name
                ? `\`${seed.name}\` (${seed.kind}${seed.type ? `, type: ${seed.type}` : ''})`
                : seed.kind
              lines.push(`  - ${desc}${seed.description ? ` — ${seed.description}` : ''}`)
            }
          }
          lines.push('')
        }

        lines.push(
          'Use `derive_pda` with the instruction name, account name, and seed values to derive the address.',
        )

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 5: derive_pda ───────────────────────────────────────────────────────

  server.tool(
    'derive_pda',
    'Derive a Program Derived Address (PDA) for a specific account in a project. Provide the instruction name, account name, and the seed values shown by list_pda_accounts. Returns the derived public key and bump seed.',
    derivePdaSchema,
    async ({ projectId, instruction, account, seedValues, network }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.derive_pda, projectId })
        const data = await fetchIDL(projectId, env)
        if (!data) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found or is private.` }],
          }
        }

        const { rpcUrl } = resolveSolanaRpcUrl({ network: network ?? 'mainnet-beta', env })

        let result
        if (isCodamaV2(data.idl)) {
          // Codama v2: `account` is a program PDA name, or (with `instruction`) an instruction account with a PDA default.
          result = await derivePdaV2(
            data.idl as unknown as CodamaV2IDL,
            data.programId,
            account,
            seedValues as Record<string, unknown>,
            instruction || undefined,
          )
        } else if (detectIDLFormat(data.idl as unknown) === 'codama') {
          // For Codama, `account` holds the PDA name (instruction is unused)
          result = await deriveCodamaPda(
            data.idl as unknown as CodamaIDL,
            data.programId,
            account,
            seedValues as Record<string, any>,
          )
        } else {
          result = await derivePda(
            data.idl,
            data.programId,
            instruction,
            account,
            seedValues as Record<string, any>,
            rpcUrl,
          )
        }

        const lines = [
          `**Derived PDA for \`${account}\`**`,
          '',
          `Address: \`${result.pda}\``,
          `Bump: ${result.bump}`,
          `Program ID: \`${result.programId}\``,
          '',
          '**Seeds used:**',
          ...result.seeds.map((s) => {
            const label = s.name ?? s.kind
            return `  - ${label}: \`${s.value ?? ''}\` (hex: ${s.hex})`
          }),
        ]

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 6: read_llms_txt ────────────────────────────────────────────────────

  server.tool(
    'read_llms_txt',
    'Fetch the full AI-ready documentation for a project in llms.txt format (structured Markdown). Includes overview, all instruction details with parameter descriptions, account types, error codes, and integration examples. Best used for deep understanding of a program before building transactions.',
    projectIdOnlySchema,
    async ({ projectId }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.read_llms_txt, projectId })
        const db = env.DB
        const project = await db
          ?.prepare(
            'SELECT name, program_id, is_public, custom_docs FROM projects WHERE id = ?',
          )
          .bind(projectId)
          .first()

        if (!project) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found.` }],
          }
        }

        if (!project.is_public) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" is private.` }],
          }
        }

        const apiBaseUrl = env.API_BASE_URL || 'https://api.orquestra.dev'
        let docsText = ''

        // 1. Custom docs override
        if (project.custom_docs) {
          docsText = project.custom_docs as string
        } else if (env.CACHE) {
          // 2. CACHE KV
          const cached = await env.CACHE.get(`docs:${projectId}`)
          if (cached) docsText = cached
        }

        // 3. Generate from IDL
        if (!docsText) {
          const row = await db
            ?.prepare(
              'SELECT idl_json, cpi_md FROM idl_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1',
            )
            .bind(projectId)
            .first()

          if (!row) {
            return {
              isError: true,
              content: [{ type: 'text', text: `No IDL found for project "${projectId}".` }],
            }
          }

          const idl = JSON.parse(row.idl_json as string) as AnchorIDL
          const docs = generateDocumentation(
            idl,
            project.program_id as string,
            apiBaseUrl,
            projectId,
            (row.cpi_md as string | null) ?? null,
          )
          docsText = docs.full

          if (env.CACHE) {
            await env.CACHE.put(`docs:${projectId}`, docsText, { expirationTtl: 604800 })
          }
        }

        // Applied at serve time so cached docs and owner-written `custom_docs` cannot drop the disclosure.
        return { content: [{ type: 'text', text: provenanceBanner(await latestIdlSource(db, projectId)) + docsText }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 7: get_ai_analysis ──────────────────────────────────────────────────

  server.tool(
    'get_ai_analysis',
    'Get the AI-generated analysis for a project: a short description, detailed analysis, tags, instruction/account counts, and the model used. Useful for quickly understanding what a program does before exploring its instructions.',
    projectIdOnlySchema,
    async ({ projectId }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.get_ai_analysis, projectId })
        const db = env.DB

        const project = await db
          ?.prepare('SELECT name, program_id, is_public FROM projects WHERE id = ?')
          .bind(projectId)
          .first()

        if (!project) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found.` }],
          }
        }

        if (!project.is_public) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" is private.` }],
          }
        }

        const analysis = await db
          ?.prepare(
            `SELECT a.short_description, a.detailed_analysis_json, a.model_used, a.generated_at,
                    v.version as idl_version
             FROM ai_analyses a
             JOIN idl_versions v ON a.idl_version_id = v.id
             WHERE a.project_id = ?
             ORDER BY a.created_at DESC LIMIT 1`,
          )
          .bind(projectId)
          .first()

        if (!analysis) {
          return {
            content: [
              {
                type: 'text',
                text: `No AI analysis available for "${project.name as string}" yet.`,
              },
            ],
          }
        }

        const lines: string[] = [
          `# AI Analysis: ${project.name as string}`,
          `Program ID: \`${project.program_id as string}\``,
          `IDL Version: ${analysis.idl_version}`,
          '',
        ]

        if (analysis.short_description) {
          lines.push(`**Summary:** ${analysis.short_description as string}`)
          lines.push('')
        }

        if (analysis.detailed_analysis_json) {
          let detail: any
          try {
            detail = JSON.parse(analysis.detailed_analysis_json as string)
          } catch {
            detail = null
          }

          if (detail) {
            if (detail.tags?.length) {
              lines.push(`**Tags:** ${(detail.tags as string[]).join(', ')}`)
            }
            if (detail.instructionCount != null) {
              lines.push(`**Instructions:** ${detail.instructionCount}`)
            }
            if (detail.accountCount != null) {
              lines.push(`**Accounts:** ${detail.accountCount}`)
            }
            if (detail.errorCount != null) {
              lines.push(`**Errors:** ${detail.errorCount}`)
            }
            if (detail.eventCount != null) {
              lines.push(`**Events:** ${detail.eventCount}`)
            }
            if (detail.summary) {
              lines.push('')
              lines.push(`**Detailed Analysis:**`)
              lines.push(detail.summary as string)
            }
          }
        }

        lines.push('')
        lines.push(`*Analysis generated by ${analysis.model_used as string} at ${analysis.generated_at as string}*`)

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 8: fetch_pda_data ───────────────────────────────────────────────────

  server.tool(
    'fetch_pda_data',
    'Fetch a Solana account by address and parse its data according to the project\'s IDL. Detects the account type from the on-chain discriminator, then deserializes all fields into JSON. Returns null for `data` if the account type is not recognized in the IDL. Use `derive_pda` first to compute the address if you only have seed values.',
    fetchPdaDataSchema,
    async ({ projectId, address, cluster }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.fetch_pda_data, projectId })
        const data = await fetchIDL(projectId, env)
        if (!data) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found or is private.` }],
          }
        }

        const network = cluster ?? 'mainnet-beta'
        const { rpcUrl } = resolveSolanaRpcUrl({ network, env })

        let rawInfo
        try {
          rawInfo = await fetchAccountInfo(address, rpcUrl)
        } catch (rpcErr: any) {
          return {
            isError: true,
            content: [{ type: 'text', text: `RPC error on ${rpcUrlHost(rpcUrl)}: ${rpcErr.message}` }],
          }
        }

        if (!rawInfo) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Account \`${address}\` not found on ${network}.` }],
          }
        }

        const rawBytes = Uint8Array.from(atob(rawInfo.data), (c) => c.charCodeAt(0))

        let parsedData: Record<string, unknown> | null = null
        let parseError: string | undefined
        let accountDef: { name: string } | null = null
        let valueLabels: Record<string, string> = {}

        if (isCodamaV2(data.idl)) {
          const v2 = data.idl as unknown as CodamaV2IDL
          const acc = detectAccountV2(rawBytes, v2)
          if (acc) {
            accountDef = { name: acc.identifier }
            try {
              parsedData = decodeAccountV2(rawBytes, acc, v2)
              valueLabels = valueLabelsFor(acc, parsedData, rootCtx(v2))
            } catch (e: any) {
              parseError = e.message
            }
          }
        } else {
          const anchorDef = await detectAccountType(rawBytes, data.idl)
          if (anchorDef) {
            accountDef = anchorDef
            try {
              parsedData = deserializeAccountData(rawBytes, anchorDef, data.idl)
            } catch (e: any) {
              parseError = e.message
            }
          }
        }

        const lines: string[] = [
          `**Account: \`${address}\`**`,
          '',
          `Type: ${accountDef ? `\`${accountDef.name}\`` : '_Unknown (no IDL match)_'}`,
          `Owner: \`${rawInfo.owner}\``,
          `Balance: ${(rawInfo.lamports / 1_000_000_000).toFixed(9).replace(/\.?0+$/, '')} SOL`,
          `Cluster: ${network} | Slot: ${rawInfo.slot.toLocaleString()}`,
        ]

        if (parseError) {
          lines.push('', `⚠️ Parse error: ${parseError}`)
        }

        if (parsedData !== null) {
          lines.push('', '**Decoded Fields:**', '```json', JSON.stringify(parsedData, null, 2), '```')
          if (Object.keys(valueLabels).length) {
            lines.push('', '**Value labels:**', ...Object.entries(valueLabels).map(([k, v]) => `  - \`${k}\`: ${v}`))
          }
        } else if (!parseError) {
          lines.push('', '_Account type not recognized — no IDL discriminator match._')
          lines.push(`Raw (base64): \`${rawInfo.data.slice(0, 64)}${rawInfo.data.length > 64 ? '…' : ''}\``)
        }

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 9: get_program_data ────────────────────────────────────────────────

  server.tool(
    'get_program_data',
    'Query Solana program-owned accounts for a project using getProgramAccounts. Requires at least one selector: accountType, dataSize, memcmp, fieldFilters, paginationKey, or changedSinceSlot. Decodes matching accounts with the project IDL by default.',
    getProgramDataSchema,
    async ({ projectId, accountType, network, rpcUrl, dataSize, memcmp, fieldFilters, paginationKey, changedSinceSlot, limit, includeRaw }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.get_program_data, projectId })
        if (!hasProgramAccountsSelector({ accountType, dataSize, memcmp, fieldFilters, paginationKey, changedSinceSlot })) {
          return {
            isError: true,
            content: [{ type: 'text', text: PROGRAM_ACCOUNTS_SELECTOR_ERROR }],
          }
        }

        const data = await fetchIDL(projectId, env)
        if (!data) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Project "${projectId}" not found or is private.` }],
          }
        }

        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({
          network: network ?? 'mainnet-beta',
          rpcUrlOverride: rpcUrl,
          env,
        })

        const result = await queryProgramAccounts({
          idl: data.idl as AnchorIDL | CodamaIDL,
          programId: data.programId,
          rpcUrl: resolvedRpc,
          cluster,
          input: { accountType, network, rpcUrl, dataSize, memcmp, fieldFilters, paginationKey, changedSinceSlot, limit, includeRaw },
        })

        const lines: string[] = [
          `# Program Data Query: ${data.projectName}`,
          `Program ID: \`${data.programId}\``,
          `Cluster: \`${result.cluster}\` | Slot: \`${result.slot}\` | RPC: \`${result.rpcMethod}\``,
          `Returned accounts: \`${result.count}\``,
          ...(result.paginationKey ? [`Next paginationKey: \`${result.paginationKey}\``] : []),
          ...(result.scanIncomplete
            ? [`Scan incomplete: stopped after ${result.rpcPages} RPC pages before collecting the requested number of matches. More matching accounts may exist; pass the paginationKey above to continue.`]
            : []),
          ...(result.truncated
            ? [`Truncated: the RPC matched ${result.totalMatched} accounts but only ${result.count} were returned (limit). There is no cursor on this RPC; narrow the filters to see the rest.`]
            : []),
          '',
          '**Filters applied:**',
        ]

        if (result.filtersApplied.length === 0) {
          lines.push('  - none')
        } else {
          for (const filter of result.filtersApplied) {
            if (filter.type === 'dataSize') {
              lines.push(`  - dataSize: \`${filter.dataSize}\``)
            } else {
              lines.push(`  - memcmp @ \`${filter.offset}\` from ${filter.source}: \`${filter.bytes}\``)
            }
          }
        }

        for (const account of result.accounts) {
          lines.push(
            '',
            `## \`${account.address}\``,
            `Type: ${account.accountType ? `\`${account.accountType}\`` : '_Unknown_'}`,
            `Owner: \`${account.owner}\``,
            `Lamports: \`${account.lamports}\` | Executable: \`${account.executable}\` | Rent epoch: \`${account.rentEpoch}\``,
          )
          if (account.parseError) {
            lines.push(`Parse error: ${account.parseError}`)
          }
          if (account.data) {
            lines.push('', 'Decoded data:', '```json', JSON.stringify(account.data, null, 2), '```')
          } else if (account.raw) {
            lines.push(`Raw (base64 preview): \`${account.raw.slice(0, 96)}${account.raw.length > 96 ? '...' : ''}\``)
          }
        }

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 10: simulate_transaction ──────────────────────────────────────────

  server.tool(
    'simulate_transaction',
    'Simulate a raw pre-built Solana transaction against the RPC without signing. ' +
    'Pass the wire transaction bytes as base64 (recommended) or base58. ' +
    'No IDL or projectId is required — useful when the transaction was built externally ' +
    '(e.g. with a custom 1-byte discriminator) and you need preflight validation. ' +
    'The blockhash is replaced at simulation time, so a stale one does not fail it. ' +
    'Returns success/failure, compute units consumed, and the raw RPC logs. An undecodable transaction or an RPC failure is reported as an error, not as a failed transaction.',
    simulateTransactionSchema,
    async ({ serializedTransaction, encoding, network, rpcUrl, includeDiffs }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.simulate_transaction })

        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({
          network: network ?? 'mainnet-beta',
          rpcUrlOverride: rpcUrl,
          env,
        })

        const diffs = await allowDiffs(includeDiffs)
        const result = await simulateRawTransaction(serializedTransaction, encoding, resolvedRpc, {
          strict: true,
          includeDiffs: diffs.include,
        })

        const lines = [
          ...balanceWarningLines(result.balanceChanges),
          `**Raw Transaction Simulation**`,
          '',
          `Result: ${result.success ? '\u2705 success' : '\u274c failure'}`,
          ...(result.computeUnits != null ? [`Compute units consumed: \`${result.computeUnits}\``] : []),
          `Cluster: \`${cluster}\` — \`${rpcUrlHost(resolvedRpc)}\``,
          '',
        ]
        if (!result.success) {
          lines.push('**Error:**', `Raw: ${JSON.stringify(result.err)}`)
        }
        if (diffs.include) lines.push(...renderBalanceChangesMarkdown(result.balanceChanges, result.balanceChangesUnavailableReason))
        if (diffs.limited) lines.push('', 'Balance changes skipped: diff rate limit (60/min) reached.')
        if (result.logs.length > 0) {
          lines.push('', '**RPC logs:**', ...result.logs.map((l) => `  ${l}`))
        }
        if (result.success) {
          lines.push('', 'Simulation passed — transaction can be signed and sent.')
        }

        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 11: get_squads_multisig ─────────────────────────────────────────────

  server.tool(
    'get_squads_multisig',
    'Read a Squads v4 multisig: members and their permissions (Initiate / Vote / Execute), threshold, time lock, ' +
    'the next transaction index, and the vault PDA address + SOL balance. Use it before propose_to_squads to learn the ' +
    'vault address (build inner instructions with it as authority) and to check that the proposing wallet is a member.',
    getSquadsMultisigSchema,
    async ({ multisig, vaultIndex, ephemeralSigners, network, rpcUrl }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.get_squads_multisig })
        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({ network: network ?? 'mainnet-beta', rpcUrlOverride: rpcUrl, env })
        const ms = await fetchSquadsMultisig(multisig, resolvedRpc)
        const vault = getSquadsVaultPda(multisig, vaultIndex ?? 0)
        const vaultInfo = await fetchAccountInfo(vault, resolvedRpc)
        const perm = (p: { initiate: boolean; vote: boolean; execute: boolean }) =>
          [p.initiate && 'Initiate', p.vote && 'Vote', p.execute && 'Execute'].filter(Boolean).join(', ') || 'none'
        const lines = [
          `**Squads multisig \`${multisig}\`** (${cluster})`,
          '',
          `Threshold: **${ms.threshold} of ${ms.members.length}**`,
          `Time lock: ${ms.timeLock}s`,
          `Last transaction index: ${ms.transactionIndex} (next proposal: ${ms.transactionIndex + 1n})`,
          `Config authority: \`${ms.configAuthority}\`${ms.configAuthority === '11111111111111111111111111111111' ? ' (autonomous)' : ' (controlled)'}`,
          '',
          `**Vault ${vaultIndex ?? 0}:** \`${vault}\` — ${vaultInfo ? `${vaultInfo.lamports / 1e9} SOL` : 'not funded yet (0 SOL)'}`,
          '',
          '**Members:**',
          ...ms.members.map((m) => `  - \`${m.key}\`: ${perm(m.permissions)}`),
          '',
          `Next: build the instructions with \`${vault}\` as the authority/owner/feePayer, then call propose_to_squads.`,
        ]
        if (ephemeralSigners) {
          lines.push(
            '',
            `**Ephemeral signers for the next proposal (#${ms.transactionIndex + 1n}):**`,
            ...getNextEphemeralSigners(multisig, ms.transactionIndex, ephemeralSigners).map((a, i) => `  - ${i}: \`${a}\``),
            'They change if another proposal is created first.',
          )
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Tool 12: propose_to_squads ───────────────────────────────────────────────

  server.tool(
    'propose_to_squads',
    'Turn instructions into a Squads v4 multisig PROPOSAL (vault transaction + proposal) instead of executing them. Pass ' +
    'the unsigned transaction from build_instruction (built with the multisig VAULT as authority — see get_squads_multisig) ' +
    'or raw instructions. Returns the unsigned member transaction(s), base58 + base64, that the `member` wallet signs: ' +
    'normally ONE; a large proposal goes through the Squads transaction buffer and returns several to send IN ORDER ' +
    '(inner message up to 10,128 bytes). Nothing moves until the multisig threshold approves and someone executes it in ' +
    'Squads. Checks membership/permissions and inner signers, preflights the inner instructions as the vault, and ' +
    'simulates the member transaction. Supports lookup tables, Squads ephemeral signers and Transaction v1.',
    proposeToSquadsSchema,
    async ({ multisig, member, transaction, encoding, instructions, vaultIndex, memo, autoApprove, draft, lookupTableAddresses, ephemeralSigners, txVersion, strategy, strict, network, rpcUrl }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.propose_to_squads })
        if (!transaction === !instructions) {
          return { isError: true, content: [{ type: 'text', text: 'Error: pass exactly one of `transaction` or `instructions`.' }] }
        }
        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({ network: network ?? 'mainnet-beta', rpcUrlOverride: rpcUrl, env })
        const txV1Disabled = isTxV1Disabled(env)
        if (txVersion === 'v1' && txV1Disabled) {
          return { isError: true, content: [{ type: 'text', text: 'Error: Transaction v1 is disabled on this server — use txVersion "auto" or "v0".' }] }
        }
        const decoded = transaction ? await decodeUnsignedTransaction(transaction, encoding ?? 'auto', resolvedRpc) : undefined
        const inner = decoded ? decoded.instructions : instructions!

        const proposal = await proposeToSquads({
          multisig, creator: member, instructions: inner, vaultIndex, vaultHint: decoded?.feePayer, memo, autoApprove, draft, ephemeralSigners, txV1Disabled,
          lookupTableAddresses: [...(lookupTableAddresses ?? []), ...(decoded?.lookupTableAddresses ?? [])],
          // txVersion caps the packet size: "v0" keeps every member transaction v0 (more of them when large).
          maxTxVersion: txVersion === 'v0' ? 'v0' : 'v1',
          strategy: strategy ?? 'auto',
          failOnInnerSimulation: strict === true,
          rpcUrl: resolvedRpc,
        })
        const composed = await composeTransaction({
          feePayer: member,
          instructions: proposal.instructions,
          rpcUrl: resolvedRpc,
          txVersion: proposal.recommendedTxVersion,
          ...(proposal.recommendedTxConfig ? { txConfig: proposal.recommendedTxConfig } : {}),
          txV1Disabled,
          encoding: 'base58',
        })
        const txs = composed.transactions
        if (proposal.strategy === 'single' && txs.length !== 1) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Error: the proposal does not fit in one ${proposal.recommendedTxVersion} transaction (~${proposal.memberTransactionBytes} bytes). Use strategy "auto" or "buffer", or pass lookupTableAddresses.` }],
          }
        }
        const inner_ = proposal.innerSimulation
        const multi = txs.length > 1
        const lines = [
          `**Squads proposal #${proposal.transactionIndex}** for multisig \`${multisig}\` (${cluster})`,
          '',
          `Vault ${proposal.vaultIndex}: \`${proposal.vault}\``,
          `Proposal: \`${proposal.proposalPda}\` — vault transaction \`${proposal.transactionPda}\``,
          `Approvals needed: ${proposal.threshold}${autoApprove ? ' (this run casts 1)' : ''} · time lock ${proposal.timeLock}s`,
          `Inner: ${proposal.innerInstructionCount} instruction(s), ${proposal.innerMessageBytes} bytes${proposal.lookupTableAddresses.length ? ` (${proposal.lookupTableAddresses.length} lookup table(s))` : ''}${proposal.ephemeralSigners.length ? `, ${proposal.ephemeralSigners.length} ephemeral signer(s)` : ''}`,
          `Route: ${proposal.strategy === 'buffer' ? `transaction buffer \`${proposal.buffer?.address}\` (${proposal.buffer?.chunks} chunk(s))` : 'single transaction'} — ${txs.length} member transaction(s), ${txs[0]?.wireFormat}`,
          `Inner preflight as vault: ${inner_ ? (inner_.success ? `✅ success${inner_.computeUnits != null ? ` (${inner_.computeUnits} CU)` : ''}` : `❌ ${JSON.stringify(inner_.err)}`) : 'skipped'}`,
          ...(proposal.warnings.length ? ['', '**Warnings:**', ...proposal.warnings.map((w) => `  - ${w}`)] : []),
          '',
          multi
            ? `**${txs.length} unsigned transactions — sign each with \`${member}\` and send them IN ORDER, waiting for each to confirm.**`
            : `**Unsigned transaction — sign with \`${member}\`**`,
          ...(txs[0]?.wireFormat === 'v1' ? ['Transaction v1: the signing wallet must support v1. Send with encoding base64 — RPC providers cap base58 at 1232 bytes.'] : []),
        ]
        txs.forEach((tx, i) => {
          const bytes = Math.round((tx.unsignedTransaction.length * 3) / 4)
          const sim = tx.simulation
            ? tx.simulation.success
              ? '✅ simulation success'
              : i > 0
                ? '⏳ simulation needs the earlier transactions to land first (expected)'
                : `❌ simulation ${JSON.stringify(tx.simulation.err)}`
            : 'simulation skipped'
          lines.push(
            '',
            `### ${multi ? `${i + 1}/${txs.length} — ` : ''}${tx.wireFormat}, ~${bytes} bytes · ${sim}`,
            'base58:', '```', tx.unsignedTransactionBase58 ?? '', '```',
            'base64:', '```', tx.unsignedTransaction, '```',
          )
        })
        lines.push('', 'After the last one lands, the proposal shows up in the Squads app for the other members to approve and execute.')
        if (inner_ && !inner_.success && inner_.logs.length) {
          lines.push('', '**Inner preflight logs:**', ...inner_.logs.slice(-15).map((l) => `  ${l}`))
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  server.tool(
    'inspect_entity',
    'Solana Explorer\'s decoded view of any Solana address or transaction signature (served by the official ' +
    'Solana Explorer MCP, explorer.solana.com/mcp). Accounts: token mints/accounts (Token-2022 extensions), stake, ' +
    'vote, nonce, lookup tables, cNFTs, and IDL-decoded program accounts. Programs: upgradeability and upgrade ' +
    'authority, VERIFIED-BUILD status (repo + hash), security.txt, IDL source, and whether the upgrade authority ' +
    'is a multisig — use it to vet a program before building against it. Signatures: slot, fee, status/error, ' +
    'signers, and instructions decoded via on-chain IDLs. Read-only.',
    {
      identifier: z.string().min(1).max(128).describe('Base58 account address (32 bytes) or transaction signature (64 bytes).'),
      cluster: z.enum(['mainnet-beta', 'devnet', 'testnet']).optional().describe('Default mainnet-beta.'),
    },
    async ({ identifier, cluster }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.inspect_entity })
        const result = await inspectSolanaEntity(identifier, cluster ?? 'mainnet-beta')
        return {
          content: [{
            type: 'text',
            text: `Source: Solana Explorer (${cluster ?? 'mainnet-beta'})\n\n` + JSON.stringify(result, null, 2),
          }],
        }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  server.tool(
    'ensure_token_accounts',
    'Check whether a wallet has its associated token accounts (ATAs) for up to ' + MAX_ENSURE_MINTS + ' mints, and get ONE unsigned ' +
      'transaction that creates the missing ones (idempotent, rent ≈ 0.002 SOL each, paid by feePayer). Use it before a swap or ' +
      'transfer into a token the wallet never held, or when a simulation fails with AccountNotInitialized on a token account. ' +
      'Token vs Token-2022 is detected from each mint. Nothing is created until the user signs and sends the transaction.',
    ensureTokenAccountsSchema,
    async ({ owner, mints, feePayer, network, rpcUrl, encoding }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.ensure_token_accounts })
        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({ network: network ?? 'mainnet-beta', rpcUrlOverride: rpcUrl, env })
        const { accounts, unknownMints } = await checkTokenAccounts(resolvedRpc, owner, mints)
        const missing = accounts.filter((a) => !a.exists)
        const lines = [
          `**Token accounts of \`${owner}\`** on \`${cluster}\``,
          '',
          ...accounts.map((a) => `- mint \`${a.mint}\` → ATA \`${a.ata}\` (${a.tokenProgram === TOKEN_2022_PROGRAM ? 'Token-2022' : 'Token'}): ${a.exists ? '✅ exists' : '❌ missing'}`),
          ...unknownMints.map((m) => `- \`${m}\`: ⚠️ not a mint on this cluster (wrong address or network?)`),
        ]
        if (missing.length === 0) {
          lines.push('', accounts.length ? 'All token accounts exist. Nothing to create.' : 'No valid mints given.')
          return { content: [{ type: 'text', text: lines.join('\n') }] }
        }
        const payer = feePayer ?? owner
        const built = await buildCreateAtasTransaction(payer, missing, resolvedRpc, encoding ?? 'base64')
        lines.push(
          '',
          `**Unsigned transaction creating ${missing.length} account(s)** (fee payer \`${payer}\`, ${built.encoding}):`,
          `\`${built.serializedTransaction}\``,
          '',
          `Embedded blockhash: \`${built.recentBlockhash}\`. Sign and send it, then build the swap/transfer. ` +
            'Or skip this step: build_instruction prepends these creates automatically when the ATA is one of the instruction accounts.',
        )
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      } catch (err: any) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── read_docs: the website documentation, for agents ─────────────────────────

  server.tool(
    'read_docs',
    'Read the Orquestra documentation (the same pages as orquestra.dev/docs): REST API reference (programs, build, simulate & explain, accounts & PDAs, flows), MCP tools, signing, flows, Squads. No arguments → index of pages and their sections. { query } → matching sections. { page } → a whole page; add { section } to get one section only (keeps the answer short).',
    readDocsSchema,
    async ({ page, section, query }) => {
      incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.read_docs })
      if (query && !page) {
        const hits = searchDocs(query)
        if (!hits.length) return { content: [{ type: 'text', text: `No documentation section matches "${query}". Call read_docs with no arguments for the index.` }] }
        const lines = [`# Docs matching "${query}"`, '']
        for (const h of hits) lines.push(`- **${h.slug}** › ${h.heading || '(intro)'} — ${h.snippet}`)
        lines.push('', 'Read one with read_docs { page: "<slug>", section: "<heading>" }.')
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      }
      if (!page) return { content: [{ type: 'text', text: docsIndexText() }] }
      const doc = findDocPage(page)
      if (!doc) {
        return { isError: true, content: [{ type: 'text', text: `Unknown page "${page}". Pages: ${listDocPages().map((p) => p.slug).join(', ')}` }] }
      }
      if (section) {
        const sec = findSection(doc, section)
        if (!sec) {
          const heads = splitSections(doc.content).filter((s) => s.heading).map((s) => s.heading)
          return { isError: true, content: [{ type: 'text', text: `No section "${section}" on ${doc.slug}. Sections: ${heads.join(' · ')}` }] }
        }
        return { content: [{ type: 'text', text: absolutizeLinks(`# ${doc.title} › ${sec.heading}\n\nSource: ${DOCS_SITE}${doc.path}\n\n${sec.body}\n`) }] }
      }
      return { content: [{ type: 'text', text: docPageText(doc) }] }
    },
  )

  // Same pages as MCP resources, for clients that browse resources.
  for (const doc of listDocPages()) {
    server.registerResource(
      `docs-${doc.slug.replace(/\//g, '-')}`,
      `${DOCS_RESOURCE_PREFIX}${doc.slug}`,
      { title: doc.title, description: doc.description, mimeType: 'text/markdown' },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: docPageText(doc) }] }),
    )
  }

  server.tool(
    'explain_transaction',
    'Explain an unsigned Solana transaction BEFORE anyone signs it. Decodes legacy / v0 (lookup tables resolved) / v1 ' +
      'transactions, labels every instruction (System, Token, Token-2022, ATA, ComputeBudget, Memo, BPF Loader built in; ' +
      'other programs via public Orquestra IDLs), simulates it (no signature needed) and returns balance changes, inner ' +
      'instructions (CPI), a decoded program error, per-program provenance and risk signals (token approvals, authority ' +
      'changes, account closes to third parties, owner changes, unknown programs, unverified IDLs, high-value outflows). ' +
      'If the response starts with a ⚠️ warning, SHOW IT TO THE USER and get explicit confirmation before any signing. ' +
      'Instruction names from unverified IDLs are labels only, never proof of safety. Limited to 5 calls per minute.',
    explainTransactionSchema,
    async ({ serializedTransaction, encoding, network, rpcUrl, includeSimulation, includeDiffs, vetPrograms }) => {
      try {
        incrementEvent(env.DB, ctx, { eventType: EVENT_TYPE.mcp, toolId: MCP_TOOL.explain_transaction })
        const allowed = await consumeRateLimit(env.CACHE, clientId, { limit: 5, windowSec: 60, prefix: 'rl:explain' }, waitUntil)
        if (!allowed) {
          return { isError: true, content: [{ type: 'text', text: 'Rate limit exceeded: explain_transaction allows 5 calls per minute. Retry in 60s.' }] }
        }
        const { rpcUrl: resolvedRpc, cluster } = resolveSolanaRpcUrl({
          network: network ?? 'mainnet-beta',
          rpcUrlOverride: rpcUrl,
          env,
        })
        const diffs = includeSimulation !== false ? await allowDiffs(includeDiffs !== false) : { include: false, limited: false }
        const result = await explainTransaction(serializedTransaction, encoding ?? 'auto', {
          rpcUrl: resolvedRpc,
          cluster: cluster === 'custom' ? null : cluster,
          includeSimulation: includeSimulation !== false,
          includeDiffs: diffs.include,
          diffRateLimited: diffs.limited,
          vetPrograms: vetPrograms === true,
          inspect: inspectSolanaEntity,
          resolveIdl: async (programId) => {
            const f = await fetchIDLByProgramId(programId, env)
            return f ? { idl: f.idl, idlSource: f.idlSource, stale: !!f.idlStaleness, projectName: f.projectName } : null
          },
        })
        const summary = {
          riskLevel: result.risk.level,
          signingWarning: result.signingWarning,
          simulationSuccess: result.simulation.success,
          decodedError: result.decodedError,
          instructions: result.instructions.map((ix) => ({ index: ix.index, programId: ix.programId, name: ix.name, nameTrust: ix.nameTrust })),
        }
        return {
          content: [
            { type: 'text', text: renderExplainMarkdown(result) },
            { type: 'text', text: '```json\n' + JSON.stringify(summary, null, 2) + '\n```' },
          ],
        }
      } catch (err: any) {
        if (err instanceof TxDecodeError) return { isError: true, content: [{ type: 'text', text: `Invalid transaction: ${err.message}` }] }
        return { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] }
      }
    },
  )

  // ── Flow Engine: find/run published flows, author/test/publish new ones ──────
  registerFlowTools(server, env, ctx, clientId)

  return server
}

// ── Request handler ───────────────────────────────────────────────────────────

/**
 * Handle an incoming request for the MCP endpoint.
 * Call in the worker's fetch handler when pathname starts with "/mcp".
 *
 * Uses WebStandardStreamableHTTPServerTransport in stateless mode
 * (no sessionIdGenerator) so no Durable Objects or auth tokens are needed.
 * A fresh transport + server instance per request — correct for stateless Workers.
 */
export async function handleMcpRequest(
  request: Request,
  env: Bindings,
  ctx: ExecutionContext,
): Promise<Response> {
  // Read optional scope key from the X-Scope-Key header
  const scopeKey = request.headers.get('X-Scope-Key') ?? undefined
  const server = createServer(env, ctx, scopeKey, clientIdentifier(request.headers))

  const transport = new WebStandardStreamableHTTPServerTransport({
    // No sessionIdGenerator → stateless mode: no session headers, no auth requirement
    sessionIdGenerator: undefined,
    enableJsonResponse: false,
  })

  await server.connect(transport)
  return transport.handleRequest(request)
}

// ── Codama v2 list_instructions renderer ─────────────────────────────────────

function renderCodamaV2Instructions(idl: CodamaV2IDL): string[] {
  const parts = buildCodamaV2SummaryParts(idl)
  const out: string[] = [
    `IDL: Codama spec ${parts.specVersion ?? '2'}. Integers are raw (fixed-point amounts: raw = value × base^scale); u64/u128 may be passed as strings.`,
    '',
  ]
  for (const ix of parts.instructions) {
    out.push(`## ${ix.name}`)
    if (ix.status && ix.status.lifecycle !== 'live') out.push(`> Status: ${ix.status.lifecycle}${ix.status.message ? ` — ${ix.status.message}` : ''}`)
    if (ix.docs.length) out.push(`> ${ix.docs.join(' ')}`)
    if (ix.intent) out.push(`Intent: ${ix.intent}`)
    out.push('')
    if (ix.args.length) {
      out.push('**Arguments:**')
      for (const a of ix.args as any[]) {
        const notes: string[] = []
        if (!a.required) notes.push('optional')
        if (a.source === 'extraArgument') notes.push('extra argument, not serialized')
        if (a.fixedPoint) notes.push(`fixed-point raw integer: value = raw / ${a.fixedPoint.base}^${a.fixedPoint.scale}${a.fixedPoint.unit ? ` ${a.fixedPoint.unit}` : ''}`)
        else if (a.unit) notes.push(`unit: ${a.unit}`)
        if (a.dateTime) notes.push(`timestamp, ${a.dateTime.ticksPerSecond} ticks/s`)
        if (a.duration) notes.push(`duration, ${a.duration.ticksPerSecond} ticks/s`)
        if (a.defaultValue) notes.push(`default: ${a.defaultValue}`)
        if (a.resolver) notes.push(`custom resolver "${a.resolver.name}" — you must pass it`)
        if (a.valueLabels?.length) notes.push(`labels: ${a.valueLabels.map((l: any) => `${JSON.stringify(l.value)}=${l.label}`).join(', ')}`)
        out.push(`  - \`${a.name}\`: ${a.type}${notes.length ? ` (${notes.join('; ')})` : ''}`)
        if (a.fields?.length) for (const f of a.fields) out.push(`    - \`${f.name}\`: ${f.type}`)
      }
      out.push('')
    }
    if (ix.accounts.length) {
      out.push('**Accounts:**')
      for (const acc of ix.accounts as any[]) {
        const flags = [
          acc.isMut ? 'writable' : 'readonly',
          acc.signer === 'either' ? 'signer: either' : acc.isSigner ? 'signer' : '',
          acc.isOptional ? 'optional' : '',
          acc.default ? `auto: ${acc.default}` : '',
          acc.resolver ? `custom resolver "${acc.resolver.name}" — you must pass it` : '',
        ].filter(Boolean).join(', ')
        out.push(`  - \`${acc.name}\` [${flags}]`)
      }
      out.push('')
    }
    if (ix.remainingAccounts.length) {
      out.push('**Named remaining accounts** (pass in `namedRemainingAccounts`):')
      for (const r of ix.remainingAccounts as any[]) {
        out.push(`  - \`${r.name}\` [${[r.isWritable ? 'writable' : 'readonly', r.isSigner ? 'signer' : '', r.isOptional ? 'optional' : 'required'].filter(Boolean).join(', ')}]`)
      }
      out.push('')
    }
    if (ix.returnData) out.push(`**Returns:** ${ix.returnData} (decoded by simulate_instruction)`, '')
  }
  return out
}
