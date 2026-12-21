/**
 * Shared fixtures for the explain / simulation-diff tests: deterministic keys, SPL account
 * layouts, wire transactions and a JSON-RPC fetch mock keyed by method. No network.
 */
import bs58 from 'bs58'
import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  AddressLookupTableAccount,
} from '@solana/web3.js'
import type { RpcAccount } from '../../src/services/simulation-diff'

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
export const SYSTEM_PROGRAM = '11111111111111111111111111111111'
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const WSOL = 'So11111111111111111111111111111111111111112'
export const BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi'
export const RPC = 'https://rpc.test.example.com'

/** Deterministic, valid base58 public key from a small integer. */
export function key(n: number): string {
  const b = new Uint8Array(32)
  b[0] = 7
  b[31] = n & 0xff
  b[30] = (n >> 8) & 0xff
  return bs58.encode(b)
}

function b64(bytes: Uint8Array): string {
  let s = ''
  for (const x of bytes) s += String.fromCharCode(x)
  return btoa(s)
}

function writeU64(buf: Uint8Array, off: number, v: bigint): void {
  for (let i = 0; i < 8; i++) buf[off + i] = Number((v >> BigInt(8 * i)) & 0xffn)
}

/** SPL token account data (165 bytes, or longer Token-2022 with extensions). */
export function tokenAccountData(
  mint: string,
  owner: string,
  amount: bigint,
  opts: { native?: boolean; token2022Extensions?: Array<{ type: number; len: number }> } = {},
): Uint8Array {
  const exts = opts.token2022Extensions ?? []
  const extLen = exts.reduce((n, e) => n + 4 + e.len, 0)
  const buf = new Uint8Array(165 + (exts.length ? 1 + extLen : 0))
  buf.set(bs58.decode(mint), 0)
  buf.set(bs58.decode(owner), 32)
  writeU64(buf, 64, amount)
  buf[108] = 1 // initialized
  if (opts.native) {
    buf[109] = 1 // COption::Some
    writeU64(buf, 113, 2_039_280n)
  }
  if (exts.length) {
    buf[165] = 2 // AccountType::Account
    let off = 166
    for (const e of exts) {
      buf[off] = e.type & 0xff
      buf[off + 1] = e.type >> 8
      buf[off + 2] = e.len & 0xff
      buf[off + 3] = e.len >> 8
      off += 4 + e.len
    }
  }
  return buf
}

/** SPL mint data (82 bytes). */
export function mintData(decimals: number, supply = 1_000_000n): Uint8Array {
  const buf = new Uint8Array(82)
  writeU64(buf, 36, supply)
  buf[44] = decimals
  buf[45] = 1
  return buf
}

export function account(lamports: number | bigint, owner: string, data: Uint8Array = new Uint8Array()): RpcAccount {
  return { lamports: Number(lamports), owner, data: [b64(data), 'base64'], executable: false }
}

export function ix(programId: string, keys: Array<[string, boolean, boolean]>, data: number[] | Uint8Array = []): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: keys.map(([pubkey, isSigner, isWritable]) => ({ pubkey: new PublicKey(pubkey), isSigner, isWritable })),
    data: Buffer.from(data),
  })
}

/** Unsigned legacy or v0 wire transaction (base64). */
export function wireTx(payer: string, ixs: TransactionInstruction[], opts: { v0?: boolean; lookupTables?: AddressLookupTableAccount[] } = {}): string {
  const msg = new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: BLOCKHASH, instructions: ixs })
  const compiled = opts.v0 || opts.lookupTables ? msg.compileToV0Message(opts.lookupTables ?? []) : msg.compileToLegacyMessage()
  return b64(new VersionedTransaction(compiled).serialize())
}

/** Address lookup table account data (56-byte header + addresses). */
export function lookupTableData(addresses: string[]): Uint8Array {
  const buf = new Uint8Array(56 + 32 * addresses.length)
  buf[0] = 1 // ProgramState::LookupTable
  for (let i = 0; i < 8; i++) buf[4 + i] = 0xff // deactivation slot = u64::MAX
  addresses.forEach((a, i) => buf.set(bs58.decode(a), 56 + 32 * i))
  return buf
}

export function lookupTableAccount(address: string, addresses: string[]): AddressLookupTableAccount {
  return new AddressLookupTableAccount({
    key: new PublicKey(address),
    state: {
      deactivationSlot: BigInt('18446744073709551615'),
      lastExtendedSlot: 0,
      lastExtendedSlotStartIndex: 0,
      authority: undefined,
      addresses: addresses.map((a) => new PublicKey(a)),
    },
  })
}

export type RpcHandler = (method: string, params: any[], callIndex: number) =>
  | { result: unknown }
  | { error: { code: number; message: string } }
  | { status: number }

export interface RpcCall {
  method: string
  params: any[]
}

/** Replace globalThis.fetch with a JSON-RPC mock. Returns the recorded calls. */
export function mockRpc(handler: RpcHandler): RpcCall[] {
  const calls: RpcCall[] = []
  globalThis.fetch = (async (_input: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ method: body.method, params: body.params })
    const out = handler(body.method, body.params, calls.length - 1)
    if ('status' in out) return new Response('error', { status: out.status })
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...out }), { status: 200 })
  }) as typeof fetch
  return calls
}

/** `getMultipleAccounts` / `simulateTransaction` style result wrappers. */
export function multipleAccounts(accounts: Array<RpcAccount | null>, slot = 100): { result: unknown } {
  return { result: { context: { slot }, value: accounts } }
}

export function simResult(value: Record<string, unknown>, slot = 100): { result: unknown } {
  return { result: { context: { slot }, value: { err: null, logs: [], unitsConsumed: 1000, ...value } } }
}
