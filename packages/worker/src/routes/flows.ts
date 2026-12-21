import { Hono, type Context } from 'hono'
import type { D1Database, KVNamespace } from '@cloudflare/workers-types'

import { registerAllNodes } from '../flow-engine'
import { compile } from '../flow-engine/compiler'
import type { FlowDocument } from '../flow-engine/fdl-schema'
import type { NodeContext } from '../flow-engine/types'
import { resolveSolanaRpcUrl, RpcUrlNotAllowedError } from '../utils/solana-rpc'
import { ingestKeyMiddleware } from '../middleware/auth'
import { FlowNotProvenError, publishFlowVersion } from '../services/flow-publisher'
import { recordFlowRun } from '../services/flow-runs'
import { listFlows, getFlowMetadata } from '../services/flow-catalog'
import { cachePlan, estimateFlow } from '../services/flow-estimator'
import { TxOptionError, validateTxOptions, isTxV1Disabled } from '../services/tx-v1'
import { isRpcRateLimitedError, rpcRetryAfterSec } from '../utils/rpc-guard'
import { markDiffsUnavailable, parseFlowNetwork } from '../flow-engine/request-checks'
import { consumeRateLimit, clientIdentifier, DIFF_RATE_LIMIT } from '../middleware/rate-limit'

registerAllNodes()

type Env = {
  Variables: Record<string, unknown>
  Bindings: {
    DB: D1Database
    CACHE: KVNamespace
    IDLS: KVNamespace
    INGEST_API_KEY: string
    SOLANA_RPC_URL: string
    SOLANA_MAINNET_RPC_URL?: string
    SOLANA_FALLBACK_RPC_URLS?: string
    SOLANA_MAINNET_FALLBACK_RPC_URLS?: string
    SOLANA_DEVNET_RPC_URL?: string
    SOLANA_TESTNET_RPC_URL?: string
    TX_V1_DISABLED?: string
  }
}

const app = new Hono<Env>()

/**
 * Every flow-engine response must be a response — never an unhandled throw
 * that falls through to the app-wide `errorHandler` middleware, which
 * deliberately strips error messages for security (`message: undefined`,
 * see middleware/error-handler.ts). That's correct for the general API, but
 * wrong here: flow responses are consumed by LLMs deciding whether to retry,
 * fix their FDL, or fix their inputs — they need a real reason every time,
 * including when the failure is on our side. `kind: 'system_error'` is the
 * one case where the underlying message isn't included in the response
 * (logged server-side instead, same posture as the rest of the app) — every
 * other kind is safe to expose in full because it only ever describes the
 * flow's own structure or the caller's own inputs, never server internals.
 */
function systemErrorResponse(c: Context<Env>, route: string, err: unknown) {
  // A caller-supplied RPC URL that failed the allowlist is the caller's problem,
  // not a system fault — and it must not be reported as a retryable 500.
  if (err instanceof RpcUrlNotAllowedError || err instanceof TxOptionError) {
    return c.json({ ok: false, kind: 'invalid_input', reason: err.message }, 400)
  }

  console.error(`${route} failed`, err)
  return c.json(
    {
      ok: false,
      kind: 'system_error',
      reason:
        'Internal server error handling this request. This is not necessarily a problem with the flow, ' +
        'the FDL, or the inputs provided — retry, or report it if it persists.',
    },
    500,
  )
}

/**
 * The one 503 shape for an upstream Solana RPC out of quota, whether it surfaced inside
 * a node (`nodeId` set) or outside the run (`nodeId: null`). `extra` carries
 * `watermark: 'estimate'` on the estimate route.
 */
function rpcRateLimitedResponse(
  c: Context<Env>,
  retryAfter: number,
  nodeId: string | null,
  extra: Record<string, unknown> = {},
) {
  c.header('Retry-After', String(retryAfter))
  return c.json(
    {
      ok: false,
      ...extra,
      kind: 'rpc_rate_limited',
      code: 'RPC_RATE_LIMITED',
      reason: 'Solana RPC rate limit reached. Please retry shortly.',
      retryAfter,
      nodeId,
    },
    503,
  )
}

/** Route-level catch: RPC quota → 503 (shared shape), anything else → systemErrorResponse. */
function caughtErrorResponse(c: Context<Env>, route: string, err: unknown, extra: Record<string, unknown> = {}) {
  if (isRpcRateLimitedError(err)) return rpcRateLimitedResponse(c, rpcRetryAfterSec(err), null, extra)
  return systemErrorResponse(c, route, err)
}

