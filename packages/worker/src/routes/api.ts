import { Hono } from 'hono'
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth'
import { buildRateLimit, explainRateLimit, consumeRateLimit, clientIdentifier, DIFF_RATE_LIMIT } from '../middleware/rate-limit'
import { invalidateCache } from '../middleware/cache'
import { getInstruction, detectIDLFormat } from '../services/idl-parser'
import type { AnchorIDL, CodamaIDL } from '../services/idl-parser'
import { buildTransaction, validateBuildRequest, simulateRawTransaction, setBlockhashCacheDisabled, InvalidTransactionError, SimulationRpcError } from '../services/tx-builder'
import { resolveSolanaRpcUrl, rpcUrlHost, fetchAccountInfo, RpcUrlNotAllowedError } from '../utils/solana-rpc'
import { derivePda, deriveCodamaPda, PdaSeedError } from '../services/pda'
import { isCodamaV2 } from '../services/codama-v2/detect'
import type { CodamaV2IDL } from '../services/codama-v2/types'
import { derivePdaV2 } from '../services/codama-v2/pda'
import { decodeAccountV2, detectAccountV2, valueLabelsFor } from '../services/codama-v2/accounts'
import { MissingInputError } from '../services/codama-v2/instructions'
import { rootCtx } from '../services/codama-v2/codec'
import { detectAccountType, deserializeAccountData, detectCodamaAccountType, deserializeCodamaAccountData } from '../services/account-parser'
import { queryProgramAccounts, normalizeProgramAccountsQuery, ProgramAccountsQueryError } from '../services/program-accounts'
import { generateDocumentation } from '../services/doc-generator'
import { PROGRAM_ACCOUNTS_SELECTOR_ERROR, hasProgramAccountsSelector, validatePdaRequest } from '../services/validation'
import { fetchAnchorIDLFromChain } from '../services/idl-fetcher'
import { searchProjects } from '../services/search'
import { autoSeedCategory } from '../services/program-auto-detect'
import { getInstructionSummary, getPublicIdlSummary, readIdlSummaryCache, writeIdlSummaryCache } from '../services/idl-summary'
import { generateId } from '../utils/id'
import { getVisibleProject } from '../services/project-visibility'
import { deleteProjectIdlCache } from '../services/idl-cache'
import { validateTxOptions, TxOptionError } from '../services/tx-v1'
import { idlProvenance, provenanceBanner, latestIdlSource, NOT_MANUAL_IDL_SQL, parseSecure, SECURE_FALSE_HINT } from '../services/idl-provenance'
import { rpcErrorResponse } from '../middleware/error-handler'
import { getIdlStaleness } from '../services/idl-staleness'
import { explainTransaction } from '../services/tx-explainer'
import { TxDecodeError } from '../services/tx-decode'
import { fetchIDLByProgramId } from '../services/idl-fetch'
import { inspectSolanaEntity } from '../services/solana-explorer'
import bs58 from 'bs58'

function isBase58Pubkey(value: string): boolean {
  try {
    return bs58.decode(value).length === 32
  } catch {
    return false
  }
}

function getCurrentTimestamp(): string {
  return new Date().toISOString()
}

const CUSTOM_API_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
type CustomApiMethod = (typeof CUSTOM_API_METHODS)[number]
type CustomApiParameter = { name: string; description: string; required?: boolean }
type CustomApiInput = {
  name?: string
  method?: string
  url?: string
  purpose?: string
  parameters?: CustomApiParameter[]
  exampleRequest?: string
  responseNotes?: string
  authNotes?: string
}
type CustomApiRow = {
  id: string
  project_id: string
  name: string
  method: CustomApiMethod
  url: string
  purpose: string
  parameters_json: string | null
  example_request: string | null
  response_notes: string | null
  auth_notes: string | null
  created_at: string
  updated_at: string
}

function isAllowedCustomApiUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:') return true
    if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return true
  } catch {
    return false
  }
  return false
}

function containsLikelySecret(value: string): boolean {
  const withoutPlaceholders = value.replace(/<[^>\n]{1,80}>/g, '<placeholder>')
  const patterns = [
    /\bBearer\s+(?!<placeholder>)[A-Za-z0-9._~+/=-]{24,}/i,
    /\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*(?!<placeholder>)[A-Za-z0-9._~+/=-]{16,}/i,
    /\bsk-[A-Za-z0-9]{20,}\b/i,
    /\b[A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/,
  ]
  return patterns.some((pattern) => pattern.test(withoutPlaceholders))
}

function validateCustomApiInput(body: CustomApiInput, partial = false): { ok: true; data: CustomApiInput } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be an object' }
  }

  const requiredFields: Array<keyof CustomApiInput> = ['name', 'method', 'url', 'purpose']
  if (!partial) {
    for (const field of requiredFields) {
      if (!body[field] || typeof body[field] !== 'string') {
        return { ok: false, error: `Missing required field: ${field}` }
      }
    }
  }

  if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim().length === 0 || body.name.length > 120)) {
    return { ok: false, error: 'Name is required and must be 120 characters or less' }
  }
  if (body.method !== undefined) {
    if (typeof body.method !== 'string') {
      return { ok: false, error: 'Method must be one of GET, POST, PUT, PATCH, DELETE' }
    }
    const method = body.method.toUpperCase()
    if (!CUSTOM_API_METHODS.includes(method as CustomApiMethod)) {
      return { ok: false, error: 'Method must be one of GET, POST, PUT, PATCH, DELETE' }
    }
    body.method = method
  }
  if (body.url !== undefined && (typeof body.url !== 'string' || body.url.length > 2048 || !isAllowedCustomApiUrl(body.url))) {
    return { ok: false, error: 'URL must be https:// or local http://localhost/127.0.0.1 and 2048 characters or less' }
  }
  if (body.purpose !== undefined && (typeof body.purpose !== 'string' || body.purpose.trim().length === 0 || body.purpose.length > 1000)) {
    return { ok: false, error: 'Purpose is required and must be 1000 characters or less' }
  }
  if (body.exampleRequest !== undefined && (typeof body.exampleRequest !== 'string' || body.exampleRequest.length > 5000)) {
    return { ok: false, error: 'Example request must be 5000 characters or less' }
  }
  if (body.responseNotes !== undefined && (typeof body.responseNotes !== 'string' || body.responseNotes.length > 5000)) {
    return { ok: false, error: 'Response notes must be 5000 characters or less' }
  }
  if (body.authNotes !== undefined) {
    if (typeof body.authNotes !== 'string' || body.authNotes.length > 1000) {
      return { ok: false, error: 'Auth notes must be 1000 characters or less' }
    }
    if (containsLikelySecret(body.authNotes)) {
      return { ok: false, error: 'Auth notes must use placeholders like Bearer <API_KEY>; do not store real secrets' }
    }
  }
  if (body.parameters !== undefined) {
    if (!Array.isArray(body.parameters) || body.parameters.length > 25) {
      return { ok: false, error: 'Parameters must be an array with at most 25 entries' }
    }
    for (const param of body.parameters) {
      if (!param || typeof param.name !== 'string' || param.name.trim().length === 0 || param.name.length > 120) {
        return { ok: false, error: 'Each parameter needs a name of 120 characters or less' }
      }
      if (typeof param.description !== 'string' || param.description.trim().length === 0 || param.description.length > 1000) {
        return { ok: false, error: 'Each parameter needs a description of 1000 characters or less' }
      }
    }
  }

  return { ok: true, data: body }
}

