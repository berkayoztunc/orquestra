/**
 * Codama v2 instructions: user-facing inputs (for docs, summaries, MCP) and full
 * resolution of an instruction call into account metas + encoded data.
 *
 * Resolution covers every v2 input form: struct field defaults (constant and
 * contextual), `provides` + `injectedValueNode`, `codama.extraArgument` inputs,
 * `codama.resolver` (cannot run custom code → the caller must pass the value),
 * PDAs (`pdaValueNode`, linked or inline), account bumps, account data and
 * data paths (incl. `.data` crossings over account links, read via RPC),
 * conditional values, payer / identity / program id / program links, optional
 * accounts and named remaining accounts.
 */
import bs58 from 'bs58'
import { PublicKey } from '@solana/web3.js'
import type { CodamaV2IDL, V2Account, V2Instruction, V2InstructionAccount, V2Node, V2TypeNode } from './types'
import {
  type CodecCtx,
  decodeFromBytes,
  describeValueNode,
  encodeConstant,
  encodeToBytes,
  isPlainValueNode,
  resolveProgram,
  rootCtx,
  valueNodeToJs,
} from './codec'
import { bytesEqual, bytesToHex, isBase58Address } from './bytes'
import { camelForm, docsLines, findByIdentifier, getByIdentifier, getPlugins, getResolver, textOf, type ResolverInfo } from './text'
import { type TypeMeta, fieldDisplay, structFieldsOf, typeMeta, typeToString } from './describe'
import { evaluatePath, parsePath, type LinkedAccountLoader } from './path'

export function findInstruction(idl: CodamaV2IDL, name: string): V2Instruction | undefined {
  return findByIdentifier(idl.program.instructions ?? [], name)
}

// ─── Extra arguments ──────────────────────────────────────────────────────────

export interface ExtraArgument {
  identifier: string
  type: V2TypeNode
  defaultValue?: V2Node
  defaultValueStrategy?: 'omitted' | 'optional'
  docs: string
  resolver: ResolverInfo | null
}

function extraArguments(ix: V2Instruction): ExtraArgument[] {
  const out: ExtraArgument[] = []
  for (const p of ix.plugins ?? []) {
    if (p?.namespace !== 'codama.extraArgument') continue
    const payload = p.payload as any
    if (!payload || typeof payload.identifier !== 'string' || !payload.type) continue
    out.push({
      identifier: payload.identifier,
      type: payload.type,
      defaultValue: payload.defaultValue,
      defaultValueStrategy: payload.defaultValueStrategy,
      docs: textOf(payload.docs),
      resolver: getResolver(p as V2Node),
    })
  }
  return out
}

// ─── Input description (docs / summary / MCP) ─────────────────────────────────

export interface V2ArgSummary extends TypeMeta {
  name: string
  type: string
  isDefinedType: boolean
  definedTypeName: string | null
  fields: Array<{ name: string; type: string; isDefinedType: boolean; nestedFields: null }> | null
  docs: string[]
  /** False when a default exists (the caller may omit it). */
  required: boolean
  /** False for `codama.extraArgument` inputs: not written into instruction data. */
  serialized: boolean
  source: 'data' | 'extraArgument'
  /** Human description of the default, or null. */
  defaultValue: string | null
  resolver?: ResolverInfo
  label?: string
  valueLabels?: Array<{ label: string; value: unknown }>
}

export interface V2AccountSummary {
  name: string
  isMut: boolean
  /** True for `isSigner: true | 'either'` (compat with v1/Anchor responses). */
  isSigner: boolean
  signer: boolean | 'either'
  isOptional: boolean
  docs: string[]
  /** Human description of how the account is filled when omitted, or null. */
  default: string | null
  /** True when the server fills it automatically from the IDL alone. */
  autoFilled: boolean
  resolver?: ResolverInfo
  accountLink?: string
  label?: string
}

const CONSTANT_ADDRESS_DEFAULTS = new Set(['publicKeyValueNode', 'programIdValueNode', 'programLinkNode'])

function discriminatorFieldNames(ix: V2Instruction): Set<string> {
  const names = new Set<string>()
  for (const d of ix.discriminators ?? []) {
    if (d.kind === 'fieldDiscriminatorNode' && typeof d.path === 'string') {
      try {
        const first = parsePath(d.path)[0]
        if (first && 'field' in first) names.add(first.field)
      } catch { /* ignore malformed path */ }
    }
  }
  return names
}

