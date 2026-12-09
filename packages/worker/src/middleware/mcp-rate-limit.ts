/**
 * Per-IP rate limit for the MCP endpoints (/mcp, /flow/mcp).
 *
 * Only `tools/call` messages count: those are what reach the Solana RPC.
 * `initialize`, `tools/list` and notifications stay free so a client can
 * always connect and discover tools.
 *
 * Backed by the Workers Rate Limiting binding (MCP_RATE_LIMITER in
 * wrangler.toml), not KV: no extra writes or latency per call. The binding's
 * counters are per Cloudflare location and eventually consistent — a guard
 * against scripted floods, not exact accounting.
 */

/** The Workers Rate Limiting binding (declared locally; older workers-types lack it). */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/** Must match the period of MCP_RATE_LIMITER in wrangler.toml. */
const MCP_RATE_LIMIT_PERIOD_SEC = 60

type JsonRpcMessage = { method?: unknown; id?: unknown }

async function toolCallIds(request: Request): Promise<unknown[] | null> {
  if (request.method !== 'POST') return null
  let parsed: unknown
  try {
    parsed = await request.clone().json()
  } catch {
    return null // let the MCP transport report the malformed body
  }
  const messages = (Array.isArray(parsed) ? parsed : [parsed]) as JsonRpcMessage[]
  const calls = messages.filter((m) => m && typeof m === 'object' && m.method === 'tools/call')
  return calls.length ? calls.map((m) => m.id ?? null) : null
}

/**
 * Returns a 429 response when the caller is over its tool-call budget, or
 * null to let the request through. Fails open when the binding is missing
 * (local dev without it) or errors.
 */
export async function enforceMcpRateLimit(
  request: Request,
  limiter: RateLimitBinding | undefined,
  endpoint: 'mcp' | 'flow-mcp',
): Promise<Response | null> {
  if (!limiter) return null
  const ids = await toolCallIds(request)
  if (!ids) return null

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  try {
    const { success } = await limiter.limit({ key: `${endpoint}:${ip}` })
    if (success) return null
  } catch (err) {
    console.error('[mcp-rate-limit] limiter failed, allowing request:', err)
    return null
  }

  const message = `Rate limit exceeded: too many tool calls. Retry in ${MCP_RATE_LIMIT_PERIOD_SEC}s.`
  const errors = ids.map((id) => ({
    jsonrpc: '2.0',
    id,
    error: { code: -32029, message, data: { code: 'RATE_LIMIT_EXCEEDED', retryAfter: MCP_RATE_LIMIT_PERIOD_SEC } },
  }))
  return new Response(JSON.stringify(errors.length === 1 ? errors[0] : errors), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(MCP_RATE_LIMIT_PERIOD_SEC),
    },
  })
}
