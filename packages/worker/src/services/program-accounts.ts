import bs58 from 'bs58'
import type { AnchorAccount, AnchorIDL, CodamaIDL, CodamaTypeNode } from './idl-parser'
import {
  detectIDLFormat,
  getDefinedTypeName,
  lookupType,
  resolveAccountFields,
  resolveCodamaType,
  resolveDefinedType,
  resolveType,
} from './idl-parser'
import {
  computeAccountDiscriminator,
  deserializeAccountData,
  deserializeCodamaAccountData,
  detectAccountType,
  detectCodamaAccountType,
} from './account-parser'
import type { ResolvedCluster } from '../utils/solana-rpc'
import { rpcFetch, RPC_TIMEOUTS } from '../utils/solana-rpc'
import { isCodamaV2 } from './codama-v2/detect'
import type { CodamaV2IDL } from './codama-v2/types'
import { accountLayoutV2, decodeAccountV2, detectAccountV2, type AccountLayoutV2 } from './codama-v2/accounts'

export interface ProgramAccountMemcmpFilter {
  offset: number
  bytes: string
}

export interface ProgramAccountFieldFilter {
  field: string
  bytes: string
}

export interface ProgramAccountsQuery {
  accountType?: string
  network?: string
  rpcUrl?: string
  dataSize?: number
  memcmp?: ProgramAccountMemcmpFilter[]
  fieldFilters?: ProgramAccountFieldFilter[]
  limit?: number
  paginationKey?: string
  changedSinceSlot?: number
  includeRaw?: boolean
}

export interface ProgramAccountsQueryResult {
  programId: string
  cluster: ResolvedCluster
  slot: number
  paginationKey: string | null
  rpcMethod: 'getProgramAccounts' | 'getProgramAccountsV2'
  /** RPC pages fetched for this result (always 1 for getProgramAccounts). */
  rpcPages: number
  /**
   * True when getProgramAccountsV2 pagination stopped on its page/time budget before
   * either `limit` matches were found or the program was fully scanned. An empty or short
   * result is then NOT proof that no more matching accounts exist; resume with `paginationKey`.
   */
  scanIncomplete: boolean
  filtersApplied: Array<{ type: 'dataSize'; dataSize: number } | { type: 'memcmp'; offset: number; bytes: string; source: string }>
  count: number
  /**
   * True when the RPC returned more matching accounts than `limit` and the extra ones were
   * dropped with no `paginationKey` to resume from (plain getProgramAccounts). Narrow the
   * filters, or use a Helius RPC (getProgramAccountsV2 pagination) to page through all.
   */
  truncated: boolean
  /** Total matches the RPC returned, present only when `truncated`. */
  totalMatched?: number
  accounts: Array<{
    address: string
    lamports: number
    owner: string
    executable: boolean
    rentEpoch: number
    accountType: string | null
    data: Record<string, unknown> | null
    raw?: string
    parseError?: string
  }>
}

type RpcProgramAccount = {
  pubkey: string
  account: {
    data?: [string, string] | string
    executable?: boolean
    lamports?: number
    owner?: string
    rentEpoch?: number
  }
}

type ProgramAccountsRpcResult = {
  slot: number
  accounts: RpcProgramAccount[]
  paginationKey: string | null
  method: 'getProgramAccounts' | 'getProgramAccountsV2'
}

/**
 * A caller error in a program-account query (bad field filter, too many filters, …).
 * `details` is always a list of human-readable strings; routes map this to a 400.
 */
export class ProgramAccountsQueryError extends Error {
  readonly details: string[]
  constructor(message: string, details: string[] = [message]) {
    super(message)
    this.name = 'ProgramAccountsQueryError'
    this.details = details
  }
}

/**
 * Standard Solana RPC (Agave `MAX_GET_PROGRAM_ACCOUNT_FILTERS`, rpc/src/rpc.rs) rejects a
 * getProgramAccounts call with more than 4 filters ("Too many filters provided; max 4").
 * Counted over every filter sent: the accountType discriminator / dataSize, explicit
 * dataSize, memcmp and fieldFilters.
 */
export const MAX_PROGRAM_ACCOUNT_FILTERS = 4

const DEFAULT_LIMIT = 25
const MAX_LIMIT = 100

export function normalizeProgramAccountsQuery(input: ProgramAccountsQuery): Required<Pick<ProgramAccountsQuery, 'limit' | 'includeRaw'>> & ProgramAccountsQuery {
  const limit = input.limit == null ? DEFAULT_LIMIT : Math.min(Math.max(Math.trunc(input.limit), 1), MAX_LIMIT)
  return { ...input, limit, includeRaw: input.includeRaw === true }
}