/** Struct fields of the instruction data, or a single pseudo-field "data" for non-struct data. */
function instructionDataFields(ix: V2Instruction, ctx: CodecCtx): { fields: V2Node[]; isStruct: boolean; ctx: CodecCtx } {
  if (!ix.data) return { fields: [], isStruct: true, ctx }
  const s = structFieldsOf(ix.data, ctx)
  if (s && !(ix.data.transforms ?? []).length) return { fields: s.fields, isStruct: true, ctx: s.ctx }
  return { fields: [{ kind: 'structFieldTypeNode', identifier: 'data', type: ix.data }], isStruct: false, ctx }
}

function argSummary(
  name: string, type: V2TypeNode, ctx: CodecCtx, opts: { docs: string[]; required: boolean; serialized: boolean; source: 'data' | 'extraArgument'; defaultValue?: V2Node; resolver: ResolverInfo | null; field?: V2Node },
): V2ArgSummary {
  const isDefinedType = type?.kind === 'definedTypeLinkNode'
  const s = structFieldsOf(type, ctx)
  const out: V2ArgSummary = {
    name,
    type: typeToString(type),
    isDefinedType,
    definedTypeName: isDefinedType ? String(type.identifier) : null,
    fields: s ? s.fields.map((f) => ({ name: f.identifier, type: typeToString(f.type), isDefinedType: f.type?.kind === 'definedTypeLinkNode', nestedFields: null })) : null,
    docs: opts.docs,
    required: opts.required,
    serialized: opts.serialized,
    source: opts.source,
    defaultValue: opts.defaultValue ? describeValueNode(opts.defaultValue) : null,
    ...typeMeta(type, ctx),
  }
  if (opts.resolver) out.resolver = opts.resolver
  const display = opts.field ? fieldDisplay(opts.field) : undefined
  if (display?.label) out.label = display.label
  if (display?.valueLabels) out.valueLabels = display.valueLabels
  return out
}

/** User-facing inputs of an instruction: data fields + extra arguments. */
export function describeInstructionArgs(ix: V2Instruction, idl: CodamaV2IDL): V2ArgSummary[] {
  const ctx = rootCtx(idl)
  const { fields, ctx: fctx } = instructionDataFields(ix, ctx)
  const discNames = discriminatorFieldNames(ix)
  const out: V2ArgSummary[] = []
  for (const f of fields) {
    const resolver = getResolver(f)
    if (!resolver && f.defaultValue && (f.defaultValueStrategy === 'omitted' || discNames.has(f.identifier))) continue
    out.push(argSummary(f.identifier, f.type, fctx, {
      docs: docsLines(f.docs), required: !f.defaultValue || !!resolver, serialized: true, source: 'data',
      defaultValue: f.defaultValue, resolver, field: f,
    }))
  }
  for (const ea of extraArguments(ix)) {
    if (!ea.resolver && ea.defaultValue && ea.defaultValueStrategy === 'omitted') continue
    out.push(argSummary(ea.identifier, ea.type, ctx, {
      docs: ea.docs ? ea.docs.split('\n') : [], required: !ea.defaultValue || !!ea.resolver, serialized: false, source: 'extraArgument',
      defaultValue: ea.defaultValue, resolver: ea.resolver,
    }))
  }
  return out
}

function describeInstructionAccount(acc: V2InstructionAccount): V2AccountSummary {
  const resolver = getResolver(acc)
  const out: V2AccountSummary = {
    name: acc.identifier,
    isMut: !!acc.isWritable,
    isSigner: acc.isSigner === true || acc.isSigner === 'either',
    signer: acc.isSigner,
    isOptional: !!acc.isOptional,
    docs: docsLines(acc.docs),
    default: acc.defaultValue ? describeValueNode(acc.defaultValue) : null,
    autoFilled: !!acc.defaultValue && CONSTANT_ADDRESS_DEFAULTS.has(acc.defaultValue.kind),
  }
  if (resolver) out.resolver = resolver
  if (acc.accountLink?.identifier) out.accountLink = acc.accountLink.identifier
  if (acc.display?.label) out.label = textOf(acc.display.label)
  return out
}

/** Accounts a caller may need to pass (constant-address defaults are hidden, as in v1). */
export function userFacingAccounts(ix: V2Instruction): V2AccountSummary[] {
  return (ix.accounts ?? []).filter((a) => !(a.defaultValue && CONSTANT_ADDRESS_DEFAULTS.has(a.defaultValue.kind))).map(describeInstructionAccount)
}

