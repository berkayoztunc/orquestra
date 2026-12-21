import { describe, test, expect, afterEach, beforeEach } from 'bun:test'
import {
  computeBalanceChanges,
  simulateWithDiffs,
  parseTokenAccount,
  tokenAccountKind,
  formatUnits,
  diffTargets,
  clearDecimalsCache,
  MAX_DIFF_ACCOUNTS,
  type DiffInput,
} from '../src/services/simulation-diff'
import { decodeTransaction } from '../src/services/tx-decode'
import { noteRpcRateLimited, resetRpcCooldowns } from '../src/utils/rpc-guard'
import {
  key,
  account,
  tokenAccountData,
  mintData,
  ix,
  wireTx,
  mockRpc,
  multipleAccounts,
  simResult,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  USDC,
  WSOL,
  RPC,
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
const OTHER_MINT = key(3)

function input(over: Partial<DiffInput>): DiffInput {
  return {
    addresses: [],
    pre: [],
    post: [],
    feePayer: WALLET,
    feeLamports: 5000n,
    feeExact: true,
    signers: new Set([WALLET]),
    decimals: new Map(),
    truncated: false,
    preSlot: 100,
    simulationSlot: 100,
    ...over,
  }
}

describe('token account parsing', () => {
  test('a writable mint is never read as a token account', () => {
    const mint = mintData(6)
    expect(tokenAccountKind(TOKEN_PROGRAM, mint)).toBe('mint')
    expect(parseTokenAccount(TOKEN_PROGRAM, mint)).toBeNull()
  })

  test('Token-2022 extended account: AccountType byte decides, confidential extension flagged', () => {
    const data = tokenAccountData(USDC, WALLET, 10n, { token2022Extensions: [{ type: 5, len: 8 }] })
    expect(data.length).toBeGreaterThan(165)
    expect(tokenAccountKind(TOKEN_2022_PROGRAM, data)).toBe('account')
    const parsed = parseTokenAccount(TOKEN_2022_PROGRAM, data)!
    expect(parsed.amount).toBe(10n)
    expect(parsed.confidential).toBe(true)
  })

  test('accounts of other programs and odd lengths are ignored', () => {
    expect(parseTokenAccount(SYSTEM_PROGRAM, tokenAccountData(USDC, WALLET, 1n))).toBeNull()
    expect(tokenAccountKind(TOKEN_PROGRAM, new Uint8Array(100))).toBeNull()
  })

  test('formatUnits', () => {
    expect(formatUnits(-1_234_567n, 6)).toBe('-1.234567')
    expect(formatUnits(5n * SOL, 9)).toBe('5')
    expect(formatUnits(42n, 0)).toBe('42')
  })
})

describe('computeBalanceChanges', () => {
  test('SOL: fee is separated from what the instructions moved', () => {
    const r = computeBalanceChanges(
      input({
        addresses: [WALLET, OTHER],
        pre: [account(10n * SOL, SYSTEM_PROGRAM), account(1n * SOL, SYSTEM_PROGRAM)],
        post: [account(10n * SOL - 2n * SOL - 5000n, SYSTEM_PROGRAM), account(3n * SOL, SYSTEM_PROGRAM)],
      }),
    )
    const wallet = r.sol.find((s) => s.address === WALLET)!
    expect(wallet.deltaLamports).toBe(String(-2n * SOL - 5000n))
    expect(wallet.netDeltaLamports).toBe(String(-2n * SOL))
    expect(wallet.netDeltaSol).toBe('-2')
    expect(r.feeLamports).toBe('5000')
    expect(r.warnings.some((w) => w.code === 'high_value_outflow')).toBe(false)
  })

  test('≥ 5 SOL out of the signer warns; 4.99 SOL does not; the fee is not counted', () => {
    const run = (out: bigint) =>
      computeBalanceChanges(
        input({
          addresses: [WALLET],
          pre: [account(100n * SOL, SYSTEM_PROGRAM)],
          post: [account(100n * SOL - out - 5000n, SYSTEM_PROGRAM)],
        }),
      ).warnings.filter((w) => w.code === 'high_value_outflow')
    expect(run(5n * SOL)).toHaveLength(1)
    expect(run(5n * SOL)[0].message).toContain('5 SOL')
    expect(run(4_990_000_000n)).toHaveLength(0)
  })

  test('≥ 100 USDC out of the signer warns; 99.99 does not; inflows never warn', () => {
    const ata = key(10)
    const run = (pre: bigint, post: bigint) =>
      computeBalanceChanges(
        input({
          addresses: [ata],
          pre: [account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, WALLET, pre))],
          post: [account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, WALLET, post))],
          decimals: new Map([[USDC, 6]]),
        }),
      )
    const out = run(500_000_000n, 250_000_000n)
    expect(out.tokens[0].uiDelta).toBe('-250')
    expect(out.tokens[0].ownerIsSigner).toBe(true)
    expect(out.warnings.find((w) => w.code === 'high_value_outflow')?.message).toContain('250 USDC')
    expect(run(500_000_000n, 400_010_000n).warnings.some((w) => w.code === 'high_value_outflow')).toBe(false)
    expect(run(0n, 900_000_000n).warnings.some((w) => w.code === 'high_value_outflow')).toBe(false)
  })

  test('USDC leaving someone else’s account does not warn the signer', () => {
    const ata = key(11)
    const r = computeBalanceChanges(
      input({
        addresses: [ata],
        pre: [account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, OTHER, 500_000_000n))],
        post: [account(2_039_280, TOKEN_PROGRAM, tokenAccountData(USDC, OTHER, 0n))],
      }),
    )
    expect(r.tokens[0].ownerIsSigner).toBe(false)
    expect(r.warnings.some((w) => w.code === 'high_value_outflow')).toBe(false)
  })

  test('wrapping SOL nets to zero (no double count, no warning)', () => {
    const wsolAta = key(12)
    const r = computeBalanceChanges(
      input({
        addresses: [WALLET, wsolAta],
        pre: [account(20n * SOL, SYSTEM_PROGRAM), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(WSOL, WALLET, 0n, { native: true }))],
        post: [
          account(20n * SOL - 6n * SOL - 5000n, SYSTEM_PROGRAM),
          account(2_039_280n + 6n * SOL, TOKEN_PROGRAM, tokenAccountData(WSOL, WALLET, 6n * SOL, { native: true })),
        ],
      }),
    )
    expect(r.sol.map((s) => s.address)).toEqual([WALLET]) // the wSOL account's lamports are not a second SOL change
    expect(r.tokens[0].isNative).toBe(true)
    expect(r.tokens[0].uiDelta).toBe('6')
    expect(r.warnings.some((w) => w.code === 'high_value_outflow')).toBe(false)
  })

  test('MintTo: writable mint supplies decimals, only the token account is a token change', () => {
    const mint = key(20)
    const dest = key(21)
    const r = computeBalanceChanges(
      input({
        addresses: [dest, mint],
        pre: [account(2_039_280, TOKEN_PROGRAM, tokenAccountData(mint, WALLET, 0n)), account(1_461_600, TOKEN_PROGRAM, mintData(2, 0n))],
        post: [account(2_039_280, TOKEN_PROGRAM, tokenAccountData(mint, WALLET, 150n)), account(1_461_600, TOKEN_PROGRAM, mintData(2, 150n))],
      }),
    )
    expect(r.tokens).toHaveLength(1)
    expect(r.tokens[0].address).toBe(dest)
    expect(r.tokens[0].uiDelta).toBe('1.5')
  })

  test('created, closed and owner-changed accounts', () => {
    const created = key(30)
    const closed = key(31)
    const assigned = key(32)
    const r = computeBalanceChanges(
      input({
        addresses: [created, closed, assigned],
        pre: [null, account(2_039_280, TOKEN_PROGRAM, tokenAccountData(OTHER_MINT, WALLET, 0n)), account(1_000_000, SYSTEM_PROGRAM)],
        post: [account(2_039_280, TOKEN_PROGRAM, tokenAccountData(OTHER_MINT, WALLET, 0n)), account(0, SYSTEM_PROGRAM), account(1_000_000, key(99))],
      }),
    )
    expect(r.createdAccounts.map((c) => c.address)).toEqual([created])
    expect(r.closedAccounts).toEqual([{ address: closed, previousOwner: TOKEN_PROGRAM, lamports: '2039280' }])
    expect(r.ownerChanges).toEqual([{ address: assigned, from: SYSTEM_PROGRAM, to: key(99) }])
  })

  test('a later simulation slot marks the diff approximate', () => {
    const r = computeBalanceChanges(input({ addresses: [WALLET], pre: [account(SOL, SYSTEM_PROGRAM)], post: [account(SOL - 5000n, SYSTEM_PROGRAM)], preSlot: 100, simulationSlot: 103 }))
    expect(r.approximate).toBe(true)
    expect(r.slotGap).toBe(3)
    expect(r.warnings.some((w) => w.code === 'approximate_diff')).toBe(true)
  })
})

