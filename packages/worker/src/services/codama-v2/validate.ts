/**
 * Structural validation of a Codama v2 IDL. Only what consumers rely on is an error;
 * node kinds this server does not know (the spec is a release candidate) are warnings.
 */
import { codamaSpecMajor, MAX_SUPPORTED_CODAMA_MAJOR } from './detect'
import { isBase58Address } from './bytes'

export interface V2ValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
}

const KNOWN_KINDS = new Set([
  // types
  'arrayTypeNode', 'booleanTypeNode', 'bytesTypeNode', 'dateTimeTypeNode', 'durationTypeNode', 'enumTypeNode',
  'enumVariantTypeNode', 'fixedPointTypeNode', 'floatTypeNode', 'integerTypeNode', 'mapTypeNode', 'optionTypeNode',
  'publicKeyTypeNode', 'remainderOptionTypeNode', 'setTypeNode', 'stringTypeNode', 'structFieldTypeNode',
  'structTypeNode', 'tupleTypeNode', 'zeroableOptionTypeNode',
  // transforms
  'fixedSizeTransformNode', 'hiddenPrefixTransformNode', 'hiddenSuffixTransformNode', 'postOffsetTransformNode',
  'preOffsetTransformNode', 'sentinelTransformNode', 'sizePrefixTransformNode',
  // values
  'arrayValueNode', 'booleanValueNode', 'bytesValueNode', 'constantValueNode', 'enumValueNode', 'floatValueNode',
  'injectedValueNode', 'integerValueNode', 'mapEntryValueNode', 'mapValueNode', 'noneValueNode', 'publicKeyValueNode',
  'setValueNode', 'someValueNode', 'stringValueNode', 'structFieldValueNode', 'structValueNode', 'tupleValueNode',
  // links
  'accountLinkNode', 'definedTypeLinkNode', 'instructionAccountLinkNode', 'instructionLinkNode', 'pdaLinkNode', 'programLinkNode',
  // pda seeds, counts, discriminators
  'constantPdaSeedNode', 'variablePdaSeedNode', 'fixedCountNode', 'prefixedCountNode', 'remainderCountNode', 'sentinelCountNode',
  'constantDiscriminatorNode', 'fieldDiscriminatorNode', 'sizeDiscriminatorNode',
  // display
  'amountNumberDisplayNode', 'enumVariantDisplayNode', 'instructionAccountDisplayNode', 'instructionDisplayNode',
  'stringDisplayNode', 'structFieldDisplayNode', 'unitNumberDisplayNode', 'valueLabelDisplayNode',
  // contextual values
  'accountBumpValueNode', 'accountDataValueNode', 'accountValueNode', 'dataValueNode', 'conditionalValueNode',
  'identityValueNode', 'payerValueNode', 'pdaSeedValueNode', 'pdaValueNode', 'programIdValueNode',
  // top level
  'accountNode', 'constantNode', 'definedTypeNode', 'errorNode', 'eventNode', 'instructionAccountNode',
  'instructionByteDeltaNode', 'instructionNode', 'instructionRemainingAccountsNode', 'instructionStatusNode', 'pdaNode',
  'pluginNode', 'programNode', 'providedNode', 'rootNode', 'textNode',
])

function isObj(x: unknown): x is Record<string, any> {
  return !!x && typeof x === 'object' && !Array.isArray(x)
}

function isId(x: unknown): boolean {
  return typeof x === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x)
}

/** Collect node kinds this server does not know (skips opaque plugin payloads). */
function collectUnknownKinds(node: unknown, out: Set<string>, depth = 0): void {
  if (depth > 200 || node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const n of node) collectUnknownKinds(n, out, depth + 1)
    return
  }
  const r = node as Record<string, unknown>
  if (typeof r.kind === 'string' && r.kind.endsWith('Node') && !KNOWN_KINDS.has(r.kind)) out.add(r.kind)
  for (const [k, v] of Object.entries(r)) {
    if (k === 'payload' && r.kind === 'pluginNode') continue
    collectUnknownKinds(v, out, depth + 1)
  }
}

