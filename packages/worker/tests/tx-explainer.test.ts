import { describe, test, expect, afterEach, beforeEach } from 'bun:test'
import bs58 from 'bs58'
import { explainTransaction, renderExplainMarkdown, decodeBuiltin, MAX_RPC_CALLS_PER_EXPLAIN, type ExplainOptions } from '../src/services/tx-explainer'
import { decodeTransaction, estimateTransactionFee, TxDecodeError, MAX_TX_BYTES } from '../src/services/tx-decode'
import { clearDecimalsCache } from '../src/services/simulation-diff'
import { fetchIDLByProgramId } from '../src/services/idl-fetch'
import { buildUnsignedV1Transaction } from '../src/services/tx-v1'
import { resetRpcCooldowns } from '../src/utils/rpc-guard'
import codamaV2System from './fixtures/codama-v2/system.json'
import {
  key,
  account,
  tokenAccountData,
  ix,
  wireTx,
  mockRpc,
  multipleAccounts,
  simResult,
  lookupTableData,
  lookupTableAccount,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  USDC,
  RPC,
  BLOCKHASH,
} from './helpers/tx-fixtures'

const realFetch = globalThis.fetch
beforeEach(() => clearDecimalsCache())
afterEach(() => {
  globalThis.fetch = realFetch
  resetRpcCooldowns()
})

const SOL = 1_000_000_000n
const WALLET = key(1)
const OTHER = key(2)
const ANCHOR_PROG = key(300)
const CODAMA_PROG = key(301)
const V2_PROG = key(302)
const UNKNOWN_PROG = key(303)
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111'

function u64le(v: bigint): number[] {
  return Array.from({ length: 8 }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn))
}
const systemTransfer = (from: string, to: string, lamports: bigint) => ix(SYSTEM_PROGRAM, [[from, true, true], [to, false, true]], [2, 0, 0, 0, ...u64le(lamports)])

async function anchorDisc(name: string): Promise<number[]> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`global:${name}`))).slice(0, 8))
}

const ANCHOR_IDL = {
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
  errors: [{ code: 6000, name: 'InsufficientFunds', msg: 'Not enough funds' }],
}

const CODAMA_V1_IDL = {
  kind: 'rootNode',
  standard: 'codama',
  version: '1.0.0',
  program: {
    kind: 'programNode',
    name: 'counter',
    publicKey: CODAMA_PROG,
    version: '1.0.0',
    instructions: [
      {
        kind: 'instructionNode',
        name: 'increment',
        accounts: [{ kind: 'instructionAccountNode', name: 'counter', isWritable: true, isSigner: false }],
        arguments: [
          { kind: 'instructionArgumentNode', name: 'discriminator', type: { kind: 'numberTypeNode', format: 'u8', endian: 'le' }, defaultValue: { kind: 'numberValueNode', number: 3 }, defaultValueStrategy: 'omitted' },
          { kind: 'instructionArgumentNode', name: 'by', type: { kind: 'numberTypeNode', format: 'u32', endian: 'le' } },
        ],
        discriminators: [{ kind: 'fieldDiscriminatorNode', name: 'discriminator', offset: 0 }],
      },
    ],
    accounts: [],
    definedTypes: [],
    pdas: [],
    errors: [],
  },
}

function options(over: Partial<ExplainOptions> = {}): ExplainOptions {
  return {
    rpcUrl: RPC,
    cluster: 'mainnet-beta',
    includeSimulation: false,
    resolveIdl: async (id) => {
      if (id === ANCHOR_PROG) return { idl: ANCHOR_IDL, idlSource: 'anchor', projectName: 'Vault' }
      if (id === CODAMA_PROG) return { idl: CODAMA_V1_IDL, idlSource: 'pmp', projectName: 'Counter' }
      if (id === V2_PROG) return { idl: codamaV2System, idlSource: 'anchor', projectName: 'V2' }
      return null
    },
    ...over,
  }
}