export interface V2PaginationLimits {
  /** Max getProgramAccountsV2 requests per query, the first one included. */
  maxPages?: number
  /** Stop requesting further pages once this much wall time has passed since the first. */
  budgetMs?: number
}

const V2_MAX_PAGES = 10
const V2_PAGINATION_BUDGET_MS = 8_000
/** Helius' per-request limit ceiling for getProgramAccountsV2. */
const V2_MAX_PAGE_SIZE = 10_000
/** Page-size growth after a page with no matches at all. */
const V2_EMPTY_PAGE_GROWTH = 10

/**
 * getProgramAccountsV2 applies `filters` within each page, so a page can come back
 * short or EMPTY while `paginationKey` is still set: per Helius, only a null
 * `paginationKey` means the scan is over. Taking just the first page made any
 * account that is rare among the program's accounts (a singleton like ORE's Board
 * among ~all its Miner accounts) look missing.
 *
 * Keeps requesting pages until `limit` matches are collected, the scan ends, or the
 * page/time budget runs out. The first page is the caller's own request. Later page
 * sizes adapt to how many matches the scan has produced so far: ×10 after a page
 * with none, otherwise about the size expected to yield the matches still missing,
 * which keeps a dense account type from returning thousands of surplus accounts.
 *
 * A later page may still overshoot `limit`. Its surplus is dropped and the returned
 * `paginationKey` is the cursor that page STARTED from, so resuming repeats some
 * accounts but never skips one.
 */
async function continueV2Pagination(
  first: ProgramAccountsRpcResult,
  limit: number,
  fetchNext: (page: { limit: number; paginationKey: string }) => Promise<ProgramAccountsRpcResult>,
  limits: V2PaginationLimits = {},
): Promise<{ result: ProgramAccountsRpcResult; pages: number; scanIncomplete: boolean }> {
  const maxPages = Math.max(1, limits.maxPages ?? V2_MAX_PAGES)
  const budgetMs = limits.budgetMs ?? V2_PAGINATION_BUDGET_MS
  const startedAt = Date.now()

  const accounts = [...first.accounts]
  let cursor = first.paginationKey
  let slot = first.slot
  let pages = 1
  let scanned = Math.max(limit, first.accounts.length)
  let pageSize = scanned

  while (accounts.length < limit && cursor) {
    if (pages >= maxPages || Date.now() - startedAt >= budgetMs) {
      return { result: { ...first, slot, accounts, paginationKey: cursor }, pages, scanIncomplete: true }
    }

    const remaining = limit - accounts.length
    pageSize = accounts.length === 0
      ? pageSize * V2_EMPTY_PAGE_GROWTH
      : Math.ceil((scanned * remaining) / accounts.length)
    pageSize = Math.min(Math.max(pageSize, remaining), V2_MAX_PAGE_SIZE)

    const pageStart = cursor
    const page = await fetchNext({ limit: pageSize, paginationKey: pageStart })
    pages++
    scanned += pageSize
    if (page.slot) slot = page.slot

    if (accounts.length + page.accounts.length > limit) {
      accounts.push(...page.accounts.slice(0, remaining))
      cursor = pageStart
      break
    }
    accounts.push(...page.accounts)
    cursor = page.paginationKey
  }

  return { result: { ...first, slot, accounts, paginationKey: cursor }, pages, scanIncomplete: false }
}

function isHeliusRpcUrl(rpcUrl: string): boolean {
  try {
    return new URL(rpcUrl).hostname.endsWith('helius-rpc.com')
  } catch {
    return false
  }
}

function shouldRetryWithV2(message: string): boolean {
  return /getProgramAccountsV2|account index service overloaded|pagination/i.test(message)
}

function getFixedAnchorTypeSize(type: any, idl: AnchorIDL, depth = 0): number | null {
  if (depth > 10) return null

  if (typeof type === 'string') {
    switch (type) {
      case 'u8':
      case 'i8':
      case 'bool':
        return 1
      case 'u16':
      case 'i16':
        return 2
      case 'u32':
      case 'i32':
      case 'f32':
        return 4
      case 'u64':
      case 'i64':
      case 'f64':
        return 8
      case 'u128':
      case 'i128':
        return 16
      case 'publicKey':
      case 'pubkey':
        return 32
      case 'string':
      case 'bytes':
        return null
      default:
        return null
    }
  }

  if (!type || typeof type !== 'object') return null

  // Borsh Option<T>: None is 1 byte, Some is 1 + size(T) — the size varies per account.
  if (type.option !== undefined) return null

  if (type.vec !== undefined) return null

  if (type.array !== undefined) {
    const [innerType, count] = type.array as [any, number]
    const inner = getFixedAnchorTypeSize(innerType, idl, depth + 1)
    return inner == null ? null : inner * count
  }

  const definedName = getDefinedTypeName(type)
  if (definedName) {
    const typeDef = lookupType(idl, definedName)
    // A Borsh enum whose variants carry no data is a fixed 1-byte tag.
    if (typeDef?.type?.kind === 'enum') {
      const variants = ((typeDef.type as any).variants ?? []) as Array<{ fields?: unknown[] }>
      return variants.length > 0 && variants.every((v) => !v.fields || v.fields.length === 0) ? 1 : null
    }
    if (!typeDef || typeDef.type?.kind !== 'struct' || !typeDef.type.fields?.length) return null
    let total = 0
    for (const field of typeDef.type.fields) {
      const fieldType = typeof field === 'string' ? field : field.type
      const size = getFixedAnchorTypeSize(fieldType, idl, depth + 1)
      if (size == null) return null
      total += size
    }
    return total
  }

  return null
}

