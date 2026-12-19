/**
 * Client for the Solana Explorer MCP server (https://explorer.solana.com/mcp).
 *
 * Explorer exposes one data tool, `inspect_entity`: give it an address or a
 * transaction signature and it returns the decoded entity — token mints and
 * accounts (incl. Token-2022 extensions), programs with verified-build status,
 * security.txt, IDL source (PMP / Anchor) and upgrade-authority multisig,
 * stake/vote/nonce/ALT accounts, cNFTs, and fully decoded transactions.
 * Orquestra re-exposes it on its own MCP (`inspect_entity`) and can call it
 * internally, e.g. to check a program before building against it.
 *
 * Stateless JSON-RPC over HTTP: one `tools/call` POST, no session. Results are
 * memoized briefly per isolate (accounts change; signatures don't, but the TTL
 * keeps the cache trivial).
 */

import { MemoCache } from '../utils/memo-cache'

const EXPLORER_MCP_URL = 'https://explorer.solana.com/mcp'
const PROTOCOL_VERSION = '2025-03-26'
const TIMEOUT_MS = 20_000

export type ExplorerCluster = 'mainnet-beta' | 'devnet' | 'testnet'

export interface ExplorerInspectResult {
  /** `payload.entity` from Explorer: `{ kind, ...fields }`. */
  entity: Record<string, unknown> | null
  /** Explorer's own per-field errors (unresolvable sources), passed through. */
  errors: unknown[]
}

class ExplorerError extends Error {}

const inspectMemo = new MemoCache<ExplorerInspectResult>(100, 30_000)

/** Base58, 32–88 chars: addresses (32 bytes) and signatures (64 bytes). */
const BASE58_ID = /^[1-9A-HJ-NP-Za-km-z]{32,88}$/

export async function inspectSolanaEntity(identifier: string, cluster: ExplorerCluster = 'mainnet-beta'): Promise<ExplorerInspectResult> {
  const id = identifier.trim()
  if (!BASE58_ID.test(id)) throw new ExplorerError('identifier must be a base58 address or transaction signature')
  const key = `${cluster}:${id}`
  const cached = inspectMemo.get(key)
  if (cached) return cached

  let res: Response
  try {
    res = await fetch(EXPLORER_MCP_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'inspect_entity', arguments: { identifier: id, cluster } },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw new ExplorerError(`Solana Explorer did not respond: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!res.ok) throw new ExplorerError(`Solana Explorer returned HTTP ${res.status}`)

  const message = await readJsonRpc(res)
  if (message.error) throw new ExplorerError(`Solana Explorer error: ${message.error.message ?? 'unknown'}`)
  const result = message.result
  if (!result) throw new ExplorerError('Solana Explorer returned no result')

  const payload = parsePayload(result)
  if (result.isError) {
    const text = result.content?.find((c) => c.type === 'text')?.text
    throw new ExplorerError(`Solana Explorer: ${text?.slice(0, 300) ?? 'tool error'}`)
  }
  const out: ExplorerInspectResult = {
    entity: (payload?.payload?.entity as Record<string, unknown> | undefined) ?? null,
    errors: Array.isArray(payload?.errors) ? payload.errors : [],
  }
  inspectMemo.set(key, out)
  return out
}

interface ToolResult {
  isError?: boolean
  content?: { type: string; text?: string }[]
  structuredContent?: { payload?: { entity?: unknown }; errors?: unknown[] }
}
interface JsonRpcMessage {
  result?: ToolResult
  error?: { message?: string }
}

/** The server answers plain JSON today; accept an SSE frame too, as the transport allows either. */
async function readJsonRpc(res: Response): Promise<JsonRpcMessage> {
  const text = await res.text()
  const body = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop() ?? ''
    : text
  try {
    return JSON.parse(body) as JsonRpcMessage
  } catch {
    throw new ExplorerError('Solana Explorer returned an unreadable response')
  }
}

function parsePayload(result: ToolResult): ToolResult['structuredContent'] | undefined {
  if (result.structuredContent) return result.structuredContent
  const text = result.content?.find((c) => c.type === 'text')?.text
  if (!text) return undefined
  try {
    return JSON.parse(text) as ToolResult['structuredContent']
  } catch {
    return undefined
  }
}
