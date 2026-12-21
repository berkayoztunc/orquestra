import { describe, test, expect } from 'bun:test'
import {
  extractInstructionErrorTarget,
  decodeTransactionError,
  decodeCodamaV1Error,
  matchIdlError,
} from '../src/services/tx-error-decoder'
import { decodeCodamaV1ErrorForProgram } from '../src/services/tx-builder'
import type { CodamaIDL } from '../src/services/idl-parser'
import codamaV2System from './fixtures/codama-v2/system.json'

const PROG = 'Vau1t1111111111111111111111111111111111111'
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

const ANCHOR_IDL = {
  version: '0.1.0',
  name: 'vault',
  instructions: [],
  errors: [
    { code: 6000, name: 'InsufficientFunds', msg: 'Not enough funds' },
    { code: 1, name: 'AnchorLooksLikeTokenError', msg: 'wrong if matched for a Token failure' },
  ],
}

const CODAMA_V1_IDL = {
  kind: 'rootNode',
  standard: 'codama',
  version: '1.0.0',
  program: {
    kind: 'programNode',
    name: 'counter',
    publicKey: PROG,
    version: '1.0.0',
    instructions: [],
    accounts: [],
    definedTypes: [],
    pdas: [],
    errors: [{ kind: 'errorNode', name: 'overflow', code: 7, message: 'Counter overflow' }],
  },
} as unknown as CodamaIDL

const topLevelFail = (code: number) => ({
  err: { InstructionError: [0, { Custom: code }] },
  logs: [`Program ${PROG} invoke [1]`, `Program log: boom`, `Program ${PROG} failed: custom program error: 0x${code.toString(16)}`],
})

const cpiFail = (code: number) => ({
  err: { InstructionError: [0, { Custom: code }] },
  logs: [
    `Program ${PROG} invoke [1]`,
    `Program ${TOKEN} invoke [2]`,
    `Program log: Error: insufficient funds`,
    `Program ${TOKEN} failed: custom program error: 0x${code.toString(16)}`,
    `Program ${PROG} failed: custom program error: 0x${code.toString(16)}`,
  ],
})

describe('extractInstructionErrorTarget', () => {
  test('top-level failure', () => {
    const { err, logs } = topLevelFail(6000)
    expect(extractInstructionErrorTarget(err, logs, [PROG])).toEqual({ instructionIndex: 0, programId: PROG, viaCpi: false, customCode: 6000 })
  })

  test('CPI failure points at the callee', () => {
    const { err, logs } = cpiFail(1)
    expect(extractInstructionErrorTarget(err, logs, [PROG])).toEqual({ instructionIndex: 0, programId: TOKEN, viaCpi: true, customCode: 1 })
  })

  test('multi-instruction: index picks the top-level program when logs are missing', () => {
    const err = { InstructionError: [2, { Custom: 3 }] }
    expect(extractInstructionErrorTarget(err, [], ['A', 'B', PROG]).programId).toBe(PROG)
  })

  test('non-instruction errors', () => {
    expect(extractInstructionErrorTarget('BlockhashNotFound', [], [PROG]).instructionIndex).toBeNull()
  })
})

describe('decodeTransactionError', () => {
  const resolver = async (id: string) => (id === PROG ? { idl: ANCHOR_IDL, idlSource: 'anchor' } : null)

  test('Anchor Custom(code) of the failing program', async () => {
    const { err, logs } = topLevelFail(6000)
    const r = await decodeTransactionError(err, logs, [PROG], resolver)
    expect(r.decodedError).toEqual({ code: 6000, name: 'InsufficientFunds', msg: 'Not enough funds' })
    expect(r.decodedErrorContext).toMatchObject({ programId: PROG, viaCpi: false, idlSource: 'anchor' })
  })

  test('a CPI callee’s code is NOT matched against the caller’s IDL', async () => {
    const { err, logs } = cpiFail(1)
    const r = await decodeTransactionError(err, logs, [PROG], resolver)
    expect(r.decodedError).toBeNull()
    expect(r.decodedErrorContext).toMatchObject({ programId: TOKEN, viaCpi: true, reason: 'no_idl' })
  })

  test('Codama v1 and v2 error tables', async () => {
    expect(matchIdlError(CODAMA_V1_IDL, 7)).toEqual({ code: 7, name: 'overflow', msg: 'Counter overflow' })
    expect(matchIdlError(codamaV2System, 0)?.name).toBe('accountAlreadyInUse')
    expect(decodeCodamaV1Error({ InstructionError: [0, { Custom: 7 }] }, CODAMA_V1_IDL)?.name).toBe('overflow')
  })

  test('no IDL: AnchorError log line names the error only when its number matches', async () => {
    const { err, logs } = topLevelFail(6005)
    const line = (n: number) =>
      `Program log: AnchorError thrown in programs/x/src/lib.rs:1. Error Code: BondingCurveComplete. Error Number: ${n}. Error Message: The bonding curve has completed.`
    const withLog = [...logs.slice(0, 1), line(6005), ...logs.slice(1)]
    const r = await decodeTransactionError(err, withLog, [PROG], async () => null)
    expect(r.decodedError).toEqual({ code: 6005, name: 'BondingCurveComplete', msg: 'The bonding curve has completed' })
    expect(r.decodedErrorContext).toMatchObject({ idlSource: 'logs', viaCpi: false })

    const mismatch = [...logs.slice(0, 1), line(6000), ...logs.slice(1)]
    const r2 = await decodeTransactionError(err, mismatch, [PROG], async () => null)
    expect(r2.decodedError).toBeNull()
    expect(r2.decodedErrorContext?.reason).toBe('no_idl')
  })

  test('resolver failures never throw', async () => {
    const { err, logs } = topLevelFail(6000)
    const r = await decodeTransactionError(err, logs, [PROG], async () => {
      throw new Error('db down')
    })
    expect(r.decodedError).toBeNull()
    expect(r.decodedErrorContext?.reason).toBe('no_idl')
  })
})

describe('Codama v1 build decodedError (tx-builder)', () => {
  test('decoded when the built program itself failed', () => {
    const { err, logs } = topLevelFail(7)
    expect(decodeCodamaV1ErrorForProgram(err, logs, PROG, CODAMA_V1_IDL)?.name).toBe('overflow')
  })

  test('null when a CPI callee failed with the same code', () => {
    const { err, logs } = cpiFail(7)
    expect(decodeCodamaV1ErrorForProgram(err, logs, PROG, CODAMA_V1_IDL)).toBeNull()
  })
})