function notFoundResponse(c: Context<Env>, slug: string) {
  return c.json({ ok: false, kind: 'not_found', reason: `No published flow with slug "${slug}".` }, 404)
}

/**
 * Reads a JSON object body. An empty body is `{}`; anything that is not a JSON object
 * is an error the route turns into a 400 (never silently treated as `{}`).
 */
async function readJsonObject(c: Context<Env>): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; reason: string }> {
  const text = await c.req.text()
  if (text.trim() === '') return { ok: true, body: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'Request body is not valid JSON.' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'Request body must be a JSON object.' }
  }
  return { ok: true, body: parsed as Record<string, unknown> }
}

/**
 * GET /flows — catalog listing/search, read from the D1 `flows`/`flow_versions`
 * registry (migration 024). Empty until something is actually published —
 * there is no built-in/bundled flow data. Query params: `q` (free-text),
 * `intent`, `protocol`, `limit`. The same search is exposed over MCP as the
 * `list_flows` tool (routes/flow-mcp.ts) for MCP-only clients.
 */
app.get('/', async (c) => {
  try {
    const flows = await listFlows(c.env.DB, {
      query: c.req.query('q') || undefined,
      intent: c.req.query('intent') || undefined,
      protocol: c.req.query('protocol') || undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    })
    return c.json({ ok: true, flows })
  } catch (err) {
    return caughtErrorResponse(c, 'GET /flows', err)
  }
})

/** GET /flows/:slug — published contract for one flow. */
app.get('/:slug', async (c) => {
  const slug = c.req.param('slug')
  try {
    const flow = await getFlowMetadata(c.env.DB, slug)
    if (!flow) return notFoundResponse(c, slug)
    return c.json({ ok: true, ...flow })
  } catch (err) {
    return caughtErrorResponse(c, `GET /flows/${slug}`, err)
  }
})

/**
 * POST /flows — admin publish/upload. Same `X-Ingest-Key` auth as the
 * existing IDL bulk-ingest endpoint (`POST /api/ingest/idl`). Compiles the
 * submitted FDL document (rejecting anything that fails the static
 * compiler — unknown node types, cycles, dangling references), then
 * upserts it into the D1 `flows`/`flow_versions` registry (migration 024)
 * as a new content-addressed version.
 *
 * This is the one and only write path into the flow catalog today — there
 * is no AI-authoring pipeline yet (design doc §8.3, later phase). Until
 * that exists, flows are hand-authored (or generated out-of-band by
 * whatever means) and uploaded through this endpoint.
 *
 * Body: { fdl: FlowDocument, tier?: 'instruction'|'intent'|'composed', publish?: boolean }
 * `publish` defaults to true — this endpoint is already the trusted/admin
 * approval gate (protected by INGEST_API_KEY), so there's no separate
 * review step for MVP. Pass `publish: false` to land a draft version
 * without moving the `@stable` alias.
 */
app.post('/', ingestKeyMiddleware, async (c) => {
  try {
    type PublishBody = { fdl?: FlowDocument; tier?: string; publish?: boolean }
    const parsed = await readJsonObject(c)
    if (!parsed.ok) return c.json({ ok: false, kind: 'bad_request', reason: parsed.reason }, 400)
    const body = parsed.body as PublishBody

    if (!body.fdl) {
      return c.json({ ok: false, kind: 'bad_request', reason: 'body.fdl is required.' }, 400)
    }

    const compiled = await compile(body.fdl)
    if (!compiled.ok) {
      return c.json(
        {
          ok: false,
          kind: 'compile_error',
          reason: 'FDL failed to compile — not published. See `errors` for exactly what to fix.',
          errors: compiled.errors,
        },
        400,
      )
    }

    const { plan } = compiled
    let result
    try {
      result = await publishFlowVersion(c.env.DB, body.fdl, plan, {
        tier: body.tier,
        publish: body.publish,
        requireProof: true,
      })
    } catch (err) {
      // 409, not 500: the request is well-formed and the server is healthy — the
      // document simply has not been proven yet, and the caller fixes that by running
      // simulate_flow. A 5xx would tell a client to retry the one thing that cannot
      // start working on its own.
      if (err instanceof FlowNotProvenError) {
        return c.json({ ok: false, error: err.message, contentHash: err.contentHash }, 409)
      }
      throw err
    }
    cachePlan(plan)

    return c.json({ ok: true, ...result })
  } catch (err) {
    return caughtErrorResponse(c, 'POST /flows', err)
  }
})

