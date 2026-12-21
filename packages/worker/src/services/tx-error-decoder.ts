/**
 * Transaction error decoding that knows WHICH program failed.
 *
 * `InstructionError: [ixIndex, { Custom: code }]` names the top-level instruction, but the code
 * belongs to whichever program actually failed — often a CPI callee (Token, a DEX, ...). Matching
 * the code against the top-level program's IDL then produces a confident, wrong error name.
 * Here the failing program is read from the logs (`Program <id> failed: ...` inside the
 * `invoke [N]` stack) and the code is matched only against THAT program's IDL.
 *
 * Pure: IDL lookup is injected. `DecodedAnchorError` (tx-builder.ts) is reused as-is; the extra
 * context goes in a separate `DecodedErrorContext`.
 */

import type { AnchorIDL, CodamaIDL } from './idl-parser'
import type { CodamaV2IDL } from './codama-v2/types'
import { isCodamaV2 } from './codama-v2/detect'

/** Same shape as tx-builder's DecodedAnchorError (kept structural to avoid an import cycle). */
export interface DecodedProgramError {
  code: number
  name: string
  msg: string
}

export interface DecodedErrorContext {
  /** Top-level instruction that failed (InstructionError[0]). */
  instructionIndex: number | null
  /** Program that actually failed — a CPI callee when viaCpi. */
  programId: string | null
  viaCpi: boolean
  /** `Custom(code)` from the error, when present. */
  customCode: number | null
  /** idl_source of the IDL the code was matched against (anchor | pmp | manual). */
  idlSource?: string | null
  /** Why decodedError is null, when it is. */
  reason?: 'not_instruction_error' | 'failing_program_unknown' | 'no_idl' | 'no_match'
}

export interface ResolvedProgramIdl {
  idl: unknown
  idlSource?: string | null
}

export type IdlResolver = (programId: string) => Promise<ResolvedProgramIdl | null>

export interface ErrorTarget {
  instructionIndex: number | null
  programId: string | null
  viaCpi: boolean
  customCode: number | null
}

/** Read `InstructionError: [ixIndex, detail]` and find the program that failed, from the logs. */
export function extractInstructionErrorTarget(
  err: unknown,
  logs: string[] | null | undefined,
  topLevelProgramIds: string[],
): ErrorTarget {
  const ie = (err as { InstructionError?: unknown })?.InstructionError
  if (!Array.isArray(ie)) return { instructionIndex: null, programId: null, viaCpi: false, customCode: null }
  const instructionIndex = typeof ie[0] === 'number' ? ie[0] : null
  const detail = ie[1] as { Custom?: unknown } | string | undefined
  const customCode = detail && typeof detail === 'object' && typeof detail.Custom === 'number' ? detail.Custom : null

  // Walk the invoke stack; the first `failed` line is the innermost failing program.
  let failing: { programId: string; depth: number } | null = null
  const stack: Array<{ programId: string; depth: number }> = []
  for (const line of logs ?? []) {
    const invoke = line.match(/^Program (\S+) invoke \[(\d+)\]/)
    if (invoke) {
      stack.push({ programId: invoke[1], depth: parseInt(invoke[2], 10) })
      continue
    }
    if (/^Program \S+ success$/.test(line)) {
      stack.pop()
      continue
    }
    const failed = line.match(/^Program (\S+) failed:/)
    if (failed) {
      const top = stack[stack.length - 1]
      failing = { programId: failed[1], depth: top && top.programId === failed[1] ? top.depth : 1 }
      break
    }
  }

  if (failing) return { instructionIndex, programId: failing.programId, viaCpi: failing.depth > 1, customCode }
  const fallback = instructionIndex != null ? topLevelProgramIds[instructionIndex] ?? null : null
  return { instructionIndex, programId: fallback, viaCpi: false, customCode }
}

/** Match `code` against an IDL's errors table (Anchor, Codama v1 or Codama v2). */
export function matchIdlError(idl: unknown, code: number): DecodedProgramError | null {
  if (!idl || typeof idl !== 'object') return null
  if (isCodamaV2(idl)) {
    const e = ((idl as CodamaV2IDL).program.errors ?? []).find((x) => x.code === code)
    if (!e) return null
    const msg = typeof e.message === 'string' ? e.message : (e.message as { content?: string } | undefined)?.content ?? ''
    return { code, name: e.identifier, msg }
  }
  const r = idl as { kind?: string; program?: CodamaIDL['program'] }
  if (r.kind === 'rootNode' && r.program) {
    const e = (r.program.errors ?? []).find((x) => x.code === code)
    return e ? { code, name: e.name, msg: e.message ?? '' } : null
  }
  const e = ((idl as AnchorIDL).errors ?? []).find((x) => x.code === code)
  return e ? { code, name: e.name, msg: e.msg ?? '' } : null
}

