import { describe, test, expect, afterEach } from 'bun:test'
import { AddressLookupTableAccount, PublicKey, SystemProgram, Transaction } from '@solana/web3.js'
import bs58 from 'bs58'
import {
  SQUADS_V4_PROGRAM_ID,
  buildProposalApproveIx,
  buildProposalCreateIx,
  buildVaultTransactionCreateIx,
  decodeSquadsMultisig,
  encodeSquadsTransactionMessage,
  getSquadsProposalPda,
  getSquadsTransactionPda,
  getSquadsVaultPda,
  getSquadsEphemeralSignerPda,
  decodeUnsignedTransaction,
  proposeToSquads,
  describeProposal,
} from '../src/services/squads'
import { buildUnsignedV1Transaction } from '../src/services/tx-v1'
import { compile } from '../src/flow-engine/compiler'
import { run } from '../src/flow-engine/interpreter'
import type { FlowDocument } from '../src/flow-engine/fdl-schema'
import type { FlowInstruction, NodeContext } from '../src/flow-engine/types'
import '../src/flow-engine'

// Reference vectors generated with the official @sqds/multisig 2.1.4 SDK
// (instructions.vaultTransactionCreate / proposalCreate / proposalApprove) for
// multisig 7Yv1…, creator 9xQe…, transaction index 7, vault index 0,
// inner = [SystemProgram.transfer(vault → 4Nd1…, 1234567), Memo("hello squads")], memo "pay vendor".
const MULTISIG = '7Yv1o4qkQ6Jx9jZo1oHcbqGkqrR4RQK8YjPj2KqVXr7Q'
const CREATOR = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'
const RECIPIENT = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T'
const SDK = {
  vault: '4SuHoYTDssaHm2wyw9dfJC2gCyFbw5eviEZ3F9qzCt1y',
  transactionPda: '916fqj3Gzg1Q37qBhBHRjeGPqYFPHoBESirCCDpT1HKA',
  proposalPda: 'Af4bgoV9EEqSTUFrRc5d9AD2JkFA7iY7d4yJyX54um4',
  vaultTransactionCreateData:
    'MPpOqNDi2tMAAKkAAAABAQEEMzW0hQ+cwZenQbK1d7Mt30Zi+osUXj57TmwKw/CoJ6wyHPpa3RheiJOl/YgBPsTX4SLe1GNUyt/1DZVjledbYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABUpTWpkpIQZNJOhxYNo4fHw1td28kruB5B+oQEEFRI0CAgIAAQwAAgAAAIfWEgAAAAAAAwEADABoZWxsbyBzcXVhZHMAAQoAAABwYXkgdmVuZG9y',
  proposalCreateData: '3DxJ4B5sT58HAAAAAAAAAAA=',
  proposalApproveData: 'kCWkiLzYKvgA',
}
const INNER: FlowInstruction[] = [
  {
    programId: '11111111111111111111111111111111',
    keys: [
      { pubkey: SDK.vault, isSigner: true, isWritable: true },
      { pubkey: RECIPIENT, isSigner: false, isWritable: true },
    ],
    data: 'AgAAAIfWEgAAAAAA',
  },
  {
    programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
    keys: [{ pubkey: SDK.vault, isSigner: true, isWritable: false }],
    data: 'aGVsbG8gc3F1YWRz',
  },
]
const RPC = 'https://api.mainnet-beta.solana.com'

