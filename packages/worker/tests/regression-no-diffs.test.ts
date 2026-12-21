/**
 * The opt-in rule: without `includeDiffs`, build / simulate / compose send exactly the RPC
 * requests they sent before balance diffs existed. With it, the extra calls stay bounded.
 * Also covers the explain (5/min) and diff (60/min) rate limits.
 */
import { describe, test, expect, afterEach } from 'bun:test'
import { buildTransaction, simulateInstruction, simulateRawTransaction, composeTransaction } from '../src/services/tx-builder'
import { consumeRateLimit, DIFF_RATE_LIMIT } from '../src/middleware/rate-limit'
import { resetRpcCooldowns } from '../src/utils/rpc-guard'
import type { AnchorIDL } from '../src/services/idl-parser'
import { key, account, ix, wireTx, mockRpc, multipleAccounts, simResult, SYSTEM_PROGRAM, BLOCKHASH, RPC } from './helpers/tx-fixtures'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  resetRpcCooldowns()
})

const SOL = 1_000_000_000
const WALLET = key(1)
const OTHER = key(2)
const PROG = key(300)
const META = { cluster: 'mainnet-beta' as const, rpcUrlHost: 'rpc.test.example.com' }

const IDL = {
  version: '0.1.0',
  name: 'vault',
  instructions: [
    {
      name: 'deposit',
      accounts: [
        { name: 'user', isMut: true, isSigner: true },
        { name: 'vault', isMut: true, isSigner: false },
      ],
      args: [{ name: 'amount', type: 'u64' }],
    },
  ],
  errors: [],
} as unknown as AnchorIDL

const REQUEST = { accounts: { user: WALLET, vault: OTHER }, args: { amount: 5 }, feePayer: WALLET, recentBlockhash: BLOCKHASH }

/** The exact simulateTransaction config every pre-diff caller sends. */
const LEGACY_SIM_CONFIG = { encoding: 'base64', sigVerify: false, commitment: 'processed' }

function handler(method: string) {
  if (method === 'getMultipleAccounts') return multipleAccounts([account(10 * SOL, SYSTEM_PROGRAM), account(SOL, SYSTEM_PROGRAM)])
  if (method === 'getLatestBlockhash') return { result: { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 10 } } }
  return simResult({ accounts: [account(10 * SOL - 5000, SYSTEM_PROGRAM), account(SOL, SYSTEM_PROGRAM)] })
}

describe('no includeDiffs → unchanged RPC traffic', () => {
  test('buildTransaction(simulate: true)', async () => {
    const calls = mockRpc(handler)
    const r = await buildTransaction(IDL, 'deposit', { ...REQUEST, simulate: true }, PROG, RPC, META)
    expect(calls.map((c) => c.method)).toEqual(['simulateTransaction'])
    expect(calls[0].params[1]).toEqual(LEGACY_SIM_CONFIG)
    expect('balanceChanges' in r).toBe(false)
  })

  test('simulateInstruction', async () => {
    const calls = mockRpc(handler)
    const r = await simulateInstruction(IDL, 'deposit', REQUEST, PROG, RPC, META)
    expect(calls.map((c) => c.method)).toEqual(['simulateTransaction'])
    expect(calls[0].params[1]).toEqual(LEGACY_SIM_CONFIG)
    expect('balanceChanges' in r).toBe(false)
  })

  test('simulateRawTransaction', async () => {
    const calls = mockRpc(handler)
    const r = await simulateRawTransaction(wireTx(WALLET, [ix(PROG, [[WALLET, true, true]], [1])]), 'base64', RPC)
    expect(calls).toHaveLength(1)
    expect(calls[0].params[1]).toEqual(LEGACY_SIM_CONFIG)
    expect(Object.keys(r).sort()).toEqual(['computeUnits', 'err', 'logs', 'success'])
  })

  test('composeTransaction', async () => {
    const calls = mockRpc(handler)
    const r = await composeTransaction({
      feePayer: WALLET,
      rpcUrl: RPC,
      instructions: [{ programId: PROG, keys: [{ pubkey: WALLET, isSigner: true, isWritable: true }], data: btoa('\x01') }],
    })
    const sims = calls.filter((c) => c.method === 'simulateTransaction')
    expect(calls.map((c) => c.method).filter((m) => m !== 'getLatestBlockhash')).toEqual(['simulateTransaction'])
    expect(sims[0].params[1]).toEqual(LEGACY_SIM_CONFIG)
    expect(Object.keys(r.transactions[0].simulation!).sort()).toEqual(['computeUnits', 'err', 'logs', 'success'])
  })
})

