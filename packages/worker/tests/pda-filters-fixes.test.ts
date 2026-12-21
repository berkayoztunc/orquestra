/**
 * PDA derivation + program-account filter fixes:
 *  1. REST /pda/derive resolves an RPC for dotted Anchor seeds (allowlist enforced).
 *  2. Seed values are encoded by declared type (no silent UTF-8 fallback) — Anchor + Codama v1.
 *  3. /pda/fetch: 503 RPC_RATE_LIMITED, 400 RPC_URL_NOT_ALLOWED, `owner` + warning.
 *  4. GET /pda works for the owner of a private project.
 *  5. fieldFilters after a variable-size field (Option, Vec, …) are rejected with a reason.
 *  6. More than 4 getProgramAccounts filters are rejected before the RPC call.
 *  7. `truncated` when plain getProgramAccounts matched more than `limit`.
 *  8. program-accounts 400 `details` is always string[].
 */
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import bs58 from 'bs58'
import { PublicKey } from '@solana/web3.js'
import apiApp from '../src/routes/api'
import { derivePda, deriveCodamaPda } from '../src/services/pda'
import {
  getAnchorAccountLayout,
  getCodamaAccountLayout,
  queryProgramAccounts,
  MAX_PROGRAM_ACCOUNT_FILTERS,
} from '../src/services/program-accounts'
import { accountLayoutV2 } from '../src/services/codama-v2/accounts'
import { generateJWT } from '../src/services/jwt'
import type { AnchorIDL, CodamaIDL } from '../src/services/idl-parser'
import type { CodamaV2IDL } from '../src/services/codama-v2/types'

const PROGRAM_ID = 'BUYuxRfhCMWavaUWxhGtPP3ksKEDZxCD5gzknk3JfAya'
const KEY = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const BOARD_DISC = [1, 2, 3, 4, 5, 6, 7, 8]

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function le(value: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size)
  let v = value < 0n ? value + (1n << BigInt(size * 8)) : value
  for (let i = 0; i < size; i++) { out[i] = Number(v & 0xffn); v >>= 8n }
  return out
}

function expected(seeds: Uint8Array[], programId = PROGRAM_ID): string {
  return PublicKey.findProgramAddressSync(seeds, new PublicKey(programId))[0].toBase58()
}

const utf8 = (s: string) => new TextEncoder().encode(s)

// ── Anchor IDL with typed seeds ─────────────────────────────────────────────

const seedIdl: any = {
  address: PROGRAM_ID,
  metadata: { name: 'seeds', version: '0.1.0', spec: '0.1.0' },
  instructions: [
    {
      name: 'typed',
      discriminator: [0, 0, 0, 0, 0, 0, 0, 1],
      accounts: [
        { name: 'fixed', pda: { seeds: [{ kind: 'arg', path: 'hash' }] } },
        { name: 'vec', pda: { seeds: [{ kind: 'arg', path: 'blob' }] } },
        { name: 'num', pda: { seeds: [{ kind: 'arg', path: 'id' }] } },
        { name: 'signed', pda: { seeds: [{ kind: 'arg', path: 'delta' }] } },
        { name: 'key', pda: { seeds: [{ kind: 'arg', path: 'owner' }] } },
        { name: 'defined', pda: { seeds: [{ kind: 'arg', path: 'params' }] } },
        { name: 'text', pda: { seeds: [{ kind: 'arg', path: 'label' }] } },
        { name: 'untyped', pda: { seeds: [{ kind: 'arg', path: 'nope' }] } },
      ],
      args: [
        { name: 'hash', type: { array: ['u8', 32] } },
        { name: 'blob', type: 'bytes' },
        { name: 'id', type: 'u64' },
        { name: 'delta', type: 'i32' },
        { name: 'owner', type: 'pubkey' },
        { name: 'params', type: { defined: { name: 'Params' } } },
        { name: 'label', type: 'string' },
      ],
    },
    {
      name: 'by_board',
      discriminator: [0, 0, 0, 0, 0, 0, 0, 2],
      accounts: [
        { name: 'board' },
        {
          name: 'round',
          pda: { seeds: [{ kind: 'const', value: Array.from(utf8('round')) }, { kind: 'account', path: 'board.round_id', account: 'Board' }] },
        },
      ],
      args: [],
    },
  ],
  accounts: [{ name: 'Board', discriminator: BOARD_DISC }],
  types: [
    { name: 'Params', type: { kind: 'struct', fields: [{ name: 'a', type: 'u8' }] } },
    { name: 'Board', type: { kind: 'struct', fields: [{ name: 'round_id', type: 'u64' }] } },
  ],
  errors: [],
  events: [],
}