function parseCustomApiParameters(value: string | null): CustomApiParameter[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function serializeCustomApiRow(row: CustomApiRow) {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    method: row.method,
    url: row.url,
    purpose: row.purpose,
    parameters: parseCustomApiParameters(row.parameters_json),
    example_request: row.example_request,
    response_notes: row.response_notes,
    auth_notes: row.auth_notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

type Env = {
  Variables: Record<string, unknown>
  Bindings: {
    DB: any
    IDLS: any
    CACHE: any
    SOLANA_RPC_URL: string
    SOLANA_MAINNET_RPC_URL?: string
    SOLANA_DEVNET_RPC_URL?: string
    SOLANA_TESTNET_RPC_URL?: string
    API_BASE_URL: string
  }
}

const app = new Hono<Env>()

// ── Public Stats ──────────────────────────────────────

app.get('/stats', async (c) => {
  const db = c.env.DB
  try {
    const [usersRes, projectsRes, addressesRes] = await db.batch([
      db.prepare('SELECT COUNT(*) as count FROM users WHERE id != ?').bind('system'),
      db.prepare('SELECT COUNT(*) as count FROM projects WHERE is_public = 1'),
      db.prepare('SELECT COUNT(*) as count FROM known_addresses'),
    ])
    return c.json({
      total_users: ((usersRes?.results?.[0] as any)?.count as number) ?? 0,
      total_projects: ((projectsRes?.results?.[0] as any)?.count as number) ?? 0,
      total_known_addresses: ((addressesRes?.results?.[0] as any)?.count as number) ?? 0,
    })
  } catch {
    return c.json({ error: 'Failed to fetch stats' }, 500)
  }
})

// List on-chain IDL update log entries (detected by daily cron)
app.get('/updates', async (c) => {
  const rawPage = parseInt(c.req.query('page') || '1', 10)
  const rawLimit = parseInt(c.req.query('limit') || '20', 10)
  const projectId = c.req.query('project_id') || ''
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20
  const offset = (page - 1) * limit

  try {
    const db = c.env?.DB

    const whereParts: string[] = []
    const params: (string | number)[] = []

    if (projectId) {
      whereParts.push('ul.project_id = ?')
      params.push(projectId)
    }

    const where = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''

    const countResult = await db!
      .prepare(`SELECT COUNT(*) as count FROM update_logs ul ${where}`)
      .bind(...params)
      .first() as { count: number } | null

    const total = countResult?.count || 0

    const updates = await db!
      .prepare(
        `SELECT ul.id, ul.project_id, ul.program_id, ul.program_name,
                ul.old_version, ul.new_version, ul.old_hash, ul.new_hash, ul.detected_at
         FROM update_logs ul
         ${where}
         ORDER BY ul.detected_at DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, limit, offset)
      .all()

    return c.json({
      updates: updates?.results || [],
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    console.error('Updates list error:', err)
    return c.json({ error: 'Failed to list updates' }, 500)
  }
})

// List all public projects (+ user's private projects if authenticated)
// Uses full-text search with relevance ranking
app.get('/projects', optionalAuthMiddleware, async (c) => {
  const userId = c.get('userId') as string | undefined

  const rawPage = parseInt(c.req.query('page') || '1', 10)
  const rawLimit = parseInt(c.req.query('limit') || '20', 10)
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20
  const offset = (page - 1) * limit

  const rawSearch = c.req.query('search') || ''
  if (rawSearch.length > 100) {
    return c.json({ error: 'Search term too long (max 100 characters)' }, 400)
  }

  const sort = c.req.query('sort') || 'active'
  const verifiedOnly = c.req.query('verified') === '1'
  const hasAiDocs = c.req.query('has_ai_docs') === '1'
  // Manually uploaded IDLs (no on-chain IDL) are hidden unless the caller passes secure=false.
  const hideManual = parseSecure(c.req.query('secure'))
  // uploaded=user → ONLY manually uploaded (no on-chain IDL) projects; implies they are shown.
  const onlyManual = c.req.query('uploaded') === 'user'
  const filters = { verified: verifiedOnly, has_ai_docs: hasAiDocs, includeManual: !hideManual, onlyManual }

  try {
    const db = c.env.DB

    if (rawSearch) {
      // Use FTS for search queries — pass filters through
      const { results, total } = await searchProjects(db, rawSearch, limit, offset, userId, filters)
      return c.json({
        projects: results,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        search: {
          query: rawSearch,
          relevance_ranked: true,
        },
      })
    } else {
      // Browse mode: dynamic SQL with sort + filter support
      const orderBy = sort === 'recent' ? 'p.updated_at DESC'
        : sort === 'new' ? 'p.created_at DESC'
        : /* active (default) */ 'COALESCE(pm.unique_users_7d, 0) DESC, COALESCE(pm.tx_count_7d, 0) DESC, p.updated_at DESC'

      const whereParts: string[] = []
      const bindParams: any[] = []

      if (userId) {
        whereParts.push('(p.is_public = 1 OR p.user_id = ?)')
        bindParams.push(userId)
      } else {
        whereParts.push('p.is_public = 1')
      }
      if (verifiedOnly) whereParts.push('p.is_verified = 1')
      if (hasAiDocs) whereParts.push('aa.short_description IS NOT NULL')
      if (onlyManual) whereParts.push(`NOT (${NOT_MANUAL_IDL_SQL})`)
      else if (hideManual) whereParts.push(NOT_MANUAL_IDL_SQL)

      const whereClause = `WHERE ${whereParts.join(' AND ')}`

      const selectSQL = `
        SELECT
          p.id, p.name, p.description, p.program_id, p.is_public, p.updated_at, p.is_verified,
          u.username, u.avatar_url,
          COALESCE(pc.category, '') AS category,
          COALESCE(pc.tags, '') AS tags,
          COALESCE(pc.aliases, '') AS aliases,
          pc.icon_url, pc.website, pc.source AS category_source,
          pm.unique_users_7d, pm.tx_count_7d, pm.fees_sol_7d,
          CASE WHEN aa.short_description IS NOT NULL THEN 1 ELSE 0 END AS has_ai_docs
        FROM projects p
        JOIN users u ON p.user_id = u.id
        LEFT JOIN program_categories pc ON pc.project_id = p.id
        LEFT JOIN program_metrics pm ON p.program_id = pm.program_id
        LEFT JOIN ai_analyses aa ON aa.project_id = p.id
        ${whereClause}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `

      const countSQL = `
        SELECT COUNT(*) AS count
        FROM projects p
        LEFT JOIN ai_analyses aa ON aa.project_id = p.id
        ${whereClause}
      `

      // Single D1 round trip for list + count
      const [results, countRes] = await db.batch([
        db.prepare(selectSQL).bind(...bindParams, limit, offset),
        db.prepare(countSQL).bind(...bindParams),
      ])
      const total = Number((countRes?.results?.[0] as any)?.count ?? 0)

      return c.json({
        projects: results?.results || [],
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      })
    }
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    console.error('Projects list error:', err)
    return c.json({ error: 'Failed to list projects' }, 500)
  }
})

// Get user's own projects
app.get('/projects/mine', authMiddleware, async (c) => {
  const userId = c.get('userId') as string

  try {
    const db = c.env?.DB
    const results = await db
      ?.prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC')
      .bind(userId)
      .all()

    return c.json({ projects: results?.results || [] })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to list projects' }, 500)
  }
})

// Get project by Solana program ID (auto-fetch from chain if not found)
app.get('/projects/by-program/:programId', optionalAuthMiddleware, async (c) => {
  const programId = c.req.param('programId')
  const userId = c.get('userId') as string | undefined

  try {
    const db = c.env?.DB

    // Look up by program_id (globally unique)
    const project = await db
      ?.prepare(
        'SELECT p.*, u.username, u.avatar_url FROM projects p LEFT JOIN users u ON p.user_id = u.id WHERE p.program_id = ?'
      )
      .bind(programId)
      .first()

    if (project) {
      // Check access
      if (!project.is_public && project.user_id !== userId) {
        return c.json({ error: 'Access denied' }, 403)
      }

      // Manual-IDL projects are not discoverable by program ID unless secure=false (or the caller owns it).
      if (parseSecure(c.req.query('secure')) && project.user_id !== userId && (await latestIdlSource(db, project.id as string)) === 'manual') {
        return c.json({ error: SECURE_FALSE_HINT, code: 'MANUAL_IDL_HIDDEN' }, 404)
      }

      // Enrich with version, socials, category/icon, owner info (same as GET /projects/:projectId)
      const [latestIdlResult, socialsResult, categoryResult] = await Promise.all([
        db
          ?.prepare(
            'SELECT id, version, created_at, idl_source FROM idl_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1'
          )
          .bind(project.id)
          .first(),
        db
          ?.prepare('SELECT twitter, discord, telegram, github, website FROM project_socials WHERE project_id = ?')
          .bind(project.id)
          .first(),
        db
          ?.prepare('SELECT category, tags, icon_url, website, twitter, discord, source FROM program_categories WHERE project_id = ?')
          .bind(project.id)
          .first() as Promise<
          | { category?: string; tags?: string; icon_url?: string | null; website?: string | null; twitter?: string | null; discord?: string | null; source?: string }
          | undefined
        >,
      ])

      let apiKeyCount = 0
      if (project.user_id === userId) {
        const keyCount = await db
          ?.prepare('SELECT COUNT(*) as count FROM api_keys WHERE project_id = ?')
          .bind(project.id)
          .first()
        apiKeyCount = (keyCount as any)?.count || 0
      }

      return c.json({
        project: {
          ...project,
          latestVersion: latestIdlResult?.version || 0,
          latestVersionDate: latestIdlResult?.created_at,
          // Where the IDL came from; `notice` is non-null for manually uploaded (unverified) IDLs.
          provenance: idlProvenance((latestIdlResult as any)?.idl_source),
          // Non-null when the program was upgraded after this (non-syncable) IDL was stored.
          idlStaleness: await getIdlStaleness(c.env?.CACHE, db, project.id as string),
          socials: {
            website: (socialsResult as any)?.website || categoryResult?.website || null,
            twitter: (socialsResult as any)?.twitter || categoryResult?.twitter || null,
            discord: (socialsResult as any)?.discord || categoryResult?.discord || null,
            telegram: (socialsResult as any)?.telegram || null,
            github: (socialsResult as any)?.github || null,
          },
          category: categoryResult?.category || null,
          categoryTags: categoryResult?.tags ? categoryResult.tags.split(',').filter(Boolean) : [],
          iconUrl: categoryResult?.icon_url || null,
          isVerifiedIdentity: categoryResult?.source === 'helius',
          apiKeyCount,
          isOwner: project.user_id === userId,
        },
      })
    }

    // Not found in DB — try fetching IDL from Solana on-chain
    const rpcUrl = c.env?.SOLANA_MAINNET_RPC_URL || c.env?.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com'
    const fetchResult = await fetchAnchorIDLFromChain(programId, rpcUrl)

    if (!fetchResult) {
      return c.json({ error: 'Program not found on-chain or does not have an Anchor IDL' }, 404)
    }

    // Auto-create "system" project
    const projectId = generateId()
    const now = getCurrentTimestamp()
    const idlName = fetchResult.idl.name || fetchResult.idl.metadata?.name || programId.slice(0, 8)

    await db
      ?.prepare(
        'INSERT INTO projects (id, user_id, name, description, program_id, is_public, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(projectId, 'system', idlName, `Auto-imported from Solana on-chain IDL`, programId, 1, now, now)
      .run()

    // Store IDL version
    const versionId = generateId()
    await db
      ?.prepare(
        'INSERT INTO idl_versions (id, project_id, idl_json, version, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(versionId, projectId, fetchResult.idlJson, 1, now)
      .run()

    // Auto-detect and seed category if known program
    await autoSeedCategory(db, projectId, idlName)

    // Cache IDL in KV
    const kv = c.env?.IDLS
    if (kv) {
      await kv.put(`idl:${projectId}:latest`, fetchResult.idlJson, { expirationTtl: 86400 * 30 })
    }
    // Generate and cache docs
    const apiBaseUrl = c.env?.API_BASE_URL || 'http://localhost:8787'
    const docs = generateDocumentation(fetchResult.idl, programId, apiBaseUrl, projectId, null)
    if (c.env?.CACHE) {
      await c.env.CACHE.put(`docs:${projectId}`, docs.full, { expirationTtl: 604800 })
    }
    try {
      await writeIdlSummaryCache({
        kv,
        projectId,
        programId,
        version: 1,
        idl: fetchResult.idl,
        docs,
      })
    } catch (err) {
      console.error('[api] Failed to cache IDL summary:', err)
    }

    return c.json({
      project: {
        id: projectId,
        user_id: 'system',
        name: idlName,
        description: 'Auto-imported from Solana on-chain IDL',
        program_id: programId,
        is_public: 1,
        created_at: now,
        updated_at: now,
        username: null,
        avatar_url: null,
        latestVersion: 1,
        latestVersionDate: now,
        socials: {},
        apiKeyCount: 0,
        isOwner: false,
      },
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to look up program', details: (err as Error).message }, 500)
  }
})

// Get project details
app.get('/projects/:projectId', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string | undefined

  try {
    const db = c.env?.DB

    if (!db) {
      return c.json({ error: 'Project not found' }, 404)
    }

    // Batch related queries for performance — single round-trip to D1
    const [projectRes, latestIdlRes, socialsRes, categoryRes] = await db.batch([
      db
        .prepare(
          'SELECT p.*, u.username, u.avatar_url FROM projects p JOIN users u ON p.user_id = u.id WHERE p.id = ?'
        )
        .bind(projectId),
      db
        .prepare(
          'SELECT id, version, created_at, idl_source FROM idl_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1'
        )
        .bind(projectId),
      db
        .prepare('SELECT twitter, discord, telegram, github, website FROM project_socials WHERE project_id = ?')
        .bind(projectId),
      db
        .prepare('SELECT category, tags, icon_url, website, twitter, discord, source FROM program_categories WHERE project_id = ?')
        .bind(projectId),
    ])
    const latestIdlResult = latestIdlRes?.results?.[0] as { version?: number; created_at?: string; idl_source?: string | null } | undefined
    const socialsResult = socialsRes?.results?.[0]
    const categoryResult = categoryRes?.results?.[0] as
      | { category?: string; tags?: string; icon_url?: string | null; website?: string | null; twitter?: string | null; discord?: string | null; source?: string }
      | undefined

    const project = projectRes?.results?.[0] as any

    if (!project) {
      return c.json({ error: 'Project not found' }, 404)
    }

    // Check access
    if (!project.is_public && project.user_id !== userId) {
      return c.json({ error: 'Access denied' }, 403)
    }

    // API key count only for owner (conditional query avoids unnecessary work)
    let apiKeyCount = 0
    if (project.user_id === userId) {
      const keyCount = await db
        ?.prepare('SELECT COUNT(*) as count FROM api_keys WHERE project_id = ?')
        .bind(projectId)
        .first()
      apiKeyCount = (keyCount as any)?.count || 0
    }

    return c.json({
      project: {
        ...project,
        latestVersion: latestIdlResult?.version || 0,
        latestVersionDate: latestIdlResult?.created_at,
        provenance: idlProvenance((latestIdlResult as any)?.idl_source),
        idlStaleness: await getIdlStaleness(c.env?.CACHE, db, projectId),
        // Owner-edited project_socials wins per-field; Helius-verified data
        // (program_categories, from services/helius-identity.ts) fills in
        // whatever the owner hasn't set themselves.
        socials: {
          website: socialsResult?.website || categoryResult?.website || null,
          twitter: socialsResult?.twitter || categoryResult?.twitter || null,
          discord: socialsResult?.discord || categoryResult?.discord || null,
          telegram: socialsResult?.telegram || null,
          github: socialsResult?.github || null,
        },
        category: categoryResult?.category || null,
        categoryTags: categoryResult?.tags ? categoryResult.tags.split(',').filter(Boolean) : [],
        iconUrl: categoryResult?.icon_url || null,
        isVerifiedIdentity: categoryResult?.source === 'helius',
        apiKeyCount,
        isOwner: project.user_id === userId,
      },
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get project' }, 500)
  }
})

// Update project metadata
app.put('/projects/:projectId', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string

  try {
    const body = await c.req.json<{
      name?: string
      description?: string
      isPublic?: boolean
      socials?: {
        twitter?: string
        discord?: string
        telegram?: string
        github?: string
        website?: string
      }
    }>()

    const db = c.env?.DB

    // Check ownership
    const project = await db
      ?.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
      .bind(projectId, userId)
      .first()

    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    const now = getCurrentTimestamp()

    // Update project fields
    const updates: string[] = []
    const values: any[] = []

    if (body.name !== undefined) { updates.push('name = ?'); values.push(body.name) }
    if (body.description !== undefined) { updates.push('description = ?'); values.push(body.description) }
    if (body.isPublic !== undefined) { updates.push('is_public = ?'); values.push(body.isPublic ? 1 : 0) }
    updates.push('updated_at = ?')
    values.push(now)
    values.push(projectId)

    if (updates.length > 1) {
      await db?.prepare(`UPDATE projects SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run()
    }

    // Update socials
    if (body.socials) {
      const s = body.socials
      await db
        ?.prepare(
          'UPDATE project_socials SET twitter = COALESCE(?, twitter), discord = COALESCE(?, discord), telegram = COALESCE(?, telegram), github = COALESCE(?, github), website = COALESCE(?, website), updated_at = ? WHERE project_id = ?'
        )
        .bind(s.twitter || null, s.discord || null, s.telegram || null, s.github || null, s.website || null, now, projectId)
        .run()
    }

    // Invalidate cached responses for this project. The per-project read
    // prefixes matter when `isPublic` flips to false: without them the IDL
    // responses stay in the edge cache (s-maxage=60) after the project is
    // private, still answering anonymous callers.
    await invalidateCache(c.env?.CACHE, [
      `api:/api/projects/${projectId}`,
      `api:/api/projects?`,
      `api:/api/${projectId}/`,
      `api:/project/${projectId}/`,
      `projects:`,
    ])

    // A project turned private must not leave its IDL sitting in the KV cache
    // that the public read paths consult.
    if (body.isPublic === false) {
      await deleteProjectIdlCache(c.env?.IDLS, c.env?.DB, projectId)
    }

    return c.json({ message: 'Project updated', projectId })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to update project' }, 500)
  }
})

// ── API Key Management ────────────────────────────────

// List API keys for project
app.get('/projects/:projectId/keys', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string

  try {
    const db = c.env?.DB

    // Check ownership
    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    const keys = await db
      ?.prepare('SELECT id, key, last_used, created_at, expires_at FROM api_keys WHERE project_id = ?')
      .bind(projectId)
      .all()

    // Mask keys (show only last 8 chars)
    const maskedKeys = (keys?.results || []).map((k: any) => ({
      ...k,
      key: `${'*'.repeat(24)}${k.key.slice(-8)}`,
      fullKey: undefined,
    }))

    return c.json({ keys: maskedKeys })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to list API keys' }, 500)
  }
})

// Create API key
app.post('/projects/:projectId/keys', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string

  try {
    const body: { expiresInDays?: number } = await c.req.json<{ expiresInDays?: number }>().catch(() => ({}))

    const db = c.env?.DB

    // Check ownership
    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    // Generate API key
    const keyBytes = new Uint8Array(32)
    crypto.getRandomValues(keyBytes)
    const apiKey = `b58_${Array.from(keyBytes).map(b => b.toString(16).padStart(2, '0')).join('')}`

    const keyId = generateId()
    const now = getCurrentTimestamp()
    const expiresAt = body.expiresInDays
      ? new Date(Date.now() + body.expiresInDays * 86400000).toISOString()
      : null

    await db
      ?.prepare(
        'INSERT INTO api_keys (id, project_id, key, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(keyId, projectId, apiKey, now, expiresAt)
      .run()

    return c.json({
      id: keyId,
      key: apiKey, // Only shown once on creation
      createdAt: now,
      expiresAt,
      message: 'Store this key securely. It will not be shown again.',
    }, 201)
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to create API key' }, 500)
  }
})

// Delete API key
app.delete('/projects/:projectId/keys/:keyId', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const keyId = c.req.param('keyId')
  const userId = c.get('userId') as string

  try {
    const db = c.env?.DB

    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    await db?.prepare('DELETE FROM api_keys WHERE id = ? AND project_id = ?').bind(keyId, projectId).run()

    return c.json({ message: 'API key deleted' })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to delete API key' }, 500)
  }
})