/**
 * POST /flows/:slug/estimate — resolve + build + compose + simulate. No
 * payment, no settlement (x402 execute endpoint is a later phase). Response
 * is watermarked `estimate` per design doc §15's `estimate_flow` contract.
 * Same logic is exposed over MCP as the `estimate_flow` tool.
 */
app.post('/:slug/estimate', async (c) => {
  const slug = c.req.param('slug')
  const watermark = { watermark: 'estimate' as const }
  try {
    type EstimateBody = { inputs?: unknown; network?: unknown; rpcUrlOverride?: string; txVersion?: string; includeDiffs?: boolean }
    const parsed = await readJsonObject(c)
    if (!parsed.ok) return c.json({ ok: false, kind: 'bad_request', reason: parsed.reason }, 400)
    const body = parsed.body as EstimateBody

    if (body.inputs !== undefined && (body.inputs === null || typeof body.inputs !== 'object' || Array.isArray(body.inputs))) {
      return c.json({ ok: false, kind: 'invalid_input', reason: '`inputs` must be a JSON object of input name → value.' }, 400)
    }
    const inputs = (body.inputs ?? {}) as Record<string, unknown>

    // Unknown names are rejected (a typo used to run on mainnet); meta.networks is checked in estimateFlow.
    const network = parseFlowNetwork(body.network)
    if (!network.ok) return c.json({ ok: false, kind: 'invalid_input', reason: network.reason }, 400)

    const { rpcUrl, cluster } = resolveSolanaRpcUrl({
      network: typeof body.network === 'string' ? body.network : 'mainnet-beta',
      rpcUrlOverride: body.rpcUrlOverride,
      env: c.env,
    })
    // Opt-in run-level transaction format; invalid values / kill switch → 400 (invalid_input).
    const tx = validateTxOptions({ txVersion: body.txVersion, env: c.env })
    // Opt-in balance diffs share the 60/min diff budget; over budget the run proceeds without them.
    const diffsRequested = body.includeDiffs === true
    const diffsAllowed = diffsRequested
      ? await consumeRateLimit(
          c.env.CACHE,
          clientIdentifier(c.req.raw.headers),
          DIFF_RATE_LIMIT,
          c.executionCtx?.waitUntil ? (p) => c.executionCtx.waitUntil(p) : undefined,
        )
      : false
    const ctx: NodeContext = {
      db: c.env.DB, cache: c.env.CACHE, idls: c.env.IDLS, rpcUrl,
      txVersion: tx.txVersion, txV1Disabled: isTxV1Disabled(c.env),
      ...(diffsAllowed ? { includeDiffs: true } : {}),
    }

    const outcome = await estimateFlow(c.env.DB, ctx, slug, inputs, {
      // rpcUrlOverride wins over network, and its cluster cannot be checked against meta.networks.
      network: cluster === 'custom' ? 'custom' : network.network,
    })
    if (!outcome.ok) {
      if (outcome.kind === 'not_found') return notFoundResponse(c, slug)
      const { ok: _ok, ...rest } = outcome
      return c.json({ ok: false, ...rest }, 400)
    }

    const { versionHash, latencyMs, result, declaredOutputs } = outcome.outcome
    c.executionCtx?.waitUntil(
      recordFlowRun(c.env.DB, { versionHash, inputs, result, latencyMs }).catch((err) =>
        console.error(`failed to record flow_runs row for ${slug}`, err),
      ),
    )

    if (!result.ok && result.error.code === 'RPC_RATE_LIMITED') {
      return rpcRateLimitedResponse(c, result.error.retryAfterSec ?? 30, result.error.nodeId ?? null, watermark)
    }

    if (!result.ok) {
      return c.json(
        {
          ok: false,
          ...watermark,
          kind: 'run_error',
          reason: result.error.message,
          nodeId: result.error.nodeId ?? null,
          partialOutputs: result.nodeOutputs,
        },
        422,
      )
    }

    const diffsRefused = diffsRequested && !diffsAllowed
    if (diffsRefused) markDiffsUnavailable(result.nodeOutputs)

    return c.json({
      ok: true,
      ...watermark,
      // Declared output name → value (e.g. `result.transactions`), as listed by GET /flows/:slug.
      result: declaredOutputs,
      // Every node's output keyed by node id — kept for compatibility and debugging.
      outputs: result.nodeOutputs,
      ...(diffsRefused ? { balanceChangesUnavailableReason: 'diff_rate_limited' } : {}),
    })
  } catch (err) {
    return caughtErrorResponse(c, `POST /flows/${slug}/estimate`, err, watermark)
  }
})

export default app