/** The first field whose size varies between accounts: every field after it has no fixed offset. */
export interface VariableField {
  field: string
  type: string
  offset: number
}

interface OffsetWalk {
  offsets: Record<string, number>
  /** Every field path seen, offset-resolvable or not. */
  paths: string[]
  variable?: VariableField
}

/**
 * Populate `walk.offsets` with top-level and dot-path nested field keys (e.g.
 * "data.planId"). Struct-typed fields are descended into directly, so a struct's
 * leading fields stay resolvable even when a later member is variable-size.
 *
 * Once a variable-size field (Option, Vec, String, bytes, enum with data, …) is
 * reached, its own start offset is still known but nothing after it is: the walk
 * records it as `walk.variable` and keeps collecting field NAMES only, so callers can
 * tell "unknown field" apart from "field after a variable-size field".
 */
function collectAnchorFieldOffsets(
  fields: Array<{ name: string; type: any }>,
  idl: AnchorIDL,
  startOffset: number | null,
  prefix: string,
  walk: OffsetWalk,
  depth = 0,
): number | null {
  let offset = startOffset
  for (const field of fields) {
    const path = prefix ? `${prefix}.${field.name}` : field.name
    walk.paths.push(path)
    const definedName = getDefinedTypeName(field.type)
    const nested = definedName && depth < 10 ? resolveDefinedType(idl, definedName) : null

    if (nested && nested.kind === 'struct' && nested.fields.length) {
      if (offset !== null) walk.offsets[path] = offset
      offset = collectAnchorFieldOffsets(nested.fields, idl, offset, path, walk, depth + 1)
      continue
    }

    if (offset === null) continue
    const size = getFixedAnchorTypeSize(field.type, idl, depth)
    if (size == null) {
      walk.variable ??= { field: path, type: resolveType(field.type), offset }
      offset = null
      continue
    }
    walk.offsets[path] = offset
    offset += size
  }
  return offset
}

export function getAnchorAccountLayout(
  idl: AnchorIDL,
  accountType: string,
): { account: AnchorAccount; size: number | null; fieldOffsets: Record<string, number>; fieldPaths: string[]; variableField?: VariableField } | null {
  const account = (idl.accounts || []).find((acc) => acc.name === accountType)
  if (!account) return null

  const resolved = resolveAccountFields(idl, account)
  const walk: OffsetWalk = { offsets: {}, paths: [] }
  const endOffset = collectAnchorFieldOffsets(resolved.fields, idl, 8, '', walk)

  return {
    account,
    size: endOffset,
    fieldOffsets: walk.offsets,
    fieldPaths: walk.paths,
    ...(walk.variable ? { variableField: walk.variable } : {}),
  }
}

