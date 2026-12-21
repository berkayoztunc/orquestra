/**
 * Shared "compile a published flow's plan (cached) and run it" logic — used
 * by both the REST `POST /flows/:slug/estimate` endpoint and the MCP
 * `estimate_flow` tool, so an MCP-only client can actually run a flow it
 * found via list_flows/get_flow_metadata without needing separate REST
 * access. Also owns the in-isolate compiled-plan cache (content-addressed,
 * no invalidation needed) so both entry points share the same cache instead
 * of each compiling independently.
 */

import type { D1Database } from '@cloudflare/workers-types'
import { compile, type FlowPlan } from '../flow-engine/compiler'
import { run, type RunResult } from '../flow-engine/interpreter'
import type { FlowDocument } from '../flow-engine/fdl-schema'
import type { NodeContext } from '../flow-engine/types'
import {
  flowNetworkProblem,
  inputIssuesReason,
  resolveDeclaredOutputs,
  validateFlowInputs,
  type FlowInputIssue,
  type FlowNetwork,
} from '../flow-engine/request-checks'

const planCache = new Map<string, FlowPlan>()

/** Store an already-compiled plan (e.g. right after publish) so the next estimate/run skips recompiling. */
export function cachePlan(plan: FlowPlan): void {
  planCache.set(plan.hash, plan)
}

async function compilePlan(fdlJson: string, contentHash: string): Promise<FlowPlan> {
  const cached = planCache.get(contentHash)
  if (cached) return cached

  const doc = JSON.parse(fdlJson) as FlowDocument
  const result = await compile(doc)
  if (!result.ok) {
    const detail = result.errors.map((e) => `${e.nodeId ?? e.path ?? ''}: ${e.message}`).join('; ')
    throw new Error(`stored flow version ${contentHash} failed to compile: ${detail}`)
  }
  planCache.set(contentHash, result.plan)
  return result.plan
}

export interface EstimateFlowOutcome {
  versionHash: string
  latencyMs: number
  result: RunResult
  /** Declared output name → value (see resolveDeclaredOutputs). Empty when the run failed. */
  declaredOutputs: Record<string, unknown>
}

export type EstimateFlowResult =
  | { ok: true; outcome: EstimateFlowOutcome }
  | { ok: false; kind: 'not_found'; reason: string }
  /** Rejected before running: `errors` lists bad inputs; `supportedNetworks` is set for a network mismatch. */
  | { ok: false; kind: 'invalid_input'; reason: string; errors?: FlowInputIssue[]; supportedNetworks?: string[] }

export interface EstimateFlowOptions {
  /** The parsed request network (parseFlowNetwork). Checked against `meta.networks` when given. */
  network?: FlowNetwork | 'custom'
}

/**
 * Looks up a published flow by slug, compiles (cached), checks the request network and
 * inputs against the flow's declared contract, and runs it against `inputs`.
 */
export async function estimateFlow(
  db: D1Database,
  ctx: NodeContext,
  slug: string,
  inputs: Record<string, unknown>,
  opts: EstimateFlowOptions = {},
): Promise<EstimateFlowResult> {
  const row = await db
    .prepare(
      `SELECT v.content_hash, v.fdl_json
       FROM flows f
       JOIN flow_versions v ON v.content_hash = f.stable_version_hash
       WHERE f.slug = ? AND f.status = 'published'`,
    )
    .bind(slug)
    .first<{ content_hash: string; fdl_json: string }>()

  if (!row) {
    return { ok: false, kind: 'not_found', reason: `No published flow with slug "${slug}".` }
  }

  const plan = await compilePlan(row.fdl_json, row.content_hash)

  if (opts.network) {
    const problem = flowNetworkProblem(plan.meta, opts.network)
    if (problem) return { ok: false, kind: 'invalid_input', reason: problem, supportedNetworks: plan.meta.networks ?? [] }
  }
  const issues = validateFlowInputs(plan.inputs, inputs)
  if (issues.length > 0) return { ok: false, kind: 'invalid_input', reason: inputIssuesReason(issues), errors: issues }

  const startedAt = Date.now()
  const result = await run(plan, inputs, ctx)
  const latencyMs = Date.now() - startedAt

  const declaredOutputs = result.ok ? resolveDeclaredOutputs(plan, result.nodeOutputs) : {}
  return { ok: true, outcome: { versionHash: row.content_hash, latencyMs, result, declaredOutputs } }
}