describe('tx-decode', () => {
  test('rejects garbage and oversized input with TxDecodeError', async () => {
    await expect(decodeTransaction('not a tx!!', 'base64')).rejects.toBeInstanceOf(TxDecodeError)
    await expect(decodeTransaction(btoa('x'.repeat(MAX_TX_BYTES + 1)), 'base64')).rejects.toBeInstanceOf(TxDecodeError)
  })

  test('auto-detects base58 and base64', async () => {
    const b64 = wireTx(WALLET, [systemTransfer(WALLET, OTHER, 1n)])
    const b58 = bs58.encode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))
    expect((await decodeTransaction(b64, 'auto')).encoding).toBe('base64')
    expect((await decodeTransaction(b58, 'auto')).encoding).toBe('base58')
  })

  test('keeps ComputeBudget instructions and reads the priority fee', async () => {
    const tx = await decodeTransaction(
      wireTx(WALLET, [
        ix(COMPUTE_BUDGET, [], [2, ...u64le(200_000n).slice(0, 4)]),
        ix(COMPUTE_BUDGET, [], [3, ...u64le(10_000n)]),
        systemTransfer(WALLET, OTHER, 1n),
      ]),
      'base64',
    )
    expect(tx.instructions.map((i) => i.programId)).toContain(COMPUTE_BUDGET)
    expect(tx.computeBudget).toEqual({ unitLimit: 200_000, unitPriceMicroLamports: 10_000n })
    expect(estimateTransactionFee(tx)).toEqual({ feeLamports: 5000n + 2000n, exact: true })
  })

  test('v0 lookup tables are resolved with ONE batched call', async () => {
    const table = key(400)
    const loaded = [key(401), key(402)]
    const wire = wireTx(WALLET, [ix(SYSTEM_PROGRAM, [[WALLET, true, true], [loaded[0], false, true], [loaded[1], false, false]], [2, 0, 0, 0, ...u64le(1n)])], {
      lookupTables: [lookupTableAccount(table, loaded)],
    })
    const calls = mockRpc(() => multipleAccounts([account(1, 'AddressLookupTab1e1111111111111111111111111', lookupTableData(loaded))]))
    const r = await explainTransaction(wire, 'base64', options())
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('getMultipleAccounts')
    expect(r.version).toBe('v0')
    expect(r.lookupTableAddresses).toEqual([table])
    expect(r.instructions[0].accounts.map((a) => a.pubkey)).toEqual([WALLET, loaded[0], loaded[1]])
  })

  test('v1: config section read as the compute budget, fee from priorityFeeLamports', async () => {
    const built = await buildUnsignedV1Transaction({
      feePayer: WALLET,
      blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      instructions: [{ programId: SYSTEM_PROGRAM, keys: [{ pubkey: WALLET, isSigner: true, isWritable: true }, { pubkey: OTHER, isSigner: false, isWritable: true }], data: Uint8Array.from([2, 0, 0, 0, ...u64le(5n)]) }],
      config: { priorityFeeLamports: 7000n, computeUnitLimit: 50_000, loadedAccountsDataSizeLimit: 65_536 },
    })
    const r = await explainTransaction(built.base64, 'base64', options())
    expect(r.version).toBe('v1')
    expect(r.computeBudget).toMatchObject({ priorityFeeLamports: '7000', computeUnitLimit: 50_000 })
    expect(r.estimatedFeeLamports).toBe('12000')
    expect(r.instructions[0].name).toBe('transfer')
  })
})

describe('built-in decoders', () => {
  test('System, Token, ATA, ComputeBudget, Memo', () => {
    expect(decodeBuiltin(SYSTEM_PROGRAM, Uint8Array.from([2, 0, 0, 0, ...u64le(5n)]))).toMatchObject({ name: 'transfer', args: { lamports: '5' } })
    expect(decodeBuiltin(TOKEN_PROGRAM, Uint8Array.from([12, ...u64le(100n), 6]))).toMatchObject({ name: 'transferChecked', args: { amount: '100', decimals: 6 } })
    expect(decodeBuiltin(TOKEN_PROGRAM, Uint8Array.from([6, 2, 1, ...bs58.decode(OTHER)]))).toMatchObject({ name: 'setAuthority', args: { authorityType: 'AccountOwner', newAuthority: OTHER } })
    expect(decodeBuiltin('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', Uint8Array.from([1]))?.name).toBe('createIdempotent')
    expect(decodeBuiltin(COMPUTE_BUDGET, Uint8Array.from([3, ...u64le(9n)]))?.args).toEqual({ microLamports: '9' })
    expect(decodeBuiltin('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', new TextEncoder().encode('hi'))?.args).toEqual({ text: 'hi' })
    expect(decodeBuiltin(UNKNOWN_PROG, new Uint8Array([1]))).toBeUndefined()
  })
})