describe('Anchor seed encoding by declared type', () => {
  const hash = new Uint8Array(32).map((_, i) => i + 1)

  test('[u8; 32] accepts a number array, 0x hex, base58 and base64 — all the same bytes', async () => {
    const want = expected([hash])
    for (const value of [Array.from(hash), `0x${Buffer.from(hash).toString('hex')}`, bs58.encode(hash), Buffer.from(hash).toString('base64')]) {
      const r = await derivePda(seedIdl, PROGRAM_ID, 'typed', 'fixed', { hash: value })
      expect(r.pda).toBe(want)
    }
  })

  test('[u8; 32] with the wrong length or undecodable text is an error naming the seed', async () => {
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'fixed', { hash: [1, 2, 3] })).rejects.toThrow('Seed "hash"')
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'fixed', { hash: 'not bytes!' })).rejects.toThrow('Seed "hash"')
  })

  test('bytes / Vec<u8> decode base64 and hex instead of hashing the text', async () => {
    const r = await derivePda(seedIdl, PROGRAM_ID, 'typed', 'vec', { blob: 'AQID' })
    expect(r.pda).toBe(expected([Uint8Array.from([1, 2, 3])]))
    const h = await derivePda(seedIdl, PROGRAM_ID, 'typed', 'vec', { blob: '0x010203' })
    expect(h.pda).toBe(r.pda)
  })

  test('integers are fixed-width little-endian and range-checked', async () => {
    const r = await derivePda(seedIdl, PROGRAM_ID, 'typed', 'num', { id: '42' })
    expect(r.pda).toBe(expected([le(42n, 8)]))
    const neg = await derivePda(seedIdl, PROGRAM_ID, 'typed', 'signed', { delta: -5 })
    expect(neg.pda).toBe(expected([le(-5n, 4)]))
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'num', { id: -1 })).rejects.toThrow('out of range')
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'signed', { delta: 2 ** 31 })).rejects.toThrow('out of range')
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'num', { id: 'abc' })).rejects.toThrow('Seed "id"')
  })

  test('pubkey args must be base58 public keys', async () => {
    const r = await derivePda(seedIdl, PROGRAM_ID, 'typed', 'key', { owner: KEY })
    expect(r.pda).toBe(expected([bs58.decode(KEY)]))
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'key', { owner: 'hello' })).rejects.toThrow('Seed "owner"')
  })

  test('strings stay UTF-8', async () => {
    const r = await derivePda(seedIdl, PROGRAM_ID, 'typed', 'text', { label: 'abc' })
    expect(r.pda).toBe(expected([utf8('abc')]))
  })

  test('defined types and undeclared types are refused, not UTF-8 encoded', async () => {
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'defined', { params: '{"a":1}' })).rejects.toThrow('Seed "params" (Params)')
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'untyped', { nope: 'x' })).rejects.toThrow('does not declare a type')
  })

  test('a seed over 32 bytes is named in the error', async () => {
    await expect(derivePda(seedIdl, PROGRAM_ID, 'typed', 'text', { label: 'x'.repeat(33) })).rejects.toThrow('Seed "label" is 33 bytes')
  })
})

// ── Codama v1 seeds ─────────────────────────────────────────────────────────