function getFixedCodamaTypeSize(type: CodamaTypeNode, idl: CodamaIDL, depth = 0): number | null {
  if (depth > 12) return null

  switch (type.kind) {
    case 'numberTypeNode':
      switch (type.format) {
        case 'u8':
        case 'i8':
          return 1
        case 'u16':
        case 'i16':
          return 2
        case 'u32':
        case 'i32':
        case 'f32':
          return 4
        case 'u64':
        case 'i64':
        case 'f64':
          return 8
        case 'u128':
        case 'i128':
          return 16
        default:
          return null
      }
    case 'publicKeyTypeNode':
      return 32
    case 'booleanTypeNode':
      return 1
    case 'stringTypeNode':
    case 'bytesTypeNode':
    case 'mapTypeNode':
    case 'setTypeNode':
      return null
    case 'optionTypeNode': {
      // Only `fixed` options pad None to the item size; otherwise None is just the prefix.
      if (!(type as any).fixed) return null
      const inner = getFixedCodamaTypeSize(type.item, idl, depth + 1)
      if (inner == null) return null
      const prefix = type.prefix ? getFixedCodamaTypeSize(type.prefix, idl, depth + 1) : 1
      return prefix == null ? null : prefix + inner
    }
    case 'zeroableOptionTypeNode':
      return getFixedCodamaTypeSize(type.item, idl, depth + 1)
    case 'arrayTypeNode': {
      if (type.count.kind !== 'fixedCountNode') return null
      const inner = getFixedCodamaTypeSize(type.item, idl, depth + 1)
      return inner == null ? null : inner * type.count.value
    }
    case 'structTypeNode': {
      let total = 0
      for (const field of type.fields || []) {
        const size = getFixedCodamaTypeSize(field.type, idl, depth + 1)
        if (size == null) return null
        total += size
      }
      return total
    }
    case 'tupleTypeNode': {
      let total = 0
      for (const item of type.items || []) {
        const size = getFixedCodamaTypeSize(item, idl, depth + 1)
        if (size == null) return null
        total += size
      }
      return total
    }
    case 'definedTypeLinkNode': {
      const typeDef = (idl.program.definedTypes || []).find((t) => t.name === type.name)
      return typeDef ? getFixedCodamaTypeSize(typeDef.type, idl, depth + 1) : null
    }
    case 'enumTypeNode': {
      const variants = type.variants || []
      if (!variants.length || !variants.every((v) => v.kind === 'enumEmptyVariantTypeNode')) return null
      return type.size ? getFixedCodamaTypeSize(type.size, idl, depth + 1) : 1
    }
    default:
      return null
  }
}

function codamaDiscriminatorBytes(discriminator: any): number[] {
  if (!discriminator) return []
  if (Array.isArray(discriminator.bytes)) return discriminator.bytes
  if (typeof discriminator.bytes === 'string') {
    try {
      return Array.from(bs58.decode(discriminator.bytes))
    } catch {
      return []
    }
  }
  if (Array.isArray(discriminator.value)) return discriminator.value
  return []
}

/** Codama v1 counterpart of `collectAnchorFieldOffsets` (same contract). */
function collectCodamaFieldOffsets(
  fields: Array<{ name: string; type: CodamaTypeNode }>,
  idl: CodamaIDL,
  startOffset: number | null,
  prefix: string,
  walk: OffsetWalk,
  depth = 0,
): number | null {
  let offset = startOffset
  for (const field of fields) {
    const path = prefix ? `${prefix}.${field.name}` : field.name
    walk.paths.push(path)
    const fieldType = field.type

    let nestedFields: Array<{ name: string; type: CodamaTypeNode }> | null = null
    if (depth < 12) {
      if (fieldType.kind === 'structTypeNode') {
        nestedFields = fieldType.fields || []
      } else if (fieldType.kind === 'definedTypeLinkNode') {
        const linkName = fieldType.name
        const typeDef = (idl.program.definedTypes || []).find((t) => t.name === linkName)
        if (typeDef?.type?.kind === 'structTypeNode') nestedFields = typeDef.type.fields || []
      }
    }

    if (nestedFields) {
      if (offset !== null) walk.offsets[path] = offset
      offset = collectCodamaFieldOffsets(nestedFields, idl, offset, path, walk, depth + 1)
      continue
    }

    if (offset === null) continue
    const size = getFixedCodamaTypeSize(fieldType, idl, depth)
    if (size == null) {
      walk.variable ??= { field: path, type: resolveCodamaType(fieldType), offset }
      offset = null
      continue
    }
    walk.offsets[path] = offset
    offset += size
  }
  return offset
}

export function getCodamaAccountLayout(
  idl: CodamaIDL,
  accountType: string,
): { account: CodamaIDL['program']['accounts'][number]; size: number | null; fieldOffsets: Record<string, number>; fieldPaths: string[]; variableField?: VariableField; startOffset: number; discriminatorBytes: number[]; sizeDiscriminator?: number } | null {
  const account = (idl.program.accounts || []).find((acc) => acc.name === accountType)
  if (!account) return null

  const discriminators = (account.discriminators || []) as any[]
  const sizeDisc = discriminators.find((d) => d.kind === 'sizeDiscriminatorNode')
  const constantDisc = discriminators.find((d) => d.kind === 'constantDiscriminatorNode' || d.kind === 'accountDiscriminatorNode')
  const discriminatorBytes = codamaDiscriminatorBytes(constantDisc)
  const startOffset = sizeDisc ? 0 : discriminatorBytes.length || 8
  const walk: OffsetWalk = { offsets: {}, paths: [] }
  let endOffset: number | null = startOffset

  if (account.data?.kind === 'structTypeNode') {
    endOffset = collectCodamaFieldOffsets(account.data.fields || [], idl, startOffset, '', walk)
  }

  return {
    account,
    size: typeof sizeDisc?.size === 'number' ? sizeDisc.size : endOffset,
    fieldOffsets: walk.offsets,
    fieldPaths: walk.paths,
    ...(walk.variable ? { variableField: walk.variable } : {}),
    startOffset,
    discriminatorBytes,
    sizeDiscriminator: typeof sizeDisc?.size === 'number' ? sizeDisc.size : undefined,
  }
}