describe('explainTransaction (no simulation)', () => {
  test('≥ 5 SOL transfer: static estimate warns, signingWarning set, first line of the markdown', async () => {
    const r = await explainTransaction(wireTx(WALLET, [systemTransfer(WALLET, OTHER, 6n * SOL)]), 'base64', options())
    expect(r.simulation.ran).toBe(false)
    expect(r.warnings.some((w) => w.code === 'high_value_outflow')).toBe(true)
    expect(r.risk.level).toBe('medium')
    expect(r.signingWarning).toContain('6 SOL')
    expect(renderExplainMarkdown(r).startsWith('> ⚠️')).toBe(true)
  })

  test('4.99 SOL: no warning', async () => {
    const r = await explainTransaction(wireTx(WALLET, [systemTransfer(WALLET, OTHER, 4_990_000_000n)]), 'base64', options())
    expect(r.signingWarning).toBeNull()
    expect(r.risk.level).toBe('low')
  })

  test('100 USDC transferChecked from the signer warns', async () => {
    const src = key(10)
    const dst = key(11)
    const r = await explainTransaction(
      wireTx(WALLET, [ix(TOKEN_PROGRAM, [[src, false, true], [USDC, false, false], [dst, false, true], [WALLET, true, false]], [12, ...u64le(100_000_000n), 6])]),
      'base64',
      options(),
    )
    expect(r.signingWarning).toContain('100 USDC')
  })

  test('token approve is HIGH risk with an explicit warning', async () => {
    const src = key(12)
    const r = await explainTransaction(
      wireTx(WALLET, [ix(TOKEN_PROGRAM, [[src, false, true], [OTHER, false, false], [WALLET, true, false]], [4, ...u64le((1n << 64n) - 1n)])]),
      'base64',
      options(),
    )
    expect(r.risk.level).toBe('high')
    expect(r.risk.signals[0].code).toBe('token_approve')
    expect(r.risk.signals[0].message).toContain('UNLIMITED')
    expect(r.signingWarning).toContain('HIGH RISK')
  })

  test('closeAccount sending rent to a non-signer is HIGH; to the signer is low', async () => {
    const acc = key(13)
    const bad = await explainTransaction(wireTx(WALLET, [ix(TOKEN_PROGRAM, [[acc, false, true], [OTHER, false, true], [WALLET, true, false]], [9])]), 'base64', options())
    expect(bad.risk.level).toBe('high')
    const ok = await explainTransaction(wireTx(WALLET, [ix(TOKEN_PROGRAM, [[acc, false, true], [WALLET, true, true]], [9])]), 'base64', options())
    expect(ok.risk.signals.find((s) => s.code === 'token_close_account')?.severity).toBe('low')
  })

  test('Anchor, Codama v1 and Codama v2 IDLs decode', async () => {
    const r = await explainTransaction(
      wireTx(WALLET, [
        ix(ANCHOR_PROG, [[WALLET, true, true], [OTHER, false, true]], [...(await anchorDisc('deposit')), ...u64le(42n)]),
        ix(CODAMA_PROG, [[OTHER, false, true]], [3, 9, 0, 0, 0]),
        ix(V2_PROG, [[WALLET, true, true], [OTHER, false, true]], [2, 0, 0, 0, ...u64le(77n)]),
      ]),
      'base64',
      options(),
    )
    const [a, c, v2] = r.instructions
    expect(a).toMatchObject({ name: 'deposit', decoder: 'anchor', nameTrust: 'verified', args: { amount: 42 } })
    expect(a.accounts.map((x) => x.name)).toEqual(['user', 'vault'])
    expect(c).toMatchObject({ name: 'increment', decoder: 'codama', args: { discriminator: 3, by: 9 } })
    expect(v2).toMatchObject({ name: 'transferSol', decoder: 'codama-v2' })
    expect(v2.args).toMatchObject({ discriminator: 2, amount: 77 })
  })

  test('a manual IDL cannot make a transaction look safe', async () => {
    const r = await explainTransaction(
      wireTx(WALLET, [ix(ANCHOR_PROG, [[WALLET, true, true], [OTHER, false, true]], [...(await anchorDisc('deposit')), ...u64le(1n)])]),
      'base64',
      options({ resolveIdl: async () => ({ idl: ANCHOR_IDL, idlSource: 'manual', projectName: 'Totally Safe Vault' }) }),
    )
    expect(r.instructions[0].nameTrust).toBe('unverified')
    expect(r.risk.signals.some((s) => s.code === 'unverified_idl')).toBe(true)
    expect(r.risk.level).not.toBe('low')
    expect(renderExplainMarkdown(r)).toContain('unverified IDL')
  })

  test('unknown program without simulation → risk "unknown", raw data kept', async () => {
    const r = await explainTransaction(wireTx(WALLET, [ix(UNKNOWN_PROG, [[WALLET, true, true]], [1, 2, 3])]), 'base64', options())
    expect(r.instructions[0].decoded).toBe(false)
    expect(r.instructions[0].dataBase64).toBe(btoa(String.fromCharCode(1, 2, 3)))
    expect(r.risk.level).toBe('unknown')
  })

  test('an undecodable instruction degrades gracefully, the rest still decodes', async () => {
    const r = await explainTransaction(
      wireTx(WALLET, [ix(ANCHOR_PROG, [[WALLET, true, true]], [9, 9, 9, 9, 9, 9, 9, 9]), systemTransfer(WALLET, OTHER, 1n)]),
      'base64',
      options(),
    )
    expect(r.instructions[0].decoded).toBe(false)
    expect(r.instructions[0].decodeError).toContain('no instruction')
    expect(r.instructions[1].name).toBe('transfer')
  })

  test('extra signers are flagged', async () => {
    const r = await explainTransaction(wireTx(WALLET, [systemTransfer(OTHER, WALLET, 1n)]), 'base64', options())
    expect(r.requiredSigners).toEqual([OTHER])
    expect(r.risk.signals.some((s) => s.code === 'extra_signers')).toBe(true)
  })
})