export function validateCodamaV2(raw: unknown): V2ValidationResult {
  const errors: string[] = []
  const warnings: string[] = []
  if (!isObj(raw) || raw.kind !== 'rootNode' || raw.standard !== 'codama') {
    return { valid: false, errors: ['Codama IDL must be a rootNode with standard "codama"'], warnings }
  }
  const major = codamaSpecMajor(raw)
  if (major === null) warnings.push('Codama IDL has no rootNode "version"; treated as Codama spec v2')
  else if (major > MAX_SUPPORTED_CODAMA_MAJOR) {
    errors.push(`Unsupported Codama spec version "${raw.version}" — this server supports Codama v1 and v2`)
    return { valid: false, errors, warnings }
  }

  const program = raw.program
  if (!isObj(program)) {
    errors.push('Codama IDL must have a "program" object')
    return { valid: false, errors, warnings }
  }
  if (!isId(program.identifier)) errors.push('Codama v2 program must have an "identifier"')
  if (program.publicKey !== undefined && !isBase58Address(program.publicKey)) errors.push('Codama v2 program "publicKey" is not a valid address')

  // Codama v2 serialisers omit empty arrays, so every list may be absent.
  if (program.instructions !== undefined && !Array.isArray(program.instructions)) {
    errors.push('Codama v2 program "instructions" must be an array')
  } else if (Array.isArray(program.instructions)) {
    program.instructions.forEach((ix: any, i: number) => {
      const label = isId(ix?.identifier) ? ix.identifier : `#${i}`
      if (!isObj(ix) || !isId(ix.identifier)) errors.push(`Codama v2 instruction ${label} must have an "identifier"`)
      if (ix?.accounts !== undefined && !Array.isArray(ix.accounts)) errors.push(`Codama v2 instruction "${label}" "accounts" must be an array`)
      else (ix?.accounts ?? []).forEach((a: any, j: number) => {
        if (!isObj(a) || !isId(a.identifier)) errors.push(`Account #${j} of instruction "${label}" must have an "identifier"`)
        else if (typeof a.isWritable !== 'boolean' || !(a.isSigner === true || a.isSigner === false || a.isSigner === 'either')) {
          errors.push(`Account "${a.identifier}" of instruction "${label}" must declare isWritable and isSigner`)
        }
      })
      if (ix?.data !== undefined && (!isObj(ix.data) || typeof ix.data.kind !== 'string')) errors.push(`Instruction "${label}" has an invalid "data" type node`)
      if (ix?.arguments !== undefined) warnings.push(`Instruction "${label}" has a v1 "arguments" list, which Codama v2 ignores (use "data")`)
    })
  }

  for (const key of ['accounts', 'definedTypes', 'pdas', 'errors', 'events', 'constants'] as const) {
    const list = program[key]
    if (list === undefined) continue
    if (!Array.isArray(list)) { errors.push(`Codama v2 program "${key}" must be an array`); continue }
    list.forEach((n: any, i: number) => {
      if (!isObj(n) || !isId(n.identifier)) errors.push(`Codama v2 ${key} entry #${i} must have an "identifier"`)
    })
  }
  for (const acc of Array.isArray(program.accounts) ? program.accounts : []) {
    if (isObj(acc) && (!isObj(acc.data) || typeof acc.data.kind !== 'string')) errors.push(`Account "${acc.identifier}" must have a "data" type node`)
  }
  for (const err of Array.isArray(program.errors) ? program.errors : []) {
    if (isObj(err) && typeof err.code !== 'number') errors.push(`Error "${err.identifier}" must have a numeric "code"`)
  }

  if (!Array.isArray(program.errors) || program.errors.length === 0) warnings.push('Codama IDL has no "errors" definitions')
  if (!Array.isArray(program.pdas) || program.pdas.length === 0) warnings.push('Codama IDL has no "pdas" definitions')

  const unknown = new Set<string>()
  collectUnknownKinds(raw, unknown)
  if (unknown.size) warnings.push(`Unrecognised node kinds (ignored where possible): ${[...unknown].sort().join(', ')}`)

  return { valid: errors.length === 0, errors, warnings }
}