async function getAnchorDiscriminatorBytes(account: AnchorAccount): Promise<number[]> {
  if (account.discriminator?.length) return account.discriminator.slice(0, 8)
  return Array.from(await computeAccountDiscriminator(account.name))
}

async function buildProgramAccountFilters(
  idl: AnchorIDL | CodamaIDL,
  input: ProgramAccountsQuery,
): Promise<{ rpcFilters: Array<{ dataSize: number } | { memcmp: { offset: number; bytes: string } }>; filtersApplied: ProgramAccountsQueryResult['filtersApplied']; anchorLayout?: ReturnType<typeof getAnchorAccountLayout>; codamaLayout?: ReturnType<typeof getCodamaAccountLayout>; v2Layout?: AccountLayoutV2 }> {
  const rpcFilters: Array<{ dataSize: number } | { memcmp: { offset: number; bytes: string } }> = []
  const filtersApplied: ProgramAccountsQueryResult['filtersApplied'] = []
  let anchorLayout: ReturnType<typeof getAnchorAccountLayout> | undefined
  let codamaLayout: ReturnType<typeof getCodamaAccountLayout> | undefined
  let v2Layout: AccountLayoutV2 | undefined

  if (input.accountType) {
    if (isCodamaV2(idl)) {
      v2Layout = accountLayoutV2(idl as unknown as CodamaV2IDL, input.accountType) ?? undefined
      if (!v2Layout) throw new ProgramAccountsQueryError(`Account type "${input.accountType}" not found in IDL`)
      // Codama v2 discriminators are explicit: only what the IDL declares is used as a filter.
      if (v2Layout.sizeDiscriminator != null && input.dataSize == null) {
        rpcFilters.push({ dataSize: v2Layout.sizeDiscriminator })
        filtersApplied.push({ type: 'dataSize', dataSize: v2Layout.sizeDiscriminator })
      }
      for (const m of v2Layout.memcmp) {
        const bytes = bs58.encode(m.bytes)
        rpcFilters.push({ memcmp: { offset: m.offset, bytes } })
        filtersApplied.push({ type: 'memcmp', offset: m.offset, bytes, source: `accountType:${input.accountType}` })
      }
    } else if (detectIDLFormat(idl) === 'codama') {
      codamaLayout = getCodamaAccountLayout(idl as CodamaIDL, input.accountType)
      if (!codamaLayout) throw new ProgramAccountsQueryError(`Account type "${input.accountType}" not found in IDL`)
      if (codamaLayout.sizeDiscriminator != null && input.dataSize == null) {
        rpcFilters.push({ dataSize: codamaLayout.sizeDiscriminator })
        filtersApplied.push({ type: 'dataSize', dataSize: codamaLayout.sizeDiscriminator })
      }
      if (codamaLayout.discriminatorBytes.length > 0) {
        const bytes = bs58.encode(Uint8Array.from(codamaLayout.discriminatorBytes))
        rpcFilters.push({ memcmp: { offset: 0, bytes } })
        filtersApplied.push({ type: 'memcmp', offset: 0, bytes, source: `accountType:${input.accountType}` })
      } else if (codamaLayout.sizeDiscriminator == null) {
        const bytes = bs58.encode(await computeAccountDiscriminator(input.accountType))
        rpcFilters.push({ memcmp: { offset: 0, bytes } })
        filtersApplied.push({ type: 'memcmp', offset: 0, bytes, source: `accountType:${input.accountType}` })
      }
    } else {
      anchorLayout = getAnchorAccountLayout(idl as AnchorIDL, input.accountType)
      if (!anchorLayout) throw new ProgramAccountsQueryError(`Account type "${input.accountType}" not found in IDL`)
      const bytes = bs58.encode(Uint8Array.from(await getAnchorDiscriminatorBytes(anchorLayout.account)))
      rpcFilters.push({ memcmp: { offset: 0, bytes } })
      filtersApplied.push({ type: 'memcmp', offset: 0, bytes, source: `accountType:${input.accountType}` })
      // Deliberately NOT auto-adding a dataSize filter from anchorLayout.size here.
      // That size is inferred by summing the IDL's *declared* field widths, which
      // silently under-counts any real on-chain account that has trailing
      // reserved/padding bytes the registered IDL doesn't declare as fields (a
      // program can add those in a later upgrade without the IDL being
      // re-synced). An exact dataSize filter then wrongly excludes every real
      // account of that type — confirmed in practice (a genuine, on-chain
      // account was invisible to this filter with the inferred size, but
      // matched immediately once dataSize was dropped and only the
      // discriminator memcmp — which does not depend on total account length —
      // was used). The discriminator memcmp alone already reliably narrows to
      // the exact account type; dataSize stays available as an explicit,
      // caller-opted-in filter only (see `input.dataSize` below).
    }
  }

  if (input.dataSize != null) {
    rpcFilters.push({ dataSize: input.dataSize })
    filtersApplied.push({ type: 'dataSize', dataSize: input.dataSize })
  }

  for (const filter of input.memcmp || []) {
    rpcFilters.push({ memcmp: { offset: filter.offset, bytes: filter.bytes } })
    filtersApplied.push({ type: 'memcmp', offset: filter.offset, bytes: filter.bytes, source: 'memcmp' })
  }

  const layout = anchorLayout ?? codamaLayout ?? v2Layout
  const fieldErrors: string[] = []
  for (const filter of input.fieldFilters || []) {
    if (!input.accountType || !layout) {
      throw new ProgramAccountsQueryError('fieldFilters require accountType so field offsets can be resolved')
    }
    const offset = layout.fieldOffsets[filter.field]
    if (offset == null) {
      fieldErrors.push(fieldFilterError(filter.field, input.accountType, layout))
      continue
    }
    rpcFilters.push({ memcmp: { offset, bytes: filter.bytes } })
    filtersApplied.push({ type: 'memcmp', offset, bytes: filter.bytes, source: `field:${filter.field}` })
  }
  if (fieldErrors.length) {
    throw new ProgramAccountsQueryError(fieldErrors[0], fieldErrors)
  }

  if (rpcFilters.length > MAX_PROGRAM_ACCOUNT_FILTERS) {
    const sources = filtersApplied.map((f) => (f.type === 'dataSize' ? `dataSize ${f.dataSize}` : `memcmp@${f.offset} (${f.source})`))
    throw new ProgramAccountsQueryError(
      `Too many filters: ${rpcFilters.length} (max ${MAX_PROGRAM_ACCOUNT_FILTERS}). Solana RPC rejects getProgramAccounts with more than ${MAX_PROGRAM_ACCOUNT_FILTERS} filters; accountType adds its own discriminator filter. Drop some filters and narrow the rest client-side.`,
      [
        `Too many filters: ${rpcFilters.length} (max ${MAX_PROGRAM_ACCOUNT_FILTERS}). Solana RPC rejects getProgramAccounts with more than ${MAX_PROGRAM_ACCOUNT_FILTERS} filters.`,
        `Filters counted: ${sources.join(', ')}`,
      ],
    )
  }

  return { rpcFilters, filtersApplied, anchorLayout, codamaLayout, v2Layout }
}

