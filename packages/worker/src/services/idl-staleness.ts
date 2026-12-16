/**
 * Stale-IDL detection for programs whose IDL cannot be auto-synced.
 *
 * The IDL sync only follows IDLs published on-chain (PMP or Anchor IDL account).
 * Programs without one — Steel/native programs such as ORE, or any program whose
 * IDL was uploaded by hand — are skipped by the sync, so their stored IDL silently
 * falls behind when the program is upgraded. Instructions built from it then fail
 * on-chain with errors like NotEnoughAccountKeys or PrivilegeEscalation.
 *
 * For those programs the sync calls `refreshIdlStaleness()`: it reads the program's
 * last deploy slot from its ProgramData account and compares the deploy time with
 * the creation time of the newest stored IDL version. The verdict is kept in the
 * CACHE KV under `idl-stale:<projectId>` and is only rewritten when the deploy slot
 * or the IDL version changes. Read paths call `getIdlStaleness()`, which reports a
 * project only while the IDL version that was judged stale is still the newest.
 */

import type { D1Database, KVNamespace } from '@cloudflare/workers-types'
import { rpcFetch, RPC_TIMEOUTS } from '../utils/solana-rpc'

const BPF_LOADER_UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111'

export interface IdlStaleness {
  stale: boolean
  programId: string
  programDataAddress: string
  /** Slot of the program's last deploy/upgrade (ProgramData header). */
  programDeploySlot: number
  /** ISO time of that slot, null when the cluster no longer serves its block time. */
  programDeployedAt: string | null
  idlVersion: number
  /** ISO time the newest stored IDL version was created. */
  idlCreatedAt: string
  checkedAt: string
}

const kvKey = (projectId: string) => `idl-stale:${projectId}`

/** D1 CURRENT_TIMESTAMP rows are "YYYY-MM-DD HH:MM:SS" in UTC; uploads store ISO strings. */
export function parseDbTimestamp(value: string): Date | null {
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

async function rpcCall<T>(rpcUrls: string[], method: string, params: unknown[]): Promise<T | null> {
  const response = await rpcFetch(
    rpcUrls,
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    RPC_TIMEOUTS.accountInfo,
  )
  if (!response.ok) throw new Error(`RPC request failed: HTTP ${response.status}`)
  const json = (await response.json()) as { result?: T; error?: { message?: string } }
  if (json.error) throw new Error(`RPC error: ${json.error.message ?? JSON.stringify(json.error)}`)
  return json.result ?? null
}

/**
 * The program's ProgramData address and last deploy slot, or null when the program
 * is not owned by the upgradeable BPF loader (immutable loaders have no deploy slot
 * to compare against) or does not exist.
 */
async function fetchProgramDeploySlot(
  rpcUrls: string[],
  programId: string,
): Promise<{ programDataAddress: string; slot: number } | null> {
  const program = await rpcCall<{ value: { owner: string; data: { parsed?: { info?: { programData?: string } } } } | null }>(
    rpcUrls,
    'getAccountInfo',
    [programId, { encoding: 'jsonParsed', commitment: 'confirmed' }],
  )
  const value = program?.value
  if (!value || value.owner !== BPF_LOADER_UPGRADEABLE) return null
  const programDataAddress = value.data?.parsed?.info?.programData
  if (!programDataAddress) return null

  // ProgramData header: u32 enum tag (3 = ProgramData), u64 slot, Option<Pubkey> authority.
  const header = await rpcCall<{ value: { data: [string, string] } | null }>(rpcUrls, 'getAccountInfo', [
    programDataAddress,
    { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 12 } },
  ])
  const raw = header?.value?.data?.[0]
  if (!raw) return null
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))
  if (bytes.length < 12) return null
  const view = new DataView(bytes.buffer)
  if (view.getUint32(0, true) !== 3) return null
  return { programDataAddress, slot: Number(view.getBigUint64(4, true)) }
}

