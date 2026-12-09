/**
 * Solana RPC quota guard.
 *
 * When our RPC provider runs out of quota it answers HTTP 429. Before this
 * module, every caller kept hammering it (and the public mainnet fallback,
 * which is also 429-heavy), and each failure surfaced as a generic
 * `Error("RPC request failed: HTTP 429")` — a 500 on REST, a vague tool error
 * on MCP, and, worst, a `null` in the IDL fetchers that the candidate pipeline
 * read as "this program has no IDL".
 *
 * This module gives that condition one shape:
 *
 * - `RpcRateLimitedError` — thrown once every endpoint for a call is rate
 *   limited (or cooling down). Carries `retryAfterSec`, no URLs (they embed
 *   API keys). REST maps it to 503 + `Retry-After`; MCP returns it as a tool
 *   error; background jobs pause instead of marking rows.
 * - A per-isolate circuit breaker: after a 429 an endpoint is skipped for its
 *   `Retry-After` (default 30 s, clamped 5–300 s), so a drained quota costs one
 *   request per isolate per cooldown instead of one per call.
 *
 * The breaker is in-memory on purpose: it needs no binding, adds no latency,
 * and every isolate re-learns the state from its own first 429.
 */

const DEFAULT_COOLDOWN_SEC = 30
const MIN_COOLDOWN_SEC = 5
const MAX_COOLDOWN_SEC = 300

/** Endpoint URL → epoch ms until which it is skipped. Keyed by the full URL, never logged. */
const cooldownUntil = new Map<string, number>()

export class RpcRateLimitedError extends Error {
  readonly code = 'RPC_RATE_LIMITED'
  constructor(public readonly retryAfterSec: number) {
    super(`RPC_RATE_LIMITED: Solana RPC rate limit reached. Retry in ${retryAfterSec}s.`)
    this.name = 'RpcRateLimitedError'
  }
}

/**
 * True for an `RpcRateLimitedError`, including one that crossed a Workflow
 * step boundary (steps serialize errors, so `instanceof` is lost there).
 */
export function isRpcRateLimitedError(err: unknown): err is RpcRateLimitedError {
  if (err instanceof RpcRateLimitedError) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; message?: unknown; code?: unknown }
  return (
    e.name === 'RpcRateLimitedError' ||
    e.code === 'RPC_RATE_LIMITED' ||
    (typeof e.message === 'string' && e.message.startsWith('RPC_RATE_LIMITED'))
  )
}

/** `retryAfterSec` of a (possibly serialized) rate-limit error, else the default. */
export function rpcRetryAfterSec(err: unknown): number {
  if (err instanceof RpcRateLimitedError) return err.retryAfterSec
  const message = err && typeof err === 'object' ? (err as { message?: unknown }).message : undefined
  const match = typeof message === 'string' ? /Retry in (\d+)s/.exec(message) : null
  return match ? Number(match[1]) : DEFAULT_COOLDOWN_SEC
}

function clampCooldown(sec: number): number {
  if (!Number.isFinite(sec)) return DEFAULT_COOLDOWN_SEC
  return Math.min(MAX_COOLDOWN_SEC, Math.max(MIN_COOLDOWN_SEC, Math.ceil(sec)))
}

/** Parse a `Retry-After` header (seconds or HTTP date) into seconds. */
export function parseRetryAfter(header: string | null | undefined): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return seconds
  const date = Date.parse(header)
  if (Number.isFinite(date)) return (date - Date.now()) / 1000
  return undefined
}

/** Seconds left on an endpoint's cooldown; 0 when it may be called. */
export function rpcCooldownRemainingSec(url: string): number {
  const until = cooldownUntil.get(url)
  if (!until) return 0
  const remaining = until - Date.now()
  if (remaining <= 0) {
    cooldownUntil.delete(url)
    return 0
  }
  return Math.ceil(remaining / 1000)
}

/** Record a 429 from `url`; returns the cooldown applied, in seconds. */
export function noteRpcRateLimited(url: string, retryAfterSec?: number): number {
  const sec = clampCooldown(retryAfterSec ?? DEFAULT_COOLDOWN_SEC)
  cooldownUntil.set(url, Date.now() + sec * 1000)
  return sec
}

/**
 * Throw `RpcRateLimitedError` when every endpoint in `urls` is cooling down.
 * Returns the endpoints that may be called, in their original order.
 */
export function availableRpcUrls(urls: string[]): string[] {
  const available = urls.filter((url) => rpcCooldownRemainingSec(url) === 0)
  if (available.length === 0 && urls.length > 0) {
    throw new RpcRateLimitedError(Math.min(...urls.map(rpcCooldownRemainingSec)))
  }
  return available
}

/** The error to throw when every endpoint of a call came back rate limited. */
export function rateLimitedErrorFor(urls: string[]): RpcRateLimitedError {
  const remaining = urls.map(rpcCooldownRemainingSec).filter((s) => s > 0)
  return new RpcRateLimitedError(remaining.length ? Math.min(...remaining) : DEFAULT_COOLDOWN_SEC)
}

/**
 * True when an error thrown by a third-party RPC client (@solana/kit,
 * @solana/web3.js) is an HTTP 429. Kit's production build codes its messages,
 * so the status is read from `context.statusCode` first.
 */
export function isRateLimitLikeError(err: unknown): boolean {
  if (isRpcRateLimitedError(err)) return true
  if (!err || typeof err !== 'object') return false
  const context = (err as { context?: { statusCode?: unknown } }).context
  if (context?.statusCode === 429) return true
  const message = (err as { message?: unknown }).message
  return typeof message === 'string' && /\b429\b|Too Many Requests/i.test(message)
}

/**
 * `fetch` for `@solana/web3.js` `Connection`: skips an endpoint that is cooling
 * down and turns a 429 into `RpcRateLimitedError` (web3.js would otherwise
 * retry 429s with backoff, spending more quota and wall time).
 */
export const guardedRpcFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const remaining = rpcCooldownRemainingSec(url)
  if (remaining > 0) throw new RpcRateLimitedError(remaining)
  const response = await fetch(input, init)
  if (response.status === 429) {
    throw new RpcRateLimitedError(noteRpcRateLimited(url, parseRetryAfter(response.headers.get('Retry-After'))))
  }
  return response
}

/** Test hook: clear all cooldowns. */
export function resetRpcCooldowns(): void {
  cooldownUntil.clear()
}
