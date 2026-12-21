import axios from 'axios'
import type { CustomApiEndpointInput } from '@shared/types'

const API_BASE = import.meta.env.VITE_API_URL || 'https://api.orquestra.dev/api'

const api = axios.create({
  baseURL: API_BASE,
  headers: {
    'Content-Type': 'application/json',
  },
})

// Attach token to every request
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token')
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

// Handle 401 responses and errors
api.interceptors.response.use(
  (res) => res,
  (err) => {
    const status = err.response?.status
    const message = err.response?.data?.error || err.response?.data?.details?.join(', ') || err.message
    
    // Only show toast for non-401 errors (401 redirects to home)
    if (status !== 401) {
      // Store the error message for toast display
      err.toastMessage = message
    }
    
    if (status === 401) {
      localStorage.removeItem('token')
      localStorage.removeItem('user')
      window.location.href = '/'
    }
    return Promise.reject(err)
  }
)

// ─── Auth ────────────────────────────────────────────

export function getGitHubLoginUrl(): string {
  const base = import.meta.env.VITE_WORKER_URL || 'https://api.orquestra.dev'
  return `${base}/auth/github`
}

export async function fetchCurrentUser() {
  const base = import.meta.env.VITE_WORKER_URL || 'https://api.orquestra.dev'
  const token = localStorage.getItem('token')
  const res = await axios.get(`${base}/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  return res.data.user
}

// ─── Updates ─────────────────────────────────────────

export async function listUpdates(params?: { page?: number; limit?: number; project_id?: string }) {
  const res = await api.get('/updates', { params })
  return res.data
}

// ─── Projects ────────────────────────────────────────

export async function listProjects(params?: {
  page?: number
  limit?: number
  search?: string
  sort?: 'active' | 'recent' | 'new'
  verified?: 1 | 0
  has_ai_docs?: 1 | 0
  /** 'false' includes manually uploaded (no on-chain IDL) projects, which are hidden by default. */
  secure?: 'false'
  /** 'user' shows ONLY manually uploaded (no on-chain IDL) projects. */
  uploaded?: 'user'
}) {
  const res = await api.get('/projects', { params })
  return res.data
}

export async function getMyProjects() {
  const res = await api.get('/projects/mine')
  return res.data.projects
}

export async function getProject(projectId: string) {
  const res = await api.get(`/projects/${projectId}`)
  return res.data.project
}

export async function getProjectByProgramId(programId: string) {
  // The project page is where manually uploaded (no on-chain IDL) programs are shown WITH a prominent
  // warning, so it opts in with secure=false; discovery and MCP keep hiding them by default.
  const res = await api.get(`/projects/by-program/${programId}`, { params: { secure: 'false' } })
  return res.data.project
}

export async function updateProject(projectId: string, data: {
  name?: string
  description?: string
  isPublic?: boolean
  socials?: Record<string, string>
}) {
  const res = await api.put(`/projects/${projectId}`, data)
  return res.data
}

// ─── IDL ─────────────────────────────────────────────

export interface ProgramCheck {
  programId: string
  status: 'found' | 'absent' | 'unreadable'
  source?: 'anchor' | 'pmp'
  name?: string | null
  instructionCount?: number
  alreadyListed?: { projectId: string; name: string } | null
}

/** One-shot on-chain lookup: does this program already publish its own IDL? */
export async function checkProgram(programId: string): Promise<ProgramCheck> {
  const res = await api.post('/idl/check-program', { programId })
  return res.data
}

/** Omit `idl` to import the program's on-chain IDL; send `idl` for a manual (unverified) upload. */
export async function uploadIDL(data: {
  name?: string
  description?: string
  programId: string
  idl?: any
  cpiMd?: string
  isPublic?: boolean
}) {
  const res = await api.post('/idl/upload', data)
  return res.data
}


export interface IdlInspection {
  kind: 'anchor' | 'codama-v1' | 'codama-v2'
  standard: 'anchor' | 'codama'
  specVersion: string | null
  valid: boolean
  programName: string | null
  version: string | null
  instructionCount: number
  accountCount: number
  errorCount: number
  errors: string[]
  warnings: string[]
}

/** Detects the IDL format (Anchor / Codama v1 / Codama v2) and validates it without storing anything. */
export async function inspectIDL(idl: unknown): Promise<IdlInspection> {
  const res = await api.post('/idl/inspect', { idl })
  return res.data
}

export async function updateIDL(projectId: string, data: { idl: any; cpiMd?: string }) {
  const res = await api.put(`/idl/${projectId}`, data)
  return res.data
}


// ─── Instructions & Transactions ─────────────────────

export async function listInstructions(projectId: string) {
  const res = await api.get(`/${projectId}/instructions`)
  return res.data
}


export async function buildTransaction(
  projectId: string,
  instructionName: string,
  data: {
    accounts: Record<string, string>
    args: Record<string, any>
    feePayer: string
    recentBlockhash?: string
    network?: string
    rpcUrl?: string
    simulate?: boolean
    encoding?: 'base58' | 'base64'
    /** Codama v2 only: named remaining-account groups (group name → pubkeys). */
    namedRemainingAccounts?: Record<string, string[]>
  }
) {
  // Same opt-in as the project page: the UI shows the manual-IDL warning next to this builder.
  const res = await api.post(`/${projectId}/instructions/${instructionName}/build`, data, { params: { secure: 'false' } })
  return res.data
}

// ─── Accounts / Errors / Events / Types ──────────────

export async function getAccounts(projectId: string) {
  const res = await api.get(`/${projectId}/accounts`)
  return res.data
}

export async function getErrors(projectId: string) {
  const res = await api.get(`/${projectId}/errors`)
  return res.data
}

export async function getEvents(projectId: string) {
  const res = await api.get(`/${projectId}/events`)
  return res.data
}


// ─── Documentation ───────────────────────────────────

export async function getDocs(
  projectId: string,
  format: 'json' | 'md' = 'json',
  options?: { refresh?: boolean }
) {
  const res = await api.get(`/${projectId}/docs`, {
    params: {
      format,
      ...(options?.refresh ? { refresh: '1' } : {}),
    },
  })
  return res.data
}

export async function updateDocs(projectId: string, docs: string) {
  const res = await api.put(`/${projectId}/docs`, { docs })
  return res.data
}

export async function resetDocs(projectId: string) {
  const res = await api.delete(`/${projectId}/docs`)
  return res.data
}

// ─── AI Analysis ─────────────────────────────────────

export interface AIAnalysisResponse {
  analysis: {
    id: string
    projectId: string
    idlVersionId: string | null
    idlVersion?: number | null
    shortDescription: string | null
    detailedAnalysis: {
      summary?: string
      tags?: string[]
      instructionCount?: number
      accountCount?: number
      errorCount?: number
      eventCount?: number
      capabilities?: string[]
      keyInstructions?: Array<{ name: string; purpose: string }>
      accountsOverview?: string[]
      risks?: string[]
      integrationNotes?: string[]
    } | null
    modelUsed: string | null
    generatedAt: string | null
    createdAt: string
  } | null
  message?: string
}

export async function getAIAnalysis(projectId: string) {
  const res = await api.get(`/projects/${projectId}/ai-analysis`)
  return res.data as AIAnalysisResponse
}

export async function regenerateAIAnalysis(projectId: string) {
  const res = await api.post(`/projects/${projectId}/ai-analysis/regenerate`)
  return res.data as AIAnalysisResponse
}

// ─── Known Addresses ─────────────────────────────────

export async function listKnownAddresses(projectId: string) {
  const res = await api.get(`/${projectId}/addresses`)
  return res.data.addresses
}

export async function addKnownAddress(projectId: string, data: { label: string; address: string; description?: string }) {
  const res = await api.post(`/${projectId}/addresses`, data)
  return res.data
}


export async function deleteKnownAddress(projectId: string, addressId: string) {
  const res = await api.delete(`/${projectId}/addresses/${addressId}`)
  return res.data
}

// ─── External API Endpoint Documentation ─────────────

export async function listCustomApiEndpoints(projectId: string) {
  const res = await api.get(`/${projectId}/external-apis`)
  return res.data.endpoints
}

export async function addCustomApiEndpoint(projectId: string, data: CustomApiEndpointInput) {
  const res = await api.post(`/${projectId}/external-apis`, data)
  return res.data
}

export async function updateCustomApiEndpoint(projectId: string, endpointId: string, data: Partial<CustomApiEndpointInput>) {
  const res = await api.put(`/${projectId}/external-apis/${endpointId}`, data)
  return res.data
}

export async function deleteCustomApiEndpoint(projectId: string, endpointId: string) {
  const res = await api.delete(`/${projectId}/external-apis/${endpointId}`)
  return res.data
}

// ─── Project Deletion ────────────────────────────────

export async function deleteProject(projectId: string, confirmName: string) {
  const res = await api.delete(`/idl/${projectId}`, { data: { confirmName } })
  return res.data
}

// ─── API Keys ────────────────────────────────────────

export async function listAPIKeys(projectId: string) {
  const res = await api.get(`/projects/${projectId}/keys`)
  return res.data.keys
}

export async function createAPIKey(projectId: string, expiresInDays?: number) {
  const res = await api.post(`/projects/${projectId}/keys`, { expiresInDays })
  return res.data
}

export async function deleteAPIKey(projectId: string, keyId: string) {
  const res = await api.delete(`/projects/${projectId}/keys/${keyId}`)
  return res.data
}


// ─── PDA Derivation ──────────────────────────────────

export async function listPdaAccounts(projectId: string) {
  const res = await api.get(`/${projectId}/pda`)
  return res.data
}

export async function derivePda(
  projectId: string,
  data: {
    instruction: string
    account: string
    seedValues: Record<string, any>
  }
) {
  const res = await api.post(`/${projectId}/pda/derive`, data)
  return res.data
}

// ─── Account Data (On-chain Parsing) ─────────────────

export interface ParsedAccountResponse {
  address: string
  accountType: string | null
  programId: string
  lamports: number
  executable: boolean
  rentEpoch: number
  cluster: string
  slot: number
  /** Decoded field values. null when account type could not be matched. */
  data: Record<string, unknown> | null
  /** Raw account data as base64. Always present. */
  raw: string
  /** Set when parsing failed but the account was found. */
  parseError?: string
}

export async function fetchAccountData(
  projectId: string,
  address: string,
  network: string = 'mainnet-beta',
): Promise<ParsedAccountResponse> {
  const res = await api.get(`/${projectId}/pda/fetch/${address}`, {
    params: { network },
  })
  return res.data
}

// ─── Program Account Query ───────────────────────────

export interface ProgramAccountQueryRequest {
  accountType?: string
  network?: string
  rpcUrl?: string
  dataSize?: number
  memcmp?: Array<{ offset: number; bytes: string }>
  fieldFilters?: Array<{ field: string; bytes: string }>
  limit?: number
  paginationKey?: string
  changedSinceSlot?: number
  includeRaw?: boolean
}

export interface ProgramAccountQueryResponse {
  projectId: string
  programId: string
  cluster: string
  slot: number
  paginationKey: string | null
  rpcMethod: 'getProgramAccounts' | 'getProgramAccountsV2'
  filtersApplied: Array<
    | { type: 'dataSize'; dataSize: number }
    | { type: 'memcmp'; offset: number; bytes: string; source: string }
  >
  count: number
  accounts: Array<{
    address: string
    lamports: number
    owner: string
    executable: boolean
    rentEpoch: number
    accountType: string | null
    data: Record<string, unknown> | null
    raw?: string
    parseError?: string
  }>
}

export async function queryProgramAccounts(
  projectId: string,
  data: ProgramAccountQueryRequest,
): Promise<ProgramAccountQueryResponse> {
  const res = await api.post(`/${projectId}/program-accounts/query`, data)
  return res.data
}

// ─── Analytics ───────────────────────────────────────

export interface PublicStats {
  total_users: number
  total_projects: number
  total_known_addresses: number
}

export interface DailyApiEntry {
  date: number
  total: number
}

export interface DailyMcpEntry {
  date: number
  tool_id: number
  total: number
}

export interface TopProgram {
  project_id: string
  name: string | null
  total: number
}

export interface PlatformStats {
  total_programs: number
  programs_with_idl: number
  verified_programs: number
  programs_with_idl_and_verified: number
  workflow_runs_total: number
  idl_versions_total: number
  catalog_programs_with_idl: number
}

export interface AllTimeTotals {
  api: number
  mcp: number
}

export interface AdminAnalytics {
  daily_api: DailyApiEntry[]
  daily_mcp: DailyMcpEntry[]
  top_programs: TopProgram[]
  totals_alltime: AllTimeTotals
  platform: PlatformStats
}

export async function getPublicStats(): Promise<PublicStats> {
  const res = await api.get('/stats')
  return res.data
}

export async function getAdminAnalytics(): Promise<AdminAnalytics> {
  const workerBase = import.meta.env.VITE_WORKER_URL || 'https://api.orquestra.dev'
  const res = await axios.get(`${workerBase}/api/admin/analytics`)
  return res.data
}

// ─── Program Lists ───────────────────────────────────

export interface ProgramList {
  id: string
  user_id: string
  name: string
  description: string | null
  is_default: boolean
  scope_key: string
  item_count: number
  created_at: string
  updated_at: string
}

export interface ProgramListItem {
  item_id: string
  added_at: string
  project_id: string
  name: string
  description: string | null
  program_id: string
  is_public: boolean
  updated_at: string
  username?: string | null
  avatar_url?: string | null
}

export async function getLists(): Promise<ProgramList[]> {
  const res = await api.get('/lists')
  return res.data.lists
}

export async function createList(name: string, description?: string): Promise<ProgramList> {
  const res = await api.post('/lists', { name, description })
  return res.data.list
}

export async function updateList(id: string, data: { name?: string; description?: string }) {
  const res = await api.put(`/lists/${id}`, data)
  return res.data
}

export async function deleteList(id: string) {
  const res = await api.delete(`/lists/${id}`)
  return res.data
}

export async function getListItems(listId: string): Promise<ProgramListItem[]> {
  const res = await api.get(`/lists/${listId}/items`)
  return res.data.items
}

export async function addToList(listId: string, projectId: string) {
  const res = await api.post(`/lists/${listId}/items`, { projectId })
  return res.data
}

export async function addToDefaultList(projectId: string) {
  const res = await api.post('/lists/default/items', { projectId })
  return res.data
}

export async function removeFromList(listId: string, projectId: string) {
  const res = await api.delete(`/lists/${listId}/items/${projectId}`)
  return res.data
}

export async function regenerateScopeKey(listId: string): Promise<{ scope_key: string }> {
  const res = await api.post(`/lists/${listId}/scope-key`)
  return res.data
}

// ─── Sync Dashboard ──────────────────────────────────────────────────────────

export interface SyncRun {
  id: string
  started_at: string
  completed_at: string | null
  total_checked: number | null
  total_programs: number | null
  updated_count: number | null
  unchanged_count: number | null
  skipped_count: number | null
  error_count: number | null
  trigger: 'cron' | 'manual'
  status: 'running' | 'complete' | 'partial'
}

export interface SyncUpdate {
  id: string
  project_id: string
  program_id: string
  program_name: string | null
  project_name: string | null
  old_version: number | null
  new_version: number
  old_hash: string | null
  new_hash: string
  detected_at: string
}

export interface DiscoveredProgram {
  id: string
  name: string
  program_id: string
  created_at: string
  category: string | null
  tags: string | null
}

export async function getSyncStatus(): Promise<{ run: SyncRun | null; updated_today: number; verified_count: number }> {
  const res = await api.get('/admin/sync/status')
  return res.data
}

export async function getSyncHistory(params?: {
  page?: number
  limit?: number
}): Promise<{
  updates: SyncUpdate[]
  pagination: { page: number; limit: number; total: number; totalPages: number }
}> {
  const res = await api.get('/admin/sync/history', { params })
  return res.data
}

export async function getDiscoveryFeed(params?: {
  days?: number
  limit?: number
}): Promise<{ programs: DiscoveredProgram[]; days: number }> {
  const res = await api.get('/admin/sync/discovery', { params })
  return res.data
}


export interface CandidateStats {
  total: number
  pending: number
  has_idl: number
  no_idl: number
}

export async function getCandidateStats(): Promise<{ stats: CandidateStats }> {
  const res = await api.get('/admin/sync/candidates')
  return res.data
}

export interface ScanMetadata {
  programs_found: number
  queued: number
  skipped: number
  scanned_at: string
}

export async function getScanMetadata(): Promise<{ metadata: ScanMetadata | null }> {
  const res = await api.get('/admin/sync/scan-metadata')
  return res.data
}

export interface VerifiedBuildTotal {
  total: number
  fetched_at: string
  source: string
  cached?: boolean
  stale?: boolean
}

export async function getVerifiedBuildTotal(): Promise<VerifiedBuildTotal> {
  const res = await api.get('/admin/sync/verified-build-total')
  return res.data
}

export interface PipelineHealthCheck {
  name: string
  ok: boolean
  severity: 'warn' | 'critical'
  detail: string
  value?: number
}

export interface PipelineHealth {
  status: 'ok' | 'degraded' | 'critical'
  checkedAt: string
  checks: PipelineHealthCheck[]
  remediations: string[]
  cached?: boolean
}

export async function getPipelineHealth(fresh = false): Promise<PipelineHealth> {
  const res = await api.get('/admin/sync/pipeline-health', { params: fresh ? { fresh: 1 } : undefined })
  return res.data
}



export interface ProgramMetrics {
  program_id: string
  tx_count_7d: number
  unique_users_7d: number
  fees_sol_7d: number
  compute_units_7d: number
  compass_name: string | null
  compass_labels: string | null  // JSON array string
  fetched_at: string
}

export async function getProgramMetrics(programId: string): Promise<ProgramMetrics | null> {
  const res = await api.get(`/admin/sync/program-metrics/${programId}`)
  return res.data.metrics
}

// ─── Flow Engine ───────────────────────────────────────
// Flow routes live at the worker root (/flows), not under /api — same
// pattern as auth above: a plain axios call against VITE_WORKER_URL rather
// than the `api` instance (whose baseURL already includes /api).

export interface FlowMeta {
  slug: string
  name: string
  description?: string
  intent: string
  protocol?: string
  programs?: string[]
  networks?: string[]
}

export interface FlowSummary {
  slug: string
  intent: string
  protocol: string | null
  tier: string
  meta: FlowMeta
  inputs: Record<string, { type: string; description?: string }>
  outputs: Record<string, { type: string; description?: string }>
  iconUrl?: string | null
}

export async function listFlows(params?: { q?: string; intent?: string; protocol?: string; limit?: number }): Promise<FlowSummary[]> {
  const base = import.meta.env.VITE_WORKER_URL || 'https://api.orquestra.dev'
  const res = await axios.get(`${base}/flows`, { params })
  return res.data.flows ?? []
}

export interface FlowRunResponse {
  ok: boolean
  watermark?: string
  outputs?: Record<string, unknown>
  kind?: string
  reason?: string
  nodeId?: string | null
  partialOutputs?: Record<string, unknown>
}

/**
 * Runs a published flow's estimate (resolve accounts, build, compose, simulate; nothing is signed or sent).
 * Never throws on 4xx/5xx: a failed run is a normal result with `ok: false`, `reason` and the failing node.
 */
export async function runFlowEstimate(
  slug: string,
  body: { inputs: Record<string, unknown>; network?: string; txVersion?: 'legacy' | 'v0' | 'v1' },
): Promise<{ status: number; ms: number; data: FlowRunResponse }> {
  const base = import.meta.env.VITE_WORKER_URL || 'https://api.orquestra.dev'
  const t0 = performance.now()
  const res = await axios.post(`${base}/flows/${encodeURIComponent(slug)}/estimate`, body, { validateStatus: () => true })
  const data: FlowRunResponse =
    res.data && typeof res.data === 'object' && 'ok' in res.data
      ? res.data
      : { ok: false, reason: typeof res.data?.error === 'string' ? res.data.error : `Request failed (${res.status})` }
  return { status: res.status, ms: Math.round(performance.now() - t0), data }
}

// ─── Transaction explain / simulator ─────────────────
// Mirrors ExplainResult in packages/worker/src/services/tx-explainer.ts (kept loose: display only).

export type ExplainRiskLevel = 'low' | 'medium' | 'high' | 'unknown'
export type ExplainNameTrust = 'builtin' | 'verified' | 'unverified'

export interface ExplainedInstruction {
  index: number
  stackHeight?: number
  programId: string
  programName: string | null
  name: string | null
  decoded: boolean
  decoder: 'builtin' | 'anchor' | 'codama' | 'codama-v2' | null
  nameTrust: ExplainNameTrust | null
  args: Record<string, unknown> | null
  accounts: Array<{ name?: string; pubkey: string; isSigner: boolean; isWritable: boolean }>
  dataBase64: string
  idlSource?: string | null
  decodeError?: string
}

export interface ExplainWarning {
  code: string
  severity: 'info' | 'warning' | 'critical'
  message: string
}

export interface ExplainBalanceChanges {
  feeLamports: string
  feeExact: boolean
  sol: Array<{
    address: string
    preLamports: string
    postLamports: string
    deltaLamports: string
    netDeltaLamports: string
    netDeltaSol: string
    isSigner: boolean
    isFeePayer: boolean
  }>
  tokens: Array<{
    address: string
    mint: string
    owner: string
    programId: string
    preAmount: string
    postAmount: string
    rawDelta: string
    uiDelta: string | null
    decimals: number | null
    ownerIsSigner: boolean
    isNative: boolean
    confidential: boolean
  }>
  createdAccounts: Array<{ address: string; owner: string; lamports: string; space: number }>
  closedAccounts: Array<{ address: string; previousOwner: string; lamports: string }>
  ownerChanges: Array<{ address: string; from: string; to: string }>
  truncated: boolean
  approximate: boolean
  slotGap: number | null
  warnings: ExplainWarning[]
}

export interface ExplainResult {
  version: 'legacy' | 0 | 1 | string | number
  encoding: string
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
  cpiPrograms: Array<{ instructionIndex: number; programId: string; depth: number }> | null
  programs: Array<{
    programId: string
    programName: string | null
    source: 'builtin' | 'idl' | 'unknown'
    idlSource?: string | null
    nameTrust: ExplainNameTrust | null
    vetting?: { status: 'ok' | 'timeout' | 'error' | 'skipped'; summary?: Record<string, unknown>; error?: string }
  }>
  simulation: {
    ran: boolean
    success: boolean | null
    err: unknown | null
    logs: string[]
    unitsConsumed: number | null
    unavailableReason?: string
  }
  balanceChanges: ExplainBalanceChanges | null
  balanceChangesUnavailableReason?: string
  decodedError: { code: number; name: string; msg: string } | null
  decodedErrorContext: { instructionIndex: number | null; programId: string | null; viaCpi: boolean; customCode: number | null } | null
  risk: { level: ExplainRiskLevel; signals: Array<{ code: string; severity: 'info' | 'low' | 'medium' | 'high'; message: string; instructionIndex?: number }> }
  warnings: ExplainWarning[]
  signingWarning: string | null
}

export interface ExplainRequest {
  serializedTransaction: string
  encoding?: 'auto' | 'base64' | 'base58'
  network?: 'mainnet-beta' | 'devnet' | 'testnet'
  includeSimulation?: boolean
  includeDiffs?: boolean
  vetPrograms?: boolean
}

/** POST /api/tx/explain — 5 calls/min per IP. Never throws on HTTP errors: returns { ok: false, error }. */
export async function explainTransaction(
  body: ExplainRequest,
): Promise<{ ok: true; ms: number; data: ExplainResult } | { ok: false; ms: number; status: number; error: string }> {
  const base = import.meta.env.VITE_WORKER_URL || 'https://api.orquestra.dev'
  const t0 = performance.now()
  try {
    const res = await axios.post(`${base}/api/tx/explain`, body, { validateStatus: () => true })
    const ms = Math.round(performance.now() - t0)
    if (res.status >= 200 && res.status < 300) return { ok: true, ms, data: res.data as ExplainResult }
    const error =
      res.status === 429
        ? 'Rate limit: 5 explains per minute. Wait a moment and try again.'
        : typeof res.data?.error === 'string'
          ? res.data.error
          : `Request failed (${res.status})`
    return { ok: false, ms, status: res.status, error }
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), status: 0, error: e instanceof Error ? e.message : 'Network error' }
  }
}