/** Build a Squads v4 Multisig account buffer (Anchor layout). */
function multisigAccountData(opts: { threshold: number; timeLock?: number; transactionIndex: bigint; members: [string, number][] }): Buffer {
  const parts: Buffer[] = [Buffer.from([224, 116, 121, 186, 68, 161, 79, 236])]
  parts.push(new PublicKey(RECIPIENT).toBuffer()) // create_key (any)
  parts.push(new PublicKey('11111111111111111111111111111111').toBuffer()) // config_authority = default (autonomous)
  const nums = Buffer.alloc(2 + 4 + 8 + 8)
  nums.writeUInt16LE(opts.threshold, 0)
  nums.writeUInt32LE(opts.timeLock ?? 0, 2)
  nums.writeBigUInt64LE(opts.transactionIndex, 6)
  nums.writeBigUInt64LE(0n, 14)
  parts.push(nums, Buffer.from([0, 255])) // rent_collector None, bump
  const len = Buffer.alloc(4)
  len.writeUInt32LE(opts.members.length)
  parts.push(len)
  for (const [key, mask] of opts.members) parts.push(new PublicKey(key).toBuffer(), Buffer.from([mask]))
  return Buffer.concat(parts)
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function mockRpc(accountData: Buffer | null, opts: { owner?: string; simulationErr?: unknown } = {}) {
  const calls: string[] = []
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { method: string; id: unknown }
    calls.push(body.method)
    if (body.method === 'getAccountInfo') {
      const value = accountData
        ? { data: [accountData.toString('base64'), 'base64'], executable: false, lamports: 1, owner: opts.owner ?? SQUADS_V4_PROGRAM_ID, rentEpoch: 0 }
        : null
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value } }))
    }
    if (body.method === 'getMultipleAccounts') {
      // Every transaction-buffer slot is free.
      const n = (body as unknown as { params: [string[]] }).params[0].length
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value: Array(n).fill(null) } }))
    }
    if (body.method === 'getLatestBlockhash') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 } } }))
    }
    if (body.method === 'simulateTransaction') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: { err: opts.simulationErr ?? null, logs: ['ok'], unitsConsumed: 450 } } }))
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: `unmocked ${body.method}` } }))
  }) as typeof fetch
  return calls
}

describe('squads: PDAs and wire format match @sqds/multisig', () => {
  test('vault / transaction / proposal PDAs', () => {
    expect(getSquadsVaultPda(MULTISIG, 0)).toBe(SDK.vault)
    expect(getSquadsTransactionPda(MULTISIG, 7n)).toBe(SDK.transactionPda)
    expect(getSquadsProposalPda(MULTISIG, 7n)).toBe(SDK.proposalPda)
  })

  test('vault_transaction_create is byte-identical to the SDK', () => {
    const message = encodeSquadsTransactionMessage(SDK.vault, INNER)
    const ix = buildVaultTransactionCreateIx({
      multisig: MULTISIG, transactionPda: SDK.transactionPda, creator: CREATOR, rentPayer: CREATOR,
      vaultIndex: 0, message, memo: 'pay vendor',
    })
    expect(ix.programId).toBe(SQUADS_V4_PROGRAM_ID)
    expect(ix.data).toBe(SDK.vaultTransactionCreateData)
    expect(ix.keys.map((k) => [k.pubkey, k.isSigner, k.isWritable])).toEqual([
      [MULTISIG, false, true],
      [SDK.transactionPda, false, true],
      [CREATOR, true, false],
      [CREATOR, true, true],
      ['11111111111111111111111111111111', false, false],
    ])
  })

  test('proposal_create and proposal_approve are byte-identical to the SDK', () => {
    const pc = buildProposalCreateIx({ multisig: MULTISIG, proposalPda: SDK.proposalPda, creator: CREATOR, rentPayer: CREATOR, transactionIndex: 7n })
    expect(pc.data).toBe(SDK.proposalCreateData)
    expect(pc.keys.map((k) => [k.pubkey, k.isSigner, k.isWritable])).toEqual([
      [MULTISIG, false, false],
      [SDK.proposalPda, false, true],
      [CREATOR, true, false],
      [CREATOR, true, true],
      ['11111111111111111111111111111111', false, false],
    ])
    const pa = buildProposalApproveIx({ multisig: MULTISIG, proposalPda: SDK.proposalPda, member: CREATOR })
    expect(pa.data).toBe(SDK.proposalApproveData)
    expect(pa.keys.map((k) => [k.pubkey, k.isSigner, k.isWritable])).toEqual([
      [MULTISIG, false, false],
      [CREATOR, true, true],
      [SDK.proposalPda, false, true],
    ])
  })

  test('decodes a Multisig account', () => {
    const ms = decodeSquadsMultisig(MULTISIG, multisigAccountData({ threshold: 2, timeLock: 60, transactionIndex: 6n, members: [[CREATOR, 7], [RECIPIENT, 2]] }))
    expect(ms.threshold).toBe(2)
    expect(ms.timeLock).toBe(60)
    expect(ms.transactionIndex).toBe(6n)
    expect(ms.members).toHaveLength(2)
    expect(ms.members[0].permissions).toEqual({ initiate: true, vote: true, execute: true })
    expect(ms.members[1].permissions).toEqual({ initiate: false, vote: true, execute: false })
  })

  test('rejects data that is not a Multisig account', () => {
    expect(() => decodeSquadsMultisig(MULTISIG, Buffer.alloc(100))).toThrow('not a Squads v4 multisig')
  })
})