const codamaSeedIdl: CodamaIDL = {
  kind: 'rootNode',
  standard: 'codama',
  version: '1.0.0',
  program: {
    name: 'seeded',
    publicKey: PROGRAM_ID,
    version: '1.0.0',
    accounts: [],
    definedTypes: [],
    errors: [],
    pdas: [
      {
        name: 'vault',
        seeds: [
          { kind: 'constantPdaSeedNode', type: { kind: 'stringTypeNode' }, value: { kind: 'stringValueNode', string: 'vault' } },
          { kind: 'variablePdaSeedNode', name: 'owner', type: { kind: 'publicKeyTypeNode' } },
          { kind: 'variablePdaSeedNode', name: 'blob', type: { kind: 'bytesTypeNode' } },
        ],
      },
    ] as any,
    instructions: [
      {
        name: 'open',
        accounts: [
          { kind: 'instructionAccountNode', name: 'owner', isWritable: false, isSigner: true },
          {
            kind: 'instructionAccountNode',
            name: 'vaultAccount',
            isWritable: true,
            isSigner: false,
            defaultValue: {
              kind: 'pdaValueNode',
              pda: { kind: 'pdaLinkNode', name: 'vault' },
              seeds: [
                { kind: 'pdaSeedValueNode', name: 'owner', value: { kind: 'accountValueNode', name: 'owner' } },
                { kind: 'pdaSeedValueNode', name: 'blob', value: { kind: 'argumentValueNode', name: 'blob' } },
              ],
            },
          },
        ],
        arguments: [],
      },
    ] as any,
  },
}

describe('Codama v1 seed encoding', () => {
  const want = expected([utf8('vault'), bs58.decode(KEY), Uint8Array.from([9, 9])])

  test('bytes seeds decode base64; garbage is an error instead of UTF-8 text', async () => {
    const r = await deriveCodamaPda(codamaSeedIdl, PROGRAM_ID, 'vault', { owner: KEY, blob: 'CQk=' })
    expect(r.pda).toBe(want)
    await expect(deriveCodamaPda(codamaSeedIdl, PROGRAM_ID, 'vault', { owner: KEY, blob: 'no way!' })).rejects.toThrow('Seed "blob"')
    await expect(deriveCodamaPda(codamaSeedIdl, PROGRAM_ID, 'vault', { owner: 'bad', blob: 'CQk=' })).rejects.toThrow('Seed "owner"')
  })

  test('an instruction pdaValueNode keeps the linked PDA constants and seed types', async () => {
    const r = await deriveCodamaPda(codamaSeedIdl, PROGRAM_ID, 'vaultAccount', { owner: KEY, blob: [9, 9] })
    expect(r.pda).toBe(want)
  })
})

// ── REST env ────────────────────────────────────────────────────────────────

function makeEnv(idl: unknown, opts: { isPublic?: boolean; extra?: Record<string, unknown> } = {}) {
  return {
    SOLANA_RPC_URL: 'https://rpc.pda-fixes.test',
    SOLANA_MAINNET_RPC_URL: 'https://rpc.pda-fixes.test',
    API_BASE_URL: 'https://api.orquestra.dev',
    JWT_SECRET: 'test-secret',
    IDLS: { async get() { return null } },
    DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM projects')) {
                  return { id: 'proj_test', program_id: PROGRAM_ID, is_public: opts.isPublic === false ? 0 : 1, user_id: 'user_owner' }
                }
                if (sql.includes('idl_versions')) return { idl_json: JSON.stringify(idl), program_id: PROGRAM_ID, version: 1 }
                return null
              },
              async all() { return { results: [] } },
            }
          },
        }
      },
    },
    ...opts.extra,
  }
}

function boardAccountResponse(roundId: bigint, owner = PROGRAM_ID) {
  const data = new Uint8Array(16)
  data.set(BOARD_DISC, 0)
  data.set(le(roundId, 8), 8)
  return new Response(JSON.stringify({
    result: { context: { slot: 9 }, value: { data: [toBase64(data), 'base64'], executable: false, lamports: 1, owner, rentEpoch: 0 } },
  }))
}