export interface V2InstructionExtras {
  returnData: { type: string; typeNode: V2TypeNode } | null
  remainingAccounts: Array<{ name: string; isOptional: boolean; isSigner: boolean | 'either'; isWritable: boolean; docs: string[]; resolver?: ResolverInfo }>
  intent: string | null
  status: { lifecycle: string; message: string } | null
  plugins: Array<{ namespace: string; payload?: unknown }>
}

export function instructionExtras(ix: V2Instruction): V2InstructionExtras {
  const remaining = (ix.remainingAccounts ?? []).map((r) => {
    const resolver = getResolver(r)
    return {
      name: r.identifier,
      isOptional: !!r.isOptional,
      isSigner: r.isSigner ?? false,
      isWritable: !!r.isWritable,
      docs: docsLines(r.docs),
      ...(resolver ? { resolver } : {}),
    }
  })
  return {
    returnData: ix.returnData ? { type: typeToString(ix.returnData), typeNode: ix.returnData } : null,
    remainingAccounts: remaining,
    intent: ix.display ? textOf(ix.display.interpolatedIntent) || textOf(ix.display.intent) || null : null,
    status: ix.status ? { lifecycle: String(ix.status.lifecycle), message: textOf(ix.status.message) } : null,
    plugins: (ix.plugins ?? []).filter((p) => !String(p?.namespace).startsWith('codama.')).map((p) => ({ namespace: p.namespace, payload: p.payload })),
  }
}

// ─── Resolution / building ────────────────────────────────────────────────────

export interface RemainingAccountInput {
  pubkey: string
  isSigner?: boolean
  isWritable?: boolean
}

export interface ResolveInputs {
  accounts: Record<string, string>
  args: Record<string, unknown>
  feePayer: string
  remainingAccounts?: RemainingAccountInput[]
  /** Named remaining-account groups (`instructionRemainingAccountsNode.identifier` → accounts). */
  namedRemainingAccounts?: Record<string, Array<string | RemainingAccountInput>>
}

export interface ResolveEnv {
  /** Deployed program id (may differ from the IDL's publicKey, e.g. on devnet). */
  programId: string
  /** Raw account data reader; needed only for account-data / linked-account paths. */
  fetchAccountData?: (address: string) => Promise<Uint8Array | null>
}

export interface ResolvedAccountMeta {
  name: string
  pubkey: string
  isSigner: boolean
  isWritable: boolean
}

export interface ResolvedInstructionV2 {
  instruction: V2Instruction
  accounts: ResolvedAccountMeta[]
  data: Uint8Array
  /** Resolved values of the instruction data fields and extra arguments. */
  values: Record<string, unknown>
  intent: string | null
  returnData: V2TypeNode | null
}

export class MissingInputError extends Error {
  constructor(message: string, public readonly kind: 'account' | 'argument', public readonly names: string[]) {
    super(message)
    this.name = 'MissingInputError'
  }
}

/**
 * A caller-supplied value is present but unusable (bad pubkey, out-of-range integer, unknown
 * enum variant…). Extends MissingInputError so every caller that maps that to a 400 does the same here.
 */
export class InvalidInputError extends MissingInputError {
  constructor(message: string, kind: 'account' | 'argument', names: string[]) {
    super(message, kind, names)
    this.name = 'InvalidInputError'
  }
}

interface ResolvedAccount {
  pubkey: string
  isPda: boolean
  bump?: number
}

export interface PdaSeedInfo {
  kind: string
  name?: string
  description?: string
  value?: unknown
  hex: string
}

interface PdaResult {
  __pda: true
  address: string
  bump: number
  programId: string
  seeds: PdaSeedInfo[]
}

function isPdaResult(v: unknown): v is PdaResult {
  return !!v && typeof v === 'object' && (v as any).__pda === true
}

function deepEqual(a: unknown, b: unknown): boolean {
  const norm = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Array.from(v) : v))
  if (typeof a === 'number' || typeof b === 'number' || typeof a === 'bigint' || typeof b === 'bigint') {
    try { return BigInt(a as any) === BigInt(b as any) } catch { /* not integers */ }
  }
  return norm(a) === norm(b)
}

/** Internal value node carrying an already-resolved JS value (used by PDA derivation). */
const RAW_VALUE_KIND = 'orquestra.rawValue'

class InstructionResolver {
  private ctx: CodecCtx
  private dataFields: { fields: V2Node[]; isStruct: boolean; ctx: CodecCtx }
  private extras: ExtraArgument[]
  private accountMemo = new Map<string, Promise<ResolvedAccount | null>>()
  private dataMemo = new Map<string, Promise<unknown>>()
  private linkedMemo = new Map<string, Promise<{ value: unknown; type: V2TypeNode; ctx: CodecCtx }>>()
  private active = new Set<string>()

