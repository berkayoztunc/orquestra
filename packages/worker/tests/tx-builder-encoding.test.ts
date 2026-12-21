import { describe, test, expect } from 'bun:test'
import bs58 from 'bs58'
import { Keypair, VersionedTransaction, Transaction } from '@solana/web3.js'
import { buildTransaction } from '../src/services/tx-builder'
import { MissingInputError, InvalidInputError } from '../src/services/codama-v2/instructions'
import { TxOptionError } from '../src/services/tx-v1'

const PROGRAM = 'Stake11111111111111111111111111111111111111'
const PAYER = Keypair.generate().publicKey.toBase58()
const SECOND = Keypair.generate().publicKey.toBase58()
const OTHER = Keypair.generate().publicKey.toBase58()
const BLOCKHASH = '11111111111111111111111111111111'
const META = { cluster: 'devnet' as const, rpcUrlHost: 'example-rpc.invalid' }
const RPC = 'https://example-rpc.invalid'
const DISC = [1, 2, 3, 4, 5, 6, 7, 8]

function anchorIdl(ix: { accounts?: any[]; args?: any[] }, types: any[] = []) {
  return {
    name: 'enc_program',
    version: '0.1.0',
    instructions: [{ name: 'run', discriminator: DISC, accounts: ix.accounts ?? [], args: ix.args ?? [] }],
    types,
  } as any
}

async function build(idl: any, accounts: Record<string, string>, args: Record<string, any>, extra: Record<string, any> = {}) {
  return buildTransaction(
    idl,
    'run',
    { accounts, args, feePayer: PAYER, recentBlockhash: BLOCKHASH, ensureAtas: false, ...extra },
    PROGRAM,
    RPC,
    META,
  )
}

/** Instruction data after the 8-byte discriminator, as a byte array. */
function argBytes(hex: string): number[] {
  const all = hex.match(/../g)!.map((h) => parseInt(h, 16))
  return all.slice(8)
}

const SIDE_ENUM = {
  name: 'Side',
  type: {
    kind: 'enum',
    variants: [
      { name: 'Buy' },
      { name: 'Sell', fields: ['u8', 'u16'] },
      { name: 'Swap', fields: [{ name: 'amount', type: 'u64' }, { name: 'flag', type: 'bool' }] },
    ],
  },
}

describe('legacy wire: one signature slot per required signer', () => {
  test('two signers → 2 zeroed slots, deserializes, fee = 2 × 5000', async () => {
    const idl = anchorIdl({ accounts: [{ name: 'authority', isMut: false, isSigner: true }] })
    const res = await build(idl, { authority: SECOND }, {}, { encoding: 'base64' })
    const bytes = Uint8Array.from(Buffer.from(res.serializedTransaction, 'base64'))
    expect(bytes[0]).toBe(2)
    const vtx = VersionedTransaction.deserialize(bytes)
    expect(vtx.message.header.numRequiredSignatures).toBe(2)
    expect(vtx.signatures.length).toBe(2)
    expect(vtx.signatures.every((s) => s.every((b) => b === 0))).toBe(true)
    expect(Transaction.from(bytes).signatures.length).toBe(2)
    expect(res.estimatedFee).toBe(10000)
  })

  test('single signer → 1 slot, fee 5000', async () => {
    const res = await build(anchorIdl({}), {}, {})
    const bytes = bs58.decode(res.serializedTransaction)
    expect(bytes[0]).toBe(1)
    expect(VersionedTransaction.deserialize(bytes).signatures.length).toBe(1)
    expect(res.estimatedFee).toBe(5000)
  })

  test('v0 path: fee counts every signer', async () => {
    const idl = anchorIdl({ accounts: [{ name: 'authority', isMut: false, isSigner: true }] })
    const res = await build(idl, { authority: SECOND }, {}, { txVersion: 'v0', encoding: 'base64' })
    const vtx = VersionedTransaction.deserialize(Uint8Array.from(Buffer.from(res.serializedTransaction, 'base64')))
    expect(vtx.signatures.length).toBe(2)
    expect(res.estimatedFee).toBe(10000)
  })

  test('signer remaining accounts get slots too (Anchor remainingAccounts)', async () => {
    const res = await build(anchorIdl({}), {}, {}, {
      encoding: 'base64',
      remainingAccounts: [{ pubkey: SECOND, isSigner: true }, { pubkey: OTHER }],
    })
    const vtx = VersionedTransaction.deserialize(Uint8Array.from(Buffer.from(res.serializedTransaction, 'base64')))
    expect(vtx.signatures.length).toBe(2)
    expect(res.accounts.map((a) => a.pubkey)).toEqual([SECOND, OTHER])
    expect(res.accounts[1]).toMatchObject({ isSigner: false, isWritable: false })
  })

  test('invalid remaining account pubkey → InvalidInputError', async () => {
    await expect(build(anchorIdl({}), {}, {}, { remainingAccounts: [{ pubkey: 'nope' }] })).rejects.toBeInstanceOf(InvalidInputError)
  })

  test('oversized legacy transaction → TxOptionError', async () => {
    const idl = anchorIdl({ args: [{ name: 'blob', type: 'bytes' }] })
    await expect(build(idl, {}, { blob: new Array(1300).fill(1) })).rejects.toBeInstanceOf(TxOptionError)
  })

  test('invalid feePayer → InvalidInputError', async () => {
    const p = buildTransaction(anchorIdl({}), 'run', { accounts: {}, args: {}, feePayer: 'bad', recentBlockhash: BLOCKHASH, ensureAtas: false }, PROGRAM, RPC, META)
    await expect(p).rejects.toBeInstanceOf(InvalidInputError)
  })
})