describe('POST /:projectId/pda/derive', () => {
  test('resolves a dotted Anchor seed (board.round_id) from chain via the RPC', async () => {
    const urls: string[] = []
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      urls.push(String(url))
      return boardAccountResponse(7n)
    }) as any
    const res = await apiApp.request('/proj_test/pda/derive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: 'by_board', account: 'round', seedValues: { board: KEY }, network: 'devnet' }),
    }, makeEnv(seedIdl, { extra: { SOLANA_DEVNET_RPC_URL: 'https://devnet.pda-fixes.test' } }) as any)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.pda).toBe(expected([utf8('round'), le(7n, 8)]))
    expect(urls[0]).toBe('https://devnet.pda-fixes.test')
  })

  test('a non-allowlisted rpcUrl is 400 RPC_URL_NOT_ALLOWED', async () => {
    const res = await apiApp.request('/proj_test/pda/derive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: 'by_board', account: 'round', seedValues: { board: KEY }, rpcUrl: 'https://evil.example.org' }),
    }, makeEnv(seedIdl, { extra: { RPC_ALLOWLIST_ENFORCE: '1' } }) as any)
    expect(res.status).toBe(400)
    expect((await res.json() as any).code).toBe('RPC_URL_NOT_ALLOWED')
  })

  test('an unencodable seed is a 400 naming the seed', async () => {
    const res = await apiApp.request('/proj_test/pda/derive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: 'typed', account: 'fixed', seedValues: { hash: 'zzz' } }),
    }, makeEnv(seedIdl) as any)
    expect(res.status).toBe(400)
    expect((await res.json() as any).details).toContain('Seed "hash"')
  })
})

describe('GET /:projectId/pda/fetch/:address', () => {
  test('RPC rate limiting is 503 RPC_RATE_LIMITED', async () => {
    globalThis.fetch = mock(async () => new Response('slow down', { status: 429, headers: { 'Retry-After': '1' } })) as any
    const res = await apiApp.request(`/proj_test/pda/fetch/${KEY}?rpcUrl=https://ratelimited.pda-fixes.test`, {}, makeEnv(seedIdl) as any)
    expect(res.status).toBe(503)
    expect((await res.json() as any).code).toBe('RPC_RATE_LIMITED')
  })

  test('a non-allowlisted network URL is 400 RPC_URL_NOT_ALLOWED', async () => {
    const res = await apiApp.request(`/proj_test/pda/fetch/${KEY}?network=https://evil.example.org`, {}, makeEnv(seedIdl, { extra: { RPC_ALLOWLIST_ENFORCE: '1' } }) as any)
    expect(res.status).toBe(400)
    expect((await res.json() as any).code).toBe('RPC_URL_NOT_ALLOWED')
  })

  test('programId is the project program; owner is the account owner; mismatch warns', async () => {
    globalThis.fetch = mock(async () => boardAccountResponse(3n)) as any
    const ok = await (await apiApp.request(`/proj_test/pda/fetch/${KEY}`, {}, makeEnv(seedIdl) as any)).json() as any
    expect(ok.programId).toBe(PROGRAM_ID)
    expect(ok.owner).toBe(PROGRAM_ID)
    expect(ok.warning).toBeUndefined()
    expect(ok.accountType).toBe('Board')

    const other = '11111111111111111111111111111111'
    globalThis.fetch = mock(async () => boardAccountResponse(3n, other)) as any
    const res = await apiApp.request(`/proj_test/pda/fetch/${KEY}`, {}, makeEnv(seedIdl) as any)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.programId).toBe(PROGRAM_ID)
    expect(json.owner).toBe(other)
    expect(json.warning).toContain(other)
  })
})

describe('GET /:projectId/pda visibility', () => {
  test('the owner of a private project can list its PDAs; anonymous callers get 404', async () => {
    const env = makeEnv(seedIdl, { isPublic: false })
    const anon = await apiApp.request('/proj_test/pda', {}, env as any)
    expect(anon.status).toBe(404)

    const token = await generateJWT({ sub: 'user_owner', username: 'owner' }, 'test-secret')
    const res = await apiApp.request('/proj_test/pda', { headers: { Authorization: `Bearer ${token}` } }, env as any)
    expect(res.status).toBe(200)
    const json = await res.json() as any
    expect(json.programId).toBe(PROGRAM_ID)
    expect(json.pdaAccounts.some((p: any) => p.account === 'round')).toBe(true)

    const stranger = await generateJWT({ sub: 'user_other', username: 'other' }, 'test-secret')
    const denied = await apiApp.request('/proj_test/pda', { headers: { Authorization: `Bearer ${stranger}` } }, env as any)
    expect(denied.status).toBe(404)
  })
})

// ── Field filter offsets ────────────────────────────────────────────────────