describe('squads: proposeToSquads', () => {
  const account = multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7], [RECIPIENT, 2]] })

  test('uses the next transaction index and reproduces the SDK instructions', async () => {
    const calls = mockRpc(account)
    const result = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: INNER, memo: 'pay vendor', autoApprove: true, rpcUrl: RPC })
    expect(result.transactionIndex).toBe('7')
    expect(result.vault).toBe(SDK.vault)
    expect(result.instructions.map((i) => i.data)).toEqual([SDK.vaultTransactionCreateData, SDK.proposalCreateData, SDK.proposalApproveData])
    expect(result.innerSimulation?.success).toBe(true)
    expect(calls).toEqual(['getAccountInfo', 'simulateTransaction'])
  })

  test('rejects a creator that is not a member', async () => {
    mockRpc(account)
    await expect(proposeToSquads({ multisig: MULTISIG, creator: SDK.vault, instructions: INNER, rpcUrl: RPC, simulateInner: false })).rejects.toThrow('is not a member')
  })

  test('rejects a member without Initiate permission', async () => {
    mockRpc(account)
    await expect(proposeToSquads({ multisig: MULTISIG, creator: RECIPIENT, instructions: INNER, rpcUrl: RPC, simulateInner: false })).rejects.toThrow('Initiate')
  })

  test('rejects inner instructions signed by someone other than the vault, with a hint', async () => {
    mockRpc(account)
    const wrongAuthority: FlowInstruction[] = [{ ...INNER[0], keys: [{ pubkey: CREATOR, isSigner: true, isWritable: true }, INNER[0].keys[1]] }]
    await expect(proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: wrongAuthority, rpcUrl: RPC, simulateInner: false })).rejects.toThrow('rebuild the instructions with the vault')
  })

  test('rejects an account not owned by Squads', async () => {
    mockRpc(account, { owner: '11111111111111111111111111111111' })
    await expect(proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: INNER, rpcUrl: RPC })).rejects.toThrow('not the Squads v4 program')
  })

  test('a failing inner simulation is a warning, not an error', async () => {
    mockRpc(account, { simulationErr: { InstructionError: [0, { Custom: 1 }] } })
    const result = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: INNER, rpcUrl: RPC })
    expect(result.innerSimulation?.success).toBe(false)
    expect(result.warnings.some((w) => w.includes('failed simulation'))).toBe(true)
  })
})

describe('squads: decodeUnsignedTransaction', () => {
  test('round-trips a legacy base58 transaction built with the vault as fee payer', async () => {
    const tx = new Transaction({ feePayer: new PublicKey(SDK.vault), recentBlockhash: '11111111111111111111111111111111' })
    tx.add(SystemProgram.transfer({ fromPubkey: new PublicKey(SDK.vault), toPubkey: new PublicKey(RECIPIENT), lamports: 1234567 }))
    const serialized = bs58.encode(tx.serialize({ requireAllSignatures: false, verifySignatures: false }))
    const decoded = await decodeUnsignedTransaction(serialized, 'base58', RPC)
    expect(decoded.version).toBe('legacy')
    expect(decoded.lookupTableAddresses).toEqual([])
    expect(decoded.instructions).toEqual([INNER[0]])
  })

  test('decodes a Transaction v1 (4096-byte format) and drops its config', async () => {
    // Vault as writable signer: it is also the fee payer, and decompiled roles are message-wide.
    const big: FlowInstruction = { programId: INNER[1].programId, keys: [{ pubkey: SDK.vault, isSigner: true, isWritable: true }], data: Buffer.alloc(1500, 7).toString('base64') }
    const built = await buildUnsignedV1Transaction({
      feePayer: SDK.vault,
      blockhash: '11111111111111111111111111111111',
      config: { computeUnitLimit: 200_000 },
      instructions: [INNER[0], big].map((ix) => ({ programId: ix.programId, keys: ix.keys, data: Buffer.from(ix.data, 'base64') })),
    })
    expect(built.bytes.length).toBeGreaterThan(1232)
    const decoded = await decodeUnsignedTransaction(built.base64, 'base64', RPC)
    expect(decoded.version).toBe('v1')
    expect(decoded.instructions).toEqual([INNER[0], big])
  })
})

