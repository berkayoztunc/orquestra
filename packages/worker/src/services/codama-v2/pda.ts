/**
 * Codama v2 PDAs: listing (same shape as the Anchor / v1 `/pda` responses) and
 * derivation by PDA name or by instruction-account name.
 */
import bs58 from 'bs58'
import { PublicKey } from '@solana/web3.js'
import type { PdaAccountInfo, PdaDerivationResult } from '../pda'
import type { CodamaV2IDL, V2Node } from './types'
import { describeValueNode, encodeToBytes, isPlainValueNode, rootCtx, valueNodeToJs } from './codec'
import { bytesToHex } from './bytes'
import { findByIdentifier, getByIdentifier } from './text'
import { typeToString } from './describe'
import { deriveInstructionAccountPda } from './instructions'

function constantDescription(seed: V2Node): string {
  if (seed.value?.kind === 'programIdValueNode') return 'program_id'
  const v = seed.value
  if (v?.kind === 'stringValueNode') return String(v.string)
  if (v?.kind === 'bytesValueNode') return String(v.data ?? '')
  return describeValueNode(v)
}

function seedsOfDefinition(def: V2Node, valueFor?: (identifier: string) => V2Node | undefined): PdaAccountInfo['seeds'] {
  return (def.seeds ?? []).map((seed: V2Node) => {
    if (seed.kind === 'constantPdaSeedNode') return { kind: 'const', description: constantDescription(seed) }
    if (seed.kind === 'variablePdaSeedNode') {
      const ref = valueFor?.(seed.identifier)
      const type = typeToString(seed.type)
      if (!ref) return { kind: 'arg', name: seed.identifier, type }
      if (ref.kind === 'accountValueNode') return { kind: 'account', name: ref.identifier, type }
      if (ref.kind === 'dataValueNode') return { kind: 'arg', name: ref.path, type }
      if (isPlainValueNode(ref)) return { kind: 'const', description: describeValueNode(ref) }
      return { kind: 'arg', name: seed.identifier, type, description: describeValueNode(ref) }
    }
    return { kind: seed.kind, name: seed.identifier }
  })
}

export function listPdasV2(idl: CodamaV2IDL): PdaAccountInfo[] {
  const program = idl.program
  const results: PdaAccountInfo[] = []
  for (const pda of program.pdas ?? []) {
    results.push({ instruction: '', account: pda.identifier, seeds: seedsOfDefinition(pda), customProgram: pda.programId ?? null })
  }
  for (const ix of program.instructions ?? []) {
    for (const acc of ix.accounts ?? []) {
      const dv = acc.defaultValue
      if (dv?.kind !== 'pdaValueNode') continue
      const def = dv.pda?.kind === 'pdaLinkNode' ? findByIdentifier(program.pdas ?? [], dv.pda.identifier) : dv.pda
      if (!def) continue
      const valueFor = (id: string) => (dv.seeds ?? []).find((s: V2Node) => s.identifier === id)?.value
      if (results.some((r) => r.account === acc.identifier && r.instruction === ix.identifier)) continue
      results.push({ instruction: ix.identifier, account: acc.identifier, seeds: seedsOfDefinition(def, valueFor), customProgram: def.programId ?? null })
    }
  }
  return results
}

/**
 * Derive a PDA. `name` is a `program.pdas` identifier or an instruction account with a
 * PDA default (then `instruction` narrows the search). `seedValues` are keyed by seed
 * identifier (or, for instruction PDAs, by the account / data field a seed refers to).
 */
export async function derivePdaV2(
  idl: CodamaV2IDL,
  programId: string,
  name: string,
  seedValues: Record<string, unknown>,
  instruction?: string,
): Promise<PdaDerivationResult> {
  const program = idl.program
  const def = instruction ? undefined : findByIdentifier(program.pdas ?? [], name)
  if (def) {
    const ctx = rootCtx(idl)
    const programAddress = def.programId ?? programId
    const buffers: Uint8Array[] = []
    const seeds: PdaDerivationResult['seeds'] = []
    for (const seed of def.seeds ?? []) {
      let bytes: Uint8Array
      if (seed.kind === 'constantPdaSeedNode') {
        bytes = seed.value?.kind === 'programIdValueNode' ? bs58.decode(programAddress) : encodeToBytes(seed.type, valueNodeToJs(seed.value), ctx, 'seed')
        seeds.push({ kind: 'const', description: constantDescription(seed), hex: bytesToHex(bytes) })
      } else if (seed.kind === 'variablePdaSeedNode') {
        const given = getByIdentifier(seedValues, seed.identifier)
        if (!given.found || given.value === undefined || given.value === null || given.value === '') throw new Error(`Missing seed value for "${seed.identifier}"`)
        bytes = encodeToBytes(seed.type, given.value, ctx, `seed ${seed.identifier}`)
        seeds.push({ kind: 'arg', name: seed.identifier, value: given.value, hex: bytesToHex(bytes) })
      } else {
        throw new Error(`Unsupported PDA seed "${seed.kind}"`)
      }
      if (bytes.length > 32) throw new Error(`PDA seed is ${bytes.length} bytes (max 32)`)
      buffers.push(bytes)
    }
    const [pk, bump] = PublicKey.findProgramAddressSync(buffers, new PublicKey(programAddress))
    return { pda: pk.toBase58(), bump, programId: programAddress, seeds }
  }

  const instructions = instruction ? [findByIdentifier(program.instructions ?? [], instruction)].filter(Boolean) : program.instructions ?? []
  for (const ix of instructions) {
    const acc = findByIdentifier(ix!.accounts ?? [], name)
    if (acc?.defaultValue?.kind !== 'pdaValueNode') continue
    const r = await deriveInstructionAccountPda(idl, ix!, acc.identifier, seedValues, { programId })
    return { pda: r.address, bump: r.bump, programId: r.programId, seeds: r.seeds as PdaDerivationResult['seeds'] }
  }
  throw new Error(`PDA "${name}" not found in IDL (checked program.pdas and instruction PDA accounts)`)
}
