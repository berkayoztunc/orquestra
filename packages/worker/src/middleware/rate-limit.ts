import { Context, Next } from 'hono'

/**
 * Simple rate limiter using Cloudflare KV as a counter store.
 * Each key tracks request count within a TTL window.
 *
 * For production, consider Cloudflare Rate Limiting rules instead.
 */
interface RateLimitOptions {
  /** Max requests per window */
  limit: number
  /** Window duration in seconds */
  windowSec: number
  /** Key prefix for KV storage */
  prefix?: string
  /** Extract identifier from request (default: IP + path) */
  keyFn?: (c: Context) => string
}

interface RateLimitEntry {
  count: number
  resetAt: number
}

const defaultKeyFn = (c: Context): string => {
  const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown'
  return ip
}

function rateLimiter(opts: RateLimitOptions) {
  const { limit, windowSec, prefix = 'rl', keyFn = defaultKeyFn } = opts

  return async (c: Context, next: Next) => {
    const cache = c.env?.CACHE as { get: (k: string) => Promise<string | null>; put: (k: string, v: string, o?: { expirationTtl?: number }) => Promise<void> } | undefined
    if (!cache) {
      // If no KV available, skip rate limiting
      await next()
      return
    }

    const identifier = keyFn(c)
    const key = `${prefix}:${identifier}`

    try {
      const raw = await cache.get(key)
      const now = Date.now()

      let entry: RateLimitEntry
      if (raw) {
        entry = JSON.parse(raw) as RateLimitEntry
        if (now > entry.resetAt) {
          // Window expired, reset
          entry = { count: 1, resetAt: now + windowSec * 1000 }
        } else {
          entry.count++
        }
      } else {
        entry = { count: 1, resetAt: now + windowSec * 1000 }
      }

      // Set rate limit headers
      const remaining = Math.max(0, limit - entry.count)
      c.header('X-RateLimit-Limit', String(limit))
      c.header('X-RateLimit-Remaining', String(remaining))
      c.header('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)))

      if (entry.count > limit) {
        const retryAfter = Math.ceil((entry.resetAt - now) / 1000)
        c.header('Retry-After', String(retryAfter))
        return c.json(
          {
            error: 'Too Many Requests',
            message: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
            retryAfter,
          },
          429,
        )
      }

      // Store updated count with TTL — deferred so the KV write never blocks the response
      const putPromise = cache.put(key, JSON.stringify(entry), { expirationTtl: windowSec + 10 })
      if (c.executionCtx?.waitUntil) {
        c.executionCtx.waitUntil(putPromise.catch(() => {}))
      } else {
        await putPromise
      }
    } catch {
      // On KV errors, allow the request through
    }

    await next()
  }
}

/** Preset: general API — 100 req/min */
export const apiRateLimit = rateLimiter({
  limit: 100,
  windowSec: 60,
  prefix: 'rl:api',
})

/** Preset: auth endpoints — 20 req/min */
export const authRateLimit = rateLimiter({
  limit: 20,
  windowSec: 60,
  prefix: 'rl:auth',
})

/** Preset: IDL upload — 10 req/min */
export const uploadRateLimit = rateLimiter({
  limit: 10,
  windowSec: 60,
  prefix: 'rl:upload',
})

/** Preset: transaction build — 30 req/min */
export const buildRateLimit = rateLimiter({
  limit: 30,
  windowSec: 60,
  prefix: 'rl:build',
})

/** Preset: transaction explain — 5 req/min (decode + simulate + diff + IDL lookups per call). */
export const explainRateLimit = rateLimiter({
  limit: 5,
  windowSec: 60,
  prefix: 'rl:explain',
})

type KvCounter = {
  get: (k: string) => Promise<string | null>
  put: (k: string, v: string, o?: { expirationTtl?: number }) => Promise<void>
}

/** Balance-diff requests (`includeDiffs: true`) — 60 per minute per caller, on every endpoint. */
export const DIFF_RATE_LIMIT = { limit: 60, windowSec: 60, prefix: 'rl:diff' } as const

/**
 * Consume one unit of a KV-backed budget outside the middleware chain — for limits that depend
 * on the request body (e.g. `includeDiffs`) or that MCP tools apply per call. Same counter
 * format as rateLimiter(). Fails open (returns true) without KV or on KV errors.
 */
export async function consumeRateLimit(
  cache: KvCounter | undefined | null,
  identifier: string,
  opts: { limit: number; windowSec: number; prefix: string },
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<boolean> {
  if (!cache) return true
  const key = `${opts.prefix}:${identifier}`
  try {
    const raw = await cache.get(key)
    const now = Date.now()
    let entry: RateLimitEntry = raw ? (JSON.parse(raw) as RateLimitEntry) : { count: 0, resetAt: now + opts.windowSec * 1000 }
    if (now > entry.resetAt) entry = { count: 0, resetAt: now + opts.windowSec * 1000 }
    entry.count++
    if (entry.count > opts.limit) return false
    const put = cache.put(key, JSON.stringify(entry), { expirationTtl: opts.windowSec + 10 }).catch(() => {})
    if (waitUntil) waitUntil(put)
    else await put
    return true
  } catch {
    return true
  }
}

/** Caller identity used by the KV rate limiters (IP). */
export function clientIdentifier(headers: { get(name: string): string | null | undefined }): string {
  return headers.get('CF-Connecting-IP') || headers.get('X-Forwarded-For') || 'unknown'
}
