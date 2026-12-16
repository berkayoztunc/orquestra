import { afterEach, describe, expect, mock, test } from 'bun:test'
import {
  describeIdlStaleness,
  getIdlStaleness,
  listStaleIdls,
  parseDbTimestamp,
  refreshIdlStaleness,
} from '../src/services/idl-staleness'

const PROGRAM_ID = 'oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv'
const PROGRAM_DATA = 'GXa6JV9AwsccP3hxvKFcZGp4w3MMtf7PJ6HYuTSyokfJ'
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111'
const RPC = ['https://rpc.example.com']

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function memoryKv() {
  const store = new Map<string, string>()
  return {
    store,
    puts: 0,
    async get(key: string, type?: string) {
      const v = store.get(key)
      if (v == null) return null
      return type === 'json' ? JSON.parse(v) : v
    },
    async put(key: string, value: string) {
      this.puts++
      store.set(key, value)
    },
    async delete(key: string) {
      store.delete(key)
    },
    async list({ prefix }: { prefix: string }) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }
    },
  }
}

/** D1 stub: the newest idl_versions row for any project is `latest`. */
function fakeDb(latest: { version: number; created_at: string } | null) {
  return {
    prepare(sql: string) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes('MAX(version)')) return { version: latest?.version ?? null }
              return latest
            },
          }
        },
      }
    },
  }
}

function programDataHeader(slot: bigint): string {
  const bytes = new Uint8Array(12)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 3, true)
  view.setBigUint64(4, slot, true)
  return btoa(String.fromCharCode(...bytes))
}

/** Serves the three RPC reads refreshIdlStaleness makes; counts calls per method. */
function serveChain(opts: { owner?: string; slot?: bigint; blockTime?: number | null }) {
  const calls: Record<string, number> = {}
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string)
    calls[body.method] = (calls[body.method] ?? 0) + 1
    if (body.method === 'getAccountInfo' && body.params[0] === PROGRAM_ID) {
      return Response.json({
        result: { value: { owner: opts.owner ?? LOADER, data: { parsed: { info: { programData: PROGRAM_DATA } } } } },
      })
    }
    if (body.method === 'getAccountInfo' && body.params[0] === PROGRAM_DATA) {
      return Response.json({ result: { value: { data: [programDataHeader(opts.slot ?? 477546227n), 'base64'] } } })
    }
    if (body.method === 'getBlockTime') return Response.json({ result: opts.blockTime ?? null })
    throw new Error(`unexpected RPC ${body.method}`)
  }) as any
  return calls
}

const project = { id: 'proj_ore', program_id: PROGRAM_ID }
const DEC_4_2026 = Date.parse('2026-12-04T22:45:23Z') / 1000

describe('refreshIdlStaleness', () => {
  test('flags an IDL stored before the program was last upgraded', async () => {
    serveChain({ blockTime: DEC_4_2026 })
    const kv = memoryKv()
    const verdict = await refreshIdlStaleness(fakeDb({ version: 3, created_at: '2026-05-15T21:05:40.620Z' }) as any, kv as any, RPC, project)

    expect(verdict?.stale).toBe(true)
    expect(verdict?.programDeploySlot).toBe(477546227)
    expect(verdict?.programDeployedAt).toBe('2026-12-04T22:45:23.000Z')
    expect(verdict?.idlVersion).toBe(3)
    expect(kv.store.has('idl-stale:proj_ore')).toBe(true)
  })

  test('does not flag an IDL stored after the last upgrade (D1 CURRENT_TIMESTAMP format)', async () => {
    serveChain({ blockTime: DEC_4_2026 })
    const verdict = await refreshIdlStaleness(fakeDb({ version: 4, created_at: '2026-12-10 09:00:00' }) as any, memoryKv() as any, RPC, project)
    expect(verdict?.stale).toBe(false)
  })

  test('skips the block-time lookup and the KV write when neither the deploy slot nor the IDL version changed', async () => {
    const kv = memoryKv()
    const db = fakeDb({ version: 3, created_at: '2026-05-15T21:05:40.620Z' }) as any
    serveChain({ blockTime: DEC_4_2026 })
    await refreshIdlStaleness(db, kv as any, RPC, project)
    expect(kv.puts).toBe(1)

    const calls = serveChain({ blockTime: DEC_4_2026 })
    const again = await refreshIdlStaleness(db, kv as any, RPC, project)
    expect(again?.stale).toBe(true)
    expect(calls.getBlockTime).toBeUndefined()
    expect(kv.puts).toBe(1)
  })

  test('never flags without a block time', async () => {
    serveChain({ blockTime: null })
    const verdict = await refreshIdlStaleness(fakeDb({ version: 3, created_at: '2026-05-15T21:05:40.620Z' }) as any, memoryKv() as any, RPC, project)
    expect(verdict?.stale).toBe(false)
  })

  test('returns null and clears any verdict for a program the upgradeable loader does not own', async () => {
    serveChain({ owner: 'BPFLoader2111111111111111111111111111111111' })
    const kv = memoryKv()
    kv.store.set('idl-stale:proj_ore', JSON.stringify({ stale: true }))
    const verdict = await refreshIdlStaleness(fakeDb({ version: 3, created_at: '2026-05-15T21:05:40.620Z' }) as any, kv as any, RPC, project)
    expect(verdict).toBeNull()
    expect(kv.store.has('idl-stale:proj_ore')).toBe(false)
  })

  test('returns null without any RPC call when the project has no stored IDL', async () => {
    const calls = serveChain({})
    expect(await refreshIdlStaleness(fakeDb(null) as any, memoryKv() as any, RPC, project)).toBeNull()
    expect(Object.keys(calls)).toHaveLength(0)
  })
})