// Rotate API key
app.post('/projects/:projectId/keys/:keyId/rotate', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const keyId = c.req.param('keyId')
  const userId = c.get('userId') as string

  try {
    const db = c.env?.DB

    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    const existingKey = await db?.prepare('SELECT id FROM api_keys WHERE id = ? AND project_id = ?').bind(keyId, projectId).first()
    if (!existingKey) {
      return c.json({ error: 'API key not found' }, 404)
    }

    const keyBytes = new Uint8Array(32)
    crypto.getRandomValues(keyBytes)
    const newApiKey = `b58_${Array.from(keyBytes).map(b => b.toString(16).padStart(2, '0')).join('')}`

    await db?.prepare('UPDATE api_keys SET key_value = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .bind(newApiKey, getCurrentTimestamp(), keyId, projectId)
      .run()

    return c.json({
      id: keyId,
      key: newApiKey,
      message: 'API key rotated successfully. Store the new key — it will not be shown again.'
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to rotate API key' }, 500)
  }
})

// ── Public API Endpoints ────────────────────────────────

// Helper: Get project IDL
//
// Visibility is resolved from the DB BEFORE the cache is read. The previous
// ordering checked `is_public` only on the DB fallback, so any private IDL that
// had been warmed into KV was served to anonymous callers for the life of the
// cache entry. `getVisibleProject` also gives us the owner exception, so a user
// can still reach their own private project.
async function getProjectIDL(
  db: any,
  kv: any,
  projectId: string,
  userId?: string,
): Promise<{ idl: AnchorIDL; programId: string } | null> {
  const project = await getVisibleProject(db, projectId, userId)
  if (!project) return null

  if (kv) {
    const cached = await kv.get(`idl:${projectId}:latest`)
    if (cached) {
      return { idl: JSON.parse(cached), programId: project.program_id }
    }
  }

  // Fall back to DB
  const result = await db
    ?.prepare(
      'SELECT iv.idl_json, iv.cpi_md FROM idl_versions iv WHERE iv.project_id = ? ORDER BY iv.version DESC LIMIT 1'
    )
    .bind(projectId)
    .first()

  if (!result) return null

  return {
    idl: JSON.parse(result.idl_json as string),
    programId: project.program_id,
  }
}

// List instructions for project
app.get('/:projectId/instructions', async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const summary = await getPublicIdlSummary({ db: c.env?.DB, kv: c.env?.IDLS, projectId })
    if (!summary) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    return c.json({
      projectId,
      programName: summary.programName,
      programId: summary.programId,
      idlStandard: summary.idlStandard,
      idlSpecVersion: summary.idlSpecVersion ?? null,
      instructions: summary.instructions,
      provenance: idlProvenance(await latestIdlSource(c.env?.DB, projectId)),
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to list instructions' }, 500)
  }
})

// Get specific instruction detail
app.get('/:projectId/instructions/:name', async (c) => {
  const projectId = c.req.param('projectId')
  const instructionName = c.req.param('name')

  try {
    const summary = await getPublicIdlSummary({ db: c.env?.DB, kv: c.env?.IDLS, projectId })
    if (!summary) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    const instruction = getInstructionSummary(summary, instructionName)
    if (!instruction) {
      return c.json({ error: `Instruction "${instructionName}" not found` }, 404)
    }

    return c.json({
      projectId,
      programId: summary.programId,
      instruction,
      provenance: idlProvenance(await latestIdlSource(c.env?.DB, projectId)),
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get instruction' }, 500)
  }
})

// Build transaction
// Defaults: `network` omitted → mainnet-beta RPC for blockhash. For devnet programs always pass `network: "devnet"` or `rpcUrl`, or supply `recentBlockhash` from your RPC.
app.post('/:projectId/instructions/:name/build', buildRateLimit, optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const instructionName = c.req.param('name')

  try {
    const body = await c.req.json<{
      accounts: Record<string, string>
      args: Record<string, any>
      feePayer: string
      recentBlockhash?: string
      /** Default true. Set false to allow building from a manually uploaded (no on-chain IDL) project. */
      secure?: boolean | string
      /** Cluster name, or full https RPC URL (same rules as MCP build_instruction). */
      network?: string
      /** Overrides cluster-derived RPC when set (e.g. Helius URL with API key). */
      rpcUrl?: string
      /** Run simulateTransaction on the same RPC after building (no wallet). */
      simulate?: boolean
      /** Default true: prepend idempotent create-ATA instructions for a signer's missing ATAs. */
      ensureAtas?: boolean
      /** Encoding for serializedTransaction in the response. Defaults to 'base58' ('base64' for v1). Use 'base64' for the modern Solana standard. */
      encoding?: 'base58' | 'base64'
      /** OPTIONAL transaction format: 'legacy' (default) | 'v0' | 'v1' (Transaction v1, SIMD-0385). */
      txVersion?: string
      /** OPTIONAL, v1 only: { priorityFeeLamports?, computeUnitLimit?, loadedAccountsDataSizeLimit?, heapSize? }. */
      txConfig?: Record<string, unknown>
      /** OPTIONAL extra account metas appended after the instruction's accounts. */
      remainingAccounts?: Array<{ pubkey: string; isSigner?: boolean; isWritable?: boolean }>
      /** OPTIONAL, Codama v2 only: named remaining-account groups declared by the instruction. */
      namedRemainingAccounts?: Record<string, Array<string | { pubkey: string; isSigner?: boolean; isWritable?: boolean }>>
      /** OPTIONAL, with simulate: also return balance changes (SOL / tokens / created / closed). Default false. */
      includeDiffs?: boolean
    }>()

    if (!body.accounts || !body.args || !body.feePayer) {
      return c.json({ error: 'Missing required fields: accounts, args, feePayer' }, 400)
    }
    if (body.remainingAccounts !== undefined) {
      const bad = !Array.isArray(body.remainingAccounts)
        ? 'remainingAccounts must be an array'
        : body.remainingAccounts
            .map((m, i) =>
              !m || typeof m.pubkey !== 'string' || !isBase58Pubkey(m.pubkey)
                ? `remainingAccounts[${i}].pubkey must be a base58 public key`
                : (m.isSigner !== undefined && typeof m.isSigner !== 'boolean') || (m.isWritable !== undefined && typeof m.isWritable !== 'boolean')
                  ? `remainingAccounts[${i}].isSigner / isWritable must be booleans`
                  : null,
            )
            .find(Boolean)
      if (bad) return c.json({ error: bad }, 400)
    }

    // Opt-in only: omitted → unchanged legacy behavior. Bad combos / kill switch → 400.
    const tx = validateTxOptions({ txVersion: body.txVersion, txConfig: body.txConfig, env: c.env as any })

    const data = await getProjectIDL(c.env?.DB, c.env?.IDLS, projectId, c.get('userId') as string | undefined)
    if (!data) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    // Manually uploaded IDLs (no on-chain IDL) can't be used to build transactions unless the
    // caller opts in with `secure: false` (body) / ?secure=false, or owns the project.
    if (parseSecure(body.secure ?? c.req.query('secure'))) {
      const callerId = c.get('userId') as string | undefined
      const manual = (await latestIdlSource(c.env?.DB, projectId)) === 'manual'
      const ownerRow = manual && callerId
        ? await c.env?.DB?.prepare('SELECT 1 AS x FROM projects WHERE id = ? AND user_id = ?').bind(projectId, callerId).first()
        : null
      if (manual && !ownerRow) {
        return c.json({ error: SECURE_FALSE_HINT, code: 'MANUAL_IDL_BLOCKED' }, 403)
      }
    }

    // Codama IDLs (v1 and v2) are validated inside buildTransaction against their own
    // instruction model; the Anchor pre-validation below only understands Anchor IDLs.
    const isCodama = detectIDLFormat(data.idl as unknown) === 'codama' || isCodamaV2(data.idl)
    if (isCodama && isCodamaV2(data.idl) && (c.env as any)?.CODAMA_V2_DISABLED === '1') {
      return c.json({ error: 'Codama v2 IDLs are temporarily disabled', code: 'CODAMA_V2_DISABLED' }, 503)
    }
    if (!isCodama) {
      const ix = getInstruction(data.idl, instructionName)
      if (!ix) {
        return c.json({ error: `Instruction "${instructionName}" not found` }, 404)
      }

      // Validate request
      const validation = validateBuildRequest(ix, body.accounts, body.args, data.idl.types)
      if (!validation.valid) {
        return c.json({ error: 'Invalid build request', details: validation.errors }, 400)
      }
    }

    const { rpcUrl, cluster } = resolveSolanaRpcUrl({
      network: body.network ?? 'mainnet',
      rpcUrlOverride: body.rpcUrl,
      env: c.env,
    })

    setBlockhashCacheDisabled((c.env as any)?.BLOCKHASH_CACHE_DISABLED === '1')
    const diffs = body.simulate === true ? await allowDiffs(c, body.includeDiffs === true) : { include: false, limited: false }
    const result = await buildTransaction(
      data.idl,
      instructionName,
      {
        accounts: body.accounts,
        args: body.args,
        feePayer: body.feePayer,
        recentBlockhash: body.recentBlockhash,
        simulate: body.simulate,
        encoding: body.encoding,
        txVersion: tx.txVersion,
        txConfig: tx.txConfig,
        ...(body.ensureAtas === false ? { ensureAtas: false } : {}),
        ...(Array.isArray(body.remainingAccounts) ? { remainingAccounts: body.remainingAccounts } : {}),
        ...(isCodama && body.namedRemainingAccounts && typeof body.namedRemainingAccounts === 'object' ? { namedRemainingAccounts: body.namedRemainingAccounts } : {}),
      },
      data.programId,
      rpcUrl,
      { cluster, rpcUrlHost: rpcUrlHost(rpcUrl) },
      diffs.include ? { includeDiffs: true } : undefined,
    )
    if (diffs.limited) Object.assign(result, { balanceChanges: null, balanceChangesUnavailableReason: 'diff_rate_limited' })

    // `provenance.notice` is non-null when this IDL was uploaded manually (no on-chain IDL) — surface it to the signer.
    return c.json({ ...result, provenance: idlProvenance(await latestIdlSource(c.env?.DB, projectId)) })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    if (err instanceof RpcUrlNotAllowedError) {
      return c.json({ error: err.message, code: 'RPC_URL_NOT_ALLOWED' }, 400)
    }
    if (err instanceof TxOptionError) {
      return c.json({ error: err.message, code: err.code }, 400)
    }
    if (err instanceof MissingInputError) {
      return c.json({ error: 'Invalid build request', details: [err.message], missing: { kind: err.kind, names: err.names } }, 400)
    }
    if (/^Instruction ".*" not found in Codama IDL/.test((err as Error).message)) {
      return c.json({ error: `Instruction "${instructionName}" not found`, details: (err as Error).message }, 404)
    }
    return c.json({ error: 'Failed to build transaction', details: (err as Error).message }, 500)
  }
})

// ── PDA Derivation ────────────────────────────────────

// List all PDA accounts and their seed requirements
app.get('/:projectId/pda', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const summary = await getPublicIdlSummary({ db: c.env?.DB, kv: c.env?.IDLS, projectId })
    if (summary) {
      return c.json({
        projectId,
        programId: summary.programId,
        pdaAccounts: summary.pdaAccounts,
      })
    }

    // Not public (or no cached summary): same visibility rule as derive/fetch/query —
    // the owner of a private project can still list its PDAs. Never cached for others,
    // since the response cache skips authenticated requests.
    const data = await getProjectIDL(c.env?.DB, c.env?.IDLS, projectId, c.get('userId') as string | undefined)
    if (!data) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }
    const { buildIdlSummary } = await import('../services/idl-summary')
    const built = buildIdlSummary({ projectId, programId: data.programId, idl: data.idl as AnchorIDL | CodamaIDL })
    return c.json({
      projectId,
      programId: data.programId,
      pdaAccounts: built.pdaAccounts,
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to list PDA accounts', details: (err as Error).message }, 500)
  }
})

// Derive a PDA address
app.post('/:projectId/pda/derive', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const body = await c.req.json()
    const validation = validatePdaRequest(body)
    if (!validation.success) {
      return c.json({ error: 'Invalid PDA request', details: validation.errors }, 400)
    }

    const { instruction, account, seedValues } = validation.data!
    const network = (body as Record<string, unknown>).network
    const rpcUrlOverride = (body as Record<string, unknown>).rpcUrl
    if ((network !== undefined && typeof network !== 'string') || (rpcUrlOverride !== undefined && typeof rpcUrlOverride !== 'string')) {
      return c.json({ error: 'Invalid PDA request', details: [{ field: 'network', message: 'network and rpcUrl must be strings' }] }, 400)
    }

    const data = await getProjectIDL(c.env?.DB, c.env?.IDLS, projectId, c.get('userId') as string | undefined)
    if (!data) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    // Same RPC resolution as the MCP derive_pda tool: Anchor seeds with a dotted path
    // (e.g. `board.round_id`) read a field from an on-chain account.
    const { rpcUrl } = resolveSolanaRpcUrl({
      network: (network as string | undefined) ?? 'mainnet-beta',
      rpcUrlOverride: rpcUrlOverride as string | undefined,
      env: c.env,
    })

    // ── Codama v2: program.pdas by name, or an instruction account's PDA default ──
    if (isCodamaV2(data.idl)) {
      const result = await derivePdaV2(data.idl as unknown as CodamaV2IDL, data.programId, account, seedValues, instruction || undefined)
      return c.json(result)
    }

    // ── Codama branch: derive from program.pdas by PDA name ──────────────────
    if (detectIDLFormat(data.idl as unknown) === 'codama') {
      const codamaIdl = data.idl as unknown as CodamaIDL
      // For Codama, `account` param holds the PDA name; `instruction` is unused
      const result = await deriveCodamaPda(codamaIdl, data.programId, account, seedValues)
      return c.json(result)
    }

    // ── Anchor branch ─────────────────────────────────────────────────────────
    const result = await derivePda(
      data.idl,
      data.programId,
      instruction,
      account,
      seedValues,
      rpcUrl,
    )

    return c.json(result)
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    if (err instanceof RpcUrlNotAllowedError) {
      return c.json({ error: err.message, code: 'RPC_URL_NOT_ALLOWED' }, 400)
    }
    if (err instanceof PdaSeedError) return c.json({ error: 'Invalid PDA seed', details: err.message, code: 'INVALID_SEED' }, 400)
    return c.json({ error: 'Failed to derive PDA', details: (err as Error).message }, 400)
  }
})