describe('Anchor enum arguments', () => {
  const idl = anchorIdl({ args: [{ name: 'side', type: { defined: 'Side' } }] }, [SIDE_ENUM])

  test('unit variant by name / Anchor-style { buy: {} } / index', async () => {
    for (const v of ['Buy', 'buy', { buy: {} }, { Buy: {} }, 0]) {
      expect(argBytes((await build(idl, {}, { side: v })).instruction.data)).toEqual([0])
    }
  })

  test('tuple variant', async () => {
    const res = await build(idl, {}, { side: { Sell: [7, 513] } })
    expect(argBytes(res.instruction.data)).toEqual([1, 7, 1, 2])
  })

  test('struct variant', async () => {
    const res = await build(idl, {}, { side: { swap: { amount: 258, flag: true } } })
    expect(argBytes(res.instruction.data)).toEqual([2, 2, 1, 0, 0, 0, 0, 0, 0, 1])
  })

  test('unknown variant → error naming the valid variants', async () => {
    const err = await build(idl, {}, { side: 'Hold' }).catch((e) => e)
    expect(err).toBeInstanceOf(InvalidInputError)
    expect(err.message).toContain('Buy, Sell, Swap')
    expect(err.names).toEqual(['side'])
  })
})

describe('integer range checks', () => {
  const cases: Array<[string, unknown]> = [
    ['u8', 256], ['u8', -1], ['i8', 128], ['u16', 70000], ['u32', 2 ** 32], ['i32', -(2 ** 31) - 1],
    ['u64', '18446744073709551616'], ['i64', '9223372036854775808'], ['u128', -1], ['u8', 1.5], ['u64', 'abc'],
  ]
  for (const [type, value] of cases) {
    test(`${type} rejects ${JSON.stringify(value)}`, async () => {
      const idl = anchorIdl({ args: [{ name: 'n', type }] })
      const err = await build(idl, {}, { n: value }).catch((e) => e)
      expect(err).toBeInstanceOf(InvalidInputError)
      expect(err.message).toContain('"n"')
    })
  }

  test('in-range values encode little-endian, negatives in two’s complement', async () => {
    const idl = anchorIdl({ args: [{ name: 'a', type: 'u16' }, { name: 'b', type: 'i8' }, { name: 'c', type: 'u64' }] })
    const res = await build(idl, {}, { a: 65535, b: -1, c: '18446744073709551615' })
    expect(argBytes(res.instruction.data)).toEqual([255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255])
  })
})

describe('Anchor bytes', () => {
  const idl = anchorIdl({ args: [{ name: 'b', type: 'bytes' }] })
  test('number array, base64 and 0x-hex', async () => {
    for (const v of [[1, 2, 3], 'AQID', '0x010203']) {
      expect(argBytes((await build(idl, {}, { b: v })).instruction.data)).toEqual([3, 0, 0, 0, 1, 2, 3])
    }
  })
  test('other strings / values are rejected', async () => {
    await expect(build(idl, {}, { b: 'not base64!' })).rejects.toBeInstanceOf(InvalidInputError)
    await expect(build(idl, {}, { b: [256] })).rejects.toBeInstanceOf(InvalidInputError)
  })
})