// Second SDK vector: inner message with an address lookup table and 2 ephemeral signers
// (SDK vaultTransactionCreate with ephemeralSigners: 2 and addressLookupTableAccounts).
const ALT_KEY = 'AhhdRu5YZdjVkKR3wbnUDaymVQL2ucjMQ63sZ3LFHsch'
const ALT_ADDRESSES = [RECIPIENT, 'GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ', 'SysvarRent111111111111111111111111111111111']
const EPH = ['FCqu9WuGkGEu6xbjH5B1emqYEpcKPHVAdoPohrdRYjf3', '91hRkFhUs1SZkErJL9MAhziqeGMmL6UbWGYnze2dwxVz']
const SDK_ALT_VTX_DATA =
  'MPpOqNDi2tMAAjABAAADAgAFMzW0hQ+cwZenQbK1d7Mt30Zi+osUXj57TmwKw/CoJ6zTDEvWRbJ7FOCnI+Uh+qpz8s/Tj1SxWmlX1diWkDbHnncLNLp+CRCXdZTulNMYh3+BlzYKs95OuVQ/uYnZgp5dAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFSlNamSkhBk0k6HFg2jh8fDW13bySu4HkH6hAQQVEjQQDAgAFDAACAAAABQAAAAAAAAADAgAGDAACAAAABgAAAAAAAAADAgABNAAAAAAAQEIPAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAIHAgEAeAGQJlpgHI9x/qBXuM2Mi36mXlmj5B9387Mt2Y9vWD673gIAAQECAA=='
const ALT_INNER: FlowInstruction[] = [
  { programId: '11111111111111111111111111111111', keys: [{ pubkey: SDK.vault, isSigner: true, isWritable: true }, { pubkey: RECIPIENT, isSigner: false, isWritable: true }], data: 'AgAAAAUAAAAAAAAA' },
  { programId: '11111111111111111111111111111111', keys: [{ pubkey: SDK.vault, isSigner: true, isWritable: true }, { pubkey: ALT_ADDRESSES[1], isSigner: false, isWritable: true }], data: 'AgAAAAYAAAAAAAAA' },
  { programId: '11111111111111111111111111111111', keys: [{ pubkey: SDK.vault, isSigner: true, isWritable: true }, { pubkey: EPH[0], isSigner: true, isWritable: true }], data: 'AAAAAEBCDwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' },
  { programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', keys: [{ pubkey: ALT_ADDRESSES[2], isSigner: false, isWritable: false }, { pubkey: EPH[1], isSigner: true, isWritable: false }], data: 'eA==' },
]

describe('squads: lookup tables + ephemeral signers match @sqds/multisig', () => {
  test('ephemeral signer PDAs', () => {
    expect(getSquadsEphemeralSignerPda(SDK.transactionPda, 0)).toBe(EPH[0])
    expect(getSquadsEphemeralSignerPda(SDK.transactionPda, 1)).toBe(EPH[1])
  })

  test('vault_transaction_create with a lookup table and 2 ephemeral signers is byte-identical', () => {
    const table = new AddressLookupTableAccount({
      key: new PublicKey(ALT_KEY),
      state: { deactivationSlot: BigInt('18446744073709551615'), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: ALT_ADDRESSES.map((a) => new PublicKey(a)) },
    })
    const message = encodeSquadsTransactionMessage(SDK.vault, ALT_INNER, [table])
    const ix = buildVaultTransactionCreateIx({
      multisig: MULTISIG, transactionPda: SDK.transactionPda, creator: CREATOR, rentPayer: CREATOR,
      vaultIndex: 0, ephemeralSigners: 2, message,
    })
    expect(ix.data).toBe(SDK_ALT_VTX_DATA)
  })

  test('proposeToSquads detects ephemeral signers from the inner instructions', async () => {
    mockRpc(multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7]] }))
    const result = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: ALT_INNER, rpcUrl: RPC, simulateInner: false })
    expect(result.ephemeralSigners).toEqual(EPH)
    expect(Buffer.from(result.instructions[0].data, 'base64')[9]).toBe(2) // ephemeral_signers after disc + vault_index
  })

  test('an unknown signer error points at the ephemeral signer to use', async () => {
    mockRpc(multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7]] }))
    const stranger: FlowInstruction[] = [{ ...ALT_INNER[2], keys: [ALT_INNER[2].keys[0], { pubkey: RECIPIENT, isSigner: true, isWritable: true }] }]
    await expect(proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: stranger, rpcUrl: RPC, simulateInner: false })).rejects.toThrow(EPH[0])
  })
})