describe('getIdlStaleness', () => {
  const stale = {
    stale: true,
    programId: PROGRAM_ID,
    programDataAddress: PROGRAM_DATA,
    programDeploySlot: 477546227,
    programDeployedAt: '2026-12-04T22:45:23.000Z',
    idlVersion: 3,
    idlCreatedAt: '2026-05-15T21:05:40.620Z',
    checkedAt: '2026-12-16T00:00:00.000Z',
  }

  test('reports a stale verdict while its IDL version is still the newest', async () => {
    const kv = memoryKv()
    kv.store.set('idl-stale:proj_ore', JSON.stringify(stale))
    expect(await getIdlStaleness(kv as any, fakeDb({ version: 3, created_at: '' }) as any, 'proj_ore')).toEqual(stale)
  })

  test('ignores the verdict once a newer IDL version was uploaded', async () => {
    const kv = memoryKv()
    kv.store.set('idl-stale:proj_ore', JSON.stringify(stale))
    expect(await getIdlStaleness(kv as any, fakeDb({ version: 4, created_at: '' }) as any, 'proj_ore')).toBeNull()
  })

  test('returns null for fresh verdicts, missing verdicts and a missing KV binding', async () => {
    const kv = memoryKv()
    kv.store.set('idl-stale:proj_ok', JSON.stringify({ ...stale, stale: false }))
    expect(await getIdlStaleness(kv as any, undefined, 'proj_ok')).toBeNull()
    expect(await getIdlStaleness(kv as any, undefined, 'proj_none')).toBeNull()
    expect(await getIdlStaleness(undefined, undefined, 'proj_ore')).toBeNull()
  })

  test('listStaleIdls returns only stale verdicts, keyed by project', async () => {
    const kv = memoryKv()
    kv.store.set('idl-stale:proj_ore', JSON.stringify(stale))
    kv.store.set('idl-stale:proj_ok', JSON.stringify({ ...stale, stale: false }))
    const list = await listStaleIdls(kv as any)
    expect(list.map((s) => s.projectId)).toEqual(['proj_ore'])
  })

  test('describeIdlStaleness names both dates', () => {
    const text = describeIdlStaleness(stale)
    expect(text).toContain('2026-12-04')
    expect(text).toContain('IDL v3 (2026-05-15)')
  })
})

test('parseDbTimestamp reads both stored timestamp formats as UTC', () => {
  expect(parseDbTimestamp('2026-12-10 09:00:00')?.toISOString()).toBe('2026-12-10T09:00:00.000Z')
  expect(parseDbTimestamp('2026-05-15T21:05:40.620Z')?.toISOString()).toBe('2026-05-15T21:05:40.620Z')
  expect(parseDbTimestamp('not a date')).toBeNull()
})