const optionIdl: AnchorIDL = {
  version: '0.1.0',
  name: 'opt',
  instructions: [],
  accounts: [
    {
      name: 'Position',
      type: {
        kind: 'struct',
        fields: [
          { name: 'kind', type: { defined: 'Kind' } },
          { name: 'delegate', type: { option: 'publicKey' } },
          { name: 'authority', type: 'publicKey' },
          { name: 'count', type: 'u64' },
        ],
      },
    },
  ],
  types: [{ name: 'Kind', type: { kind: 'enum', variants: [{ name: 'A' }, { name: 'B' }] } } as any],
  events: [],
  errors: [],
}

describe('field filter offsets after variable-size fields', () => {
  test('Anchor: Option<T> is variable-size; a unit enum is a fixed 1-byte tag', () => {
    const layout = getAnchorAccountLayout(optionIdl, 'Position')!
    expect(layout.fieldOffsets.kind).toBe(8)
    expect(layout.fieldOffsets.delegate).toBeUndefined()
    expect(layout.fieldOffsets.authority).toBeUndefined()
    expect(layout.variableField).toEqual({ field: 'delegate', type: 'Option<publicKey>', offset: 9 })
    expect(layout.size).toBeNull()
  })

  test('Anchor: filtering a field after an Option is rejected with the reason and a memcmp hint', async () => {
    await expect(queryProgramAccounts({
      idl: optionIdl,
      programId: PROGRAM_ID,
      rpcUrl: 'https://rpc.example.com',
      cluster: 'mainnet-beta',
      input: { accountType: 'Position', fieldFilters: [{ field: 'authority', bytes: KEY }] },
    })).rejects.toThrow(/after the variable-size field "delegate".*raw memcmp/s)
  })

  test('Anchor: unknown fields are reported as unknown, with the available list', async () => {
    await expect(queryProgramAccounts({
      idl: optionIdl,
      programId: PROGRAM_ID,
      rpcUrl: 'https://rpc.example.com',
      cluster: 'mainnet-beta',
      input: { accountType: 'Position', fieldFilters: [{ field: 'nope', bytes: KEY }] },
    })).rejects.toThrow('not found in account type "Position" (available: kind, delegate, authority, count)')
  })

  test('Codama v1: a non-fixed option blocks later offsets; a fixed option does not', () => {
    const make = (fixed: boolean): CodamaIDL => ({
      kind: 'rootNode',
      standard: 'codama',
      version: '1.0.0',
      program: {
        name: 'p', publicKey: PROGRAM_ID, version: '1.0.0', instructions: [], definedTypes: [], pdas: [], errors: [],
        accounts: [{
          name: 'Thing',
          discriminators: [{ kind: 'constantDiscriminatorNode', bytes: [1, 1, 1, 1, 1, 1, 1, 1] }],
          data: {
            kind: 'structTypeNode',
            fields: [
              { kind: 'structFieldTypeNode', name: 'maybe', type: { kind: 'optionTypeNode', item: { kind: 'publicKeyTypeNode' }, ...(fixed ? { fixed: true } : {}) } as any },
              { kind: 'structFieldTypeNode', name: 'after', type: { kind: 'publicKeyTypeNode' } },
            ],
          },
        }] as any,
      },
    })
    const variable = getCodamaAccountLayout(make(false), 'Thing')!
    expect(variable.fieldOffsets.after).toBeUndefined()
    expect(variable.variableField?.field).toBe('maybe')
    const fixedLayout = getCodamaAccountLayout(make(true), 'Thing')!
    expect(fixedLayout.fieldOffsets.after).toBe(8 + 33)
  })

  test('Codama v2: the first variable-size field is reported', () => {
    const idl = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'codama-v2', 'kitchen-sink.json'), 'utf8')) as CodamaV2IDL
    const vault = idl.program.accounts.find((a: any) => a.identifier === 'vault')!
    const fields = vault.data.fields
    fields.splice(1, 0, { kind: 'structFieldTypeNode', identifier: 'delegate', type: { kind: 'optionTypeNode', item: { kind: 'publicKeyTypeNode' } } })
    const layout = accountLayoutV2(idl, 'vault')!
    expect(layout.fieldOffsets.delegate).toBeUndefined()
    expect(layout.fieldOffsets.authority).toBeUndefined()
    expect(layout.variableField?.field).toBe('delegate')
    expect(layout.variableField?.offset).toBe(8)
    expect(layout.fieldPaths).toContain('authority')
  })
})