describe('squads: transaction size', () => {
  test('small proposals stay v0, large ones are recommended as Transaction v1', async () => {
    mockRpc(multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7]] }))
    const small = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: INNER, rpcUrl: RPC, simulateInner: false })
    expect(small.recommendedTxVersion).toBe('v0')
    expect(small.memberTransactionBytes).toBeLessThanOrEqual(1232)

    const bigMemo: FlowInstruction = { programId: INNER[1].programId, keys: INNER[1].keys, data: Buffer.alloc(2000, 1).toString('base64') }
    const big = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: [INNER[0], bigMemo], rpcUrl: RPC, simulateInner: false })
    expect(big.recommendedTxVersion).toBe('v1')
    expect(big.memberTransactionBytes).toBeGreaterThan(1232)
    expect(big.memberTransactionBytes).toBeLessThanOrEqual(4096)
    expect(big.warnings.some((w) => w.includes('Transaction v1'))).toBe(true)
  })

  test('a 2 KB proposal composes as one v1 transaction through the flow', async () => {
    const bigDoc: FlowDocument = {
      fdl: '1.0',
      meta: { slug: 'test-squads-big', name: 'Test big', intent: 'test' },
      inputs: { multisig: { type: 'pubkey' }, member: { type: 'pubkey' } },
      outputs: { transactions: { type: 'transaction[]' } },
      nodes: [
        { id: 'proposal', type: 'squads.propose@1', in: { multisig: '$inputs.multisig', creator: '$inputs.member', instructions: [{ programId: INNER[1].programId, keys: INNER[1].keys, data: Buffer.alloc(2000, 1).toString('base64') }], simulateInner: false } },
        { id: 'tx', type: 'solana.compose_transaction@1', in: { feePayer: '$inputs.member', instructions: '$proposal.instructions', txVersion: '$proposal.recommendedTxVersion', simulate: false, txConfig: { computeUnitLimit: 200000, loadedAccountsDataSizeLimit: 65536 } } },
      ],
    }
    const compiled = await compile(bigDoc)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    mockRpc(multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7]] }))
    const base = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; id: unknown }
      if (body.method === 'getLatestBlockhash') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 } } }))
      }
      return base(url, init)
    }) as typeof fetch
    const ctx: NodeContext = { db: {} as NodeContext['db'], cache: {} as NodeContext['cache'], idls: {} as NodeContext['idls'], rpcUrl: RPC }
    const result = await run(compiled.plan, { multisig: MULTISIG, member: CREATOR }, ctx)
    if (!result.ok) throw new Error(JSON.stringify(result.error))
    const tx = result.nodeOutputs.tx as { transactions: { wireFormat: string; unsignedTransaction: string }[] }
    expect(tx.transactions).toHaveLength(1)
    expect(tx.transactions[0].wireFormat).toBe('v1')
    const bytes = Buffer.from(tx.transactions[0].unsignedTransaction, 'base64').length
    expect(bytes).toBeGreaterThan(1232)
    expect(bytes).toBeLessThanOrEqual(4096)
  })
})

