import { NOT_MANUAL_IDL_SQL } from '../services/idl-provenance'
import { Context, Hono } from 'hono'
// Maintained by hand next to the docs (packages/frontend/src/content/docs/api-*.md).
import openapiSpec from '../openapi.json'

type Env = {
  Variables: Record<string, unknown>
  Bindings: {
    DB: any
    FRONTEND_URL: string
    API_BASE_URL: string
  }
}

const app = new Hono<Env>()

function issuerOrigin(requestUrl: string, apiBaseUrl?: string): string {
  return apiBaseUrl || new URL(requestUrl).origin
}

function frontendOrigin(requestUrl: string, frontendUrl?: string): string {
  return frontendUrl || new URL(requestUrl).origin
}

function authServerMetadata(c: Context<Env>) {
  const issuer = issuerOrigin(c.req.url, c.env.API_BASE_URL)
  return {
    issuer,
    authorization_endpoint: `${issuer}/auth/github`,
    token_endpoint: `${issuer}/auth/github/callback`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    grant_types_supported: ['authorization_code'],
    response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['read:user', 'user:email'],
    code_challenge_methods_supported: [],
    service_documentation: `${frontendOrigin(c.req.url, c.env.FRONTEND_URL)}/docs/api`,
  }
}

app.get('/.well-known/openid-configuration', (c) => {
  return c.json(authServerMetadata(c), 200, {
    'Cache-Control': 'public, max-age=3600',
  })
})

app.get('/.well-known/oauth-authorization-server', (c) => {
  return c.json(authServerMetadata(c), 200, {
    'Cache-Control': 'public, max-age=3600',
  })
})

app.get('/.well-known/jwks.json', (c) => {
  return c.json({ keys: [] }, 200, {
    'Cache-Control': 'public, max-age=3600',
  })
})

app.get('/.well-known/oauth-protected-resource', (c) => {
  const issuer = issuerOrigin(c.req.url, c.env.API_BASE_URL)
  const frontend = frontendOrigin(c.req.url, c.env.FRONTEND_URL)

  return c.json(
    {
      resource: `${issuer}/api`,
      authorization_servers: [issuer],
      scopes_supported: ['read:user', 'user:email'],
      bearer_methods_supported: ['header'],
      resource_name: 'Orquestra API',
      resource_documentation: `${frontend}/docs/api`,
    },
    200,
    {
      'Cache-Control': 'public, max-age=3600',
    },
  )
})

app.get('/openapi.json', (c) => {
  const serverUrl = issuerOrigin(c.req.url, c.env.API_BASE_URL)
  const docsUrl = `${frontendOrigin(c.req.url, c.env.FRONTEND_URL)}/docs/api`

  return c.json(
    {
      ...openapiSpec,
      servers: [{ url: serverUrl }],
      externalDocs: { description: 'Human-readable API docs', url: docsUrl },
    },
    200,
    {
      'Cache-Control': 'public, max-age=3600',
      'Content-Type': 'application/openapi+json; charset=utf-8',
    },
  )
})

app.get('/api/discovery/sitemap', async (c) => {
  const db = c.env.DB

  const results = await db
    .prepare(`SELECT p.program_id, p.updated_at FROM projects p WHERE p.is_public = 1 AND ${NOT_MANUAL_IDL_SQL} ORDER BY p.updated_at DESC`)
    .all()

  return c.json(
    {
      entries: (results?.results || []).map((row: any) => ({
        programId: row.program_id,
        lastmod: row.updated_at,
      })),
      generatedAt: new Date().toISOString(),
    },
    200,
    {
      'Cache-Control': 'public, max-age=300',
    },
  )
})

export default app