// Fetch and parse an on-chain account by address
app.get('/:projectId/pda/fetch/:address', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const address = c.req.param('address')
  const network = c.req.query('network') || 'mainnet-beta'
  const rpcUrlOverride = c.req.query('rpcUrl')

  // Basic address validation
  if (!address || address.length < 32 || address.length > 44) {
    return c.json({ error: 'Invalid address: must be a base58 public key (32-44 chars)' }, 400)
  }

  try {
    const data = await getProjectIDL(c.env?.DB, c.env?.IDLS, projectId, c.get('userId') as string | undefined)
    if (!data) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    const { rpcUrl, cluster } = resolveSolanaRpcUrl({ network, rpcUrlOverride, env: c.env })

    let rawInfo
    try {
      rawInfo = await fetchAccountInfo(address, rpcUrl)
    } catch (rpcErr) {
      const rpcError = rpcErrorResponse(c, rpcErr)
      if (rpcError) return rpcError
      return c.json(
        { error: 'RPC request failed', details: (rpcErr as Error).message, rpcHost: rpcUrlHost(rpcUrl) },
        502,
      )
    }

    if (!rawInfo) {
      return c.json({ error: 'Account not found', address, cluster }, 404)
    }

    // Decode base64 account data
    const rawBytes = Uint8Array.from(atob(rawInfo.data), (c) => c.charCodeAt(0))

    let accountTypeName: string | null = null
    let parsedData: Record<string, unknown> | null = null
    let parseError: string | undefined
    let valueLabels: Record<string, string> | undefined

    if (isCodamaV2(data.idl)) {
      // ── Codama v2 branch ────────────────────────────────────────────────────
      const v2 = data.idl as unknown as CodamaV2IDL
      const accDef = detectAccountV2(rawBytes, v2)
      if (accDef) {
        accountTypeName = accDef.identifier
        try {
          parsedData = decodeAccountV2(rawBytes, accDef, v2)
          const labels = valueLabelsFor(accDef, parsedData, rootCtx(v2))
          if (Object.keys(labels).length) valueLabels = labels
        } catch (parseErr) {
          parseError = (parseErr as Error).message
        }
      }
    } else if (detectIDLFormat(data.idl as unknown) === 'codama') {
      // ── Codama branch ───────────────────────────────────────────────────────
      const codamaIdl = data.idl as unknown as CodamaIDL
      const codamaAccDef = await detectCodamaAccountType(rawBytes, codamaIdl)
      if (codamaAccDef) {
        accountTypeName = codamaAccDef.name
        try {
          // Pass startOffset so size-discriminated accounts (offset=0) are decoded correctly
          parsedData = deserializeCodamaAccountData(rawBytes, codamaAccDef.data, codamaIdl, codamaAccDef.startOffset)
        } catch (parseErr) {
          parseError = (parseErr as Error).message
        }
      }
    } else {
      // ── Anchor branch ───────────────────────────────────────────────────────
      const accountDef = await detectAccountType(rawBytes, data.idl)
      if (accountDef) {
        accountTypeName = accountDef.name
        try {
          parsedData = deserializeAccountData(rawBytes, accountDef, data.idl)
        } catch (parseErr) {
          parseError = (parseErr as Error).message
        }
      }
    }

    // `programId` is the project's program; `owner` is who actually owns the account.
    // An account owned by another program is still returned, with a warning.
    const ownerMismatch = rawInfo.owner !== data.programId
    return c.json({
      address,
      accountType: accountTypeName,
      programId: data.programId,
      owner: rawInfo.owner,
      ...(ownerMismatch
        ? { warning: `Account is owned by ${rawInfo.owner}, not this project's program ${data.programId}; decoding with this project's IDL may be meaningless.` }
        : {}),
      lamports: rawInfo.lamports,
      executable: rawInfo.executable,
      rentEpoch: rawInfo.rentEpoch,
      cluster,
      slot: rawInfo.slot,
      data: parsedData,
      raw: rawInfo.data,
      ...(valueLabels ? { valueLabels } : {}),
      ...(parseError ? { parseError } : {}),
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    if (err instanceof RpcUrlNotAllowedError) {
      return c.json({ error: err.message, code: 'RPC_URL_NOT_ALLOWED' }, 400)
    }
    return c.json({ error: 'Failed to fetch account', details: (err as Error).message }, 500)
  }
})

// Query program-owned accounts with dataSize/memcmp filters and IDL decoding
app.post('/:projectId/program-accounts/query', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const body = await c.req.json<{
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
    }>().catch(() => null)

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400)
    }

    const errors: Array<{ field: string; message: string }> = []
    if (body.accountType !== undefined && (typeof body.accountType !== 'string' || body.accountType.trim().length === 0)) {
      errors.push({ field: 'accountType', message: 'accountType must be a non-empty string' })
    }
    if (body.dataSize !== undefined && (!Number.isInteger(body.dataSize) || body.dataSize <= 0)) {
      errors.push({ field: 'dataSize', message: 'dataSize must be a positive integer' })
    }
    if (body.limit !== undefined && (!Number.isInteger(body.limit) || body.limit <= 0 || body.limit > 100)) {
      errors.push({ field: 'limit', message: 'limit must be an integer between 1 and 100' })
    }
    if (body.paginationKey !== undefined && (typeof body.paginationKey !== 'string' || body.paginationKey.length === 0)) {
      errors.push({ field: 'paginationKey', message: 'paginationKey must be a non-empty string' })
    }
    if (body.changedSinceSlot !== undefined && (!Number.isInteger(body.changedSinceSlot) || body.changedSinceSlot < 0)) {
      errors.push({ field: 'changedSinceSlot', message: 'changedSinceSlot must be a non-negative integer' })
    }
    if (body.memcmp !== undefined) {
      if (!Array.isArray(body.memcmp) || body.memcmp.length > 10) {
        errors.push({ field: 'memcmp', message: 'memcmp must be an array with at most 10 filters' })
      } else {
        body.memcmp.forEach((filter, index) => {
          if (!Number.isInteger(filter?.offset) || filter.offset < 0) {
            errors.push({ field: `memcmp.${index}.offset`, message: 'offset must be a non-negative integer' })
          }
          if (typeof filter?.bytes !== 'string' || filter.bytes.length === 0) {
            errors.push({ field: `memcmp.${index}.bytes`, message: 'bytes must be a non-empty string' })
          }
        })
      }
    }
    if (body.fieldFilters !== undefined) {
      if (!Array.isArray(body.fieldFilters) || body.fieldFilters.length > 10) {
        errors.push({ field: 'fieldFilters', message: 'fieldFilters must be an array with at most 10 filters' })
      } else {
        body.fieldFilters.forEach((filter, index) => {
          if (typeof filter?.field !== 'string' || filter.field.length === 0) {
            errors.push({ field: `fieldFilters.${index}.field`, message: 'field must be a non-empty string' })
          }
          if (typeof filter?.bytes !== 'string' || filter.bytes.length === 0) {
            errors.push({ field: `fieldFilters.${index}.bytes`, message: 'bytes must be a non-empty string' })
          }
        })
      }
    }
    if (body.includeRaw !== undefined && typeof body.includeRaw !== 'boolean') {
      errors.push({ field: 'includeRaw', message: 'includeRaw must be a boolean' })
    }
    if (!hasProgramAccountsSelector(body)) {
      errors.push({ field: 'filters', message: PROGRAM_ACCOUNTS_SELECTOR_ERROR })
    }

    if (errors.length > 0) {
      // `details` is always a list of strings on this route.
      return c.json({ error: 'Invalid program account query', details: errors.map((e) => `${e.field}: ${e.message}`) }, 400)
    }

    const data = await getProjectIDL(c.env?.DB, c.env?.IDLS, projectId, c.get('userId') as string | undefined)
    if (!data) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    const normalized = normalizeProgramAccountsQuery(body)
    const { rpcUrl, cluster } = resolveSolanaRpcUrl({
      network: normalized.network ?? 'mainnet-beta',
      rpcUrlOverride: normalized.rpcUrl,
      env: c.env,
    })

    const result = await queryProgramAccounts({
      idl: data.idl as AnchorIDL | CodamaIDL,
      programId: data.programId,
      rpcUrl,
      cluster,
      input: normalized,
    })

    return c.json({ projectId, ...result })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    if (err instanceof RpcUrlNotAllowedError) {
      return c.json({ error: err.message, code: 'RPC_URL_NOT_ALLOWED' }, 400)
    }
    if (err instanceof ProgramAccountsQueryError) {
      const details = (err as { details?: unknown }).details
      return c.json({
        error: 'Invalid program account query',
        details: Array.isArray(details) ? details.map(String) : [(err as Error).message],
      }, 400)
    }
    return c.json({ error: 'Failed to query program accounts', details: [(err as Error).message] }, 500)
  }
})

