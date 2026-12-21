/**
 * Associated token accounts: detection, the ensureAtas build step (default on) and the
 * ensure_token_accounts helpers. Without a missing ATA the built bytes must not change.
 */
import { describe, test, expect, afterEach } from 'bun:test'
import { getAssociatedTokenAddressSync } from '@solana/spl-token'
import { PublicKey } from '@solana/web3.js'
import { buildTransaction, buildCreateAtasTransaction } from '../src/services/tx-builder'
import { findAtaCandidates, missingAtas, checkTokenAccounts, missingAccountHint, ATA_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from '../src/services/ata'
import { decodeTransaction } from '../src/services/tx-decode'
import { resetRpcCooldowns } from '../src/utils/rpc-guard'
import type { AnchorIDL } from '../src/services/idl-parser'
import { key, account, mintData, mockRpc, multipleAccounts, SYSTEM_PROGRAM, BLOCKHASH, RPC } from './helpers/tx-fixtures'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  resetRpcCooldowns()
})

const WALLET = key(1)
const MINT = key(50)
const POOL = key(60)
const PROG = key(300)
const ata = (owner: string, mint: string, tp = TOKEN_PROGRAM) =>
  getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, new PublicKey(tp)).toBase58()
const USER_ATA = ata(WALLET, MINT)
const POOL_ATA = ata(POOL, MINT)
const META = { cluster: 'mainnet-beta' as const, rpcUrlHost: 'rpc.test.example.com' }

const IDL = {
  version: '0.1.0',
  name: 'swap',
  instructions: [
    {
      name: 'buy',
      accounts: [
        { name: 'user', isMut: true, isSigner: true },
        { name: 'userAta', isMut: true, isSigner: false },
        { name: 'pool', isMut: false, isSigner: false },
        { name: 'poolAta', isMut: true, isSigner: false },
        { name: 'mint', isMut: false, isSigner: false },
        { name: 'tokenProgram', isMut: false, isSigner: false },
      ],
      args: [{ name: 'amount', type: 'u64' }],
    },
  ],
  errors: [],
} as unknown as AnchorIDL

const REQUEST = {
  accounts: { user: WALLET, userAta: USER_ATA, pool: POOL, poolAta: POOL_ATA, mint: MINT, tokenProgram: TOKEN_PROGRAM },
  args: { amount: 5 },
  feePayer: WALLET,
  recentBlockhash: BLOCKHASH,
}

const MINT_ACCOUNT = account(1_461_600, TOKEN_PROGRAM, mintData(6))
const TOKEN_ACCOUNT = account(2_039_280, TOKEN_PROGRAM, new Uint8Array(165))

describe('findAtaCandidates', () => {
  test("finds the signer's ATA, not a PDA-owned vault ATA", () => {
    const c = findAtaCandidates(Object.values(REQUEST.accounts), [WALLET])
    expect(c).toEqual([{ ata: USER_ATA, owner: WALLET, mint: MINT, tokenProgram: TOKEN_PROGRAM }])
  })

  test('no token program in the instruction → nothing (and no hashing)', () => {
    expect(findAtaCandidates([WALLET, USER_ATA, MINT], [WALLET])).toEqual([])
  })

  test('Token-2022 ATA detected only when Token-2022 is passed', () => {
    const ata22 = ata(WALLET, MINT, TOKEN_2022_PROGRAM)
    expect(findAtaCandidates([WALLET, ata22, MINT, TOKEN_PROGRAM], [WALLET])).toEqual([])
    expect(findAtaCandidates([WALLET, ata22, MINT, TOKEN_2022_PROGRAM], [WALLET])[0]).toMatchObject({ ata: ata22, tokenProgram: TOKEN_2022_PROGRAM })
  })
})

describe('missingAtas', () => {
  const cand = [{ ata: USER_ATA, owner: WALLET, mint: MINT, tokenProgram: TOKEN_PROGRAM }]
  test('missing ATA with a real mint → create', async () => {
    const calls = mockRpc(() => multipleAccounts([null, MINT_ACCOUNT]))
    expect(await missingAtas(RPC, cand)).toEqual(cand)
    expect(calls).toHaveLength(1)
    expect(calls[0].params[0]).toEqual([USER_ATA, MINT])
  })
  test('existing ATA, or a "mint" that is not a mint → nothing', async () => {
    mockRpc(() => multipleAccounts([TOKEN_ACCOUNT, MINT_ACCOUNT]))
    expect(await missingAtas(RPC, cand)).toEqual([])
    mockRpc(() => multipleAccounts([null, account(1, SYSTEM_PROGRAM)]))
    expect(await missingAtas(RPC, cand)).toEqual([])
  })
})

