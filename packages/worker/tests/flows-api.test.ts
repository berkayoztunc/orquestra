import { describe, test, expect } from 'bun:test'
import { compile, type FlowPlan } from '../src/flow-engine/compiler'
import type { FlowDocument } from '../src/flow-engine/fdl-schema'
import { publishFlowVersion } from '../src/services/flow-publisher'
import {
  flowNetworkProblem,
  markDiffsUnavailable,
  parseFlowNetwork,
  resolveDeclaredOutputs,
  validateFlowInputs,
} from '../src/flow-engine/request-checks'
import { RpcRateLimitedError } from '../src/utils/rpc-guard'
import flowsApp from '../src/routes/flows'
import { makeFakeDb } from './helpers/fake-flow-db'

const WALLET = '11111111111111111111111111111111'

// resolve.pda@1 runs locally (no RPC), so these flows execute end to end in tests.
const pdaDoc: FlowDocument = {
  fdl: '1.0',
  meta: { slug: 'test-pda', name: 'Test PDA', intent: 'test', networks: ['mainnet-beta', 'devnet'] },
  inputs: {
    wallet: { type: 'pubkey' },
    amount: { type: 'u64' },
    flag: { type: 'bool', default: false },
    memo: { type: 'string', optional: true },
  },
  outputs: { pda: { type: 'json' }, address: { type: 'string' }, transactions: { type: 'transaction[]' } },
  nodes: [{ id: 'pda', type: 'resolve.pda@1', in: { program: '$inputs.wallet', seeds: ['vault'] } }],
}

const openDoc: FlowDocument = {
  ...pdaDoc,
  meta: { slug: 'test-open', name: 'No network list', intent: 'test' },
}

async function setup(docs: FlowDocument[] = [pdaDoc, openDoc]) {
  const { db } = makeFakeDb()
  for (const doc of docs) {
    const compiled = await compile(doc)
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.errors))
    await publishFlowVersion(db, doc, compiled.plan)
  }
  return db
}

const execCtx = { waitUntil() {}, passThroughOnException() {}, props: {} }

function call(db: unknown, path: string, body?: string | object, extraEnv: Record<string, unknown> = {}) {
  const init: RequestInit =
    body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }
  return flowsApp.request(path, init, { DB: db, ...extraEnv }, execCtx as never)
}

describe('validateFlowInputs', () => {
  const specs = pdaDoc.inputs
  test('lists every missing required input with its type; defaults and optional are not required', () => {
    const issues = validateFlowInputs(specs, {})
    expect(issues.map((i) => [i.name, i.expected, i.problem])).toEqual([
      ['wallet', 'pubkey', 'missing'],
      ['amount', 'u64', 'missing'],
    ])
  })
  test('null counts as missing', () => {
    expect(validateFlowInputs(specs, { wallet: null, amount: 1 }).map((i) => i.name)).toEqual(['wallet'])
  })
  test('type-checks pubkey, integers and bool', () => {
    const issues = validateFlowInputs(specs, { wallet: 'not-a-key', amount: '-5', flag: 'yes', memo: 3 })
    expect(issues.map((i) => i.name)).toEqual(['wallet', 'amount', 'flag', 'memo'])
    expect(issues.every((i) => i.problem === 'invalid')).toBe(true)
  })
  test('accepts valid values, including numeric strings and u64 max', () => {
    expect(validateFlowInputs(specs, { wallet: WALLET, amount: '18446744073709551615', flag: 'true' })).toEqual([])
    expect(validateFlowInputs(specs, { wallet: WALLET, amount: 1000 })).toEqual([])
  })
  test('rejects u64 overflow and non-integers', () => {
    expect(validateFlowInputs(specs, { wallet: WALLET, amount: '18446744073709551616' })).toHaveLength(1)
    expect(validateFlowInputs(specs, { wallet: WALLET, amount: 1.5 })).toHaveLength(1)
  })
})

describe('network checks', () => {
  test('parseFlowNetwork', () => {
    expect(parseFlowNetwork(undefined)).toEqual({ ok: true, network: 'mainnet-beta' })
    expect(parseFlowNetwork('mainnet')).toEqual({ ok: true, network: 'mainnet-beta' })
    expect(parseFlowNetwork('Devnet')).toEqual({ ok: true, network: 'devnet' })
    expect(parseFlowNetwork('https://api.devnet.solana.com')).toEqual({ ok: true, network: 'custom' })
    expect(parseFlowNetwork('devnett').ok).toBe(false)
  })
  test('flowNetworkProblem enforces meta.networks only when present', () => {
    expect(flowNetworkProblem({ slug: 'x', networks: ['mainnet-beta'] }, 'devnet')).toContain('does not support')
    expect(flowNetworkProblem({ slug: 'x', networks: ['mainnet'] }, 'mainnet-beta')).toBeNull()
    expect(flowNetworkProblem({ slug: 'x' }, 'testnet')).toBeNull()
    expect(flowNetworkProblem({ slug: 'x', networks: ['devnet'] }, 'custom')).toBeNull()
  })
})

