/**
 * Shared IDL fetch (KV cache → D1 fallback), extracted from `routes/mcp.ts`
 * so non-HTTP callers — notably the FlowAuthorAgent Durable Object — can reuse
 * exactly the same resolution path and warm-isolate memo instead of
 * duplicating it. Pure `(projectId, env)`, no Hono context.
 */

import type { D1Database, KVNamespace } from '@cloudflare/workers-types'
import type { AnchorIDL } from './idl-parser'
import { MemoCache } from '../utils/memo-cache'
import { getVisibleProject } from './project-visibility'
import { latestIdlSource } from './idl-provenance'
import { getIdlStaleness, type IdlStaleness } from './idl-staleness'

export type FetchedIDL = {
  idl: AnchorIDL
  programId: string
  projectName: string
  cpiMd: string | null
  /** `idl_source` of the latest version: 'anchor' | 'pmp' (on-chain) | 'manual' (uploaded, unverified). */
  idlSource: string | null
  /** Set when the program was upgraded after this (non-syncable) IDL was stored. */
  idlStaleness?: IdlStaleness | null
}

export type IdlFetchEnv = {
  DB?: D1Database
  IDLS?: KVNamespace
  /** Holds stale-IDL verdicts (services/idl-staleness.ts). */
  CACHE?: KVNamespace
}

// Warm-isolate memo: skips the KV read + JSON.parse of large IDLs on repeated
// tool calls. Cached objects are treated as immutable by all callers.
const idlMemo = new MemoCache<FetchedIDL>(50, 60_000)

export async function fetchIDL(projectId: string, env: IdlFetchEnv): Promise<FetchedIDL | null> {
  const memoized = idlMemo.get(projectId)
  if (memoized) return memoized

  const result = await fetchIDLUncached(projectId, env)
  if (result) {
    result.idlStaleness = await getIdlStaleness(env.CACHE, env.DB, projectId)
    idlMemo.set(projectId, result)
  }
  return result
}

async function fetchIDLUncached(projectId: string, env: IdlFetchEnv): Promise<FetchedIDL | null> {
  // 1. Visibility first — before the cache. Checking `is_public` only on the DB
  //    fallback (as this did) means a cached private IDL is served unchecked for
  //    the life of the entry. This function has no caller identity, so it stays
  //    public-only; owner-aware reads go through `getVisibleProject` directly.
  const project = await getVisibleProject(env.DB, projectId)
  if (!project) return null

  // 2. Try KV cache (same pattern as llms.ts and api.ts)
  const cached = await env.IDLS?.get(`project:${projectId}`)
  if (cached) {
    try {
      const parsed = JSON.parse(cached)
      return {
        idl: parsed.idl as AnchorIDL,
        programId: parsed.programId ?? '',
        projectName: parsed.projectName ?? projectId,
        cpiMd: null,
        idlSource: await latestIdlSource(env.DB, projectId),
      }
    } catch {
      // fall through to DB
    }
  }

  // 3. Fall back to D1
  const row = await env.DB?.prepare(
    `SELECT p.name, p.program_id, v.idl_json, v.cpi_md, v.idl_source
     FROM projects p
     JOIN idl_versions v ON v.project_id = p.id
     WHERE p.id = ?
     ORDER BY v.version DESC LIMIT 1`,
  )
    .bind(projectId)
    .first()

  if (!row) return null

  try {
    const idl = JSON.parse(row.idl_json as string) as AnchorIDL
    return {
      idl,
      programId: row.program_id as string,
      projectName: row.name as string,
      cpiMd: (row.cpi_md as string | null) ?? null,
      idlSource: (row.idl_source as string | null) ?? null,
    }
  } catch {
    return null
  }
}

// program_id → project id (null = no project). Program ids are globally unique (migration 005).
const programIdMemo = new MemoCache<{ projectId: string | null }>(500, 60_000)

/**
 * Resolve a Solana program id to its PUBLIC Orquestra IDL. Visibility is enforced by
 * fetchIDL (getVisibleProject): a private project resolves to null, never leaks.
 * Negative lookups are memoized too, so unknown programs cost one D1 query per minute.
 */
export async function fetchIDLByProgramId(programId: string, env: IdlFetchEnv): Promise<FetchedIDL | null> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(programId)) return null
  let hit = programIdMemo.get(programId)
  if (!hit) {
    const row = (await env.DB?.prepare('SELECT id FROM projects WHERE program_id = ? LIMIT 1').bind(programId).first()) as
      | { id: string }
      | null
      | undefined
    hit = { projectId: row?.id ?? null }
    programIdMemo.set(programId, hit)
  }
  if (!hit.projectId) return null
  return fetchIDL(hit.projectId, env)
}