/** Why a field filter has no fixed offset, phrased for the caller. */
function fieldFilterError(
  field: string,
  accountType: string,
  layout: { fieldPaths: string[]; variableField?: VariableField },
): string {
  if (!layout.fieldPaths.includes(field)) {
    return `Field "${field}" not found in account type "${accountType}" (available: ${layout.fieldPaths.join(', ') || 'none'})`
  }
  const v = layout.variableField
  if (v && v.field === field) {
    return `Field "${field}" of "${accountType}" is variable-size (${v.type}) and cannot be matched by a fieldFilter. It starts at byte offset ${v.offset}; if you know its encoding (including any Option tag or length prefix), use a raw memcmp filter at offset ${v.offset}.`
  }
  if (v) {
    return `Field "${field}" of "${accountType}" is not offset-resolvable: it comes after the variable-size field "${v.field}" (${v.type}, starting at byte ${v.offset}), so its byte offset differs between accounts and a memcmp filter would silently miss matches. If you know the layout of the accounts you want (e.g. "${v.field}" is always present with a known size), use a raw memcmp filter with the explicit offset.`
  }
  return `Field "${field}" of "${accountType}" is not offset-resolvable`
}

async function decodeProgramAccount(
  rawBase64: string,
  idl: AnchorIDL | CodamaIDL,
  input: ProgramAccountsQuery,
  anchorLayout?: ReturnType<typeof getAnchorAccountLayout>,
  codamaLayout?: ReturnType<typeof getCodamaAccountLayout>,
  v2Layout?: AccountLayoutV2,
): Promise<{ accountType: string | null; data: Record<string, unknown> | null; parseError?: string }> {
  const rawBytes = Uint8Array.from(atob(rawBase64), (c) => c.charCodeAt(0))
  let accountTypeName: string | null = null
  let data: Record<string, unknown> | null = null
  let parseError: string | undefined

  if (isCodamaV2(idl)) {
    const v2 = idl as unknown as CodamaV2IDL
    const account = v2Layout?.account ?? (input.accountType ? accountLayoutV2(v2, input.accountType)?.account : null) ?? detectAccountV2(rawBytes, v2)
    if (account) {
      accountTypeName = account.identifier
      try {
        data = decodeAccountV2(rawBytes, account, v2)
      } catch (err) {
        parseError = (err as Error).message
      }
    }
  } else if (detectIDLFormat(idl) === 'codama') {
    const codamaIdl = idl as CodamaIDL
    const layout = codamaLayout ?? (input.accountType ? getCodamaAccountLayout(codamaIdl, input.accountType) : null)
    if (layout) {
      accountTypeName = layout.account.name
      try {
        data = deserializeCodamaAccountData(rawBytes, layout.account.data, codamaIdl, layout.startOffset)
      } catch (err) {
        parseError = (err as Error).message
      }
    } else {
      const detected = await detectCodamaAccountType(rawBytes, codamaIdl)
      if (detected) {
        accountTypeName = detected.name
        try {
          data = deserializeCodamaAccountData(rawBytes, detected.data, codamaIdl, detected.startOffset)
        } catch (err) {
          parseError = (err as Error).message
        }
      }
    }
  } else {
    const anchorIdl = idl as AnchorIDL
    const account = anchorLayout?.account ?? (input.accountType ? getAnchorAccountLayout(anchorIdl, input.accountType)?.account : null)
    if (account) {
      accountTypeName = account.name
      try {
        data = deserializeAccountData(rawBytes, account, anchorIdl)
      } catch (err) {
        parseError = (err as Error).message
      }
    } else {
      const detected = await detectAccountType(rawBytes, anchorIdl)
      if (detected) {
        accountTypeName = detected.name
        try {
          data = deserializeAccountData(rawBytes, detected, anchorIdl)
        } catch (err) {
          parseError = (err as Error).message
        }
      }
    }
  }

  return { accountType: accountTypeName, data, parseError }
}