/**
 * Re-evaluates and stores the staleness verdict for one project. Cheap when nothing
 * changed: two getAccountInfo reads and one KV read, no KV write. Returns the verdict,
 * or null when it cannot be judged (no stored IDL, non-upgradeable program).
 */
export async function refreshIdlStaleness(
  db: D1Database,
  cache: KVNamespace,
  rpcUrls: string[],
  project: { id: string; program_id: string },
): Promise<IdlStaleness | null> {
  const latest = await db
    .prepare('SELECT version, created_at FROM idl_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1')
    .bind(project.id)
    .first<{ version: number; created_at: string }>()
  const idlCreated = latest ? parseDbTimestamp(latest.created_at) : null
  if (!latest || !idlCreated) return null

  const deploy = await fetchProgramDeploySlot(rpcUrls, project.program_id)
  if (!deploy) {
    await cache.delete(kvKey(project.id))
    return null
  }

  const previous = await cache.get<IdlStaleness>(kvKey(project.id), 'json')
  if (previous && previous.programDeploySlot === deploy.slot && previous.idlVersion === latest.version) {
    return previous
  }

  const blockTime = await rpcCall<number>(rpcUrls, 'getBlockTime', [deploy.slot]).catch(() => null)
  const deployedAt = typeof blockTime === 'number' ? new Date(blockTime * 1000) : null

  const verdict: IdlStaleness = {
    // Without a block time the verdict stays "not stale": never flag on a guess.
    stale: deployedAt != null && deployedAt.getTime() > idlCreated.getTime(),
    programId: project.program_id,
    programDataAddress: deploy.programDataAddress,
    programDeploySlot: deploy.slot,
    programDeployedAt: deployedAt?.toISOString() ?? null,
    idlVersion: latest.version,
    idlCreatedAt: idlCreated.toISOString(),
    checkedAt: new Date().toISOString(),
  }
  await cache.put(kvKey(project.id), JSON.stringify(verdict))
  return verdict
}

/**
 * The stored verdict when the project's newest IDL is stale, else null. A verdict
 * about an older IDL version (a newer one was uploaded since) is ignored.
 */
export async function getIdlStaleness(
  cache: KVNamespace | undefined,
  db: D1Database | undefined,
  projectId: string,
): Promise<IdlStaleness | null> {
  if (!cache) return null
  let verdict: IdlStaleness | null
  try {
    verdict = await cache.get<IdlStaleness>(kvKey(projectId), 'json')
  } catch {
    return null
  }
  if (!verdict?.stale) return null
  if (db) {
    const latest = await db
      .prepare('SELECT MAX(version) AS version FROM idl_versions WHERE project_id = ?')
      .bind(projectId)
      .first<{ version: number | null }>()
      .catch(() => null)
    if (latest?.version != null && latest.version !== verdict.idlVersion) return null
  }
  return verdict
}

/** One-line human-readable warning for tool output and risk reasons. */
export function describeIdlStaleness(s: IdlStaleness): string {
  const deployed = s.programDeployedAt ? s.programDeployedAt.slice(0, 10) : `slot ${s.programDeploySlot}`
  return (
    `IDL may be stale: the program was upgraded on ${deployed}, after IDL v${s.idlVersion} ` +
    `(${s.idlCreatedAt.slice(0, 10)}), and it has no on-chain IDL to sync from. ` +
    'Built instructions can have a wrong account list or arguments.'
  )
}

/** Every stored verdict that is currently stale (admin listing). */
export async function listStaleIdls(cache: KVNamespace): Promise<Array<IdlStaleness & { projectId: string }>> {
  const out: Array<IdlStaleness & { projectId: string }> = []
  let cursor: string | undefined
  do {
    const page = await cache.list({ prefix: 'idl-stale:', cursor })
    const values = await Promise.all(page.keys.map((k) => cache.get<IdlStaleness>(k.name, 'json')))
    page.keys.forEach((k, i) => {
      const v = values[i]
      if (v?.stale) out.push({ ...v, projectId: k.name.slice('idl-stale:'.length) })
    })
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  return out
}