/** Codama v1: `Custom(code)` from the simulation err, matched against `program.errors`. */
export function decodeCodamaV1Error(err: unknown, idl: CodamaIDL): DecodedProgramError | null {
  const custom = (err as { InstructionError?: [number, { Custom?: unknown }] })?.InstructionError?.[1]?.Custom
  if (typeof custom !== 'number') return null
  return matchIdlError(idl, custom)
}

/** Anchor: an `AnchorError ... Error Code: <Name>` log line emitted by the failing program. */
function anchorNamedErrorFromLogs(idl: unknown, logs: string[]): DecodedProgramError | null {
  const errors = (idl as AnchorIDL)?.errors
  if (!Array.isArray(errors) || errors.length === 0) return null
  for (const line of logs) {
    const m = line.match(/AnchorError\b.*?Error Code:\s*([A-Za-z0-9_]+)/)
    if (!m) continue
    const named = errors.find((e) => e.name === m[1])
    if (named) return { code: named.code, name: named.name, msg: named.msg ?? '' }
  }
  return null
}

/**
 * No IDL: read the failing program's own `AnchorError … Error Code: X. Error Number: N. Error Message: M.`
 * line. Accepted only when N equals the Custom code, so a stray log line can't name the wrong error.
 * The text is the program's own claim (not an IDL), so the context marks it idlSource 'logs'.
 */
function anchorErrorFromLogsOnly(logs: string[], customCode: number): DecodedProgramError | null {
  for (const line of logs) {
    const m = line.match(/AnchorError\b.*?Error Code:\s*([A-Za-z0-9_]+)\.\s*Error Number:\s*(\d+)\.(?:\s*Error Message:\s*(.*?)\.?\s*$)?/)
    if (m && Number(m[2]) === customCode) return { code: customCode, name: m[1], msg: (m[3] ?? '').trim() }
  }
  return null
}

/**
 * Decode a transaction error against the failing program's IDL. Never throws: an unknown
 * program, a missing IDL or a resolver failure gives `decodedError: null` with a reason.
 */
export async function decodeTransactionError(
  err: unknown,
  logs: string[] | null | undefined,
  topLevelProgramIds: string[],
  resolveIdl: IdlResolver,
): Promise<{ decodedError: DecodedProgramError | null; decodedErrorContext: DecodedErrorContext | null }> {
  if (err == null) return { decodedError: null, decodedErrorContext: null }
  const target = extractInstructionErrorTarget(err, logs, topLevelProgramIds)
  const base: DecodedErrorContext = { ...target }
  if (target.instructionIndex == null && target.customCode == null) {
    return { decodedError: null, decodedErrorContext: { ...base, reason: 'not_instruction_error' } }
  }
  if (!target.programId) return { decodedError: null, decodedErrorContext: { ...base, reason: 'failing_program_unknown' } }

  let resolved: ResolvedProgramIdl | null = null
  try {
    resolved = await resolveIdl(target.programId)
  } catch {
    resolved = null
  }
  if (!resolved) {
    const fromLogs = !target.viaCpi && target.customCode != null ? anchorErrorFromLogsOnly(logs ?? [], target.customCode) : null
    return fromLogs
      ? { decodedError: fromLogs, decodedErrorContext: { ...base, idlSource: 'logs' } }
      : { decodedError: null, decodedErrorContext: { ...base, reason: 'no_idl' } }
  }
  const ctx: DecodedErrorContext = { ...base, idlSource: resolved.idlSource ?? null }

  let decoded: DecodedProgramError | null = null
  if (target.customCode != null) decoded = matchIdlError(resolved.idl, target.customCode)
  if (!decoded && !target.viaCpi) decoded = anchorNamedErrorFromLogs(resolved.idl, logs ?? [])
  return decoded ? { decodedError: decoded, decodedErrorContext: ctx } : { decodedError: null, decodedErrorContext: { ...ctx, reason: 'no_match' } }
}