describe('includeDiffs: true → bounded extra calls, diff attached', () => {
  test('simulateInstruction', async () => {
    const calls = mockRpc(handler)
    const r = await simulateInstruction(IDL, 'deposit', REQUEST, PROG, RPC, META, { includeDiffs: true })
    expect(calls.map((c) => c.method)).toEqual(['getMultipleAccounts', 'simulateTransaction'])
    expect(calls[1].params[1].accounts.addresses).toEqual([WALLET, OTHER])
    expect(r.success).toBe(true)
    expect(r.balanceChanges?.feeLamports).toBe('5000')
    expect(r.build.balanceChanges).toBe(r.balanceChanges!)
  })

  test('simulateRawTransaction and composeTransaction', async () => {
    const raw = mockRpc(handler)
    const r = await simulateRawTransaction(wireTx(WALLET, [ix(PROG, [[WALLET, true, true], [OTHER, false, true]], [1])]), 'base64', RPC, { includeDiffs: true })
    expect(raw).toHaveLength(2)
    expect(r.balanceChanges).not.toBeNull()

    const composed = mockRpc(handler)
    const c = await composeTransaction({
      feePayer: WALLET,
      rpcUrl: RPC,
      includeDiffs: true,
      instructions: [{ programId: PROG, keys: [{ pubkey: WALLET, isSigner: true, isWritable: true }, { pubkey: OTHER, isSigner: false, isWritable: true }], data: btoa('\x01') }],
    })
    // getLatestBlockhash may be served from the warm-isolate blockhash cache.
    expect(composed.map((x) => x.method).filter((m) => m !== 'getLatestBlockhash')).toEqual(['getMultipleAccounts', 'simulateTransaction'])
    expect(c.transactions[0].simulation?.balanceChanges).not.toBeNull()
  })

  test('a diff failure never fails the simulation', async () => {
    mockRpc((method) => (method === 'getMultipleAccounts' ? { status: 500 } : simResult({})))
    const r = await simulateInstruction(IDL, 'deposit', REQUEST, PROG, RPC, META, { includeDiffs: true })
    expect(r.success).toBe(true)
    expect(r.balanceChanges).toBeNull()
    expect(r.balanceChangesUnavailableReason).toBe('pre_state_failed')
  })
})

describe('rate limits', () => {
  function fakeKv() {
    const store = new Map<string, string>()
    return {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => {
        store.set(k, v)
      },
    }
  }

  test('explain: 5 per minute', async () => {
    const kv = fakeKv()
    const opts = { limit: 5, windowSec: 60, prefix: 'rl:explain' }
    const results = []
    for (let i = 0; i < 6; i++) results.push(await consumeRateLimit(kv, '1.2.3.4', opts))
    expect(results).toEqual([true, true, true, true, true, false])
    expect(await consumeRateLimit(kv, '5.6.7.8', opts)).toBe(true)
  })

  test('diffs: 60 per minute; fail-open without KV', async () => {
    const kv = fakeKv()
    let allowed = 0
    for (let i = 0; i < 61; i++) if (await consumeRateLimit(kv, 'ip', DIFF_RATE_LIMIT)) allowed++
    expect(allowed).toBe(60)
    expect(await consumeRateLimit(undefined, 'ip', DIFF_RATE_LIMIT)).toBe(true)
  })
})