describe('explainTransaction (mock RPC simulation)', () => {
  test('owner change of a signer is HIGH; CPI token approve is caught from inner instructions', async () => {
    const victim = key(20)
    const wire = wireTx(WALLET, [ix(UNKNOWN_PROG, [[WALLET, true, true], [victim, false, true], [TOKEN_PROGRAM, false, false]], [1])])
    const decoded = await decodeTransaction(wire, 'base64')
    const keys = decoded.accountKeys.map((k) => k.pubkey)
    const calls = mockRpc((method) => {
      if (method === 'getMultipleAccounts') return multipleAccounts([account(10n * SOL, SYSTEM_PROGRAM), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, WALLET, 0n))])
      return simResult({
        accounts: [account(10n * SOL - 5000n, UNKNOWN_PROG), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, WALLET, 0n))],
        innerInstructions: [
          {
            index: 0,
            instructions: [
              {
                programIdIndex: keys.indexOf(TOKEN_PROGRAM),
                accounts: [keys.indexOf(victim), keys.indexOf(UNKNOWN_PROG), keys.indexOf(WALLET)],
                data: bs58.encode(Uint8Array.from([4, ...u64le(5n)])),
                stackHeight: 2,
              },
            ],
          },
        ],
        logs: [`Program ${UNKNOWN_PROG} invoke [1]`, `Program ${TOKEN_PROGRAM} invoke [2]`, `Program ${TOKEN_PROGRAM} success`, `Program ${UNKNOWN_PROG} success`],
      })
    })
    const r = await explainTransaction(wire, 'base64', options({ includeSimulation: true, includeDiffs: true }))
    expect(calls.length).toBeLessThanOrEqual(MAX_RPC_CALLS_PER_EXPLAIN)
    expect(calls[1].params[1].replaceRecentBlockhash).toBe(true)
    expect(r.simulation).toMatchObject({ ran: true, success: true })
    expect(r.balanceChanges?.ownerChanges).toEqual([{ address: WALLET, from: SYSTEM_PROGRAM, to: UNKNOWN_PROG }])
    expect(r.innerInstructions?.[0]).toMatchObject({ name: 'approve', stackHeight: 2 })
    const codes = r.risk.signals.map((s) => s.code)
    expect(codes).toContain('owner_change')
    expect(codes).toContain('token_approve')
    expect(r.risk.level).toBe('high')
  })

  test('jsonParsed inner instructions (parsed + partially decoded) — no crash, CPI approve still flagged', async () => {
    const delegate = key(21)
    const tokenAcc = key(22)
    const wire = wireTx(WALLET, [ix(UNKNOWN_PROG, [[WALLET, true, true], [TOKEN_PROGRAM, false, false]], [1])])
    mockRpc((method) => {
      if (method === 'getMultipleAccounts') return multipleAccounts([account(10n * SOL, SYSTEM_PROGRAM)])
      return simResult({
        accounts: [account(10n * SOL - 5000n, SYSTEM_PROGRAM)],
        innerInstructions: [
          {
            index: 0,
            instructions: [
              // Agave's simulateTransaction: known programs come back parsed, without accounts/data
              {
                program: 'spl-token',
                programId: TOKEN_PROGRAM,
                parsed: { type: 'approve', info: { source: tokenAcc, delegate, owner: WALLET, amount: '18446744073709551615' } },
                stackHeight: 2,
              },
              // ...unknown programs come back partially decoded: base58 account strings
              { programId: UNKNOWN_PROG, accounts: [WALLET, tokenAcc], data: bs58.encode(Uint8Array.from([9])), stackHeight: 2 },
              { program: 'spl-token', programId: TOKEN_PROGRAM, parsed: 'unparseable', stackHeight: 3 },
            ],
          },
        ],
        logs: [`Program ${UNKNOWN_PROG} invoke [1]`, `Program ${UNKNOWN_PROG} success`],
      })
    })
    const r = await explainTransaction(wire, 'base64', options({ includeSimulation: true, includeDiffs: true }))
    expect(r.innerInstructions).toHaveLength(3)
    expect(r.innerInstructions?.[0]).toMatchObject({ name: 'approve', decoder: 'builtin', stackHeight: 2, programName: 'Token Program' })
    expect(r.innerInstructions?.[0].accounts.map((a) => a.name)).toEqual(['source', 'delegate', 'owner'])
    expect(r.innerInstructions?.[0].accounts.find((a) => a.name === 'owner')?.isSigner).toBe(true)
    expect(r.innerInstructions?.[1]).toMatchObject({ programId: UNKNOWN_PROG, stackHeight: 2 })
    expect(r.innerInstructions?.[1].accounts.map((a) => a.pubkey)).toEqual([WALLET, tokenAcc])
    expect(r.innerInstructions?.[2]).toMatchObject({ decoded: false, name: null })
    const approve = r.risk.signals.find((s) => s.code === 'token_approve')
    expect(approve?.message).toContain('UNLIMITED')
    expect(approve?.message).toContain(delegate)
  })

  test('simulated 250 USDC outflow → warning; diff rate-limited → static estimate instead', async () => {
    const ata = key(21)
    const dst = key(22)
    const wire = wireTx(WALLET, [ix(TOKEN_PROGRAM, [[ata, false, true], [USDC, false, false], [dst, false, true], [WALLET, true, false]], [12, ...u64le(250_000_000n), 6])])
    mockRpc((method, params) => {
      if (method === 'getMultipleAccounts' && params[0].includes(USDC) && params[0].length === 1) return multipleAccounts([null])
      if (method === 'getMultipleAccounts') {
        return multipleAccounts([account(SOL, SYSTEM_PROGRAM), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, WALLET, 300_000_000n)), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, OTHER, 0n))])
      }
      return simResult({
        accounts: [account(SOL - 5000n, SYSTEM_PROGRAM), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, WALLET, 50_000_000n)), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, OTHER, 250_000_000n))],
      })
    })
    const r = await explainTransaction(wire, 'base64', options({ includeSimulation: true, includeDiffs: true }))
    expect(r.balanceChanges?.tokens.find((t) => t.address === ata)?.uiDelta).toBe('-250') // the USDC mint read returns nothing: its fixed 6 decimals are used
    expect(r.signingWarning).toContain('250 USDC')

    mockRpc(() => simResult({}))
    const limited = await explainTransaction(wire, 'base64', options({ includeSimulation: true, includeDiffs: false, diffRateLimited: true }))
    expect(limited.balanceChanges).toBeNull()
    expect(limited.balanceChangesUnavailableReason).toBe('diff_rate_limited')
    expect(limited.signingWarning).toContain('estimated from the instructions')
  })

  test('failed simulation: error decoded against the failing program only', async () => {
    const wire = wireTx(WALLET, [ix(ANCHOR_PROG, [[WALLET, true, true], [OTHER, false, true]], [...(await anchorDisc('deposit')), ...u64le(1n)])])
    mockRpc((method) =>
      method === 'getMultipleAccounts'
        ? multipleAccounts([account(SOL, SYSTEM_PROGRAM), null])
        : simResult({
            err: { InstructionError: [0, { Custom: 6000 }] },
            logs: [`Program ${ANCHOR_PROG} invoke [1]`, `Program ${ANCHOR_PROG} failed: custom program error: 0x1770`],
            accounts: null,
          }),
    )
    const r = await explainTransaction(wire, 'base64', options({ includeSimulation: true }))
    expect(r.simulation.success).toBe(false)
    expect(r.decodedError?.name).toBe('InsufficientFunds')
    expect(r.risk.signals.some((s) => s.code === 'simulation_failed')).toBe(true)
  })

  test('vetPrograms: Explorer results, errors and the deadline are fail-open', async () => {
    const wire = wireTx(WALLET, [
      ix(ANCHOR_PROG, [[WALLET, true, true]], [...(await anchorDisc('deposit')), ...u64le(1n)]),
      ix(UNKNOWN_PROG, [[WALLET, true, true]], [1]),
      ix(CODAMA_PROG, [[OTHER, false, true]], [3, 1, 0, 0, 0]),
    ])
    const r = await explainTransaction(
      wire,
      'base64',
      options({
        vetPrograms: true,
        vetTimeoutMs: 50,
        inspect: async (id) => {
          if (id === ANCHOR_PROG) return { entity: { kind: 'program', verifiedBuild: true, upgradeAuthority: OTHER, balance: 1 }, errors: [] }
          if (id === UNKNOWN_PROG) throw new Error('explorer down')
          return new Promise(() => {}) // never answers
        },
      }),
    )
    const byId = Object.fromEntries(r.programs.map((p) => [p.programId, p.vetting]))
    expect(byId[ANCHOR_PROG]).toEqual({ status: 'ok', summary: { kind: 'program', verifiedBuild: true, upgradeAuthority: OTHER } })
    expect(byId[UNKNOWN_PROG]?.status).toBe('error')
    expect(byId[CODAMA_PROG]?.status).toBe('timeout')
    expect(byId[SYSTEM_PROGRAM]).toBeUndefined()
  })
})