/**
 * Decodes a single already-known account address. Fills the gap between
 * `resolve.pda_state@1` (existence + lamports only, never decodes) and
 * `queryProgramAccounts`/`resolve.accounts_by_filter@1` (decodes, but only reachable
 * accounts can be found via a program-wide scan + memcmp filter — impossible for account
 * types that have a dynamic-length field, e.g. a `Vec<T>`, before the field a caller wants
 * to filter/read, since Solana's memcmp filter needs one fixed byte offset shared across
 * every scanned account, and a `Vec`'s length differs per account). When the address is
 * already known (e.g. a deterministic PDA), no scan or offset inference is needed — this
 * fetches it directly and reuses the same borsh decoder `queryProgramAccounts` uses.
 */
export async function fetchAndDecodeAccount(opts: {
  idl: AnchorIDL | CodamaIDL
  address: string
  rpcUrl: string
  accountType?: string
}): Promise<{ exists: boolean; accountType: string | null; data: Record<string, unknown> | null; parseError?: string }> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'getAccountInfo',
    params: [opts.address, { encoding: 'base64', commitment: 'confirmed' }],
  })
  const response = await rpcFetch(opts.rpcUrl, body, RPC_TIMEOUTS.accountInfo)
  if (!response.ok) throw new Error(`RPC request failed: HTTP ${response.status}`)

  const json = (await response.json()) as {
    result?: { value?: { data?: [string, string] | string } | null }
    error?: { message?: string }
  }
  if (json.error) throw new Error(json.error.message ?? 'RPC error')

  const value = json.result?.value
  if (!value?.data) return { exists: false, accountType: null, data: null }
  const rawBase64 = Array.isArray(value.data) ? value.data[0] : value.data

  const decoded = await decodeProgramAccount(rawBase64, opts.idl, { accountType: opts.accountType })
  return { exists: true, ...decoded }
}

