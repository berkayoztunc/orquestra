import { describe, test, expect } from 'bun:test'
import { compile } from '../src/flow-engine/compiler'
import type { FlowDocument } from '../src/flow-engine/fdl-schema'
import type { NodeContext } from '../src/flow-engine/types'
import { publishFlowVersion } from '../src/services/flow-publisher'
import { listFlows, getFlowMetadata } from '../src/services/flow-catalog'
import { estimateFlow } from '../src/services/flow-estimator'
import '../src/flow-engine'
import { makeFakeDb } from './helpers/fake-flow-db'

async function publishFixture(db: Parameters<typeof publishFlowVersion>[0], doc: FlowDocument) {
  const compiled = await compile(doc)
  if (!compiled.ok) throw new Error('fixture failed to compile: ' + JSON.stringify(compiled.errors))
  return publishFlowVersion(db, doc, compiled.plan)
}

const swapDoc: FlowDocument = {
  fdl: '1.0',
  meta: { slug: 'raydium-swap-token', name: 'Swap token on Raydium', intent: 'swap', protocol: 'raydium', programs: ['675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'] },
  inputs: { wallet: { type: 'pubkey' } },
  outputs: { out: { type: 'json' } },
  nodes: [{ id: 'pda', type: 'resolve.pda@1', in: { program: '$inputs.wallet', seeds: ['vault'] } }],
}

const stakeDoc: FlowDocument = {
  fdl: '1.0',
  meta: { slug: 'marinade-stake-sol', name: 'Stake SOL with Marinade', intent: 'stake', protocol: 'marinade' },
  inputs: { wallet: { type: 'pubkey' } },
  outputs: { out: { type: 'json' } },
  nodes: [{ id: 'pda', type: 'resolve.pda@1', in: { program: '$inputs.wallet', seeds: ['vault'] } }],
}

describe('listFlows (list_flows MCP tool + GET /flows)', () => {
  test('returns nothing when the catalog is empty', async () => {
    const { db } = makeFakeDb()
    expect(await listFlows(db)).toEqual([])
  })

  test('lists every published flow with full inputs/outputs', async () => {
    const { db } = makeFakeDb()
    await publishFixture(db, swapDoc)
    await publishFixture(db, stakeDoc)

    const flows = await listFlows(db)
    expect(flows).toHaveLength(2)
    expect(flows.map((f) => f.slug).sort()).toEqual(['marinade-stake-sol', 'raydium-swap-token'])
    expect(flows.find((f) => f.slug === 'raydium-swap-token')?.inputs).toEqual(swapDoc.inputs)
  })

  test('a draft (unpublished) flow does not appear', async () => {
    const { db } = makeFakeDb()
    const compiled = await compile(swapDoc)
    if (!compiled.ok) throw new Error('fixture failed')
    await publishFlowVersion(db, swapDoc, compiled.plan, { publish: false })

    expect(await listFlows(db)).toEqual([])
  })

  test('query filters by free-text match against slug/name/intent/protocol', async () => {
    const { db } = makeFakeDb()
    await publishFixture(db, swapDoc)
    await publishFixture(db, stakeDoc)

    expect((await listFlows(db, { query: 'marinade' })).map((f) => f.slug)).toEqual(['marinade-stake-sol'])
    expect((await listFlows(db, { query: 'SWAP' })).map((f) => f.slug)).toEqual(['raydium-swap-token']) // case-insensitive
    expect((await listFlows(db, { query: 'nonexistent-thing' })).length).toBe(0)
  })

  test('intent and protocol filters do exact matches', async () => {
    const { db } = makeFakeDb()
    await publishFixture(db, swapDoc)
    await publishFixture(db, stakeDoc)

    expect((await listFlows(db, { intent: 'stake' })).map((f) => f.slug)).toEqual(['marinade-stake-sol'])
    expect((await listFlows(db, { protocol: 'raydium' })).map((f) => f.slug)).toEqual(['raydium-swap-token'])
  })

  test('limit truncates the result set', async () => {
    const { db } = makeFakeDb()
    await publishFixture(db, swapDoc)
    await publishFixture(db, stakeDoc)

    expect((await listFlows(db, { limit: 1 })).length).toBe(1)
  })
})

describe('getFlowMetadata (get_flow_metadata MCP tool + GET /flows/:slug)', () => {
  test('returns null for an unknown slug', async () => {
    const { db } = makeFakeDb()
    expect(await getFlowMetadata(db, 'does-not-exist')).toBeNull()
  })

  test('returns the full contract for a published flow', async () => {
    const { db } = makeFakeDb()
    await publishFixture(db, swapDoc)

    const flow = await getFlowMetadata(db, 'raydium-swap-token')
    expect(flow).not.toBeNull()
    expect(flow?.meta.name).toBe('Swap token on Raydium')
    expect(flow?.inputs).toEqual(swapDoc.inputs)
    expect(flow?.outputs).toEqual(swapDoc.outputs)
  })
})

describe('estimateFlow (estimate_flow MCP tool + POST /flows/:slug/estimate)', () => {
  const dummyCtx: NodeContext = {
    db: {} as NodeContext['db'],
    cache: {} as NodeContext['cache'],
    idls: {} as NodeContext['idls'],
    rpcUrl: 'https://api.mainnet-beta.solana.com',
  }

  test('reports not_found for an unknown slug', async () => {
    const { db } = makeFakeDb()
    const result = await estimateFlow(db, dummyCtx, 'does-not-exist', {})
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('not_found')
  })

  test('runs a published flow end to end and returns real node outputs', async () => {
    const { db } = makeFakeDb()
    await publishFixture(db, swapDoc)

    const result = await estimateFlow(db, dummyCtx, 'raydium-swap-token', { wallet: '11111111111111111111111111111111' })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.outcome.result.ok).toBe(true)
      if (result.outcome.result.ok) {
        expect(result.outcome.result.nodeOutputs.pda).toHaveProperty('address')
      }
      expect(result.outcome.versionHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})
