import { describe, test, expect, afterEach } from 'bun:test'
import {
  RpcRateLimitedError,
  isRpcRateLimitedError,
  rpcRetryAfterSec,
  rpcCooldownRemainingSec,
  noteRpcRateLimited,
  isRateLimitLikeError,
  guardedRpcFetch,
  resetRpcCooldowns,
} from '../src/utils/rpc-guard'
import { rpcFetch, getSignaturesForAddress, buildBackgroundRpcUrlList } from '../src/utils/solana-rpc'
import { fetchAnchorIDLFromChain, hasProgramOwnedAnchorIdlAccount } from '../src/services/idl-fetcher'
import { checkOnChainIdl } from '../src/services/onchain-idl-check'
import { processCandidates } from '../src/services/idl-sync'
import { enforceMcpRateLimit } from '../src/middleware/mcp-rate-limit'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  resetRpcCooldowns()
})

const A = 'https://rpc-a.example.com'
const B = 'https://rpc-b.example.com'
const PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

/** Mock fetch answering per-URL with a status; counts calls per URL. */
function mockFetch(statusByUrl: Record<string, number>, body: unknown = { jsonrpc: '2.0', id: 1, result: [] }) {
  const calls: Record<string, number> = {}
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input.url
    calls[url] = (calls[url] ?? 0) + 1
    const status = statusByUrl[url] ?? 200
    return new Response(status === 200 ? JSON.stringify(body) : 'Too Many Requests', {
      status,
      headers: status === 429 ? { 'Retry-After': '12' } : {},
    })
  }) as typeof fetch
  return calls
}

describe('rpc-guard', () => {
  test('RpcRateLimitedError survives serialization (workflow step boundary)', () => {
    const err = new RpcRateLimitedError(42)
    const serialized = { name: err.name, message: err.message }
    expect(isRpcRateLimitedError(err)).toBe(true)
    expect(isRpcRateLimitedError(serialized)).toBe(true)
    expect(rpcRetryAfterSec(serialized)).toBe(42)
    expect(isRpcRateLimitedError(new Error('RPC request failed: HTTP 500'))).toBe(false)
  })

  test('cooldown is clamped and expires per URL', () => {
    expect(noteRpcRateLimited(A, 1)).toBe(5)
    expect(noteRpcRateLimited(B, 10_000)).toBe(300)
    expect(rpcCooldownRemainingSec(A)).toBeGreaterThan(0)
    expect(rpcCooldownRemainingSec('https://other.example.com')).toBe(0)
  })

  test('isRateLimitLikeError reads @solana/kit context.statusCode', () => {
    expect(isRateLimitLikeError({ message: 'Solana error #8100002', context: { statusCode: 429 } })).toBe(true)
    expect(isRateLimitLikeError({ message: 'Solana error #8100002', context: { statusCode: 500 } })).toBe(false)
    expect(isRateLimitLikeError(new Error('HTTP error (429): Too Many Requests'))).toBe(true)
  })

  test('guardedRpcFetch throws on 429 and then short-circuits', async () => {
    const calls = mockFetch({ [A]: 429 })
    await expect(guardedRpcFetch(A, { method: 'POST' })).rejects.toBeInstanceOf(RpcRateLimitedError)
    await expect(guardedRpcFetch(A, { method: 'POST' })).rejects.toBeInstanceOf(RpcRateLimitedError)
    expect(calls[A]).toBe(1)
  })
})

describe('rpcFetch', () => {
  test('fails over past a 429 endpoint', async () => {
    mockFetch({ [A]: 429 })
    const res = await rpcFetch([A, B], '{}', 1000)
    expect(res.status).toBe(200)
    expect(rpcCooldownRemainingSec(A)).toBeGreaterThan(0)
  })

  test('throws RpcRateLimitedError with Retry-After when every endpoint is 429', async () => {
    mockFetch({ [A]: 429, [B]: 429 })
    const err = await rpcFetch([A, B], '{}', 1000).catch((e) => e)
    expect(err).toBeInstanceOf(RpcRateLimitedError)
    expect((err as RpcRateLimitedError).retryAfterSec).toBe(12)
  })

  test('skips cooling-down endpoints without calling them', async () => {
    const calls = mockFetch({ [A]: 429, [B]: 429 })
    await rpcFetch([A, B], '{}', 1000).catch(() => {})
    await rpcFetch([A, B], '{}', 1000).catch(() => {})
    expect(calls[A]).toBe(1)
    expect(calls[B]).toBe(1)
  })

  test('5xx everywhere stays a generic error, not rate limited', async () => {
    mockFetch({ [A]: 503, [B]: 429 })
    const err = await rpcFetch([A, B], '{}', 1000).catch((e) => e)
    expect(isRpcRateLimitedError(err)).toBe(false)
  })

  test('getSignaturesForAddress surfaces rate limiting', async () => {
    mockFetch({ [A]: 429, [B]: 429 })
    const err = await getSignaturesForAddress([A, B], PROGRAM, { limit: 1 }).catch((e) => e)
    expect(isRpcRateLimitedError(err)).toBe(true)
  })
})