describe('squads.propose@1 flow node', () => {
  const doc: FlowDocument = {
    fdl: '1.0',
    meta: { slug: 'test-squads-transfer', name: 'Test Squads transfer', intent: 'test' },
    inputs: {
      multisig: { type: 'pubkey' },
      member: { type: 'pubkey' },
      recipient: { type: 'pubkey' },
      lamports: { type: 'u64' },
    },
    outputs: { transactions: { type: 'transaction[]' } },
    nodes: [
      {
        id: 'vault',
        type: 'resolve.pda@1',
        in: { program: SQUADS_V4_PROGRAM_ID, seeds: ['multisig', { kind: 'pubkey', value: '$inputs.multisig' }, 'vault', { kind: 'u8', value: '0' }] },
      },
      { id: 'transfer', type: 'solana.system_transfer@1', in: { from: '$vault.address', to: '$inputs.recipient', lamports: '$inputs.lamports' } },
      { id: 'proposal', type: 'squads.propose@1', in: { multisig: '$inputs.multisig', creator: '$inputs.member', instructions: ['$transfer.instruction'], memo: 'test' } },
      { id: 'tx', type: 'solana.compose_transaction@1', in: { feePayer: '$inputs.member', instructions: '$proposal.instructions', simulate: false, encoding: 'base58' } },
    ],
  }

  test('derives the vault, proposes, and composes a base58 member transaction', async () => {
    const compiled = await compile(doc)
    expect(compiled.ok).toBe(true)
    if (!compiled.ok) return
    mockRpc(multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7]] }))
    // compose_transaction fetches a blockhash through @solana/web3.js Connection.
    const fetchWithBlockhash = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; id: unknown }
      if (body.method === 'getLatestBlockhash') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 } } }))
      }
      return fetchWithBlockhash(url, init)
    }) as typeof fetch

    const ctx: NodeContext = { db: {} as NodeContext['db'], cache: {} as NodeContext['cache'], idls: {} as NodeContext['idls'], rpcUrl: RPC }
    const result = await run(compiled.plan, { multisig: MULTISIG, member: CREATOR, recipient: RECIPIENT, lamports: '1234567' }, ctx)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const proposal = result.nodeOutputs.proposal as { vault: string; transactionIndex: string; instructions: FlowInstruction[] }
    expect(proposal.vault).toBe(SDK.vault)
    expect(proposal.transactionIndex).toBe('7')
    const tx = result.nodeOutputs.tx as { transactions: { unsignedTransaction: string; unsignedTransactionBase58?: string }[] }
    expect(tx.transactions).toHaveLength(1)
    const b58 = tx.transactions[0].unsignedTransactionBase58
    expect(typeof b58).toBe('string')
    expect(Buffer.from(bs58.decode(b58!)).toString('base64')).toBe(tx.transactions[0].unsignedTransaction)
  })
})

// Discriminators from the Squads v4 IDL (verified end to end against the deployed program
// on a local mainnet fork: buffer create/extend → create_from_buffer → approve → execute).
const DISC = {
  bufferCreate: [245, 201, 113, 108, 37, 63, 29, 89],
  bufferExtend: [230, 157, 67, 56, 5, 238, 245, 146],
  fromBuffer: [222, 54, 149, 68, 87, 246, 48, 231],
  proposalCreate: [220, 60, 73, 224, 30, 108, 79, 159],
}
const disc = (ix: FlowInstruction) => [...Buffer.from(ix.data, 'base64').subarray(0, 8)]
const memoIx = (bytes: number, fill = 7): FlowInstruction => ({ programId: INNER[1].programId, keys: INNER[1].keys, data: Buffer.alloc(bytes, fill).toString('base64') })

