import type { publishFlowVersion } from '../../src/services/flow-publisher'

// A more capable fake D1 than the one in flow-engine.test.ts's publishFlowVersion
// tests — this one also serves the JOIN-shaped SELECTs used by flow-catalog.ts
// and flow-estimator.ts, so real publishFlowVersion + real listFlows/getFlowMetadata/
// estimateFlow can be exercised together end to end without a live D1.
export function makeFakeDb() {
  interface FlowRow {
    id: string
    slug: string
    intent: string
    protocol: string | null
    tier: string
    status: string
    stable_version_hash: string | null
    updated_at: string
  }
  interface VersionRow {
    content_hash: string
    flow_id: string
    version: number
    fdl_json: string
    metadata_json: string
  }
  const flows: FlowRow[] = []
  const versions: VersionRow[] = []

  const db = {
    prepare(sql: string) {
      function withArgs(args: unknown[]) {
        return {
            async first<T>(): Promise<T | null> {
              if (sql.includes('SELECT id FROM flows WHERE slug')) {
                const row = flows.find((f) => f.slug === args[0])
                return (row ? { id: row.id } : null) as T | null
              }
              if (sql.includes('SELECT content_hash FROM flow_versions WHERE content_hash')) {
                const row = versions.find((v) => v.content_hash === args[0])
                return (row ? { content_hash: row.content_hash } : null) as T | null
              }
              if (sql.includes('MAX(version)')) {
                const rows = versions.filter((v) => v.flow_id === args[0])
                return { max_version: rows.reduce((m, v) => Math.max(m, v.version), 0) } as T
              }
              // JOIN-shaped single-row lookups (getFlowMetadata / estimateFlow), both filtered by slug + published
              if (sql.includes('WHERE f.slug = ? AND f.status')) {
                const flow = flows.find((f) => f.slug === args[0] && f.status === 'published')
                if (!flow) return null
                const version = versions.find((v) => v.content_hash === flow.stable_version_hash)
                if (!version) return null
                if (sql.includes('v.fdl_json')) {
                  return { content_hash: version.content_hash, fdl_json: version.fdl_json } as T
                }
                return { slug: flow.slug, intent: flow.intent, protocol: flow.protocol, tier: flow.tier, metadata_json: version.metadata_json } as T
              }
              return null
            },
            async all<T>(): Promise<{ results: T[] }> {
              if (sql.includes("WHERE f.status = 'published'")) {
                const results = flows
                  .filter((f) => f.status === 'published')
                  .map((f) => {
                    const version = versions.find((v) => v.content_hash === f.stable_version_hash)!
                    return { slug: f.slug, intent: f.intent, protocol: f.protocol, tier: f.tier, metadata_json: version.metadata_json } as T
                  })
                  .sort((a: any, b: any) => (a.slug > b.slug ? 1 : -1))
                return { results }
              }
              return { results: [] }
            },
            async run() {
              if (sql.startsWith('INSERT INTO flows')) {
                const [id, slug, intent, protocol, tier, , updated_at] = args as string[]
                flows.push({ id, slug, intent, protocol, tier, status: 'draft', stable_version_hash: null, updated_at })
              } else if (sql.startsWith('INSERT INTO flow_versions')) {
                const [content_hash, flow_id, version, fdl_json, , metadata_json] = args as [string, string, number, string, string, string]
                versions.push({ content_hash, flow_id, version, fdl_json, metadata_json })
              } else if (sql.includes("status = 'published'")) {
                const [stable_version_hash, updated_at, id] = args as string[]
                const row = flows.find((f) => f.id === id)
                if (row) {
                  row.status = 'published'
                  row.stable_version_hash = stable_version_hash
                  row.updated_at = updated_at
                }
              } else if (sql.startsWith('UPDATE flows SET updated_at')) {
                const [updated_at, id] = args as string[]
                const row = flows.find((f) => f.id === id)
                if (row) row.updated_at = updated_at
              }
              return { success: true }
            },
        }
      }
      return { bind: (...args: unknown[]) => withArgs(args), ...withArgs([]) }
    },
  }
  return { db: db as unknown as Parameters<typeof publishFlowVersion>[0], flows, versions }
}