// Get accounts
app.get('/:projectId/accounts', async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const summary = await getPublicIdlSummary({ db: c.env?.DB, kv: c.env?.IDLS, projectId })
    if (!summary) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    return c.json({
      projectId,
      programName: summary.programName,
      accounts: summary.accounts,
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get accounts' }, 500)
  }
})

// Get errors
app.get('/:projectId/errors', async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const summary = await getPublicIdlSummary({ db: c.env?.DB, kv: c.env?.IDLS, projectId })
    if (!summary) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    return c.json({
      projectId,
      programName: summary.programName,
      errors: summary.errors,
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get errors' }, 500)
  }
})

// Get events
app.get('/:projectId/events', async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const summary = await getPublicIdlSummary({ db: c.env?.DB, kv: c.env?.IDLS, projectId })
    if (!summary) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    return c.json({
      projectId,
      programName: summary.programName,
      events: summary.events,
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get events' }, 500)
  }
})

// Get types
app.get('/:projectId/types', async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const summary = await getPublicIdlSummary({ db: c.env?.DB, kv: c.env?.IDLS, projectId })
    if (!summary) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    return c.json({
      projectId,
      programName: summary.programName,
      types: summary.types,
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get types' }, 500)
  }
})

// Get documentation (Markdown)
app.get('/:projectId/docs', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string | undefined
  const format = c.req.query('format') || 'json'
  const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true'

  try {
    const db = c.env?.DB

    // Check if project exists and is accessible
    const project = await db
      ?.prepare('SELECT custom_docs, program_id, is_public, user_id FROM projects WHERE id = ?')
      .bind(projectId)
      .first()

    if (!project) {
      return c.json({ error: 'Project not found' }, 404)
    }

    // Private projects are only visible to the owner
    if (!project.is_public && project.user_id !== userId) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    // Disclosure for manually uploaded IDLs — applied at serve time on every path below, so cached
    // docs and owner-written `custom_docs` cannot drop it.
    const idlSource = await latestIdlSource(db, projectId)
    const banner = provenanceBanner(idlSource, await getIdlStaleness(c.env?.CACHE, db, projectId))
    const provenance = idlProvenance(idlSource)

    // If owner has custom docs, serve those
    if (project.custom_docs) {
      const customDocs = project.custom_docs as string
      if (format === 'md' || format === 'markdown') {
        return c.text(banner + customDocs)
      }
      return c.json({ projectId, docs: banner + customDocs, isCustom: true, provenance })
    }

    if (!refresh && project.is_public) {
      const summary = await readIdlSummaryCache({
        kv: c.env?.IDLS,
        projectId,
        programId: project.program_id as string,
      })
      if (summary?.docs) {
        if (format === 'md' || format === 'markdown') {
          return c.text(banner + summary.docs.full)
        }
        return c.json({
          projectId,
          docs: banner + summary.docs.full,
          provenance,
          isCustom: false,
          source: 'summary-cache',
          sections: {
            overview: summary.docs.overview,
            instructions: summary.docs.instructions,
            accounts: summary.docs.accounts,
            programAccounts: summary.docs.programAccounts,
            types: summary.docs.types,
            errors: summary.docs.errors,
            events: summary.docs.events,
          },
        })
      }
    }

    // Try cache first for auto-generated docs unless refresh is requested
    if (!refresh && c.env?.CACHE) {
      const cached = await c.env.CACHE.get(`docs:${projectId}`)
      if (cached) {
        if (format === 'md' || format === 'markdown') {
          return c.text(banner + cached)
        }
        return c.json({ projectId, docs: banner + cached, provenance, isCustom: false, source: 'cache' })
      }
    }

    const result = await db
      ?.prepare(
        'SELECT iv.idl_json, iv.cpi_md, iv.version, p.program_id, p.name FROM idl_versions iv JOIN projects p ON iv.project_id = p.id WHERE iv.project_id = ? ORDER BY iv.version DESC LIMIT 1'
      )
      .bind(projectId)
      .first()

    if (!result) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    const idl = JSON.parse(result.idl_json as string) as AnchorIDL
    const apiBaseUrl = c.env?.API_BASE_URL || 'http://localhost:8787'
    const docs = generateDocumentation(
      idl,
      result.program_id as string,
      apiBaseUrl,
      projectId,
      result.cpi_md as string | null,
    )

    // Cache the result
    if (c.env?.CACHE) {
      await c.env.CACHE.put(`docs:${projectId}`, docs.full, { expirationTtl: 604800 })
    }
    if (project.is_public) {
      try {
        await writeIdlSummaryCache({
          kv: c.env?.IDLS,
          projectId,
          programId: result.program_id as string,
          version: (result as any).version as number | undefined,
          idl,
          docs,
        })
      } catch (err) {
        console.error('[api] Failed to cache IDL summary docs:', err)
      }
    }

    if (format === 'md' || format === 'markdown') {
      return c.text(banner + docs.full)
    }

    return c.json({
      projectId,
      docs: banner + docs.full,
      provenance,
      isCustom: false,
      sections: {
        overview: docs.overview,
        instructions: docs.instructions,
        accounts: docs.accounts,
        programAccounts: docs.programAccounts,
        types: docs.types,
        errors: docs.errors,
        events: docs.events,
      },
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get documentation' }, 500)
  }
})

// Update documentation (owner only)
app.put('/:projectId/docs', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string

  try {
    const body = await c.req.json<{ docs: string }>()

    if (!body.docs || typeof body.docs !== 'string') {
      return c.json({ error: 'Missing required field: docs (string)' }, 400)
    }

    if (body.docs.length > 1024 * 1024) {
      return c.json({ error: 'Documentation exceeds maximum size of 1MB' }, 400)
    }

    const db = c.env?.DB

    // Check ownership
    const project = await db
      ?.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
      .bind(projectId, userId)
      .first()

    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    const now = getCurrentTimestamp()
    await db
      ?.prepare('UPDATE projects SET custom_docs = ?, updated_at = ? WHERE id = ?')
      .bind(body.docs, now, projectId)
      .run()

    // Invalidate cache
    if (c.env?.CACHE) {
      await c.env.CACHE.delete(`docs:${projectId}`)
    }

    return c.json({ message: 'Documentation updated', projectId })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to update documentation', details: (err as Error).message }, 500)
  }
})

