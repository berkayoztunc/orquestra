import { Context, Next } from 'hono'
import { RpcUrlNotAllowedError } from '../utils/solana-rpc'
import { isRpcRateLimitedError, rpcRetryAfterSec } from '../utils/rpc-guard'

/**
 * Structured API error class for consistent error responses
 */
class APIError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code?: string,
    public details?: unknown,
  ) {
    super(message)
    this.name = 'APIError'
  }
}

/**
 * Global error handler middleware.
 * Catches unhandled errors and returns consistent JSON error responses.
 */
export async function errorHandler(c: Context, next: Next) {
  try {
    await next()
  } catch (err) {
    if (err instanceof APIError) {
      return c.json(
        {
          error: err.message,
          code: err.code,
          details: err.details,
        },
        err.statusCode as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500,
      )
    }

    const rpcResponse = rpcErrorResponse(c, err)
    if (rpcResponse) return rpcResponse

    // A caller-supplied RPC URL that failed the allowlist is a client error, not a 500.
    // The message carries the hostname only, never the full URL (which may embed an API key).
    if (err instanceof RpcUrlNotAllowedError) {
      return c.json({ error: err.message, code: 'RPC_URL_NOT_ALLOWED' }, 400)
    }

    // Log unexpected errors
    console.error('Unhandled error:', err)

    return c.json(
      {
        error: 'Internal Server Error',
        message: undefined, // Never leak internal error messages
      },
      500,
    )
  }
}

/**
 * Response for an upstream Solana RPC that is out of quota: 503 with
 * `code: RPC_RATE_LIMITED` and `Retry-After`, so clients can tell "our RPC is
 * saturated, retry later" apart from a bug (500) or their own rate limit (429).
 * Returns null for any other error. Route-level catch blocks call this first
 * because they return their own 500s and the global handler never sees them.
 */
export function rpcErrorResponse(c: Context, err: unknown): Response | null {
  if (!isRpcRateLimitedError(err)) return null
  const retryAfter = rpcRetryAfterSec(err)
  c.header('Retry-After', String(retryAfter))
  return c.json(
    {
      error: 'Solana RPC rate limit reached. Please retry shortly.',
      code: 'RPC_RATE_LIMITED',
      retryAfter,
    },
    503,
  )
}

// ----- Error factory helpers -----








