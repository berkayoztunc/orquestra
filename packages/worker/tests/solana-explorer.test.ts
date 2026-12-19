import { describe, test, expect, afterEach } from 'bun:test'
import { inspectSolanaEntity } from '../src/services/solana-explorer'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function mockExplorer(reply: (body: any) => { status?: number; json?: unknown; sse?: boolean }) {
  const calls: any[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    calls.push({ url, body })
    const r = reply(body)
    const text = JSON.stringify(r.json)
    return new Response(r.sse ? `event: message\ndata: ${text}\n\n` : text, {
      status: r.status ?? 200,
      headers: { 'content-type': r.sse ? 'text/event-stream' : 'application/json' },
    })
  }) as typeof fetch
  return calls
}

const entity = { kind: 'spl-token:mint', address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 }

describe('solana-explorer client', () => {
  test('calls inspect_entity and returns the entity (structuredContent)', async () => {
    const calls = mockExplorer(() => ({ json: { jsonrpc: '2.0', id: 1, result: { content: [], structuredContent: { payload: { entity }, errors: [] } } } }))
    const r = await inspectSolanaEntity('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'devnet')
    expect(r.entity).toEqual(entity)
    expect(calls[0].url).toBe('https://explorer.solana.com/mcp')
    expect(calls[0].body.params).toEqual({ name: 'inspect_entity', arguments: { identifier: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', cluster: 'devnet' } })
  })

  test('falls back to the text content and accepts an SSE reply; memoizes', async () => {
    const calls = mockExplorer(() => ({ sse: true, json: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ payload: { entity }, errors: ['x'] }) }] } } }))
    const id = 'So11111111111111111111111111111111111111112'
    const r = await inspectSolanaEntity(id)
    expect(r.entity).toEqual(entity)
    expect(r.errors).toEqual(['x'])
    await inspectSolanaEntity(id)
    expect(calls.length).toBe(1)
  })

  test('rejects non-base58 identifiers without calling Explorer', async () => {
    const calls = mockExplorer(() => ({ json: {} }))
    await expect(inspectSolanaEntity('not an address!')).rejects.toThrow(/base58/)
    expect(calls.length).toBe(0)
  })

  test('surfaces HTTP and tool errors', async () => {
    mockExplorer(() => ({ status: 503, json: {} }))
    await expect(inspectSolanaEntity('Vote111111111111111111111111111111111111111')).rejects.toThrow(/HTTP 503/)
    mockExplorer(() => ({ json: { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'invalid identifier' }] } } }))
    await expect(inspectSolanaEntity('Stake11111111111111111111111111111111111111')).rejects.toThrow(/invalid identifier/)
  })
})