// Reset documentation to auto-generated (owner only)
app.delete('/:projectId/docs', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string

  try {
    const db = c.env?.DB

    const project = await db
      ?.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?')
      .bind(projectId, userId)
      .first()

    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    const now = getCurrentTimestamp()
    await db
      ?.prepare('UPDATE projects SET custom_docs = NULL, updated_at = ? WHERE id = ?')
      .bind(now, projectId)
      .run()

    // Invalidate cache
    if (c.env?.CACHE) {
      await c.env.CACHE.delete(`docs:${projectId}`)
    }

    return c.json({ message: 'Documentation reset to auto-generated', projectId })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to reset documentation', details: (err as Error).message }, 500)
  }
})

// ── Known Addresses ────────────────────────────────

// List known addresses for a project
app.get('/:projectId/addresses', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string | undefined

  try {
    const db = c.env?.DB

    // Check project exists and is accessible
    const project = await db?.prepare('SELECT id, is_public, user_id FROM projects WHERE id = ?').bind(projectId).first()
    if (!project) {
      return c.json({ error: 'Project not found' }, 404)
    }

    // Private projects are only visible to the owner
    if (!project.is_public && project.user_id !== userId) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    const results = await db
      ?.prepare('SELECT id, label, address, description, created_at FROM known_addresses WHERE project_id = ? ORDER BY created_at ASC')
      .bind(projectId)
      .all()

    return c.json({ projectId, addresses: results?.results || [] })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to list known addresses' }, 500)
  }
})

