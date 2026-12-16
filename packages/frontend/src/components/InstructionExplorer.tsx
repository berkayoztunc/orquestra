import { useState } from 'react'
import { useToast } from '../components/Toast'
import { buildTransaction } from '../api/client'
import { type IdlKind, type FixedPointMeta, decimalToRaw, dateToTicks, isIntegerType, toIntegerString } from '../lib/codama-v2-input'

interface FieldInfo {
  name: string
  type: string
  isDefinedType?: boolean
  nestedFields?: FieldInfo[] | null
}

interface ArgInfo {
  name: string
  type: string
  isDefinedType?: boolean
  definedTypeName?: string | null
  fields?: FieldInfo[] | null
  // ── Codama v2 (additive) ──
  docs?: string[]
  required?: boolean
  serialized?: boolean
  source?: 'data' | 'extraArgument'
  defaultValue?: string | null
  resolver?: { name: string } | null
  label?: string | null
  valueLabels?: Array<{ label: string; value: unknown }> | null
  unit?: string | null
  fixedPoint?: FixedPointMeta | null
  dateTime?: { ticksPerSecond: number } | null
  duration?: { ticksPerSecond: number } | null
}

interface AccountItem {
  name: string
  isMut: boolean
  isSigner: boolean
  isOptional: boolean
  // ── Codama v2 (additive) ──
  signer?: boolean | 'either'
  docs?: string[]
  default?: string | null
  autoFilled?: boolean
  resolver?: { name: string } | null
}

interface InstructionItem {
  name: string
  docs?: string[]
  accountCount: number
  argCount: number
  accounts: AccountItem[]
  args: ArgInfo[]
  // ── Codama v2 (additive) ──
  returnData?: string | null
  remainingAccounts?: Array<{ name: string; isOptional: boolean; isSigner: boolean | 'either'; isWritable: boolean }>
  intent?: string | null
  status?: { lifecycle: string; message: string } | null
}

interface InstructionExplorerProps {
  projectId: string
  instructions: InstructionItem[]
  programId: string
  idlKind?: IdlKind
}

function ensureDocs(docs: any): string[] {
  if (Array.isArray(docs)) return docs.filter((d) => typeof d === 'string')
  return []
}

function parseFieldValue(val: string, type: string): any {
  if (type.includes('u') || type.includes('i') || type.includes('f')) return Number(val) || 0
  if (type === 'bool') return val === 'true'
  return val
}

/**
 * Codama v2 argument input → API value. The API takes raw integers: fixed-point amounts are
 * converted from the human decimal exactly, large integers are sent as strings, dates as ticks.
 * Returns undefined when an optional argument is left empty (the IDL default then applies).
 */
