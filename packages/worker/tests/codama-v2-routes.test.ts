/** REST routes with a Codama v2 project: instruction list, build, PDA derive. */
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import apiApp from '../src/routes/api'
import { clearIdlSummaryMemo } from '../src/services/idl-summary'

const IDL_JSON = readFileSync(join(import.meta.dir, 'fixtures', 'codama-v2', 'spl-token.json'), 'utf8')
const PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const OWNER = 'GVd1k7oAKgYP5Y9wbJWkvZqvLVk4C8ksfeWEC3LRF3zN'
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const DEST = 'So11111111111111111111111111111111111111112'

function makeEnv(extra: Record<string, unknown> = {}) {
  const kv = new Map<string, string>()
  return {
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM projects')) return { id: 'proj_v2', program_id: PROGRAM_ID, is_public: 1, user_id: 'u' }
                if (sql.includes('SELECT idl_source FROM idl_versions')) return { idl_source: 'anchor' }
                if (sql.includes('FROM idl_versions')) return { idl_json: IDL_JSON, version: 1, idl_standard: 'codama', cpi_md: null }
                return null
              },
              async all() {
                return { results: [] }
              },
              async run() {
                return {}
              },
            }
          },
        }
      },
    },
    IDLS: {
      async get(k: string) { return kv.get(k) ?? null },
      async put(k: string, v: string) { kv.set(k, v) },
      async delete(k: string) { kv.delete(k) },
    },
    ...extra,
  } as any
}

describe('Codama v2 REST routes', () => {
  beforeEach(() => clearIdlSummaryMemo())

  test('instruction list reports the standard and spec version', async () => {
    const res = await apiApp.request('/proj_v2/instructions', {}, makeEnv())
    expect(res.status).toBe(200)
    const json = (await res.json()) as any
    expect(json.idlStandard).toBe('codama')
    expect(json.idlSpecVersion).toBe('2.0.0')
    expect(json.programName).toBe('token')
    const tc = json.instructions.find((i: any) => i.name === 'transferChecked')
    expect(tc.args.map((a: any) => a.name)).toEqual(['amount', 'decimals'])
  })

  test('build encodes v2 instruction data (client blockhash, no RPC)', async () => {
    const res = await apiApp.request(
      '/proj_v2/instructions/transferChecked/build?secure=false',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accounts: { source: OWNER, mint: MINT, destination: DEST, authority: OWNER },
          args: { amount: '18446744073709551615', decimals: 6 },
          feePayer: OWNER,
          recentBlockhash: '11111111111111111111111111111111',
        }),
      },
      makeEnv(),
    )
    const json = (await res.json()) as any
    expect(res.status).toBe(200)
    expect(json.instruction.data).toBe('0c' + 'ffffffffffffffff' + '06')
  })

  test('build returns 400 with the missing inputs', async () => {
    const res = await apiApp.request(
      '/proj_v2/instructions/transferChecked/build?secure=false',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accounts: { source: OWNER }, args: {}, feePayer: OWNER, recentBlockhash: '11111111111111111111111111111111' }),
      },
      makeEnv(),
    )
    expect(res.status).toBe(400)
    const json = (await res.json()) as any
    expect(json.details[0]).toContain('mint')
    expect(json.details[0]).toContain('amount')
  })

  test('unknown instruction is a 404', async () => {
    const res = await apiApp.request(
      '/proj_v2/instructions/nope/build?secure=false',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accounts: {}, args: {}, feePayer: OWNER, recentBlockhash: '11111111111111111111111111111111' }) },
      makeEnv(),
    )
    expect(res.status).toBe(404)
  })

  test('kill switch blocks v2 builds', async () => {
    const res = await apiApp.request(
      '/proj_v2/instructions/transferChecked/build?secure=false',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accounts: {}, args: {}, feePayer: OWNER }) },
      makeEnv({ CODAMA_V2_DISABLED: '1' }),
    )
    expect(res.status).toBe(503)
  })
})