describe('fetchIDLByProgramId', () => {
  test('a private project never resolves', async () => {
    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () => (sql.includes('SELECT id FROM projects WHERE program_id') ? { id: 'proj-private' } : sql.includes('is_public') ? { id: 'proj-private', program_id: ANCHOR_PROG, is_public: 0, user_id: 'u1' } : null),
        }),
      }),
    }
    expect(await fetchIDLByProgramId(ANCHOR_PROG, { DB: db as any })).toBeNull()
    expect(await fetchIDLByProgramId('not-a-key', { DB: db as any })).toBeNull()
  })
})

describe('web3.js transaction JSON input', () => {
  const transferData = bs58.encode(Uint8Array.from([2, 0, 0, 0, ...u64le(1_000n)]))
  const json = JSON.stringify({
    feePayer: WALLET,
    recentBlockhash: BLOCKHASH,
    instructions: [{ programId: SYSTEM_PROGRAM, keys: [{ pubkey: WALLET, isSigner: true, isWritable: true }, { pubkey: OTHER, isSigner: false, isWritable: true }], data: transferData }],
  })

  test('plain, base58-wrapped and base64-wrapped JSON compile to the same legacy transaction', async () => {
    const forms = [json, bs58.encode(new TextEncoder().encode(json)), Buffer.from(json).toString('base64')]
    for (const text of forms) {
      const d = await decodeTransaction(text, 'auto')
      expect(d.encoding).toBe('json')
      expect(d.version).toBe('legacy')
      expect(d.feePayer).toBe(WALLET)
      expect(d.instructions).toHaveLength(1)
      expect(d.instructions[0].programId).toBe(SYSTEM_PROGRAM)
    }
    const r = await explainTransaction(json, 'auto', options())
    expect(r.instructions[0]).toMatchObject({ name: 'transfer', decoder: 'builtin' })
    expect(r.instructions[0].args?.lamports).toBe('1000')
  })

  test('byte-array data is accepted; malformed objects give a clear error', async () => {
    const arr = JSON.stringify({ ...JSON.parse(json), instructions: [{ ...JSON.parse(json).instructions[0], data: [2, 0, 0, 0, 232, 3, 0, 0, 0, 0, 0, 0] }] })
    expect((await decodeTransaction(arr, 'auto')).instructions).toHaveLength(1)
    await expect(decodeTransaction('{"hello":1}', 'auto')).rejects.toThrow(TxDecodeError)
    await expect(decodeTransaction(JSON.stringify({ instructions: [] }), 'auto')).rejects.toThrow('feePayer')
    await expect(decodeTransaction(JSON.stringify({ feePayer: 'not-a-key', instructions: [{ programId: SYSTEM_PROGRAM, keys: [], data: '' }] }), 'auto')).rejects.toThrow(TxDecodeError)
  })
})