// Add known address (owner only)
app.post('/:projectId/addresses', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string

  try {
    const body = await c.req.json<{ label: string; address: string; description?: string }>()

    if (!body.label || !body.address) {
      return c.json({ error: 'Missing required fields: label, address' }, 400)
    }

    // Basic validation: Solana addresses are 32-44 chars base58
    if (body.address.length < 32 || body.address.length > 44) {
      return c.json({ error: 'Invalid Solana address format' }, 400)
    }

    if (body.label.length > 100) {
      return c.json({ error: 'Label must be 100 characters or less' }, 400)
    }

    const db = c.env?.DB

    // Check ownership
    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    // Limit known addresses per project
    const countResult = await db?.prepare('SELECT COUNT(*) as count FROM known_addresses WHERE project_id = ?').bind(projectId).first()
    if ((countResult as any)?.count >= 50) {
      return c.json({ error: 'Maximum of 50 known addresses per project' }, 400)
    }

    const addressId = generateId()
    const now = getCurrentTimestamp()

    await db
      ?.prepare('INSERT INTO known_addresses (id, project_id, label, address, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(addressId, projectId, body.label, body.address, body.description || null, now, now)
      .run()

    return c.json({
      id: addressId,
      label: body.label,
      address: body.address,
      description: body.description || null,
      createdAt: now,
    }, 201)
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to add known address', details: (err as Error).message }, 500)
  }
})

// Update known address (owner only)
app.put('/:projectId/addresses/:addressId', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const addressId = c.req.param('addressId')
  const userId = c.get('userId') as string

  try {
    const body = await c.req.json<{ label?: string; address?: string; description?: string }>()

    const db = c.env?.DB

    // Check ownership
    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    if (body.address && (body.address.length < 32 || body.address.length > 44)) {
      return c.json({ error: 'Invalid Solana address format' }, 400)
    }

    const now = getCurrentTimestamp()
    const updates: string[] = []
    const values: any[] = []

    if (body.label !== undefined) { updates.push('label = ?'); values.push(body.label) }
    if (body.address !== undefined) { updates.push('address = ?'); values.push(body.address) }
    if (body.description !== undefined) { updates.push('description = ?'); values.push(body.description) }
    updates.push('updated_at = ?')
    values.push(now)
    values.push(addressId)
    values.push(projectId)

    await db?.prepare(`UPDATE known_addresses SET ${updates.join(', ')} WHERE id = ? AND project_id = ?`).bind(...values).run()

    return c.json({ message: 'Address updated', addressId })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to update address', details: (err as Error).message }, 500)
  }
})

// Delete known address (owner only)
app.delete('/:projectId/addresses/:addressId', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const addressId = c.req.param('addressId')
  const userId = c.get('userId') as string

  try {
    const db = c.env?.DB

    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    await db?.prepare('DELETE FROM known_addresses WHERE id = ? AND project_id = ?').bind(addressId, projectId).run()

    return c.json({ message: 'Address deleted' })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to delete address' }, 500)
  }
})

// ── External API endpoint documentation ─────────────

// List owner-documented external API endpoints for a project
app.get('/:projectId/external-apis', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string | undefined

  try {
    const db = c.env?.DB

    const project = await db?.prepare('SELECT id, is_public, user_id FROM projects WHERE id = ?').bind(projectId).first()
    if (!project) {
      return c.json({ error: 'Project not found' }, 404)
    }

    if (!project.is_public && project.user_id !== userId) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    const results = await db
      ?.prepare(
        'SELECT id, project_id, name, method, url, purpose, parameters_json, example_request, response_notes, auth_notes, created_at, updated_at FROM custom_api_endpoints WHERE project_id = ? ORDER BY created_at ASC'
      )
      .bind(projectId)
      .all()

    const endpoints = ((results?.results || []) as CustomApiRow[]).map(serializeCustomApiRow)
    return c.json({ projectId, endpoints })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to list external API endpoints' }, 500)
  }
})

// Add external API endpoint documentation (owner only)
app.post('/:projectId/external-apis', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const userId = c.get('userId') as string

  try {
    const body = await c.req.json<CustomApiInput>()
    const validation = validateCustomApiInput(body)
    if (!validation.ok) {
      return c.json({ error: validation.error }, 400)
    }

    const db = c.env?.DB

    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    const countResult = await db?.prepare('SELECT COUNT(*) as count FROM custom_api_endpoints WHERE project_id = ?').bind(projectId).first()
    if ((countResult as any)?.count >= 50) {
      return c.json({ error: 'Maximum of 50 external API endpoints per project' }, 400)
    }

    const endpointId = generateId()
    const now = getCurrentTimestamp()
    const data = validation.data

    await db
      ?.prepare(
        'INSERT INTO custom_api_endpoints (id, project_id, name, method, url, purpose, parameters_json, example_request, response_notes, auth_notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(
        endpointId,
        projectId,
        data.name!.trim(),
        data.method!,
        data.url!.trim(),
        data.purpose!.trim(),
        JSON.stringify(data.parameters || []),
        data.exampleRequest?.trim() || null,
        data.responseNotes?.trim() || null,
        data.authNotes?.trim() || null,
        now,
        now,
      )
      .run()

    return c.json({
      id: endpointId,
      project_id: projectId,
      name: data.name!.trim(),
      method: data.method,
      url: data.url!.trim(),
      purpose: data.purpose!.trim(),
      parameters: data.parameters || [],
      example_request: data.exampleRequest?.trim() || null,
      response_notes: data.responseNotes?.trim() || null,
      auth_notes: data.authNotes?.trim() || null,
      created_at: now,
      updated_at: now,
    }, 201)
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to add external API endpoint', details: (err as Error).message }, 500)
  }
})

