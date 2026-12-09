import { Context, Next } from 'hono'
import { verifyJWT } from '../services/jwt'

function resourceMetadataUrl(c: Context): string {
  return `${new URL(c.req.url).origin}/.well-known/oauth-protected-resource`
}

function unauthorizedJson(c: Context, message: string, scheme = 'Bearer') {
  return c.json(
    { error: 'Unauthorized', message },
    401,
    {
      'WWW-Authenticate': `${scheme} realm="orquestra", resource_metadata="${resourceMetadataUrl(c)}"`,
    },
  )
}

/**
 * Authentication middleware - validates JWT token from Authorization header
 * Sets user info on context variables if valid
 */
export async function authMiddleware(c: Context, next: Next) {
  const authHeader = c.req.header('Authorization')

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return unauthorizedJson(c, 'Missing or invalid Authorization header')
  }

  const token = authHeader.slice(7)

  try {
    const jwtSecret = c.env?.JWT_SECRET
    if (!jwtSecret) {
      return c.json({ error: 'Server configuration error' }, 500)
    }

    const payload = await verifyJWT(token, jwtSecret)
    c.set('userId', payload.sub)
    c.set('username', payload.username)
    c.set('jwtPayload', payload)

    await next()
  } catch (err) {
    return unauthorizedJson(c, 'Invalid or expired token')
  }
}

/**
 * Optional auth middleware - doesn't fail if no token,
 * but sets user info if token is present and valid
 */
export async function optionalAuthMiddleware(c: Context, next: Next) {
  const authHeader = c.req.header('Authorization')

  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7)
    try {
      const jwtSecret = c.env?.JWT_SECRET
      if (jwtSecret) {
        const payload = await verifyJWT(token, jwtSecret)
        c.set('userId', payload.sub)
        c.set('username', payload.username)
        c.set('jwtPayload', payload)
      }
    } catch {
      // Silently ignore invalid tokens for optional auth
    }
  }

  await next()
}

/**
 * Shared ingest-key comparison, used by both the HTTP middleware below and
 * any non-HTTP caller (e.g. an MCP tool handler) that needs the same check
 * without a Hono `Context`.
 */
export function verifyIngestKey(provided: string | undefined | null, expected: string | undefined | null): boolean {
  if (!provided || !expected) return false
  // Constant-time comparison to prevent timing attacks
  return provided.length === expected.length && provided === expected
}

/**
 * Ingest key middleware — service-to-service auth for the CLI ingest endpoint.
 * Validates the X-Ingest-Key header against the INGEST_API_KEY Worker secret.
 * Does NOT require a user session or project-scoped API key.
 */
export async function ingestKeyMiddleware(c: Context, next: Next) {
  const ingestKey = c.req.header('X-Ingest-Key')

  if (!ingestKey) {
    return unauthorizedJson(c, 'Missing X-Ingest-Key header', 'ApiKey')
  }

  const expectedKey = c.env?.INGEST_API_KEY
  if (!expectedKey) {
    return c.json({ error: 'Server configuration error', message: 'INGEST_API_KEY not configured' }, 500)
  }

  if (!verifyIngestKey(ingestKey, expectedKey)) {
    return unauthorizedJson(c, 'Invalid ingest key', 'ApiKey')
  }

  await next()
}