describe('IDL fetchers do not read rate limiting as "no IDL"', () => {
  test('fetchAnchorIDLFromChain throws instead of returning null', async () => {
    mockFetch({ [A]: 429 })
    await expect(fetchAnchorIDLFromChain(PROGRAM, [A])).rejects.toBeInstanceOf(RpcRateLimitedError)
  })

  test('fetchAnchorIDLFromChain still returns null for a real miss', async () => {
    mockFetch({}, { jsonrpc: '2.0', id: 1, result: { value: [null, null] } })
    expect(await fetchAnchorIDLFromChain(PROGRAM, [A])).toBeNull()
  })

  test('hasProgramOwnedAnchorIdlAccount throws instead of returning false', async () => {
    mockFetch({ [A]: 429 })
    await expect(hasProgramOwnedAnchorIdlAccount(PROGRAM, [A])).rejects.toBeInstanceOf(RpcRateLimitedError)
  })

  test('checkOnChainIdl throws when every endpoint is cooling down', async () => {
    noteRpcRateLimited(A, 30)
    await expect(checkOnChainIdl(PROGRAM, [A])).rejects.toBeInstanceOf(RpcRateLimitedError)
  })
})

describe('processCandidates under rate limiting', () => {
  test('stops, reports retryAfter, and leaves candidate rows untouched', async () => {
    noteRpcRateLimited(A, 30)
    const writes: string[] = []
    const db = {
      prepare(sql: string) {
        const stmt = {
          bind: () => stmt,
          all: async () => ({ results: sql.includes('SELECT program_id') ? [{ program_id: PROGRAM }] : [] }),
          first: async () => null,
          run: async () => {
            writes.push(sql)
            return {}
          },
        }
        return stmt
      },
    } as any

    const result = await processCandidates(db, [A], null, Date.now(), 0, 10)
    expect(result.rpcRateLimitedRetryAfterSec).toBeGreaterThan(0)
    expect(result.checked).toBe(0)
    // No no_idl / failed mark and no attempt counted (the 'pending' promotion of
    // due rechecks runs before processing and is unrelated).
    expect(writes.filter((sql) => /no_idl'|attempts = attempts|'has_idl'/.test(sql) && !/SET status = 'pending', recheck_after = NULL/.test(sql))).toEqual([])
  })
})

describe('buildBackgroundRpcUrlList', () => {
  test('never includes the user-facing endpoint when a background RPC is set', () => {
    const urls = buildBackgroundRpcUrlList({
      SOLANA_MAINNET_RPC_URL: 'https://user.example.com',
      SOLANA_BACKGROUND_RPC_URL: 'https://bg.example.com',
      SOLANA_BACKGROUND_FALLBACK_RPC_URLS: 'https://bg2.example.com',
    })
    expect(urls).toEqual(['https://bg.example.com', 'https://bg2.example.com', 'https://api.mainnet-beta.solana.com'])
  })

  test('falls back to the shared list when unset', () => {
    const urls = buildBackgroundRpcUrlList({ SOLANA_MAINNET_RPC_URL: 'https://user.example.com' })
    expect(urls[0]).toBe('https://user.example.com')
  })
})

describe('enforceMcpRateLimit', () => {
  const post = (body: unknown) =>
    new Request('https://api.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify(body),
    })
  const limiter = (success: boolean) => {
    const keys: string[] = []
    return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success }) }
  }

  test('does not count initialize / tools/list', async () => {
    const l = limiter(false)
    expect(await enforceMcpRateLimit(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), l, 'mcp')).toBeNull()
    expect(l.keys).toEqual([])
  })

  test('returns 429 JSON-RPC error for an over-limit tools/call', async () => {
    const l = limiter(false)
    const res = await enforceMcpRateLimit(post({ jsonrpc: '2.0', id: 7, method: 'tools/call' }), l, 'mcp')
    expect(res?.status).toBe(429)
    expect(res?.headers.get('Retry-After')).toBe('60')
    const body = (await res!.json()) as any
    expect(body.id).toBe(7)
    expect(body.error.data.code).toBe('RATE_LIMIT_EXCEEDED')
    expect(l.keys).toEqual(['mcp:1.2.3.4'])
  })

  test('lets an under-limit tools/call through and keeps the body readable', async () => {
    const req = post({ jsonrpc: '2.0', id: 1, method: 'tools/call' })
    expect(await enforceMcpRateLimit(req, limiter(true), 'flow-mcp')).toBeNull()
    expect(((await req.json()) as any).method).toBe('tools/call')
  })

  test('fails open without a binding', async () => {
    expect(await enforceMcpRateLimit(post({ method: 'tools/call', id: 1 }), undefined, 'mcp')).toBeNull()
  })
})