function parseV2Value(arg: { type: string; required?: boolean; fixedPoint?: FixedPointMeta | null; dateTime?: { ticksPerSecond: number } | null }, raw: string, rawMode: boolean): any {
  const val = raw.trim()
  if (val === '') {
    if (arg.required === false) return undefined
    throw new Error('is required')
  }
  if (arg.fixedPoint && !rawMode) return decimalToRaw(val, arg.fixedPoint)
  if (arg.dateTime) return dateToTicks(val, arg.dateTime.ticksPerSecond)
  const base = arg.type.replace(/^Option<(.+)>$/, '$1')
  if (base !== arg.type && (val === 'null' || val === 'none')) return null
  if (isIntegerType(base) || arg.fixedPoint) return toIntegerString(val)
  if (base === 'f32' || base === 'f64') {
    const n = Number(val)
    if (!Number.isFinite(n)) throw new Error(`"${val}" is not a number`)
    return n
  }
  if (base === 'bool') return val === 'true' || val === '1'
  if (/^[[{]/.test(val) || val === 'null') {
    try {
      return JSON.parse(val)
    } catch {
      throw new Error('is not valid JSON')
    }
  }
  return val
}

/** Short human hints for a Codama v2 argument (units, fixed point, defaults, resolvers). */
function argHints(arg: ArgInfo): string[] {
  const hints: string[] = []
  if (arg.source === 'extraArgument') hints.push('extra argument — not serialized')
  if (arg.fixedPoint) hints.push(`fixed-point: ${arg.fixedPoint.base === 10 ? `${arg.fixedPoint.scale} decimals` : `scale ${arg.fixedPoint.scale}, base ${arg.fixedPoint.base}`}${arg.fixedPoint.unit ? ` ${arg.fixedPoint.unit}` : ''}`)
  else if (arg.unit) hints.push(`unit: ${arg.unit}`)
  if (arg.dateTime) hints.push('date/time (ISO date or raw ticks)')
  if (arg.duration) hints.push(`duration in ticks (${arg.duration.ticksPerSecond}/s)`)
  if (arg.defaultValue) hints.push(`default: ${arg.defaultValue}`)
  if (arg.resolver) hints.push(`custom resolver "${arg.resolver.name}" — enter it yourself`)
  if (arg.valueLabels?.length) hints.push(arg.valueLabels.map((l) => `${typeof l.value === 'object' ? JSON.stringify(l.value) : String(l.value)} = ${l.label}`).join(', '))
  return hints
}

function isStructuredType(type: string): boolean {
  return /^(Vec<|Option<.*[<{[]|\[|\(|HashMap<|HashSet<|\{)/.test(type) || /<.*>/.test(type.replace(/^Option<(.+)>$/, '$1'))
}

// ── Single accordion card ────────────────────────────────────────────────────
function InstructionCard({
  ix,
  projectId,
  idlKind,
}: {
  ix: InstructionItem
  projectId: string
  idlKind: IdlKind
}): JSX.Element {
  const isV2 = idlKind === 'codama-v2'
  const [open, setOpen] = useState(false)
  const [accountValues, setAccountValues] = useState<Record<string, string>>({})
  const [argValues, setArgValues] = useState<Record<string, string>>({})
  const [rawMode, setRawMode] = useState<Record<string, boolean>>({})
  const [remainingValues, setRemainingValues] = useState<Record<string, string>>({})
  const [feePayer, setFeePayer] = useState('')
  const [result, setResult] = useState<any>(null)
  const [isBuilding, setIsBuilding] = useState(false)
  const { showToast } = useToast()

  const apiBase = import.meta.env.VITE_WORKER_URL || 'https://api.orquestra.dev'
  const endpoint = `/api/${projectId}/instructions/${ix.name}/build`
  const shortEndpoint = `/${ix.name}/build`

  /** Request body pieces. `strict` throws on invalid input (build); otherwise invalid values are skipped (cURL preview). */
  const buildRequestParts = (strict: boolean) => {
    const parsedArgs: Record<string, any> = {}
    for (const arg of ix.args) {
      if (isV2) {
        // Codama v2: nested values are typed as JSON in a single input; no per-field split.
        try {
          const v = parseV2Value(arg, argValues[arg.name] || '', !!rawMode[arg.name])
          if (v !== undefined) parsedArgs[arg.name] = v
        } catch (e: any) {
          if (strict) throw new Error(`Argument "${arg.name}" ${e.message}`)
        }
        continue
      }
      if (arg.isDefinedType && arg.fields) {
        const structObj: Record<string, any> = {}
        for (const field of arg.fields) {
          structObj[field.name] = parseFieldValue(argValues[`${arg.name}.${field.name}`] || '', field.type)
        }
        parsedArgs[arg.name] = structObj
      } else {
        parsedArgs[arg.name] = parseFieldValue(argValues[arg.name] || '', arg.type)
      }
    }
    const accounts = Object.fromEntries(Object.entries(accountValues).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, v.trim()]))
    const namedRemainingAccounts: Record<string, string[]> = {}
    for (const group of ix.remainingAccounts ?? []) {
      const list = (remainingValues[group.name] || '').split(/[\s,]+/).filter(Boolean)
      if (list.length || !group.isOptional) namedRemainingAccounts[group.name] = list
    }
    return { accounts, args: parsedArgs, namedRemainingAccounts }
  }

  const handleBuild = async () => {
    setIsBuilding(true)
    try {
      const parts = buildRequestParts(true)
      const data = await buildTransaction(projectId, ix.name, {
        accounts: parts.accounts,
        args: parts.args,
        feePayer,
        ...(isV2 && Object.keys(parts.namedRemainingAccounts).length ? { namedRemainingAccounts: parts.namedRemainingAccounts } : {}),
      })
      setResult(data)
      showToast('Transaction built successfully', 'success')
    } catch (err: any) {
      const details = err.response?.data?.details
      showToast(
        (Array.isArray(details) ? details.join(', ') : details) || err.response?.data?.error || err.message || 'Build failed',
        'error',
      )
    } finally {
      setIsBuilding(false)
    }
  }

  const generateCurlSnippet = (): string => {
    const parts = buildRequestParts(false)
    const payload: Record<string, unknown> = { accounts: isV2 ? parts.accounts : accountValues, args: parts.args, feePayer }
    if (isV2 && Object.keys(parts.namedRemainingAccounts).length) payload.namedRemainingAccounts = parts.namedRemainingAccounts
    const body = JSON.stringify(payload, null, 2)
    return `curl -X POST ${apiBase}${endpoint} \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'`
  }

  const handleToggle = () => {
    setOpen((v) => !v)
    if (open) {
      setResult(null)
    }
  }

  const docs = ensureDocs(ix.docs)

  return (
    <div className={`transition-colors duration-200 overflow-hidden bg-bg1 ${open ? 'border border-border-medium' : 'border border-border-low hover:border-border-medium'}`}>
      {/* ── Accordion Header ── */}
      <button
        onClick={handleToggle}
        className="w-full flex items-center gap-3 px-5 py-4 text-left bg-bg1 hover:bg-sand-100 transition-colors"
      >
        {/* POST badge */}
        <span className="flex-shrink-0 font-mono text-[11px] font-bold px-2.5 py-1 bg-[#b75000]/10 text-[#b75000] border border-[#b75000]/20 tracking-wide">
          POST
        </span>

        {/* Endpoint path */}
        <span className="flex-shrink-0 text-xs font-mono text-sand-1100 hidden sm:block truncate max-w-[220px]">
          {shortEndpoint}
        </span>

        {/* Instruction name */}
        <span className="font-mono font-semibold text-sm text-sand-1600 truncate flex-1">
          {ix.name}
        </span>

        {/* Badges: accounts & args */}
        <div className="flex items-center gap-2 flex-shrink-0">
          {ix.status && ix.status.lifecycle !== 'live' && (
            <span className="text-[11px] text-[#b75000] bg-[#b75000]/10 border border-[#b75000]/20 px-2 py-0.5 font-mono" title={ix.status.message || undefined}>
              {ix.status.lifecycle}
            </span>
          )}
          {ix.accountCount > 0 && (
            <span className="text-[11px] text-sand-1100 bg-sand-100 px-2 py-0.5 font-mono">
              {ix.accountCount} acct
            </span>
          )}
          {ix.argCount > 0 && (
            <span className="text-[11px] text-sand-1100 bg-sand-100 px-2 py-0.5 font-mono">
              {ix.argCount} args
            </span>
          )}
        </div>

        {/* Short doc */}
        {docs[0] && (
          <span className="hidden lg:block text-xs text-sand-1100 flex-shrink-0 max-w-[200px] truncate">
            {docs[0]}
          </span>
        )}

        {/* Chevron */}
        <svg
          className={`w-4 h-4 text-sand-1100 flex-shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* ── Expanded Body ── */}
      {open && (
        <div className="border-t border-border-low">
          {docs.length > 0 && (
            <div className="px-5 py-3 bg-sand-50">
              <p className="text-sm text-sand-1200">{docs.join(' ')}</p>
            </div>
          )}
          {(ix.intent || (ix.status && ix.status.lifecycle !== 'live') || ix.returnData) && (
            <div className="px-5 py-3 bg-sand-50 border-t border-border-low space-y-1 text-xs text-sand-1200">
              {ix.status && ix.status.lifecycle !== 'live' && (
                <p><span className="font-semibold text-[#b75000]">Status: {ix.status.lifecycle}</span>{ix.status.message ? ` — ${ix.status.message}` : ''}</p>
              )}
              {ix.intent && <p><span className="font-semibold">Intent:</span> <span className="font-mono">{ix.intent}</span></p>}
              {ix.returnData && <p><span className="font-semibold">Returns:</span> <span className="font-mono">{ix.returnData}</span> (shown when simulated)</p>}
            </div>
          )}

          <div className="flex flex-col lg:flex-row">

            {/* ── LEFT: Parameter Schema ── */}
            <div className="lg:w-[45%] p-5 space-y-5 bg-sand-50 border-r border-border-low">
              {/* Endpoint + copy */}
              <div className="flex items-center gap-2 p-2.5 bg-sand-100 border border-border-low">
                <span className="text-[11px] font-bold text-[#b75000] font-mono bg-[#b75000]/10 px-2 py-0.5 flex-shrink-0">POST</span>
                <code className="text-xs font-mono text-sand-1500 truncate flex-1">{apiBase}{endpoint}</code>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(`${apiBase}${endpoint}`)
                    showToast('Endpoint copied', 'success')
                  }}
                  className="flex-shrink-0 text-sand-1100 hover:text-sand-1600 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
                  aria-label="Copy endpoint URL"
                  title="Copy endpoint"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                  </svg>
                </button>
              </div>

              <h4 className="font-mono text-[11px] uppercase tracking-[0.12em] text-sand-1100">Parameters</h4>

              {/* Accounts schema */}
              {ix.accounts.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-sand-1100 mb-2 flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-sand-400 inline-block" />
                    Accounts
                  </p>
                  <div className="overflow-hidden bg-bg1 border border-border-low">
                    {ix.accounts.map((acc) => (
                      <div key={acc.name} className="flex items-center justify-between px-3 py-2.5 border-b border-border-low last:border-0">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-sm text-sand-1600 truncate">{acc.name}</span>
                          {acc.isOptional && (
                            <span className="text-[10px] text-sand-1100 bg-sand-100 border border-border-low px-1.5">optional</span>
                          )}
                          {acc.default && (
                            <span className="text-[10px] text-sand-1100 bg-sand-100 border border-border-low px-1.5 truncate max-w-[160px]" title={`Filled automatically: ${acc.default}`}>auto</span>
                          )}
                          {acc.resolver && (
                            <span className="text-[10px] text-[#b75000] bg-[#b75000]/10 px-1.5" title={`Computed by the program's custom resolver "${acc.resolver.name}" — enter it yourself`}>resolver</span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          <span className="font-mono text-[11px] text-sand-1100 bg-sand-100 border border-border-low px-1.5 py-0.5">pubkey</span>
                          {acc.isSigner && (
                            <span className="text-[11px] font-semibold text-[#b75000] bg-[#b75000]/10 border border-[#b75000]/20 px-1.5 py-0.5" title={acc.signer === 'either' ? 'Signer unless it is a PDA' : 'Signer required'}>
                              {acc.signer === 'either' ? 'signer?' : 'signer'}
                            </span>
                          )}
                          {acc.isMut && (
                            <span className="text-[11px] font-semibold text-sand-1500 bg-sand-100 border border-border-low px-1.5 py-0.5" title="Writable">
                              mut
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Args schema */}
              {ix.args.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-sand-1100 mb-2 flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-sand-1600 inline-block" />
                    Arguments
                  </p>
                  <div className="overflow-hidden bg-bg1 border border-border-low">
                    {ix.args.map((arg) => (
                      <div key={arg.name}>
                        <div className="flex items-center justify-between px-3 py-2.5 border-b border-border-low">
                          <span className="font-mono text-sm text-sand-1600">
                            {arg.name}
                            {arg.required === false && <span className="ml-2 text-[10px] text-sand-1100 bg-sand-100 border border-border-low px-1.5">optional</span>}
                          </span>
                          <span className="font-mono text-[11px] text-sand-1600 bg-sand-100 border border-border-low px-2 py-0.5">
                            {arg.definedTypeName || arg.type}
                          </span>
                        </div>
                        {isV2 && argHints(arg).length > 0 && (
                          <p className="px-3 py-1.5 text-[11px] text-sand-1100 border-b border-border-low bg-sand-50">{argHints(arg).join(' · ')}</p>
                        )}
                        {arg.isDefinedType && arg.fields && arg.fields.length > 0 && (
                          <div className="bg-sand-50">
                            {arg.fields.map((field) => (
                              <div key={field.name} className="flex items-center justify-between px-5 py-2 border-b border-border-low last:border-0">
                                <span className="font-mono text-xs text-sand-1200">↳ {field.name}</span>
                                <span className="text-[11px] font-mono text-sand-1100 bg-sand-100 px-1.5 py-0.5">
                                  {field.type}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {ix.accounts.length === 0 && ix.args.length === 0 && (
                <p className="text-xs text-sand-1100 italic">No parameters required</p>
              )}

              {/* cURL example */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-sand-1100">cURL Example</p>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(generateCurlSnippet())
                      showToast('cURL copied to clipboard', 'success')
                    }}
                    className="flex items-center gap-1.5 text-[11px] text-sand-1100 hover:text-sand-1600 transition-colors"
                  >
                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                    </svg>
                    Copy
                  </button>
                </div>
                <pre className="text-[11px] font-mono text-sand-1200 bg-sand-50 border border-border-low p-3 whitespace-pre-wrap leading-relaxed overflow-x-auto">{generateCurlSnippet()}</pre>
              </div>
            </div>

            {/* ── RIGHT: Try It Out ── */}
            <div className="lg:flex-1 p-5 space-y-5">
              <h4 className="font-mono text-[11px] uppercase tracking-[0.12em] text-sand-1100">Try it out</h4>

              {/* Account inputs */}
              {ix.accounts.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-sand-1200 mb-2">Accounts</p>
                  {ix.accounts.map((acc) => (
                    <div key={acc.name} className="space-y-1">
                      <label className="flex items-center gap-2 text-xs font-mono text-sand-1200">
                        {acc.name}
                        {!acc.isOptional && !acc.default && !acc.autoFilled && <span className="text-[#b75000]">*</span>}
                        {acc.isSigner && (
                          <span className="text-[10px] text-[#b75000] bg-[#b75000]/10 px-1.5">signer</span>
                        )}
                        {acc.isMut && (
                          <span className="text-[10px] text-sand-1500 bg-sand-100 px-1.5">mut</span>
                        )}
                      </label>
                      <input
                        type="text"
                        value={accountValues[acc.name] || ''}
                        onChange={(e) => setAccountValues({ ...accountValues, [acc.name]: e.target.value })}
                        placeholder={acc.default ? `(auto: ${acc.default}) Public key...` : `${acc.isOptional ? '(optional) ' : ''}Public key...`}
                        className="input w-full text-sm font-mono"
                      />
                    </div>
                  ))}
                </div>
              )}

              {/* Arg inputs */}
              {ix.args.length > 0 && (
                <div className="space-y-3">
                  <p className="text-xs font-semibold text-sand-1200 mb-2">Arguments</p>
                  {ix.args.map((arg) => {
                    if (isV2) {
                      const hints = argHints(arg)
                      const structured = isStructuredType(arg.type) || !!arg.isDefinedType
                      return (
                        <div key={arg.name} className="space-y-1">
                          <label className="flex flex-wrap items-center gap-1 text-xs font-mono text-sand-1200">
                            {arg.label || arg.name}
                            <span className="text-sand-1100">({arg.definedTypeName || arg.type})</span>
                            {arg.required !== false && <span className="text-[#b75000]">*</span>}
                            {arg.fixedPoint && (
                              <button
                                type="button"
                                onClick={() => setRawMode({ ...rawMode, [arg.name]: !rawMode[arg.name] })}
                                className="ml-auto text-[10px] text-sand-1100 border border-border-low px-1.5 hover:text-sand-1600"
                                title="Switch between a decimal amount and the raw integer sent to the program"
                              >
                                {rawMode[arg.name] ? 'raw integer' : `decimal${arg.fixedPoint.unit ? ` ${arg.fixedPoint.unit}` : ''}`}
                              </button>
                            )}
                          </label>
                          <input
                            type="text"
                            value={argValues[arg.name] || ''}
                            onChange={(e) => setArgValues({ ...argValues, [arg.name]: e.target.value })}
                            placeholder={
                              arg.fixedPoint && !rawMode[arg.name]
                                ? `e.g. 1.5${arg.fixedPoint.unit ? ` ${arg.fixedPoint.unit}` : ''}`
                                : structured
                                  ? 'JSON value, e.g. {"variant": …} or [ … ]'
                                  : arg.required === false
                                    ? '(optional) leave empty for the default'
                                    : `${arg.type} value...`
                            }
                            className="input w-full text-sm font-mono"
                          />
                          {hints.length > 0 && <p className="text-[11px] text-sand-1100">{hints.join(' · ')}</p>}
                        </div>
                      )
                    }
                    if (arg.isDefinedType && arg.fields && arg.fields.length > 0) {
                      return (
                        <div key={arg.name} className="overflow-hidden bg-sand-50 border border-border-low">
                          <div className="px-3 py-2 bg-sand-100 border-b border-border-low">
                            <span className="text-xs font-mono text-sand-1600 font-semibold">{arg.name}</span>
                            <span className="text-[11px] text-sand-1100 ml-2">({arg.definedTypeName || arg.type})</span>
                          </div>
                          <div className="p-3 space-y-2">
                            {arg.fields.map((field) => {
                              const fieldKey = `${arg.name}.${field.name}`
                              return (
                                <div key={fieldKey} className="space-y-1">
                                  <label className="text-xs font-mono text-sand-1200">
                                    {field.name}
                                    <span className="text-sand-1100 ml-1">({field.type})</span>
                                  </label>
                                  <input
                                    type="text"
                                    value={argValues[fieldKey] || ''}
                                    onChange={(e) => setArgValues({ ...argValues, [fieldKey]: e.target.value })}
                                    placeholder={`${field.type} value...`}
                                    className="input w-full text-sm font-mono"
                                  />
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )
                    }
                    return (
                      <div key={arg.name} className="space-y-1">
                        <label className="text-xs font-mono text-sand-1200">
                          {arg.name}
                          <span className="text-sand-1100 ml-1">({arg.type})</span>
                          <span className="text-[#b75000] ml-0.5">*</span>
                        </label>
                        <input
                          type="text"
                          value={argValues[arg.name] || ''}
                          onChange={(e) => setArgValues({ ...argValues, [arg.name]: e.target.value })}
                          placeholder={`${arg.type} value...`}
                          className="input w-full text-sm font-mono"
                        />
                      </div>
                    )
                  })}
                </div>
              )}

              {/* Named remaining accounts (Codama v2) */}
              {isV2 && (ix.remainingAccounts ?? []).length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-sand-1200 mb-2">Remaining accounts</p>
                  {(ix.remainingAccounts ?? []).map((group) => (
                    <div key={group.name} className="space-y-1">
                      <label className="flex items-center gap-2 text-xs font-mono text-sand-1200">
                        {group.name}
                        {!group.isOptional && <span className="text-[#b75000]">*</span>}
                        {group.isSigner && <span className="text-[10px] text-[#b75000] bg-[#b75000]/10 px-1.5">signer</span>}
                        {group.isWritable && <span className="text-[10px] text-sand-1500 bg-sand-100 px-1.5">mut</span>}
                      </label>
                      <input
                        type="text"
                        value={remainingValues[group.name] || ''}
                        onChange={(e) => setRemainingValues({ ...remainingValues, [group.name]: e.target.value })}
                        placeholder="Public keys, separated by commas"
                        className="input w-full text-sm font-mono"
                      />
                    </div>
                  ))}
                </div>
              )}

              {/* Fee payer */}
              <div className="space-y-1">
                <label className="text-xs font-mono text-sand-1200">
                  feePayer
                  <span className="text-[#b75000] ml-0.5">*</span>
                </label>
                <input
                  type="text"
                  value={feePayer}
                  onChange={(e) => setFeePayer(e.target.value)}
                  placeholder="Your wallet public key..."
                  className="input w-full text-sm font-mono"
                />
              </div>

              {/* Actions */}
              <div className="flex gap-3 pt-1">
                <button
                  onClick={handleBuild}
                  disabled={isBuilding}
                  className="btn-primary flex-1"
                >
                  {isBuilding ? (
                    <span className="flex items-center justify-center gap-2">
                      <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                      </svg>
                      Building...
                    </span>
                  ) : (
                    'Execute'
                  )}
                </button>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(generateCurlSnippet())
                    showToast('cURL copied to clipboard', 'success')
                  }}
                  className="btn-secondary px-3"
                  aria-label="Copy cURL command"
                  title="Copy cURL"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                  </svg>
                </button>
              </div>

              {/* Result */}
              {result && (
                <div className="border border-border-medium bg-sand-50 overflow-hidden">
                  <div className="flex items-center justify-between px-4 py-2.5 border-b border-border-low">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] font-bold text-sand-1600 bg-sand-100 border border-border-medium px-2 py-0.5">
                        200 OK
                      </span>
                      <span className="text-xs text-sand-1100">{result.intent || 'Transaction built'}</span>
                    </div>
                    <button
                      onClick={() => {
                        navigator.clipboard.writeText(JSON.stringify(result, null, 2))
                        showToast('Copied to clipboard', 'success')
                      }}
                      className="text-xs text-sand-1200 hover:text-sand-1600 transition-colors"
                    >
                      Copy JSON
                    </button>
                  </div>
                  <pre className="p-4 text-xs font-mono text-sand-1500 whitespace-pre-wrap max-h-[300px] overflow-y-auto w-full">
                    {JSON.stringify(result, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Main explorer ────────────────────────────────────────────────────────────
export default function InstructionExplorer({
  projectId,
  instructions,
  idlKind = 'anchor',
}: InstructionExplorerProps): JSX.Element {
  if (instructions.length === 0) {
    return (
      <div className="card-static p-8 text-center">
        <p className="text-sand-1200">No instructions defined in this IDL</p>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {instructions.map((ix) => (
        <InstructionCard key={ix.name} ix={ix} projectId={projectId} idlKind={idlKind} />
      ))}
    </div>
  )
}