// ── Filter count, truncation, REST details ──────────────────────────────────

const counterIdl: AnchorIDL = {
  version: '0.1.0',
  name: 'counter',
  instructions: [],
  accounts: [{ name: 'Counter', discriminator: [9, 9, 9, 9, 9, 9, 9, 9] }],
  types: [{ name: 'Counter', type: { kind: 'struct', fields: [{ name: 'authority', type: 'pubkey' }, { name: 'count', type: 'u64' }] } }],
  events: [],
  errors: [],
}

describe('getProgramAccounts filter limit and truncation', () => {
  test(`more than ${MAX_PROGRAM_ACCOUNT_FILTERS} filters (discriminator included) is rejected before the RPC call`, async () => {
    expect(MAX_PROGRAM_ACCOUNT_FILTERS).toBe(4)
    let called = false
    globalThis.fetch = mock(async () => { called = true; return new Response('{}') }) as any
    const res = await apiApp.request('/proj_test/program-accounts/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountType: 'Counter',
        dataSize: 48,
        memcmp: [{ offset: 40, bytes: '2' }, { offset: 41, bytes: '2' }],
        fieldFilters: [{ field: 'authority', bytes: KEY }],
      }),
    }, makeEnv(counterIdl) as any)
    expect(res.status).toBe(400)
    const json = await res.json() as any
    expect(json.details.every((d: unknown) => typeof d === 'string')).toBe(true)
    expect(json.details[0]).toContain('Too many filters: 5 (max 4)')
    expect(called).toBe(false)
  })

  test('exactly 4 filters is allowed', async () => {
    globalThis.fetch = mock(async () => new Response(JSON.stringify({ result: { context: { slot: 1 }, value: [] } }))) as any
    const result = await queryProgramAccounts({
      idl: counterIdl,
      programId: PROGRAM_ID,
      rpcUrl: 'https://rpc.example.com',
      cluster: 'mainnet-beta',
      input: { accountType: 'Counter', dataSize: 48, memcmp: [{ offset: 40, bytes: '2' }], fieldFilters: [{ field: 'authority', bytes: KEY }] },
    })
    expect(result.filtersApplied).toHaveLength(4)
  })

  test('plain getProgramAccounts results cut to limit are flagged truncated', async () => {
    const data = new Uint8Array(48)
    data.set([9, 9, 9, 9, 9, 9, 9, 9], 0)
    const item = (i: number) => ({ pubkey: `Acc${i}`, account: { data: [toBase64(data), 'base64'], owner: PROGRAM_ID, lamports: 1 } })
    globalThis.fetch = mock(async () => new Response(JSON.stringify({ result: { context: { slot: 1 }, value: [item(1), item(2), item(3)] } }))) as any
    const cut = await queryProgramAccounts({
      idl: counterIdl, programId: PROGRAM_ID, rpcUrl: 'https://rpc.example.com', cluster: 'mainnet-beta',
      input: { accountType: 'Counter', limit: 2 },
    })
    expect(cut.count).toBe(2)
    expect(cut.truncated).toBe(true)
    expect(cut.totalMatched).toBe(3)

    const all = await queryProgramAccounts({
      idl: counterIdl, programId: PROGRAM_ID, rpcUrl: 'https://rpc.example.com', cluster: 'mainnet-beta',
      input: { accountType: 'Counter', limit: 3 },
    })
    expect(all.truncated).toBe(false)
    expect(all.totalMatched).toBeUndefined()
  })

  test('REST 400 details are string[] for both validation and query errors', async () => {
    const validation = await apiApp.request('/proj_test/program-accounts/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountType: 'Counter', limit: 500 }),
    }, makeEnv(counterIdl) as any)
    expect(validation.status).toBe(400)
    const v = await validation.json() as any
    expect(v.details).toEqual(['limit: limit must be an integer between 1 and 100'])

    const query = await apiApp.request('/proj_test/program-accounts/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountType: 'Missing' }),
    }, makeEnv(counterIdl) as any)
    expect(query.status).toBe(400)
    const q = await query.json() as any
    expect(q.details).toEqual(['Account type "Missing" not found in IDL'])
  })
})
