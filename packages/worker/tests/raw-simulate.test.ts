import { describe, test, expect, afterEach } from 'bun:test'
import { simulateRawTransaction, InvalidTransactionError, SimulationRpcError } from '../src/services/tx-builder'
import { isRpcRateLimitedError, resetRpcCooldowns } from '../src/utils/rpc-guard'
import { key, account, ix, wireTx, mockRpc, multipleAccounts, simResult, SYSTEM_PROGRAM, RPC } from './helpers/tx-fixtures'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  resetRpcCooldowns()
})

const WALLET = key(1)
const PROG = key(2)
const tx = () => wireTx(WALLET, [ix(PROG, [[WALLET, true, true]], [1])])

describe('simulateRawTransaction strict (REST / MCP simulate)', () => {
  test('replaces the blockhash and reports unitsConsumed', async () => {
    const calls = mockRpc(() => simResult({ unitsConsumed: 150, logs: [] }))
    const r = await simulateRawTransaction(tx(), 'base64', RPC, { strict: true })
    expect(calls[0].params[1].replaceRecentBlockhash).toBe(true)
    expect(r.success).toBe(true)
    expect(r.computeUnits).toBe(150) // no "consumed" log line, still known
  })

  test('replaceRecentBlockhash: false keeps the caller blockhash', async () => {
    const calls = mockRpc(() => simResult({}))
    await simulateRawTransaction(tx(), 'base64', RPC, { strict: true, replaceRecentBlockhash: false })
    expect(calls[0].params[1].replaceRecentBlockhash).toBeUndefined()
  })

  test('undecodable input → InvalidTransactionError without any RPC call', async () => {
    const calls = mockRpc(() => simResult({}))
    await expect(simulateRawTransaction('not base64!!', 'base64', RPC, { strict: true })).rejects.toBeInstanceOf(InvalidTransactionError)
    await expect(simulateRawTransaction('AAAA', 'base64', RPC, { strict: true })).rejects.toBeInstanceOf(InvalidTransactionError)
    await expect(simulateRawTransaction('0OIl', 'base58', RPC, { strict: true })).rejects.toBeInstanceOf(InvalidTransactionError)
    expect(calls).toHaveLength(0)
  })

  test('JSON-RPC error → SimulationRpcError, not a failed transaction', async () => {
    mockRpc(() => ({ error: { code: -32002, message: 'Transaction simulation failed: Blockhash not found' } }))
    await expect(simulateRawTransaction(tx(), 'base64', RPC, { strict: true })).rejects.toBeInstanceOf(SimulationRpcError)
  })

  test('a failing transaction is still a 200-style result', async () => {
    mockRpc(() => simResult({ err: { InstructionError: [0, { Custom: 6000 }] }, logs: ['Program log: boom'] }))
    const r = await simulateRawTransaction(tx(), 'base64', RPC, { strict: true })
    expect(r.success).toBe(false)
    expect(r.logs).toEqual(['Program log: boom'])
  })

  test('HTTP 429 → rate-limited error', async () => {
    globalThis.fetch = (async () => new Response('Too Many Requests', { status: 429 })) as unknown as typeof fetch
    const err = await simulateRawTransaction(tx(), 'base64', RPC, { strict: true }).catch((e) => e)
    expect(isRpcRateLimitedError(err)).toBe(true)
  })

  test('with diffs: blockhash replaced, diff computed', async () => {
    const calls = mockRpc((method) =>
      method === 'getMultipleAccounts'
        ? multipleAccounts([account(10n ** 9n, SYSTEM_PROGRAM)])
        : simResult({ accounts: [account(10n ** 9n - 5000n, SYSTEM_PROGRAM)] }),
    )
    const r = await simulateRawTransaction(tx(), 'base64', RPC, { strict: true, includeDiffs: true })
    const sim = calls.find((c) => c.method === 'simulateTransaction')!
    expect(sim.params[1].replaceRecentBlockhash).toBe(true)
    expect(r.success).toBe(true)
    expect(r.balanceChanges).not.toBeNull()
  })

  test('with diffs: RPC failure throws instead of a fake failed transaction', async () => {
    mockRpc((method) =>
      method === 'getMultipleAccounts' ? multipleAccounts([null]) : { error: { code: -32005, message: 'Node is behind' } },
    )
    await expect(simulateRawTransaction(tx(), 'base64', RPC, { strict: true, includeDiffs: true })).rejects.toBeInstanceOf(SimulationRpcError)
  })

  test('lenient (flows) path keeps folding errors into err', async () => {
    mockRpc(() => ({ error: { code: -32002, message: 'nope' } }))
    const r = await simulateRawTransaction(tx(), 'base64', RPC)
    expect(r.success).toBe(false)
    expect(r.err).toBe('nope')
  })
})
