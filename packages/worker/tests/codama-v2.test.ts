/**
 * Codama spec v2 support.
 *
 * Fixtures:
 *  - spl-token / associated-token / system / memo / program-metadata: real v1 IDLs from production,
 *    upgraded to spec 2.0.0 with the official `@codama/upgrade` and checked with `@codama/validators`.
 *  - kitchen-sink: hand-written v2 IDL using every feature Orquestra supports (validated with
 *    `@codama/validators`).
 *  - golden.json: encode/decode vectors produced by the official `@codama/dynamic-codecs`
 *    for every instruction, account and defined type of the fixtures above.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PublicKey } from '@solana/web3.js'
import { detectIdlKind, isCodamaV2, codamaSpecVersion } from '../src/services/codama-v2/detect'
import { validateCodamaV2 } from '../src/services/codama-v2/validate'
import { decodeFromBytes, encodeToBytes, rootCtx, resolveDefinedType } from '../src/services/codama-v2/codec'
import { bytesToHex, hexToBytes } from '../src/services/codama-v2/bytes'
import {
  describeInstructionArgs,
  findInstruction,
  instructionExtras,
  MissingInputError,
  resolveInstructionV2,
  decodeReturnDataV2,
  userFacingAccounts,
} from '../src/services/codama-v2/instructions'
import { accountLayoutV2, decodeAccountV2, detectAccountV2, findAccount } from '../src/services/codama-v2/accounts'
import { derivePdaV2, listPdasV2 } from '../src/services/codama-v2/pda'
import { parseIDL, validateIDL, detectIDLFormat } from '../src/services/idl-parser'
import { buildIdlSummary } from '../src/services/idl-summary'
import { generateDocumentation } from '../src/services/doc-generator'
import { buildTransaction } from '../src/services/tx-builder'
import type { CodamaV2IDL, V2Node } from '../src/services/codama-v2/types'

const DIR = join(import.meta.dir, 'fixtures', 'codama-v2')
const load = (name: string): CodamaV2IDL => JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'))
const FIXTURES = ['spl-token', 'associated-token', 'system', 'memo', 'program-metadata', 'kitchen-sink']

const V1_IDL = {
  kind: 'rootNode',
  standard: 'codama',
  version: '1.5.1',
  program: { kind: 'programNode', name: 'legacy', publicKey: '11111111111111111111111111111111', version: '1.0.0', accounts: [], instructions: [], definedTypes: [], pdas: [], errors: [] },
  additionalPrograms: [],
}

const OWNER = 'GVd1k7oAKgYP5Y9wbJWkvZqvLVk4C8ksfeWEC3LRF3zN'
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const ORACLE = 'So11111111111111111111111111111111111111112'
const KITCHEN_PROGRAM = 'D9Hti4CZ1QM1VMiq2Dcrw9iBugUJBLwbrif4XuLV46eJ'

describe('detection', () => {
  test('every fixture is detected as codama-v2', () => {
    for (const f of FIXTURES) {
      const idl = load(f)
      expect(detectIdlKind(idl)).toBe('codama-v2')
      expect(isCodamaV2(idl)).toBe(true)
      expect(codamaSpecVersion(idl)).toBe('2.0.0')
      expect(detectIDLFormat(idl)).toBe('codama')
    }
  })

  test('v1 and Anchor IDLs are not v2', () => {
    expect(detectIdlKind(V1_IDL)).toBe('codama-v1')
    expect(isCodamaV2(V1_IDL)).toBe(false)
    expect(detectIdlKind({ address: OWNER, metadata: { name: 'x' }, instructions: [] })).toBe('anchor')
    expect(codamaSpecVersion({ instructions: [] })).toBeNull()
  })
})

describe('validation and parsing', () => {
  test('all fixtures validate and parse with their identifiers', () => {
    for (const f of FIXTURES) {
      const idl = load(f)
      const v = validateIDL(idl)
      expect(v.errors).toEqual([])
      expect(v.valid).toBe(true)
      const parsed = parseIDL(idl)
      expect(parsed.programName).toBe(idl.program.identifier)
      expect(parsed.instructionCount).toBe(idl.program.instructions?.length ?? 0)
    }
  })

  test('structural errors are reported', () => {
    expect(validateCodamaV2({ kind: 'rootNode', standard: 'codama', version: '3.0.0', program: {} }).valid).toBe(false)
    const bad = load('kitchen-sink')
    delete (bad.program.instructions![0].accounts![0] as any).isWritable
    const r = validateCodamaV2(bad)
    expect(r.valid).toBe(false)
    expect(r.errors.join(' ')).toContain('isWritable')
  })
})

describe('codec matches the official @codama/dynamic-codecs', () => {
  const golden: Array<{ fixture: string; target: string; value: unknown; hex: string; decoded: unknown }> =
    JSON.parse(readFileSync(join(DIR, 'golden.json'), 'utf8'))

  const typeOf = (idl: CodamaV2IDL, target: string): V2Node => {
    const [kind, name] = target.split(':')
    if (kind === 'ix') return findInstruction(idl, name)!.data!
    if (kind === 'acc') return findAccount(idl, name)!.data
    return { kind: 'definedTypeLinkNode', identifier: name }
  }

  test('golden vectors exist for every fixture', () => {
    expect(golden.length).toBeGreaterThan(200)
    const covered = new Set(golden.map((g) => g.fixture.replace('.json', '')))
    for (const f of FIXTURES) expect(covered.has(f)).toBe(true)
  })

  test('encode produces identical bytes and decode the same values', () => {
    const cache = new Map<string, CodamaV2IDL>()
    for (const g of golden) {
      const name = g.fixture.replace('.json', '')
      if (!cache.has(name)) cache.set(name, load(name))
      const idl = cache.get(name)!
      const ctx = rootCtx(idl)
      const type = typeOf(idl, g.target)
      const label = `${g.fixture} ${g.target}`
      expect({ label, hex: bytesToHex(encodeToBytes(type, g.value, ctx)) }).toEqual({ label, hex: g.hex })
      expect({ label, value: decodeFromBytes(type, hexToBytes(g.hex), ctx).value }).toEqual({ label, value: g.decoded })
    }
  })

  test('kitchen-sink edge cases', () => {
    const idl = load('kitchen-sink')
    const ctx = rootCtx(idl)
    const mode = resolveDefinedType({ kind: 'definedTypeLinkNode', identifier: 'mode' }, ctx)
    // explicit enum discriminators + u16 size
    expect(bytesToHex(encodeToBytes(mode.type, 'off', mode.ctx))).toBe('0a00')
    expect(bytesToHex(encodeToBytes(mode.type, { on: [7, true] }, mode.ctx))).toBe('14000701')
    // u64 above 2^53 round-trips as a string
    const u64 = { kind: 'integerTypeNode', format: 'u64' }
    expect(bytesToHex(encodeToBytes(u64, '18446744073709551615', ctx))).toBe('ffffffffffffffff')
    expect(decodeFromBytes(u64, hexToBytes('ffffffffffffffff'), ctx).value).toBe('18446744073709551615')
    expect(() => encodeToBytes(u64, -1, ctx)).toThrow()
    expect(() => encodeToBytes(u64, '18446744073709551616', ctx)).toThrow()
  })
})

describe('instruction description', () => {
  test('args expose fixed-point, defaults, extra arguments and hide omitted fields', () => {
    const idl = load('kitchen-sink')
    const ix = findInstruction(idl, 'deposit')!
    const args = describeInstructionArgs(ix, idl)
    const byName = Object.fromEntries(args.map((a) => [a.name, a]))
    expect(Object.keys(byName).sort()).toEqual(['amount', 'memo', 'slippageBps', 'vaultId', 'withFee'])
    expect(byName.amount.required).toBe(true)
    expect(byName.amount.fixedPoint).toEqual({ scale: 6, base: 10, unit: 'USDC' })
    expect(byName.withFee.required).toBe(false)
    expect(byName.slippageBps.source).toBe('extraArgument')
    expect(byName.slippageBps.serialized).toBe(false)
  })

  test('accounts hide constant addresses and surface resolvers', () => {
    const idl = load('kitchen-sink')
    const ix = findInstruction(idl, 'deposit')!
    const names = userFacingAccounts(ix).map((a) => a.name)
    expect(names).not.toContain('systemProgram')
    expect(names).not.toContain('program')
    const oracle = userFacingAccounts(ix).find((a) => a.name === 'oracle')!
    expect(oracle.resolver?.name).toBe('resolveOracle')
    const extras = instructionExtras(ix)
    expect(extras.returnData?.type).toBe('u64')
    expect(extras.remainingAccounts.map((r) => r.name)).toEqual(['signers'])
    expect(extras.intent).toContain('${data.amount}')
    expect(instructionExtras(findInstruction(idl, 'configure')!).status?.lifecycle).toBe('deprecated')
  })
})

describe('instruction resolution', () => {
  const idl = load('kitchen-sink')
  const mintData = new Uint8Array(9)
  mintData[8] = 6 // decimals

  const resolve = (args: Record<string, unknown>, accounts: Record<string, string> = { mint: MINT, oracle: ORACLE }, extra: Record<string, unknown> = {}) =>
    resolveInstructionV2(idl, 'deposit', { accounts, args, feePayer: OWNER, ...extra }, {
      programId: KITCHEN_PROGRAM,
      fetchAccountData: async (address) => (address === MINT ? mintData : null),
    })

  test('derives the PDA, injects its bump, reads account data and applies defaults', async () => {
    const r = await resolve({ vaultId: 3, amount: '1500000' })
    const [vault, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from('vault'), new PublicKey(OWNER).toBuffer(), Buffer.from([3, 0])],
      new PublicKey(KITCHEN_PROGRAM),
    )
    const byName = Object.fromEntries(r.accounts.map((a) => [a.name, a]))
    expect(byName.owner.pubkey).toBe(OWNER)
    expect(byName.owner.isSigner).toBe(true)
    expect(byName.vault.pubkey).toBe(vault.toBase58())
    // withFee=false → optional feeReceiver falls back to the program id (optionalAccountStrategy)
    expect(byName.feeReceiver.pubkey).toBe(KITCHEN_PROGRAM)
    expect(byName.systemProgram.pubkey).toBe('11111111111111111111111111111111')
    expect(byName.program.pubkey).toBe(KITCHEN_PROGRAM)
    // disc(7) | vaultId u16 | amount u64 | bump | decimals | withFee | memo None
    const expected = '07' + '0300' + '60e3160000000000' + bump.toString(16).padStart(2, '0') + '06' + '00' + '00'
    expect(bytesToHex(r.data)).toBe(expected)
    expect(r.values.slippageBps).toBe('50')
    expect(r.intent).toBe(`Deposit 1500000 into ${vault.toBase58()}`)
  })

  test('conditional account default follows the data value', async () => {
    const r = await resolve({ vaultId: 3, amount: 1, withFee: true })
    expect(r.accounts.find((a) => a.name === 'feeReceiver')!.pubkey).toBe('Fee1111111111111111111111111111111111111111')
  })

  test('missing inputs are aggregated', async () => {
    let err: unknown
    try {
      await resolve({ vaultId: 1 }, {})
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(MissingInputError)
    expect((err as Error).message).toContain('mint')
    expect((err as Error).message).toContain('oracle')
    expect((err as Error).message).toContain('amount')
  })

  test('named remaining accounts are appended in order', async () => {
    const r = await resolve({ vaultId: 1, amount: 1 }, undefined, { namedRemainingAccounts: { signers: [ORACLE] }, remainingAccounts: [{ pubkey: MINT }] })
    const tail = r.accounts.slice(-2)
    expect(tail.map((a) => a.pubkey)).toEqual([ORACLE, MINT])
    expect(tail[0].isSigner).toBe(true)
  })

  test('return data decodes with the instruction type', () => {
    const ix = findInstruction(idl, 'deposit')!
    expect(decodeReturnDataV2(idl, ix, hexToBytes('2a00000000000000'))).toBe(42)
  })

  test('constant discriminator is checked (big-endian magic)', async () => {
    const r = await resolveInstructionV2(idl, 'configure', {
      accounts: { authority: OWNER },
      feePayer: OWNER,
      args: { mode: 'off', ratio: 0.5, count: 1, big: '-1', tags: [1], weights: {}, delegate: null, limit: null, flag: true, header: '', tagged: 1, padded: 2, tail: null },
    }, { programId: KITCHEN_PROGRAM })
    expect(bytesToHex(r.data).startsWith('cafebabe0a00')).toBe(true)
  })

  test('real IDL: SPL Token transferChecked', async () => {
    const token = load('spl-token')
    const r = await resolveInstructionV2(token, 'transferChecked', {
      accounts: { source: OWNER, mint: MINT, destination: ORACLE, authority: OWNER },
      args: { amount: '1000', decimals: 6 },
      feePayer: OWNER,
    }, { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' })
    expect(bytesToHex(r.data)).toBe('0c' + 'e803000000000000' + '06')
    expect(r.accounts.map((a) => a.name).slice(0, 4)).toEqual(['source', 'mint', 'destination', 'authority'])
  })

  test('real IDL: Program Metadata canonical PDA (fixed-size string seed)', async () => {
    const pm = load('program-metadata')
    const programId = 'ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S'
    const r = await derivePdaV2(pm, programId, 'canonical', { program: MINT, seed: 'idl' })
    const seed = Buffer.alloc(16)
    seed.write('idl')
    const [expected, bump] = PublicKey.findProgramAddressSync([new PublicKey(MINT).toBuffer(), seed], new PublicKey(programId))
    expect(r.pda).toBe(expected.toBase58())
    expect(r.bump).toBe(bump)
  })
})

describe('accounts', () => {
  test('field discriminator detection, decoding and memcmp layout', () => {
    const idl = load('kitchen-sink')
    const acc = findAccount(idl, 'vault')!
    const value = {
      authority: OWNER,
      mint: MINT,
      balance: '2500000',
      createdAt: 1700000000,
      lockup: 60000,
      state: { frozen: 9 },
      label: 'main',
      bump: 254,
      reserved: 0,
      delegates: [ORACLE],
    }
    const bytes = encodeToBytes(acc.data, value, rootCtx(idl))
    expect(bytesToHex(bytes.slice(0, 8))).toBe('d308e82b02987577')
    expect(detectAccountV2(bytes, idl)?.identifier).toBe('vault')
    const decoded = decodeAccountV2(bytes, acc, idl)
    expect(decoded.discriminator).toBeUndefined()
    expect(decoded.balance).toBe(2500000)
    expect(decoded.state).toEqual({ frozen: 9 })
    expect(decoded.delegates).toEqual([ORACLE])
    const layout = accountLayoutV2(idl, 'vault')!
    expect(layout.memcmp).toEqual([{ offset: 0, bytes: hexToBytes('d308e82b02987577') }])
    expect(layout.fieldOffsets.authority).toBe(8)
    expect(layout.fieldOffsets.mint).toBe(40)
  })

  test('size and big-endian constant discriminators', () => {
    const idl = load('kitchen-sink')
    expect(detectAccountV2(new Uint8Array(9), idl)?.identifier).toBe('mintState')
    const counter = new Uint8Array([0xca, 0xfe, 1, 0, 0, 0, 0, 0, 0, 0])
    expect(detectAccountV2(counter, idl)?.identifier).toBe('counter')
    expect(decodeAccountV2(counter, findAccount(idl, 'counter')!, idl)).toEqual({ tag: 51966, value: 1 })
  })

  test('real IDL: SPL token account layout', () => {
    const token = load('spl-token')
    const layout = accountLayoutV2(token, 'token')!
    expect(layout.sizeDiscriminator).toBe(165)
    expect(layout.fieldOffsets.owner).toBe(32)
  })
})

describe('PDAs', () => {
  test('program PDAs and instruction PDA defaults are listed and derivable', async () => {
    const idl = load('kitchen-sink')
    const list = listPdasV2(idl)
    expect(list.some((p) => p.account === 'vault' && p.instruction === '')).toBe(true)
    const r = await derivePdaV2(idl, KITCHEN_PROGRAM, 'vault', { owner: OWNER, vaultId: 3 })
    const [expected, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from('vault'), new PublicKey(OWNER).toBuffer(), Buffer.from([3, 0])],
      new PublicKey(KITCHEN_PROGRAM),
    )
    expect(r.pda).toBe(expected.toBase58())
    expect(r.bump).toBe(bump)
    await expect(derivePdaV2(idl, KITCHEN_PROGRAM, 'vault', { owner: OWNER })).rejects.toThrow('vaultId')
  })

  test('instruction-level PDA default derives the same address', async () => {
    const idl = load('kitchen-sink')
    const entry = listPdasV2(idl).find((p) => p.instruction === 'deposit' && p.account === 'vault')!
    expect(entry.seeds.map((s) => s.kind)).toEqual(['const', 'account', 'arg'])
    const viaIx = await derivePdaV2(idl, KITCHEN_PROGRAM, 'vault', { owner: OWNER, vaultId: 3 }, 'deposit')
    const viaPda = await derivePdaV2(idl, KITCHEN_PROGRAM, 'vault', { owner: OWNER, vaultId: 3 })
    expect(viaIx.pda).toBe(viaPda.pda)
  })
})

describe('summary, docs and build', () => {
  test('summary and docs generate for every fixture', () => {
    for (const f of FIXTURES) {
      const idl = load(f)
      const summary = buildIdlSummary({ projectId: 'p', programId: idl.program.publicKey, idl: idl as any })
      expect(summary.idlStandard).toBe('codama')
      expect(summary.idlSpecVersion).toBe('2.0.0')
      expect(summary.programName).toBe(idl.program.identifier)
      expect(summary.instructions.length).toBe(idl.program.instructions?.length ?? 0)
      const docs = generateDocumentation(idl as any, idl.program.publicKey, 'https://api.example.com', 'p')
      expect(docs.full).toContain(`# ${idl.program.identifier}`)
      expect(docs.full).toContain('Codama (spec 2.0.0)')
    }
  })

  test('buildTransaction dispatches v2 IDLs (no RPC with a client blockhash)', async () => {
    const token = load('spl-token')
    const res = await buildTransaction(
      token as any,
      'transferChecked',
      {
        accounts: { source: OWNER, mint: MINT, destination: ORACLE, authority: OWNER },
        args: { amount: 1000, decimals: 6 },
        feePayer: OWNER,
        recentBlockhash: '11111111111111111111111111111111',
        encoding: 'base64',
      },
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      'https://rpc.invalid',
      { cluster: 'mainnet-beta', rpcUrlHost: 'rpc.invalid' },
    )
    expect(res.instruction.data).toBe('0ce80300000000000006')
    expect(res.resolvedArgs).toMatchObject({ amount: 1000, decimals: 6 })
    expect(res.serializedTransaction.length).toBeGreaterThan(0)
  })
})