  constructor(private idl: CodamaV2IDL, private ix: V2Instruction, private inputs: ResolveInputs, private env: ResolveEnv) {
    this.ctx = rootCtx(idl)
    this.dataFields = instructionDataFields(ix, this.ctx)
    this.extras = extraArguments(ix)
  }

  private guard<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (this.active.has(key)) throw new Error(`Circular default values involving "${key}"`)
    this.active.add(key)
    return fn().finally(() => this.active.delete(key))
  }

  // ── accounts ──
  account(name: string): Promise<ResolvedAccount | null> {
    const acc = findByIdentifier(this.ix.accounts ?? [], name)
    if (!acc) return Promise.reject(new Error(`Instruction "${this.ix.identifier}" has no account "${name}"`))
    const key = acc.identifier
    let p = this.accountMemo.get(key)
    if (!p) {
      p = this.guard(`accounts.${key}`, () => this.resolveAccount(acc))
      this.accountMemo.set(key, p)
    }
    return p
  }

  private async resolveAccount(acc: V2InstructionAccount): Promise<ResolvedAccount | null> {
    const given = getByIdentifier(this.inputs.accounts ?? {}, acc.identifier)
    if (given.found && given.value != null && given.value !== '') {
      const pubkey = String(given.value)
      if (!isBase58Address(pubkey)) throw new Error(`Account "${acc.identifier}": "${pubkey}" is not a valid public key`)
      return { pubkey, isPda: false }
    }
    if (acc.defaultValue) {
      const v = await this.value(acc.defaultValue, `accounts.${acc.identifier}`)
      if (v == null) return null
      if (isPdaResult(v)) return { pubkey: v.address, isPda: true, bump: v.bump }
      if (typeof v === 'string' && isBase58Address(v)) return { pubkey: v, isPda: false }
      throw new Error(`Account "${acc.identifier}": its default value did not resolve to an address`)
    }
    return null
  }

  // ── data fields & extra arguments ──
  dataInput(name: string): Promise<unknown> {
    const field = findByIdentifier(this.dataFields.fields as any[], name) as V2Node | undefined
    const extra = field ? undefined : findByIdentifier(this.extras, name)
    if (!field && !extra) return Promise.reject(new Error(`Instruction "${this.ix.identifier}" has no data field or extra argument "${name}"`))
    const key = (field ?? extra)!.identifier
    let p = this.dataMemo.get(key)
    if (!p) {
      p = this.guard(`data.${key}`, () => this.resolveDataInput(key, field, extra))
      this.dataMemo.set(key, p)
    }
    return p
  }

  private async resolveDataInput(key: string, field: V2Node | undefined, extra: ExtraArgument | undefined): Promise<unknown> {
    const given = getByIdentifier(this.inputs.args ?? {}, key)
    if (given.found && given.value !== undefined) return given.value
    const def = field ? field.defaultValue : extra!.defaultValue
    const resolver = field ? getResolver(field) : extra!.resolver
    if (def && !resolver) {
      const v = await this.value(def, `data.${key}`)
      if (v !== undefined) return v
    }
    if (resolver) {
      throw new MissingInputError(
        `Argument "${key}" is computed by the custom resolver "${resolver.name}"${resolver.dependsOn.length ? ` (depends on ${resolver.dependsOn.join(', ')})` : ''}, which this server cannot run — pass it in "args"`,
        'argument', [key],
      )
    }
    throw new MissingInputError(`Missing required argument "${key}"`, 'argument', [key])
  }

  private dataInputType(name: string): V2TypeNode | null {
    const field = findByIdentifier(this.dataFields.fields as any[], name) as V2Node | undefined
    if (field) return field.type
    return findByIdentifier(this.extras, name)?.type ?? null
  }

  // ── linked accounts ──
  private loadLinked: LinkedAccountLoader = (address, link) => {
    const key = `${address}:${link.identifier}`
    let p = this.linkedMemo.get(key)
    if (!p) {
      p = (async () => {
        if (!this.env.fetchAccountData) throw new Error(`Reading account ${address} needs an RPC connection`)
        const program = resolveProgram(this.ctx, link.program)
        const accNode = findByIdentifier(program.accounts ?? [], link.identifier) as V2Account | undefined
        if (!accNode) throw new Error(`Linked account type "${link.identifier}" not found in IDL`)
        const raw = await this.env.fetchAccountData(address)
        if (!raw) throw new Error(`Account ${address} (${link.identifier}) does not exist`)
        const ctx = program === this.ctx.program ? this.ctx : { root: this.ctx.root, program }
        return { value: decodeFromBytes(accNode.data, raw, ctx).value, type: accNode.data, ctx }
      })()
      this.linkedMemo.set(key, p)
    }
    return p
  }

  // ── value resolution ──
  async value(node: V2Node, where: string): Promise<unknown> {
    if (isPlainValueNode(node)) return valueNodeToJs(node)
    switch (node.kind) {
      case 'injectedValueNode': {
        const provided = findByIdentifier(this.ix.provides ?? [], node.key)
        if (provided) return this.value(provided.node, where)
        if (node.fallback) return this.value(node.fallback, where)
        throw new Error(`${where}: injected key "${node.key}" is not provided by the instruction`)
      }
      case 'accountValueNode': {
        const acc = await this.account(node.identifier)
        return acc?.pubkey ?? null
      }
      case 'accountBumpValueNode':
        return this.accountBump(node.identifier, where)
      case 'accountDataValueNode': {
        const acc = await this.account(node.account)
        if (!acc) throw new MissingInputError(`${where}: needs account "${node.account}"`, 'account', [node.account])
        const accNode = findByIdentifier(this.ix.accounts ?? [], node.account)!
        if (!accNode.accountLink) throw new Error(`${where}: account "${node.account}" has no accountLink, so its data layout is unknown`)
        const loaded = await this.loadLinked(acc.pubkey, accNode.accountLink as any)
        if (!node.path) return loaded.value
        const r = await evaluatePath(loaded.value, loaded.type, parsePath(node.path), loaded.ctx, this.loadLinked, where)
        return r.value
      }
      case 'dataValueNode': {
        const segs = parsePath(node.path)
        const first = segs[0]
        if (!first || !('field' in first)) {
          if (this.dataFields.isStruct) throw new Error(`${where}: invalid data path "${node.path}"`)
          const whole = await this.dataInput('data')
          return (await evaluatePath(whole, this.ix.data ?? null, segs, this.ctx, this.loadLinked, where)).value
        }
        const base = await this.dataInput(first.field)
        if (segs.length === 1) return base
        return (await evaluatePath(base, this.dataInputType(first.field), segs.slice(1), this.dataFields.ctx, this.loadLinked, where)).value
      }
      case 'payerValueNode':
      case 'identityValueNode':
        return this.inputs.feePayer
      case 'programIdValueNode':
        return this.env.programId
      case 'programLinkNode': {
        const p = resolveProgram(this.ctx, node)
        return p === this.ctx.root.program ? this.env.programId : p.publicKey
      }
      case 'pdaValueNode':
        return this.derivePda(node, where)
      case 'conditionalValueNode': {
        let actual: unknown = null
        try {
          actual = await this.value(node.condition, `${where} (condition)`)
        } catch (err) {
          if (!(err instanceof MissingInputError)) throw err
        }
        let truthy: boolean
        if (node.value) truthy = deepEqual(actual, await this.value(node.value, `${where} (condition value)`))
        else truthy = actual !== null && actual !== undefined && actual !== false
        const branch = truthy ? node.ifTrue : node.ifFalse
        return branch ? this.value(branch, where) : undefined
      }
      case 'someValueNode':
        return this.value(node.value, where)
      case RAW_VALUE_KIND:
        return node.value
      case 'arrayValueNode': case 'setValueNode': case 'tupleValueNode':
        return Promise.all((node.items ?? []).map((n: V2Node, i: number) => this.value(n, `${where}[${i}]`)))
      case 'structValueNode': {
        const out: Record<string, unknown> = {}
        for (const f of node.fields ?? []) out[f.identifier] = await this.value(f.value, `${where}.${f.identifier}`)
        return out
      }
      case 'enumValueNode':
        return node.value == null ? String(node.variant) : { [node.variant]: await this.value(node.value, where) }
      case 'constantValueNode':
        return this.value(node.value, where)
      default:
        throw new Error(`${where}: unsupported value node "${node.kind}"`)
    }
  }

  private async accountBump(name: string, where: string): Promise<number> {
    const acc = await this.account(name)
    if (!acc) throw new MissingInputError(`${where}: needs account "${name}"`, 'account', [name])
    if (typeof acc.bump === 'number') return acc.bump
    // The caller passed the address: re-derive the default PDA to learn the bump.
    const accNode = findByIdentifier(this.ix.accounts ?? [], name)!
    if (accNode.defaultValue?.kind === 'pdaValueNode') {
      const pda = await this.derivePda(accNode.defaultValue, where)
      if (pda.address === acc.pubkey) return pda.bump
      throw new Error(`${where}: account "${name}" (${acc.pubkey}) is not the canonical PDA ${pda.address}, so its bump is unknown`)
    }
    throw new Error(`${where}: account "${name}" is not a PDA this IDL describes, so its bump is unknown`)
  }

  async derivePda(node: V2Node, where: string): Promise<PdaResult> {
    let def: V2Node | undefined
    let program = this.ctx.program
    if (node.pda?.kind === 'pdaLinkNode') {
      program = resolveProgram(this.ctx, node.pda.program)
      def = findByIdentifier(program.pdas ?? [], node.pda.identifier)
      if (!def) throw new Error(`${where}: PDA "${node.pda.identifier}" not found in IDL`)
    } else if (node.pda?.kind === 'pdaNode') {
      def = node.pda
    } else {
      throw new Error(`${where}: pdaValueNode has no PDA`)
    }
    if (!def) throw new Error(`${where}: pdaValueNode has no PDA`)
    const ctx = program === this.ctx.program ? this.ctx : { root: this.ctx.root, program }
    let programAddress: string
    if (node.programId) {
      const v = await this.value(node.programId, `${where} (programId)`)
      if (typeof v !== 'string' || !isBase58Address(v)) throw new Error(`${where}: PDA program id did not resolve to an address`)
      programAddress = v
    } else if (def.programId) {
      programAddress = def.programId
    } else {
      programAddress = program === this.ctx.root.program ? this.env.programId : program.publicKey
    }
    const seeds: Uint8Array[] = []
    const info: PdaSeedInfo[] = []
    for (const seed of def.seeds ?? []) {
      let bytes: Uint8Array
      if (seed.kind === 'constantPdaSeedNode') {
        if (seed.value?.kind === 'programIdValueNode') {
          bytes = bs58.decode(programAddress)
          info.push({ kind: 'const', description: 'program_id', hex: bytesToHex(bytes) })
        } else {
          bytes = encodeToBytes(seed.type, await this.value(seed.value, `${where} (seed)`), ctx, `${where} seed`)
          info.push({ kind: 'const', description: describeValueNode(seed.value), hex: bytesToHex(bytes) })
        }
      } else if (seed.kind === 'variablePdaSeedNode') {
        const sv = (node.seeds ?? []).find((s: V2Node) => s.identifier === seed.identifier || camelForm(s.identifier) === camelForm(seed.identifier))
        if (!sv) throw new Error(`${where}: no value for PDA seed "${seed.identifier}"`)
        const v = await this.value(sv.value, `${where} (seed ${seed.identifier})`)
        if (v === undefined || v === null) throw new MissingInputError(`${where}: PDA seed "${seed.identifier}" has no value`, 'argument', [seed.identifier])
        bytes = encodeToBytes(seed.type, v, ctx, `seed ${seed.identifier}`)
        info.push({ kind: sv.value?.kind === 'accountValueNode' ? 'account' : 'arg', name: seed.identifier, value: v, hex: bytesToHex(bytes) })
      } else {
        throw new Error(`${where}: unsupported PDA seed "${seed.kind}"`)
      }
      if (bytes.length > 32) throw new Error(`${where}: PDA seed is ${bytes.length} bytes (max 32)`)
      seeds.push(bytes)
    }
    if (seeds.length > 16) throw new Error(`${where}: too many PDA seeds (${seeds.length}, max 16)`)
    const [pk, bump] = PublicKey.findProgramAddressSync(seeds, new PublicKey(programAddress))
    return { __pda: true, address: pk.toBase58(), bump, programId: programAddress, seeds: info }
  }

  // ── build ──
  async build(): Promise<ResolvedInstructionV2> {
    const ix = this.ix
    const missingAccounts: string[] = []
    const accountErrors: string[] = []
    const metas: ResolvedAccountMeta[] = []
    const strategy = ix.optionalAccountStrategy ?? 'programId'

    for (const acc of ix.accounts ?? []) {
      let r: ResolvedAccount | null
      try {
        r = await this.account(acc.identifier)
      } catch (err) {
        if (err instanceof MissingInputError) { accountErrors.push(err.message); continue }
        throw err
      }
      if (!r) {
        if (acc.isOptional) {
          if (strategy === 'programId') metas.push({ name: acc.identifier, pubkey: this.env.programId, isSigner: false, isWritable: false })
          continue
        }
        const resolver = getResolver(acc)
        if (resolver) accountErrors.push(`Account "${acc.identifier}" is computed by the custom resolver "${resolver.name}", which this server cannot run — pass it in "accounts"`)
        else missingAccounts.push(acc.identifier)
        continue
      }
      metas.push({
        name: acc.identifier,
        pubkey: r.pubkey,
        // 'either': a PDA cannot sign; anything else is treated as a signer.
        isSigner: acc.isSigner === true || (acc.isSigner === 'either' && !r.isPda),
        isWritable: !!acc.isWritable,
      })
    }

    const values: Record<string, unknown> = {}
    const missingArgs: string[] = []
    const argErrors: string[] = []
    for (const f of this.dataFields.fields) {
      try {
        values[f.identifier] = await this.dataInput(f.identifier)
      } catch (err) {
        if (err instanceof MissingInputError) {
          if (err.message.startsWith('Missing required argument')) missingArgs.push(...err.names)
          else argErrors.push(err.message)
          continue
        }
        throw err
      }
    }

    const problems: string[] = []
    if (missingAccounts.length) problems.push(`Missing required accounts: ${missingAccounts.join(', ')}`)
    problems.push(...accountErrors)
    if (missingArgs.length) problems.push(`Missing required arguments: ${missingArgs.join(', ')}`)
    problems.push(...argErrors)
    if (problems.length) {
      // Input problems (as opposed to a broken IDL) — callers map this to a 400.
      throw new MissingInputError(problems.join('; '), missingAccounts.length || accountErrors.length ? 'account' : 'argument', [...missingAccounts, ...missingArgs])
    }

    // Extra arguments are not serialized; report their resolved value (given or default).
    for (const ea of this.extras) {
      try {
        values[ea.identifier] = await this.dataInput(ea.identifier)
      } catch (err) {
        if (!(err instanceof MissingInputError)) throw err
      }
    }

    let data: Uint8Array = new Uint8Array(0)
    if (ix.data) {
      const payload = this.dataFields.isStruct ? values : values.data
      try {
        data = encodeToBytes(ix.data, payload, this.dataFields.ctx, 'data')
      } catch (err) {
        // Values were resolved above; an encode failure here is a value the type rejects.
        throw new InvalidInputError((err as Error).message, 'argument', [])
      }
    }
    this.checkDiscriminators(data)

    // Remaining accounts: named groups in IDL order, then the generic list.
    for (const group of ix.remainingAccounts ?? []) {
      const given = getByIdentifier(this.inputs.namedRemainingAccounts ?? {}, group.identifier)
      if (!given.found || given.value == null) {
        if (!group.isOptional) throw new MissingInputError(`Missing remaining accounts "${group.identifier}" — pass them in "namedRemainingAccounts" (an empty list is allowed)`, 'account', [group.identifier])
        continue
      }
      if (!Array.isArray(given.value)) throw new InvalidInputError(`Remaining accounts "${group.identifier}" must be a list`, 'account', [group.identifier])
      given.value.forEach((entry: string | RemainingAccountInput, i: number) => {
        const e = typeof entry === 'string' ? { pubkey: entry } : entry
        if (!isBase58Address(e?.pubkey)) throw new InvalidInputError(`Remaining account ${group.identifier}[${i}] is not a valid public key`, 'account', [`${group.identifier}[${i}]`])
        metas.push({
          name: `${group.identifier}[${i}]`,
          pubkey: e.pubkey,
          isSigner: e.isSigner ?? group.isSigner === true,
          isWritable: e.isWritable ?? !!group.isWritable,
        })
      })
    }
    for (const acc of this.inputs.remainingAccounts ?? []) {
      metas.push({ name: `remaining[${metas.length}]`, pubkey: acc.pubkey, isSigner: acc.isSigner ?? false, isWritable: acc.isWritable ?? false })
    }

    return {
      instruction: ix,
      accounts: metas,
      data,
      values,
      intent: await this.renderIntent(values, metas),
      returnData: ix.returnData ?? null,
    }
  }

  private checkDiscriminators(data: Uint8Array): void {
    for (const d of this.ix.discriminators ?? []) {
      if (d.kind === 'constantDiscriminatorNode') {
        const expected = encodeConstant(d.constant, this.ctx)
        const offset = Number(d.offset ?? 0)
        if (!bytesEqual(data.subarray(offset, offset + expected.length), expected)) {
          throw new Error(`Encoded data of "${this.ix.identifier}" does not carry its constant discriminator at offset ${offset}; the IDL's data layout is inconsistent`)
        }
      } else if (d.kind === 'sizeDiscriminatorNode') {
        if (data.length !== Number(d.size)) throw new Error(`Encoded data of "${this.ix.identifier}" is ${data.length} bytes; its size discriminator expects ${d.size}`)
      }
    }
  }

  private async renderIntent(values: Record<string, unknown>, metas: ResolvedAccountMeta[]): Promise<string | null> {
    const template = this.ix.display ? textOf(this.ix.display.interpolatedIntent) || textOf(this.ix.display.intent) : ''
    if (!template) return null
    const parts = template.split(/(\$\{[^}]+\})/g)
    const out: string[] = []
    for (const part of parts) {
      const m = /^\$\{(data|accounts)\.(.+)\}$/.exec(part)
      if (!m) { out.push(part); continue }
      try {
        if (m[1] === 'data') {
          const v = await this.value({ kind: 'dataValueNode', path: m[2] }, 'intent')
          out.push(typeof v === 'object' ? JSON.stringify(v) : String(v))
        } else {
          const [accName, ...rest] = m[2].split('.')
          const meta = metas.find((a) => a.name === accName || camelForm(a.name) === camelForm(accName))
          if (!meta) { out.push(part); continue }
          if (!rest.length) { out.push(meta.pubkey); continue }
          if (rest[0] !== 'data') { out.push(part); continue }
          const v = await this.value({ kind: 'accountDataValueNode', account: accName, path: rest.slice(1).join('.') || undefined }, 'intent')
          out.push(typeof v === 'object' ? JSON.stringify(v) : String(v))
        }
      } catch {
        out.push(part)
      }
    }
    return out.join('')
  }
}