describe('squads: transaction buffer route', () => {
  const account = multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7]] })

  test('a proposal over the packet limit is split into buffer create/extend + create_from_buffer', async () => {
    mockRpc(account)
    const inner = [INNER[0], memoIx(1500), memoIx(1500)]
    const p = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: inner, rpcUrl: RPC, simulateInner: false, maxTxVersion: 'v0' })
    expect(p.strategy).toBe('buffer')
    expect(p.recommendedTxVersion).toBe('v0')
    expect(p.buffer?.index).toBe(0)

    const sq = p.instructions.filter((ix) => ix.programId === SQUADS_V4_PROGRAM_ID)
    expect(disc(sq[0])).toEqual(DISC.bufferCreate)
    const extends_ = sq.filter((ix) => disc(ix).join() === DISC.bufferExtend.join())
    expect(extends_.length).toBe(p.buffer!.chunks - 1)
    expect(sq.map(disc).findIndex((d) => d.join() === DISC.fromBuffer.join())).toBe(p.buffer!.chunks)
    expect(disc(sq[p.buffer!.chunks + 1])).toEqual(DISC.proposalCreate)

    // The chunks reassemble the exact inner message, the create ix commits to its size and sha256.
    const vault = getSquadsVaultPda(MULTISIG, 0)
    const message = encodeSquadsTransactionMessage(vault, inner)
    const createData = Buffer.from(sq[0].data, 'base64')
    const hash = createData.subarray(10, 42)
    expect(createData.readUInt16LE(42)).toBe(message.length)
    expect(Buffer.from(await crypto.subtle.digest('SHA-256', Uint8Array.from(message)))).toEqual(Buffer.from(hash))
    const chunk = (data: Buffer, offset: number) => data.subarray(offset + 4, offset + 4 + data.readUInt32LE(offset))
    const parts = [chunk(createData, 44), ...extends_.map((ix) => chunk(Buffer.from(ix.data, 'base64'), 8))]
    expect(Buffer.concat(parts)).toEqual(Buffer.from(message))
    // Extend chunks get strictly shorter, so repetitive data never yields two identical transactions.
    for (let i = 2; i < parts.length - 1; i++) expect(parts[i].length).toBeLessThan(parts[i - 1].length)
    // Over 2 KB inner message → a heap request rides along in v0.
    expect(p.instructions.some((ix) => ix.programId === 'ComputeBudget111111111111111111111111111111')).toBe(true)
    expect(p.recommendedTxConfig).toBeNull()
  })

  test('strategy "single" refuses a proposal that needs the buffer', async () => {
    mockRpc(account)
    await expect(
      proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: [memoIx(1500), memoIx(1500)], rpcUrl: RPC, simulateInner: false, maxTxVersion: 'v0', strategy: 'single' }),
    ).rejects.toThrow()
  })

  test('v1 packs a large proposal into fewer transactions and asks for a bigger heap via txConfig', async () => {
    mockRpc(account)
    const p = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: [memoIx(3000), memoIx(3000)], rpcUrl: RPC, simulateInner: false })
    expect(p.strategy).toBe('buffer')
    expect(p.recommendedTxVersion).toBe('v1')
    expect(p.recommendedTxConfig).toEqual({ heapSize: 256 * 1024 })
    expect(p.transactionCount).toBeLessThanOrEqual(3)
  })

  test('failOnInnerSimulation turns a failing inner preflight into an error', async () => {
    mockRpc(account, { simulationErr: { InstructionError: [0, { Custom: 1 }] } })
    await expect(
      proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: INNER, rpcUrl: RPC, failOnInnerSimulation: true }),
    ).rejects.toThrow(/inner simulation failed/)
  })

  test('the squads-create-proposal flow turns a raw transaction into ordered member transactions', async () => {
    const doc = (await import('../../../docs/protocols/squads/flows/squads-create-proposal.json')).default as unknown as FlowDocument
    const compiled = await compile(doc)
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.errors))
    const vault = new PublicKey(getSquadsVaultPda(MULTISIG, 0))
    const source = new Transaction({ feePayer: vault, recentBlockhash: PublicKey.default.toBase58() })
    source.add(SystemProgram.transfer({ fromPubkey: vault, toPubkey: new PublicKey(RECIPIENT), lamports: 5 }))
    source.add({ programId: new PublicKey(INNER[1].programId), keys: [{ pubkey: vault, isSigner: true, isWritable: false }], data: Buffer.alloc(950, 3) })
    const transaction = bs58.encode(source.serialize({ requireAllSignatures: false, verifySignatures: false }))

    mockRpc(account)
    const ctx: NodeContext = { db: {} as NodeContext['db'], cache: {} as NodeContext['cache'], idls: {} as NodeContext['idls'], rpcUrl: RPC }
    const result = await run(compiled.plan, { multisig: MULTISIG, member: CREATOR, transaction }, ctx)
    if (!result.ok) throw new Error(JSON.stringify(result.error))
    const p = result.nodeOutputs.proposal as { strategy: string; transactionCount: number; sourceTransactionVersion: string }
    const txs = (result.nodeOutputs.tx as { transactions: { wireFormat: string; unsignedTransactionBase58: string }[] }).transactions
    expect(p.sourceTransactionVersion).toBe('legacy')
    expect((p as unknown as { memo: string }).memo).toBe('Orquestra: System, Memo (2 ix)')
    expect(p.strategy).toBe('buffer')
    expect(txs.length).toBe(p.transactionCount)
    expect(txs.length).toBeGreaterThan(1)
    for (const t of txs) {
      expect(t.wireFormat).toBe('v0')
      expect(bs58.decode(t.unsignedTransactionBase58).length).toBeLessThanOrEqual(1232)
    }
  })
})