describe('resolveDeclaredOutputs', () => {
  const plan = {
    outputs: { transactions: { type: 'transaction[]' }, first: { type: 'transaction' }, quote: { type: 'json' }, missing: { type: 'json' } },
    strata: [[{ id: 'quote', type: 'resolve.quote@1', in: {} }], [{ id: 'tx', type: 'solana.compose_transaction@1', in: {} }]],
  } as unknown as Pick<FlowPlan, 'outputs' | 'strata'>
  test('maps names by node id, by field of the last node, and transaction types to the compose node', () => {
    const nodeOutputs = { quote: { outAmount: '5' }, tx: { transactions: [{ unsignedTransaction: 'AA' }], risk: {} } }
    expect(resolveDeclaredOutputs(plan, nodeOutputs)).toEqual({
      transactions: [{ unsignedTransaction: 'AA' }],
      first: { unsignedTransaction: 'AA' },
      quote: { outAmount: '5' },
      missing: null,
    })
  })
})

describe('markDiffsUnavailable', () => {
  test('sets the reason on every simulation entry, keeping existing reasons', () => {
    const out = {
      tx: {
        transactions: [
          { simulation: { success: true } },
          { simulation: { success: false, balanceChangesUnavailableReason: 'simulation_failed' } },
        ],
      },
    }
    markDiffsUnavailable(out)
    expect(out.tx.transactions[0].simulation).toHaveProperty('balanceChangesUnavailableReason', 'diff_rate_limited')
    expect(out.tx.transactions[1].simulation.balanceChangesUnavailableReason).toBe('simulation_failed')
  })
})

describe('POST /flows/:slug/estimate', () => {
  test('missing required inputs → 400 invalid_input listing each one', async () => {
    const db = await setup()
    const res = await call(db, '/test-pda/estimate', { inputs: {} })
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.ok).toBe(false)
    expect(body.kind).toBe('invalid_input')
    expect(body.errors.map((e: any) => e.name)).toEqual(['wallet', 'amount'])
    expect(body.errors[0]).toMatchObject({ expected: 'pubkey', problem: 'missing' })
    expect(body.reason).toContain('wallet (pubkey)')
  })

  test('wrongly typed inputs → 400', async () => {
    const db = await setup()
    const res = await call(db, '/test-pda/estimate', { inputs: { wallet: 'abc', amount: 'ten' } })
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.errors.map((e: any) => [e.name, e.problem])).toEqual([
      ['wallet', 'invalid'],
      ['amount', 'invalid'],
    ])
  })

  test('invalid JSON body → 400 bad_request', async () => {
    const db = await setup()
    const res = await call(db, '/test-pda/estimate', '{"inputs": ')
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ ok: false, kind: 'bad_request', reason: 'Request body is not valid JSON.' })
  })

  test('non-object inputs → 400', async () => {
    const db = await setup()
    const res = await call(db, '/test-pda/estimate', { inputs: ['x'] })
    expect(res.status).toBe(400)
  })

  test('unknown network name → 400 instead of running on mainnet', async () => {
    const db = await setup()
    const res = await call(db, '/test-pda/estimate', { inputs: { wallet: WALLET, amount: '1' }, network: 'devnett' })
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.kind).toBe('invalid_input')
    expect(body.reason).toContain('devnett')
  })

  test('network not in meta.networks → 400 with supportedNetworks', async () => {
    const db = await setup()
    const res = await call(db, '/test-pda/estimate', { inputs: { wallet: WALLET, amount: '1' }, network: 'testnet' })
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.supportedNetworks).toEqual(['mainnet-beta', 'devnet'])
  })

  test('a flow without meta.networks runs on any named network', async () => {
    const db = await setup()
    const res = await call(db, '/test-open/estimate', { inputs: { wallet: WALLET, amount: '1' }, network: 'testnet' })
    expect(res.status).toBe(200)
  })

  test('success returns `result` keyed by declared output names, plus `outputs` by node id', async () => {
    const db = await setup()
    const res = await call(db, '/test-pda/estimate', { inputs: { wallet: WALLET, amount: '1' }, network: 'devnet' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.ok).toBe(true)
    expect(body.watermark).toBe('estimate')
    expect(body.outputs.pda).toHaveProperty('address')
    expect(body.result.pda).toEqual(body.outputs.pda)
    expect(body.result.address).toBe(body.outputs.pda.address)
    expect(body.result.transactions).toBeNull()
  })

  test('404 has the same shape as GET /flows/:slug', async () => {
    const db = await setup()
    const post = (await (await call(db, '/nope/estimate', { inputs: {} })).json()) as any
    const get = (await (await call(db, '/nope')).json()) as any
    expect(post).toEqual(get)
    expect(post).toEqual({ ok: false, kind: 'not_found', reason: 'No published flow with slug "nope".' })
  })

  test('RPC quota failure outside the run uses the same 503 shape as inside', async () => {
    const throwingDb = {
      prepare() {
        throw new RpcRateLimitedError(12)
      },
    }
    const res = await call(throwingDb, '/test-pda/estimate', { inputs: {} })
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('12')
    expect(await res.json()).toEqual({
      ok: false,
      watermark: 'estimate',
      kind: 'rpc_rate_limited',
      code: 'RPC_RATE_LIMITED',
      reason: 'Solana RPC rate limit reached. Please retry shortly.',
      retryAfter: 12,
      nodeId: null,
    })
    const get = await call(throwingDb, '/test-pda')
    expect(get.status).toBe(503)
    expect(await get.json()).toMatchObject({ ok: false, kind: 'rpc_rate_limited', code: 'RPC_RATE_LIMITED', retryAfter: 12, nodeId: null })
  })
})