// Update external API endpoint documentation (owner only)
app.put('/:projectId/external-apis/:endpointId', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const endpointId = c.req.param('endpointId')
  const userId = c.get('userId') as string

  try {
    const body = await c.req.json<CustomApiInput>()
    const validation = validateCustomApiInput(body, true)
    if (!validation.ok) {
      return c.json({ error: validation.error }, 400)
    }

    const db = c.env?.DB

    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    const data = validation.data
    const updates: string[] = []
    const values: any[] = []

    if (data.name !== undefined) { updates.push('name = ?'); values.push(data.name.trim()) }
    if (data.method !== undefined) { updates.push('method = ?'); values.push(data.method) }
    if (data.url !== undefined) { updates.push('url = ?'); values.push(data.url.trim()) }
    if (data.purpose !== undefined) { updates.push('purpose = ?'); values.push(data.purpose.trim()) }
    if (data.parameters !== undefined) { updates.push('parameters_json = ?'); values.push(JSON.stringify(data.parameters)) }
    if (data.exampleRequest !== undefined) { updates.push('example_request = ?'); values.push(data.exampleRequest.trim() || null) }
    if (data.responseNotes !== undefined) { updates.push('response_notes = ?'); values.push(data.responseNotes.trim() || null) }
    if (data.authNotes !== undefined) { updates.push('auth_notes = ?'); values.push(data.authNotes.trim() || null) }

    if (updates.length === 0) {
      return c.json({ error: 'No fields to update' }, 400)
    }

    const now = getCurrentTimestamp()
    updates.push('updated_at = ?')
    values.push(now, endpointId, projectId)

    const result = await db
      ?.prepare(`UPDATE custom_api_endpoints SET ${updates.join(', ')} WHERE id = ? AND project_id = ?`)
      .bind(...values)
      .run()

    if ((result as any)?.meta?.changes === 0) {
      return c.json({ error: 'External API endpoint not found' }, 404)
    }

    return c.json({ message: 'External API endpoint updated', endpointId, updated_at: now })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to update external API endpoint', details: (err as Error).message }, 500)
  }
})

// Delete external API endpoint documentation (owner only)
app.delete('/:projectId/external-apis/:endpointId', authMiddleware, async (c) => {
  const projectId = c.req.param('projectId')
  const endpointId = c.req.param('endpointId')
  const userId = c.get('userId') as string

  try {
    const db = c.env?.DB

    const project = await db?.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first()
    if (!project) {
      return c.json({ error: 'Project not found or access denied' }, 404)
    }

    await db?.prepare('DELETE FROM custom_api_endpoints WHERE id = ? AND project_id = ?').bind(endpointId, projectId).run()

    return c.json({ message: 'External API endpoint deleted' })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to delete external API endpoint' }, 500)
  }
})

// Get raw IDL
app.get('/:projectId/idl', optionalAuthMiddleware, async (c) => {
  const projectId = c.req.param('projectId')

  try {
    const data = await getProjectIDL(c.env?.DB, c.env?.IDLS, projectId, c.get('userId') as string | undefined)
    if (!data) {
      return c.json({ error: 'Project not found or not public' }, 404)
    }

    return c.json({
      projectId,
      programId: data.programId,
      idl: data.idl,
      provenance: idlProvenance(await latestIdlSource(c.env?.DB, projectId)),
    })
  } catch (err) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    return c.json({ error: 'Failed to get IDL' }, 500)
  }
})

/**
 * POST /tx/simulate
 * Simulate a raw pre-built Solana transaction (base64 or base58 wire bytes).
 * Useful for programs with custom discriminators that Orquestra cannot rebuild internally.
 * sigVerify is always false — no wallet or signature required.
 *
 * Body: { serializedTransaction: string, encoding?: 'base64'|'base58', network?: string, rpcUrl?: string }
 */
app.post('/tx/simulate', buildRateLimit, async (c) => {
  let body: { serializedTransaction?: string; encoding?: string; network?: string; rpcUrl?: string; includeDiffs?: boolean; replaceRecentBlockhash?: boolean }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const { serializedTransaction, encoding = 'base64', network, rpcUrl: rpcUrlOverride } = body

  if (!serializedTransaction || typeof serializedTransaction !== 'string') {
    return c.json({ error: 'serializedTransaction (string) is required' }, 400)
  }
  if (encoding !== 'base64' && encoding !== 'base58') {
    return c.json({ error: 'encoding must be "base64" or "base58"' }, 400)
  }

  try {
    const { rpcUrl: resolvedRpc } = resolveSolanaRpcUrl({
      network: (network as any) ?? 'mainnet-beta',
      rpcUrlOverride,
      env: c.env,
    })

    const diffs = await allowDiffs(c, body.includeDiffs === true)
    const result = await simulateRawTransaction(serializedTransaction, encoding, resolvedRpc, {
      strict: true,
      includeDiffs: diffs.include,
      replaceRecentBlockhash: body.replaceRecentBlockhash !== false,
    })
    if (diffs.limited) return c.json({ ...result, balanceChanges: null, balanceChangesUnavailableReason: 'diff_rate_limited' })
    return c.json(result)
  } catch (err: any) {
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    if (err instanceof RpcUrlNotAllowedError) {
      return c.json({ error: err.message, code: 'RPC_URL_NOT_ALLOWED' }, 400)
    }
    if (err instanceof InvalidTransactionError) return c.json({ error: err.message, code: err.code }, 400)
    if (err instanceof SimulationRpcError) return c.json({ error: `The RPC could not simulate the transaction: ${err.message}`, code: err.code }, 502)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * Opt-in balance diffs share one budget per caller across every endpoint (DIFF_RATE_LIMIT,
 * 60/min). Over budget, the request still runs — without diffs.
 */
async function allowDiffs(c: any, requested: boolean): Promise<{ include: boolean; limited: boolean }> {
  if (!requested) return { include: false, limited: false }
  const ok = await consumeRateLimit(
    c.env?.CACHE,
    clientIdentifier(c.req.raw.headers),
    DIFF_RATE_LIMIT,
    c.executionCtx?.waitUntil ? (p) => c.executionCtx.waitUntil(p) : undefined,
  )
  return ok ? { include: true, limited: false } : { include: false, limited: true }
}

/**
 * POST /tx/explain
 * Decode an unsigned (or signed) transaction — legacy, v0 with lookup tables, or v1 — label every
 * instruction (built-in programs + public Orquestra IDLs), simulate it with balance diffs, and
 * return risk signals plus a `signingWarning` to show before anyone signs.
 *
 * Body: { serializedTransaction, encoding?: 'auto'|'base64'|'base58', network?, rpcUrl?,
 *         includeSimulation? (default true), includeDiffs? (default true), vetPrograms? (default false) }
 * Rate limits: 5/min per IP; diffs also count against the 60/min diff budget.
 */
app.post('/tx/explain', explainRateLimit, async (c) => {
  let body: {
    serializedTransaction?: string
    encoding?: string
    network?: string
    rpcUrl?: string
    includeSimulation?: boolean
    includeDiffs?: boolean
    vetPrograms?: boolean
  }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  const { serializedTransaction, encoding = 'auto', network, rpcUrl: rpcUrlOverride } = body
  if (!serializedTransaction || typeof serializedTransaction !== 'string') {
    return c.json({ error: 'serializedTransaction (string) is required' }, 400)
  }
  if (encoding !== 'auto' && encoding !== 'base64' && encoding !== 'base58') {
    return c.json({ error: 'encoding must be "auto", "base64" or "base58"' }, 400)
  }

  try {
    const { rpcUrl, cluster } = resolveSolanaRpcUrl({
      network: (network as any) ?? 'mainnet-beta',
      rpcUrlOverride,
      env: c.env,
    })
    const includeSimulation = body.includeSimulation !== false
    const diffs = includeSimulation ? await allowDiffs(c, body.includeDiffs !== false) : { include: false, limited: false }
    const result = await explainTransaction(serializedTransaction, encoding, {
      rpcUrl,
      cluster: cluster === 'custom' ? null : cluster,
      includeSimulation,
      includeDiffs: diffs.include,
      diffRateLimited: diffs.limited,
      vetPrograms: body.vetPrograms === true,
      inspect: inspectSolanaEntity,
      resolveIdl: async (programId) => {
        const f = await fetchIDLByProgramId(programId, c.env as any)
        return f ? { idl: f.idl, idlSource: f.idlSource, stale: !!f.idlStaleness, projectName: f.projectName } : null
      },
    })
    return c.json(result)
  } catch (err: any) {
    if (err instanceof TxDecodeError) return c.json({ error: err.message, code: 'INVALID_TRANSACTION' }, 400)
    const rpcError = rpcErrorResponse(c, err)
    if (rpcError) return rpcError
    if (err instanceof RpcUrlNotAllowedError) {
      return c.json({ error: err.message, code: 'RPC_URL_NOT_ALLOWED' }, 400)
    }
    return c.json({ error: err.message }, 500)
  }
})

export default app