describe('squads: fewer inputs (vault, encoding, memo detected)', () => {
  const account = multisigAccountData({ threshold: 2, transactionIndex: 6n, members: [[CREATOR, 7]] })
  const sourceTx = (vaultIndex: number, signs = true) => {
    const vault = new PublicKey(getSquadsVaultPda(MULTISIG, vaultIndex))
    const tx = new Transaction({ feePayer: vault, recentBlockhash: PublicKey.default.toBase58() })
    if (signs) tx.add(SystemProgram.transfer({ fromPubkey: vault, toPubkey: new PublicKey(RECIPIENT), lamports: 5 }))
    else tx.add({ programId: new PublicKey(INNER[1].programId), keys: [], data: Buffer.from('no signer') })
    return Buffer.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false }))
  }

  test('detects the vault index from the signing vault', async () => {
    mockRpc(account)
    const decoded = await decodeUnsignedTransaction(bs58.encode(sourceTx(3)), 'auto', RPC)
    const p = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: decoded.instructions, vaultHint: decoded.feePayer, rpcUrl: RPC, simulateInner: false })
    expect(p.vaultIndex).toBe(3)
    expect(p.vault).toBe(getSquadsVaultPda(MULTISIG, 3))
  })

  test('falls back to the fee payer when no instruction is signed by a vault', async () => {
    mockRpc(account)
    const decoded = await decodeUnsignedTransaction(sourceTx(2, false).toString('base64'), 'auto', RPC)
    expect(decoded.encoding).toBe('base64')
    const p = await proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: decoded.instructions, vaultHint: decoded.feePayer, rpcUrl: RPC, simulateInner: false })
    expect(p.vaultIndex).toBe(2)
  })

  test('refuses instructions signed by two different vaults', async () => {
    mockRpc(account)
    const v0 = getSquadsVaultPda(MULTISIG, 0), v1 = getSquadsVaultPda(MULTISIG, 1)
    const ixs: FlowInstruction[] = [v0, v1].map((v) => ({ programId: INNER[1].programId, keys: [{ pubkey: v, isSigner: true, isWritable: false }], data: '' }))
    await expect(proposeToSquads({ multisig: MULTISIG, creator: CREATOR, instructions: ixs, rpcUrl: RPC, simulateInner: false })).rejects.toThrow(/several vaults/)
  })

  test('auto encoding reads base58 and base64 alike', async () => {
    const bytes = sourceTx(0)
    const a = await decodeUnsignedTransaction(bs58.encode(bytes), 'auto', RPC)
    const b = await decodeUnsignedTransaction(bytes.toString('base64'), 'auto', RPC)
    expect(a.encoding).toBe('base58')
    expect(b.instructions).toEqual(a.instructions)
  })

  test('default memo summarizes the programs', () => {
    expect(describeProposal(INNER)).toBe('Orquestra: System, Memo (2 ix)')
  })
})