/** Resolve an instruction call into account metas and encoded instruction data. */
export async function resolveInstructionV2(
  idl: CodamaV2IDL,
  instructionName: string,
  inputs: ResolveInputs,
  env: ResolveEnv,
): Promise<ResolvedInstructionV2> {
  const ix = findInstruction(idl, instructionName)
  if (!ix) {
    const available = (idl.program.instructions ?? []).map((i) => i.identifier).join(', ')
    throw new Error(`Instruction "${instructionName}" not found in Codama IDL. Available: ${available}`)
  }
  return new InstructionResolver(idl, ix, inputs, env).build()
}

/** Decode instruction return data (`set_return_data`) with the instruction's returnData type. */
export function decodeReturnDataV2(idl: CodamaV2IDL, ix: V2Instruction, bytes: Uint8Array): unknown {
  if (!ix.returnData) return null
  return decodeFromBytes(ix.returnData, bytes, rootCtx(idl)).value
}

/**
 * Derive the PDA default of one instruction account. `seedValues` may be keyed by the
 * seed identifier, or by what the seed refers to (account identifier / data field).
 */
export async function deriveInstructionAccountPda(
  idl: CodamaV2IDL,
  ix: V2Instruction,
  accountName: string,
  seedValues: Record<string, unknown>,
  env: ResolveEnv,
): Promise<{ address: string; bump: number; programId: string; seeds: PdaSeedInfo[] }> {
  const acc = findByIdentifier(ix.accounts ?? [], accountName)
  if (!acc || acc.defaultValue?.kind !== 'pdaValueNode') throw new Error(`Account "${accountName}" of "${ix.identifier}" is not a PDA`)
  const pdaNode = acc.defaultValue
  const node: V2Node = {
    ...pdaNode,
    seeds: (pdaNode.seeds ?? []).map((sv: V2Node) => {
      const direct = getByIdentifier(seedValues, sv.identifier)
      return direct.found && direct.value !== undefined && direct.value !== ''
        ? { ...sv, value: { kind: RAW_VALUE_KIND, value: direct.value } }
        : sv
    }),
  }
  const stringValues: Record<string, string> = {}
  for (const [k, v] of Object.entries(seedValues)) if (typeof v === 'string') stringValues[k] = v
  const payer = typeof seedValues.payer === 'string' ? seedValues.payer : typeof seedValues.feePayer === 'string' ? seedValues.feePayer : ''
  const r = new InstructionResolver(idl, ix, { accounts: stringValues, args: seedValues, feePayer: payer }, env)
  const pda = await r.derivePda(node, `accounts.${acc.identifier}`)
  return { address: pda.address, bump: pda.bump, programId: pda.programId, seeds: pda.seeds }
}