describe('Anchor optional accounts', () => {
  test('omitted optional account → program id placeholder, read-only non-signer', async () => {
    const idl = anchorIdl({
      accounts: [
        { name: 'first', isMut: true, isSigner: false },
        { name: 'maybe', isMut: true, isSigner: true, isOptional: true },
        { name: 'last', isMut: false, isSigner: false },
      ],
    })
    const res = await build(idl, { first: SECOND, last: OTHER }, {})
    expect(res.accounts.map((a) => a.pubkey)).toEqual([SECOND, PROGRAM, OTHER])
    expect(res.accounts[1]).toMatchObject({ isSigner: false, isWritable: false })
    const vtx = VersionedTransaction.deserialize(bs58.decode(res.serializedTransaction))
    expect(vtx.signatures.length).toBe(1)
    expect(vtx.message.compiledInstructions[0].accountKeyIndexes.length).toBe(3)
  })
})

describe('Codama v1', () => {
  const codamaIdl = {
    kind: 'rootNode',
    standard: 'codama',
    version: '1.0.0',
    program: {
      kind: 'programNode',
      name: 'codamaProg',
      publicKey: PROGRAM,
      version: '1.0.0',
      accounts: [],
      definedTypes: [
        {
          kind: 'definedTypeNode',
          name: 'mode',
          type: {
            kind: 'enumTypeNode',
            variants: [
              { kind: 'enumEmptyVariantTypeNode', name: 'off' },
              { kind: 'enumTupleVariantTypeNode', name: 'level', tuple: { kind: 'tupleTypeNode', items: [{ kind: 'numberTypeNode', format: 'u16', endian: 'le' }] } },
              { kind: 'enumStructVariantTypeNode', name: 'pair', struct: { kind: 'structTypeNode', fields: [{ kind: 'structFieldTypeNode', name: 'x', type: { kind: 'numberTypeNode', format: 'u8', endian: 'le' } }] } },
            ],
          },
        },
      ],
      pdas: [],
      errors: [],
      instructions: [
        {
          kind: 'instructionNode',
          name: 'run',
          accounts: [
            { kind: 'instructionAccountNode', name: 'owner', isWritable: true, isSigner: true },
            { kind: 'instructionAccountNode', name: 'extra', isWritable: false, isSigner: false, isOptional: true },
          ],
          arguments: [
            { kind: 'instructionArgumentNode', name: 'discriminator', type: { kind: 'numberTypeNode', format: 'u8', endian: 'le' }, defaultValue: { kind: 'numberValueNode', number: 9 }, defaultValueStrategy: 'omitted' },
            { kind: 'instructionArgumentNode', name: 'mode', type: { kind: 'definedTypeLinkNode', name: 'mode' } },
          ],
          discriminators: [{ kind: 'fieldDiscriminatorNode', name: 'discriminator', offset: 0 }],
        },
      ],
    },
    additionalPrograms: [],
  } as any

  const run = (accounts: Record<string, string>, args: Record<string, any>) =>
    buildTransaction(codamaIdl, 'run', { accounts, args, feePayer: PAYER, recentBlockhash: BLOCKHASH, ensureAtas: false }, PROGRAM, RPC, META)

  test('missing account → MissingInputError', async () => {
    const err = await run({}, { mode: 'off' }).catch((e) => e)
    expect(err).toBeInstanceOf(MissingInputError)
    expect(err.names).toEqual(['owner'])
  })

  test('missing argument → MissingInputError', async () => {
    await expect(run({ owner: SECOND }, {})).rejects.toBeInstanceOf(MissingInputError)
  })

  test('defined-type enum link encodes variant index + fields; optional account → program id', async () => {
    const tail = async (mode: unknown) => {
      const res = await run({ owner: SECOND }, { mode })
      return res.instruction.data.match(/../g)!.map((h) => parseInt(h, 16)).slice(1)
    }
    expect(await tail('off')).toEqual([0])
    expect(await tail({ level: [258] })).toEqual([1, 2, 1])
    expect(await tail({ Pair: { x: 5 } })).toEqual([2, 5])
    const res = await run({ owner: SECOND }, { mode: 'off' })
    expect(res.accounts.map((a) => a.pubkey)).toEqual([SECOND, PROGRAM])
    await expect(run({ owner: SECOND }, { mode: 'nope' })).rejects.toBeInstanceOf(InvalidInputError)
  })
})