export async function queryProgramAccounts(opts: {
  idl: AnchorIDL | CodamaIDL
  programId: string
  rpcUrl: string
  cluster: ResolvedCluster
  input: ProgramAccountsQuery
  /** Bounds on getProgramAccountsV2 auto-pagination; defaults suit interactive requests. */
  pagination?: V2PaginationLimits
}): Promise<ProgramAccountsQueryResult> {
  const input = normalizeProgramAccountsQuery(opts.input)
  const { rpcFilters, filtersApplied, anchorLayout, codamaLayout, v2Layout } = await buildProgramAccountFilters(opts.idl, input)

  const fetchPage = async (
    method: 'getProgramAccounts' | 'getProgramAccountsV2',
    page: { limit: number; paginationKey?: string | null } = { limit: input.limit, paginationKey: input.paginationKey },
  ): Promise<ProgramAccountsRpcResult> => {
    const config: Record<string, unknown> = {
      encoding: 'base64',
      withContext: true,
      commitment: 'confirmed',
      filters: rpcFilters,
    }

    if (method === 'getProgramAccountsV2') {
      config.limit = page.limit
      if (page.paginationKey) config.paginationKey = page.paginationKey
      if (input.changedSinceSlot != null) config.changedSinceSlot = input.changedSinceSlot
    }

    const response = await rpcFetch(
      opts.rpcUrl,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: [opts.programId, config],
      }),
      RPC_TIMEOUTS.programAccounts,
    )

    if (!response.ok) {
      throw new Error(`RPC request failed: HTTP ${response.status}`)
    }

    const json = (await response.json()) as {
      result?:
        | { context?: { slot?: number }; value?: RpcProgramAccount[] }
        | { context?: { slot?: number }; value?: { accounts?: RpcProgramAccount[]; paginationKey?: string | null } }
        | { accounts?: RpcProgramAccount[]; paginationKey?: string | null }
        | RpcProgramAccount[]
      error?: { message?: string }
    }

    if (json.error) {
      throw new Error(`RPC error: ${json.error.message ?? JSON.stringify(json.error)}`)
    }

    if (Array.isArray(json.result)) {
      return { slot: 0, accounts: json.result, paginationKey: null, method }
    }

    const result = json.result as any
    const slot = result?.context?.slot ?? 0
    if (Array.isArray(result?.value)) {
      return { slot, accounts: result.value, paginationKey: null, method }
    }
    if (result?.value && typeof result.value === 'object') {
      return {
        slot,
        accounts: result.value.accounts ?? [],
        paginationKey: result.value.paginationKey ?? null,
        method,
      }
    }
    return {
      slot,
      accounts: result?.accounts ?? [],
      paginationKey: result?.paginationKey ?? null,
      method,
    }
  }

  let rpcResult: ProgramAccountsRpcResult
  if (isHeliusRpcUrl(opts.rpcUrl) || input.paginationKey || input.changedSinceSlot != null) {
    rpcResult = await fetchPage('getProgramAccountsV2')
  } else {
    try {
      rpcResult = await fetchPage('getProgramAccounts')
    } catch (err) {
      const message = (err as Error).message
      if (!shouldRetryWithV2(message)) throw err
      rpcResult = await fetchPage('getProgramAccountsV2')
    }
  }

  let pages = 1
  let scanIncomplete = false
  if (rpcResult.method === 'getProgramAccountsV2') {
    const continued = await continueV2Pagination(rpcResult, input.limit, (page) => fetchPage('getProgramAccountsV2', page), opts.pagination)
    rpcResult = continued.result
    pages = continued.pages
    scanIncomplete = continued.scanIncomplete
  }

  const limited = rpcResult.accounts.slice(0, input.limit)
  // Plain getProgramAccounts returns every match at once; anything past `limit` is dropped
  // here and there is no cursor to resume from, so say so instead of cutting silently.
  const truncated = rpcResult.accounts.length > input.limit

  const accounts = []
  for (const item of limited) {
    const dataField = item.account.data
    const rawBase64 = Array.isArray(dataField) ? dataField[0] : typeof dataField === 'string' ? dataField : ''
    const decoded = rawBase64
      ? await decodeProgramAccount(rawBase64, opts.idl, input, anchorLayout, codamaLayout, v2Layout)
      : { accountType: null, data: null }

    accounts.push({
      address: item.pubkey,
      lamports: item.account.lamports ?? 0,
      owner: item.account.owner ?? '',
      executable: item.account.executable ?? false,
      rentEpoch: item.account.rentEpoch ?? 0,
      accountType: decoded.accountType,
      data: decoded.data,
      ...(input.includeRaw || decoded.parseError || decoded.accountType == null ? { raw: rawBase64 } : {}),
      ...(decoded.parseError ? { parseError: decoded.parseError } : {}),
    })
  }

  return {
    programId: opts.programId,
    cluster: opts.cluster,
    slot: rpcResult.slot,
    paginationKey: rpcResult.paginationKey,
    rpcMethod: rpcResult.method,
    rpcPages: pages,
    scanIncomplete,
    filtersApplied,
    count: accounts.length,
    truncated,
    ...(truncated ? { totalMatched: rpcResult.accounts.length } : {}),
    accounts,
  }
}