describe('diffTargets', () => {
  test('writable accounts + fee payer, capped at MAX_DIFF_ACCOUNTS', async () => {
    const keys = Array.from({ length: 70 }, (_, i) => key(100 + i))
    const tx = await decodeTransaction(
      wireTx(WALLET, [ix(SYSTEM_PROGRAM, keys.slice(0, 30).map((k) => [k, false, true] as [string, boolean, boolean]))], { v0: true }),
      'base64',
    )
    const small = diffTargets(tx)
    expect(small.addresses[0]).toBe(WALLET)
    expect(small.truncated).toBe(false)

    const big = diffTargets({ ...tx, accountKeys: keys.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true, source: 'static' as const })) })
    expect(big.addresses).toHaveLength(MAX_DIFF_ACCOUNTS)
    expect(big.truncated).toBe(true)
  })
})

describe('simulateWithDiffs (mock RPC)', () => {
  async function transferTx(lamports = 2n * SOL) {
    const data = new Uint8Array(12)
    data[0] = 2
    for (let i = 0; i < 8; i++) data[4 + i] = Number((lamports >> BigInt(8 * i)) & 0xffn)
    return decodeTransaction(wireTx(WALLET, [ix(SYSTEM_PROGRAM, [[WALLET, true, true], [OTHER, false, true]], data)]), 'base64')
  }

  test('happy path: 2 RPC calls, pinned to the pre-state slot, diffs returned', async () => {
    const tx = await transferTx()
    const calls = mockRpc((method) => {
      if (method === 'getMultipleAccounts') return multipleAccounts([account(10n * SOL, SYSTEM_PROGRAM), account(SOL, SYSTEM_PROGRAM)], 500)
      return simResult({ accounts: [account(8n * SOL - 5000n, SYSTEM_PROGRAM), account(3n * SOL, SYSTEM_PROGRAM)], innerInstructions: [] }, 500)
    })
    const r = await simulateWithDiffs(tx, RPC)
    expect(calls.map((c) => c.method)).toEqual(['getMultipleAccounts', 'simulateTransaction'])
    const cfg = calls[1].params[1]
    expect(cfg.sigVerify).toBe(false)
    expect(cfg.minContextSlot).toBe(500)
    expect(cfg.accounts.addresses).toEqual([WALLET, OTHER])
    expect(cfg.innerInstructions).toBe(true)
    expect(r.simulated).toBe(true)
    expect(r.balanceChanges!.sol.find((s) => s.address === WALLET)!.netDeltaSol).toBe('-2')
    expect(r.balanceChanges!.approximate).toBe(false)
  })

  test('pre-state failure is fail-open: simulation still runs, no diff', async () => {
    const tx = await transferTx()
    const calls = mockRpc((method) => (method === 'getMultipleAccounts' ? { error: { code: -32000, message: 'boom' } } : simResult({})))
    const r = await simulateWithDiffs(tx, RPC)
    expect(r.simulated).toBe(true)
    expect(r.simulation.err).toBeNull()
    expect(r.balanceChanges).toBeNull()
    expect(r.balanceChangesUnavailableReason).toBe('pre_state_failed')
    expect(calls[1].params[1].accounts).toBeUndefined()
  })

  test('429 on the pre-state read: no retry, no further calls', async () => {
    const tx = await transferTx()
    const calls = mockRpc(() => ({ status: 429 }))
    const r = await simulateWithDiffs(tx, RPC)
    expect(calls).toHaveLength(1)
    expect(r.simulated).toBe(false)
    expect(r.balanceChangesUnavailableReason).toBe('rpc_rate_limited')
  })

  test('an endpoint already cooling down is not called at all', async () => {
    const tx = await transferTx()
    noteRpcRateLimited(RPC, 30)
    const calls = mockRpc(() => simResult({}))
    const r = await simulateWithDiffs(tx, RPC)
    expect(calls).toHaveLength(0)
    expect(r.balanceChangesUnavailableReason).toBe('rpc_cooling_down')
  })

  test('-32602 → ONE retry without innerInstructions', async () => {
    const tx = await transferTx()
    const calls = mockRpc((method, _params, i) => {
      if (method === 'getMultipleAccounts') return multipleAccounts([account(10n * SOL, SYSTEM_PROGRAM), account(SOL, SYSTEM_PROGRAM)])
      if (i === 1) return { error: { code: -32602, message: 'Invalid params: unknown field `innerInstructions`' } }
      return simResult({ accounts: [account(8n * SOL - 5000n, SYSTEM_PROGRAM), account(3n * SOL, SYSTEM_PROGRAM)] })
    })
    const r = await simulateWithDiffs(tx, RPC)
    expect(calls.map((c) => c.method)).toEqual(['getMultipleAccounts', 'simulateTransaction', 'simulateTransaction'])
    expect(calls[2].params[1].innerInstructions).toBeUndefined()
    expect(r.balanceChanges).not.toBeNull()
  })

  test('-32016 (node behind minContextSlot) → ONE retry without minContextSlot', async () => {
    const tx = await transferTx()
    const calls = mockRpc((method, _params, i) => {
      if (method === 'getMultipleAccounts') return multipleAccounts([account(10n * SOL, SYSTEM_PROGRAM), account(SOL, SYSTEM_PROGRAM)])
      if (i === 1) return { error: { code: -32016, message: 'Minimum context slot has not been reached' } }
      return simResult({ accounts: [account(8n * SOL - 5000n, SYSTEM_PROGRAM), account(3n * SOL, SYSTEM_PROGRAM)] })
    })
    const r = await simulateWithDiffs(tx, RPC)
    expect(calls.map((c) => c.method)).toEqual(['getMultipleAccounts', 'simulateTransaction', 'simulateTransaction'])
    expect(calls[1].params[1].minContextSlot).toBeDefined()
    expect(calls[2].params[1].minContextSlot).toBeUndefined()
    expect(r.simulated).toBe(true)
    expect(r.balanceChanges).not.toBeNull()
  })

  test('-32016 twice gives up (simulation_error)', async () => {
    const tx = await transferTx()
    const calls = mockRpc((method) =>
      method === 'getMultipleAccounts'
        ? multipleAccounts([account(SOL, SYSTEM_PROGRAM), null])
        : { error: { code: -32016, message: 'Minimum context slot has not been reached' } },
    )
    const r = await simulateWithDiffs(tx, RPC)
    expect(calls).toHaveLength(3)
    expect(r.balanceChangesUnavailableReason).toBe('simulation_error')
  })

  test('a second -32602 gives up (invalid_params)', async () => {
    const tx = await transferTx()
    const calls = mockRpc((method) =>
      method === 'getMultipleAccounts' ? multipleAccounts([null, null]) : { error: { code: -32602, message: 'Too many accounts provided' } },
    )
    const r = await simulateWithDiffs(tx, RPC)
    expect(calls).toHaveLength(3)
    expect(r.simulated).toBe(false)
    expect(r.balanceChangesUnavailableReason).toBe('invalid_params')
  })

  test('a failing transaction keeps its error and logs, without a diff', async () => {
    const tx = await transferTx()
    mockRpc((method) =>
      method === 'getMultipleAccounts'
        ? multipleAccounts([account(SOL, SYSTEM_PROGRAM), null])
        : simResult({ err: { InstructionError: [0, { Custom: 1 }] }, logs: ['Program 11111111111111111111111111111111 failed: custom program error: 0x1'], accounts: null }),
    )
    const r = await simulateWithDiffs(tx, RPC)
    expect(r.simulation.err).toEqual({ InstructionError: [0, { Custom: 1 }] })
    expect(r.simulation.logs).toHaveLength(1)
    expect(r.balanceChangesUnavailableReason).toBe('simulation_failed')
  })

  test('mint decimals: one batch read, then cached', async () => {
    const ata = key(40)
    const tx = await decodeTransaction(wireTx(WALLET, [ix(TOKEN_PROGRAM, [[ata, false, true], [WALLET, true, false]], [3, 1, 0, 0, 0, 0, 0, 0, 0])]), 'base64')
    const handler = (method: string, params: any[]) => {
      if (method === 'getMultipleAccounts' && params[0].includes(OTHER_MINT)) return multipleAccounts([account(1_461_600, TOKEN_PROGRAM, mintData(4))])
      if (method === 'getMultipleAccounts') return multipleAccounts([account(10n * SOL, SYSTEM_PROGRAM), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(OTHER_MINT, WALLET, 50_000n))])
      return simResult({ accounts: [account(10n * SOL - 5000n, SYSTEM_PROGRAM), account(2_039_280, TOKEN_PROGRAM, tokenAccountData(OTHER_MINT, WALLET, 40_000n))] })
    }
    const first = mockRpc(handler)
    const r1 = await simulateWithDiffs(tx, RPC)
    expect(first).toHaveLength(3)
    expect(r1.balanceChanges!.tokens[0].uiDelta).toBe('-1')
    const second = mockRpc(handler)
    await simulateWithDiffs(tx, RPC)
    expect(second).toHaveLength(2)
  })

  test('skipDiff: one simulate call, no pre-state read', async () => {
    const tx = await transferTx()
    const calls = mockRpc(() => simResult({}))
    const r = await simulateWithDiffs(tx, RPC, { skipDiff: true })
    expect(calls.map((c) => c.method)).toEqual(['simulateTransaction'])
    expect(calls[0].params[1].accounts).toBeUndefined()
    expect(r.simulated).toBe(true)
  })

  test('RPC budget: the simulation keeps priority over the diff', async () => {
    const tx = await transferTx()
    const one = mockRpc(() => simResult({}))
    const r1 = await simulateWithDiffs(tx, RPC, { budget: { remaining: 1 } })
    expect(one.map((c) => c.method)).toEqual(['simulateTransaction'])
    expect(r1.simulated).toBe(true)
    expect(r1.balanceChangesUnavailableReason).toBe('rpc_budget')

    const none = mockRpc(() => simResult({}))
    const r0 = await simulateWithDiffs(tx, RPC, { budget: { remaining: 0 } })
    expect(none).toHaveLength(0)
    expect(r0.simulated).toBe(false)
  })
})