describe('buildTransaction ensureAtas (default on)', () => {
  test('missing user ATA → idempotent create first, same tx', async () => {
    const calls = mockRpc((method) => (method === 'getMultipleAccounts' ? multipleAccounts([null, MINT_ACCOUNT]) : { result: null }))
    const r = await buildTransaction(IDL, 'buy', { ...REQUEST, encoding: 'base64' }, PROG, RPC, META)
    expect(calls.map((c) => c.method)).toEqual(['getMultipleAccounts'])
    expect(r.createdAssociatedTokenAccounts).toEqual([{ ata: USER_ATA, owner: WALLET, mint: MINT, tokenProgram: TOKEN_PROGRAM }])
    const d = await decodeTransaction(r.serializedTransaction, 'base64')
    expect(d.instructions.map((i) => i.programId)).toEqual([ATA_PROGRAM, PROG])
    expect(Array.from(d.instructions[0].data)).toEqual([1]) // CreateIdempotent
    expect(r.riskReasons.join(' ')).toContain('create-ATA')
  })

  test('ATA exists → bytes identical to ensureAtas: false', async () => {
    mockRpc(() => multipleAccounts([TOKEN_ACCOUNT, MINT_ACCOUNT]))
    const withCheck = await buildTransaction(IDL, 'buy', REQUEST, PROG, RPC, META)
    const calls = mockRpc(() => ({ result: null }))
    const without = await buildTransaction(IDL, 'buy', { ...REQUEST, ensureAtas: false }, PROG, RPC, META)
    expect(calls).toHaveLength(0)
    expect(withCheck.serializedTransaction).toBe(without.serializedTransaction)
    expect('createdAssociatedTokenAccounts' in withCheck).toBe(false)
  })

  test('RPC failure → build still succeeds without creates', async () => {
    mockRpc(() => ({ error: { code: -32000, message: 'boom' } }))
    const r = await buildTransaction(IDL, 'buy', REQUEST, PROG, RPC, META)
    expect(r.createdAssociatedTokenAccounts).toBeUndefined()
    expect(r.riskReasons.join(' ')).toContain('Could not check')
  })

  test('v0 also gets the create instruction', async () => {
    mockRpc(() => multipleAccounts([null, MINT_ACCOUNT]))
    const r = await buildTransaction(IDL, 'buy', { ...REQUEST, txVersion: 'v0', encoding: 'base64' }, PROG, RPC, META)
    const d = await decodeTransaction(r.serializedTransaction, 'base64')
    expect(d.version).toBe('v0')
    expect(d.instructions.map((i) => i.programId)).toEqual([ATA_PROGRAM, PROG])
  })
})

describe('ensure_token_accounts helpers', () => {
  test('checkTokenAccounts detects Token-2022 from the mint owner and flags non-mints', async () => {
    const MINT22 = key(51)
    const NOT_MINT = key(52)
    let n = 0
    mockRpc(() => {
      n++
      return n === 1
        ? multipleAccounts([MINT_ACCOUNT, account(1_461_600, TOKEN_2022_PROGRAM, new Uint8Array(200)), account(1, SYSTEM_PROGRAM)])
        : multipleAccounts([TOKEN_ACCOUNT, null])
    })
    const r = await checkTokenAccounts(RPC, WALLET, [MINT, MINT22, NOT_MINT])
    expect(r.unknownMints).toEqual([NOT_MINT])
    expect(r.accounts).toEqual([
      { ata: USER_ATA, owner: WALLET, mint: MINT, tokenProgram: TOKEN_PROGRAM, exists: true },
      { ata: ata(WALLET, MINT22, TOKEN_2022_PROGRAM), owner: WALLET, mint: MINT22, tokenProgram: TOKEN_2022_PROGRAM, exists: false },
    ])
  })

  test('buildCreateAtasTransaction: one unsigned tx, one idempotent create per ATA', async () => {
    mockRpc(() => ({ result: { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 10 } } }))
    const refs = [{ ata: USER_ATA, owner: WALLET, mint: MINT, tokenProgram: TOKEN_PROGRAM }]
    const r = await buildCreateAtasTransaction(WALLET, refs, RPC + '/ata-test')
    const d = await decodeTransaction(r.serializedTransaction, 'base64')
    expect(d.feePayer).toBe(WALLET)
    expect(d.instructions).toHaveLength(1)
    expect(d.instructions[0].programId).toBe(ATA_PROGRAM)
  })

  test('missingAccountHint', () => {
    expect(missingAccountHint(['Program log: AnchorError caused by account: user_ata. Error Code: AccountNotInitialized.'])).toContain('ensure_token_accounts')
    expect(missingAccountHint(['Program log: slippage exceeded'])).toBeNull()
  })
})
