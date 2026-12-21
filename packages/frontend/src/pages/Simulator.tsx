import { useState } from 'react'
import type { ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { AlertTriangle, Check, Copy, Loader2, Play } from 'lucide-react'
import { explainTransaction, type ExplainResult, type ExplainedInstruction, type ExplainRiskLevel } from '../api/client'
import { PageShell } from '@/ui/PageShell'
import { buttonClassName } from '@/ui/Button'
import { cn } from '@/ui/cn'

// Unsigned demo transactions (fee payer: a public exchange hot wallet, so the simulation has funds).
// The blockhash is stale on purpose: the explain endpoint simulates with replaceRecentBlockhash.
const SAMPLES: Array<{ label: string; tx: string }> = [
  {
    label: 'Send 0.01 SOL',
    tx: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQACBEjAG1BZAFRV2dywxrzs3LT7Wy6rwamoK1c5K6qkDwTmAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEDBkZv5SEXMv/srbpyw5vnvIzlu8X3EmssQ5s6QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQECAgAFAhAnAAADAgABDAIAAACAlpgAAAAAAAA=',
  },
  {
    label: 'Send 6 SOL',
    tx: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQACBEjAG1BZAFRV2dywxrzs3LT7Wy6rwamoK1c5K6qkDwTmAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEDBkZv5SEXMv/srbpyw5vnvIzlu8X3EmssQ5s6QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQECAgAFAhAnAAADAgABDAIAAAAAvKBlAQAAAAA=',
  },
]

const NETWORKS = ['mainnet-beta', 'devnet', 'testnet'] as const
type Network = (typeof NETWORKS)[number]

const KNOWN_MINTS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU': 'USDC',
  So11111111111111111111111111111111111111112: 'wSOL',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
}

const REASON_TEXT: Record<string, string> = {
  rpc_cooling_down: 'RPC is rate-limited, try again in a minute',
  rpc_rate_limited: 'RPC rate-limited the request',
  rpc_budget: 'skipped (RPC budget)',
  pre_state_failed: 'could not read the accounts',
  simulation_failed: 'unavailable, the simulation failed',
  simulation_error: 'RPC error, try again',
  no_accounts_returned: 'RPC returned no account states',
  invalid_params: 'RPC rejected the parameters',
  diff_rate_limited: 'limit reached (60/min)',
  diff_error: 'could not be computed',
  not_requested: 'turned off',
}

const RISK: Record<ExplainRiskLevel, { label: string; className: string }> = {
  low: { label: 'Low risk', className: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-600' },
  medium: { label: 'Medium risk', className: 'border-amber-500/60 bg-amber-500/10 text-amber-600' },
  high: { label: 'High risk', className: 'border-red-500/60 bg-red-500/10 text-red-600' },
  unknown: { label: 'Risk unknown', className: 'border-border-medium bg-sand-100 text-sand-1400' },
}

function short(addr: string): string {
  return addr.length > 13 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr
}

function lamportsToSol(lamports: string): string {
  const v = BigInt(lamports)
  const neg = v < 0n
  const abs = neg ? -v : v
  const frac = (abs % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${abs / 1_000_000_000n}${frac ? `.${frac}` : ''}`
}

function signOf(value: string): -1 | 0 | 1 {
  if (value.trim().startsWith('-')) return -1
  return /^0*(\.0*)?$/.test(value.trim()) ? 0 : 1
}

function Address({ value }: { value: string }): JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      title={value}
      onClick={() => {
        void navigator.clipboard?.writeText(value)
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
      }}
      className="group inline-flex items-center gap-1 font-mono text-sand-1600 hover:underline"
    >
      {short(value)}
      {copied ? (
        <Check className="h-3 w-3 text-emerald-600" aria-hidden="true" />
      ) : (
        <Copy className="h-3 w-3 text-sand-1000 opacity-0 group-hover:opacity-100" aria-hidden="true" />
      )}
    </button>
  )
}

function Amount({ value, unit }: { value: string | null; unit: string }): JSX.Element {
  if (value === null) return <span className="text-sand-1200">unknown</span>
  const s = signOf(value)
  return (
    <span className={cn('font-mono tabular-nums', s < 0 && 'text-red-600', s > 0 && 'text-emerald-600', s === 0 && 'text-sand-1200')}>
      {s > 0 ? '+' : ''}
      {value} {unit}
    </span>
  )
}

/** One line per instruction: a sentence for common ones, else its arguments. */
function describe(ix: ExplainedInstruction): ReactNode {
  const a = ix.args ?? {}
  const acc = (name: string) => ix.accounts.find((x) => x.name === name)?.pubkey
  if (ix.name === 'transfer' && a.lamports !== undefined && acc('from')) {
    return (
      <>
        {lamportsToSol(String(a.lamports))} SOL from <Address value={acc('from')!} /> to <Address value={acc('to') ?? ''} />
      </>
    )
  }
  if (ix.name === 'setComputeUnitLimit' && a.units !== undefined) return `limit ${Number(a.units).toLocaleString()} compute units`
  if (ix.name === 'setComputeUnitPrice' && a.microLamports !== undefined) return `priority fee ${String(a.microLamports)} µlamports / CU`
  const entries = Object.entries(a)
  if (!entries.length) return ix.decoded ? null : 'could not decode'
  return entries
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ')
}

/** A report row: label on the left, content on the right. */
function Row({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div className="grid gap-2 border-t border-border-low px-5 py-4 first:border-t-0 sm:grid-cols-[160px_1fr] sm:gap-6">
      <div className="text-sm text-sand-1200">{label}</div>
      <div className="min-w-0 text-sm text-sand-1600">{children}</div>
    </div>
  )
}

function headline(result: ExplainResult): string {
  const bc = result.balanceChanges
  const parts: string[] = []
  const out = bc?.sol.find((c) => c.isFeePayer && signOf(c.netDeltaSol) < 0)
  if (out) parts.push(`sends ${out.netDeltaSol.slice(1)} SOL`)
  for (const t of bc?.tokens ?? []) {
    if (!t.ownerIsSigner || !t.uiDelta) continue
    const sym = KNOWN_MINTS[t.mint] ?? 'tokens'
    if (signOf(t.uiDelta) < 0) parts.push(`sends ${t.uiDelta.slice(1)} ${sym}`)
    else if (signOf(t.uiDelta) > 0) parts.push(`receives ${t.uiDelta} ${sym}`)
  }
  const n = result.instructions.length
  return parts.length ? `Transaction ${parts.join(', ')}.` : `Transaction with ${n} instruction${n === 1 ? '' : 's'}.`
}

function Report({ result }: { result: ExplainResult }): JSX.Element {
  const sim = result.simulation
  const bc = result.balanceChanges
  const sol = bc?.sol.filter((c) => c.netDeltaLamports !== '0') ?? []
  const tokens = bc?.tokens.filter((t) => t.rawDelta !== '0') ?? []
  const inner = new Map<number, ExplainedInstruction[]>()
  for (const i of result.innerInstructions ?? []) inner.set(i.index, [...(inner.get(i.index) ?? []), i])
  const notes = [
    ...result.risk.signals.filter((s) => s.severity !== 'info').map((s) => ({ key: s.code, high: s.severity === 'high', text: s.message })),
    ...[...result.warnings, ...(bc?.warnings ?? [])].map((w) => ({ key: w.code, high: w.severity === 'critical', text: w.message })),
  ].filter((n, k, all) => all.findIndex((x) => x.text === n.text) === k)
  const simText = !sim.ran ? `not run${sim.unavailableReason ? ` (${REASON_TEXT[sim.unavailableReason] ?? sim.unavailableReason})` : ''}` : sim.success ? 'succeeds' : 'fails'

  return (
    <article className="border border-border-low bg-bg1">
      {/* Summary */}
      <header className="space-y-3 border-b border-border-low px-5 py-5">
        <div className="flex flex-wrap items-center gap-3">
          <span className={cn('border px-2 py-0.5 text-xs font-medium uppercase tracking-[0.1em]', RISK[result.risk.level].className)}>
            {RISK[result.risk.level].label}
          </span>
          <h2 className="text-xl font-medium text-sand-1600">{headline(result)}</h2>
        </div>
        {result.signingWarning ? <p className="text-sm text-sand-1600">{result.signingWarning}</p> : null}
        <p className="text-sm text-sand-1200">
          Simulation <span className={cn(sim.ran && (sim.success ? 'text-emerald-600' : 'text-red-600'))}>{simText}</span>
          {' · '}fee {lamportsToSol(result.estimatedFeeLamports)} SOL
          {sim.unitsConsumed !== null ? ` · ${sim.unitsConsumed.toLocaleString()} CU` : ''}
          {' · '}
          {/^(legacy|v\d+)$/.test(String(result.version)) ? String(result.version) : `v${result.version}`}
          {' · '}
          {result.requiredSigners.length} signer{result.requiredSigners.length === 1 ? '' : 's'}
        </p>
      </header>

      {sim.ran && !sim.success ? (
        <Row label="Error">
          <span className="text-red-600">
            {result.decodedError ? `${result.decodedError.name} (${result.decodedError.code})` : JSON.stringify(sim.err)}
          </span>
          {result.decodedError?.msg ? <span className="text-sand-1200"> · {result.decodedError.msg}</span> : null}
          {result.decodedErrorContext?.instructionIndex != null ? (
            <span className="text-sand-1200"> · in step {result.decodedErrorContext.instructionIndex + 1}{result.decodedErrorContext.viaCpi ? ' (inner call)' : ''}</span>
          ) : null}
        </Row>
      ) : null}

      <Row label="Balance changes">
        {!bc ? (
          <span className="text-sand-1200">{REASON_TEXT[result.balanceChangesUnavailableReason ?? ''] ?? 'not available'}</span>
        ) : !sol.length && !tokens.length && !bc.createdAccounts.length && !bc.closedAccounts.length && !bc.ownerChanges.length ? (
          <span className="text-sand-1200">none besides the fee</span>
        ) : (
          <table className="w-full">
            <tbody>
              {sol.map((c) => (
                <tr key={`s-${c.address}`}>
                  <td className="py-1 pr-4"><Address value={c.address} />{c.isSigner ? <span className="ml-2 text-sand-1200">you</span> : null}</td>
                  <td className="py-1 text-right"><Amount value={c.netDeltaSol} unit="SOL" /></td>
                </tr>
              ))}
              {tokens.map((t) => (
                <tr key={`t-${t.address}`}>
                  <td className="py-1 pr-4"><Address value={t.owner} />{t.ownerIsSigner ? <span className="ml-2 text-sand-1200">you</span> : null}</td>
                  <td className="py-1 text-right"><Amount value={t.uiDelta ?? t.rawDelta} unit={KNOWN_MINTS[t.mint] ?? short(t.mint)} /></td>
                </tr>
              ))}
              {bc.createdAccounts.map((a) => (
                <tr key={`c-${a.address}`}>
                  <td className="py-1 pr-4"><Address value={a.address} /> <span className="text-sand-1200">created</span></td>
                  <td className="py-1 text-right font-mono text-sand-1200">{lamportsToSol(a.lamports)} SOL rent</td>
                </tr>
              ))}
              {bc.closedAccounts.map((a) => (
                <tr key={`x-${a.address}`}>
                  <td className="py-1 pr-4"><Address value={a.address} /> <span className="text-sand-1200">closed</span></td>
                  <td className="py-1 text-right font-mono text-sand-1200">{lamportsToSol(a.lamports)} SOL released</td>
                </tr>
              ))}
              {bc.ownerChanges.map((a) => (
                <tr key={`o-${a.address}`}>
                  <td className="py-1 pr-4"><Address value={a.address} /> <span className="text-red-600">new owner</span></td>
                  <td className="py-1 text-right"><Address value={a.to} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Row>

      <Row label="Steps">
        <ol className="space-y-2">
          {result.instructions.map((ix) => (
            <li key={ix.index}>
              <Step ix={ix} n={`${ix.index + 1}.`} />
              {(inner.get(ix.index) ?? []).map((i, k) => (
                <div key={k} className="mt-1 border-l border-border-medium pl-3" style={{ marginLeft: `${Math.max(1, (i.stackHeight ?? 2) - 1) * 12}px` }}>
                  <Step ix={i} n="↳" />
                </div>
              ))}
            </li>
          ))}
        </ol>
      </Row>

      {notes.length ? (
        <Row label="Notes">
          <ul className="space-y-1">
            {notes.map((n, k) => (
              <li key={k} className={cn(n.high && 'text-red-600')}>{n.text}</li>
            ))}
          </ul>
        </Row>
      ) : null}

      <details className="border-t border-border-low">
        <summary className="cursor-pointer px-5 py-3 text-sm text-sand-1200 hover:text-sand-1600">Technical details: programs, logs, raw JSON</summary>
        <div className="space-y-4 px-5 pb-5 text-sm">
          <ul className="space-y-1">
            {result.programs.map((p) => (
              <li key={p.programId} className="flex flex-wrap gap-2">
                <span className="text-sand-1600">{p.programName ?? 'Unknown program'}</span>
                <Address value={p.programId} />
                <span className="text-sand-1200">
                  {p.source === 'builtin' ? 'built-in' : p.source === 'idl' ? `IDL${p.idlSource ? ` (${p.idlSource})` : ''}` : 'no IDL'}
                  {p.nameTrust === 'unverified' ? ', unverified' : ''}
                  {p.vetting ? `, Explorer: ${p.vetting.status}` : ''}
                </span>
              </li>
            ))}
          </ul>
          {sim.logs.length ? (
            <pre className="max-h-72 overflow-auto bg-sand-50 p-3 font-mono text-xs leading-5 text-sand-1600">{sim.logs.join('\n')}</pre>
          ) : null}
          <pre className="max-h-96 overflow-auto bg-sand-50 p-3 font-mono text-xs leading-5 text-sand-1600">{JSON.stringify(result, null, 2)}</pre>
        </div>
      </details>
    </article>
  )
}

function Step({ ix, n }: { ix: ExplainedInstruction; n: string }): JSX.Element {
  const detail = describe(ix)
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <span className="w-5 shrink-0 font-mono text-sand-1200">{n}</span>
      <span className="font-medium">{ix.programName ?? <Address value={ix.programId} />}</span>
      <span className="font-mono text-sand-1400">{ix.name ?? 'unknown'}</span>
      {ix.nameTrust === 'unverified' ? <span className="text-amber-600">(unverified IDL)</span> : null}
      {detail ? <span className="min-w-0 break-all text-sand-1200">— {detail}</span> : null}
    </div>
  )
}

export default function Simulator(): JSX.Element {
  const [params] = useSearchParams()
  const [tx, setTx] = useState(() => params.get('tx') ?? '')
  const [network, setNetwork] = useState<Network>(() => {
    const n = params.get('network')
    return (NETWORKS as readonly string[]).includes(n ?? '') ? (n as Network) : 'mainnet-beta'
  })
  const [includeDiffs, setIncludeDiffs] = useState(true)
  const [vetPrograms, setVetPrograms] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ExplainResult | null>(null)

  async function run(input = tx, net = network): Promise<void> {
    const value = input.trim()
    if (!value || loading) return
    setLoading(true)
    setError(null)
    const res = await explainTransaction({ serializedTransaction: value, network: net, includeDiffs, vetPrograms })
    setLoading(false)
    if (res.ok) setResult(res.data)
    else {
      setResult(null)
      setError(res.error)
    }
  }

  return (
    <div className="px-6 py-10 sm:px-8 sm:py-12">
      <PageShell
        eyebrow="Tools"
        title="Transaction Simulator"
        description="See what an unsigned Solana transaction will do before anyone signs it. Nothing is signed or sent."
      >
        <section className="border border-border-low bg-bg1" aria-label="Transaction input">
          <textarea
            aria-label="Transaction (base64, base58 or JSON)"
            value={tx}
            onChange={(e) => setTx(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void run()
            }}
            rows={4}
            spellCheck={false}
            placeholder="Paste a transaction: base64, base58, or a transaction JSON object"
            className="block w-full resize-y border-0 bg-transparent p-4 font-mono text-sm leading-6 text-sand-1600 placeholder:text-sand-1000 focus:outline-none"
          />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border-low px-4 py-3 text-sm text-sand-1400">
            <select
              aria-label="Network"
              value={network}
              onChange={(e) => setNetwork(e.target.value as Network)}
              className="h-9 border border-border-low bg-bg1 px-2 text-sm text-sand-1600"
            >
              {NETWORKS.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={includeDiffs} onChange={(e) => setIncludeDiffs(e.target.checked)} />
              Balance changes
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={vetPrograms} onChange={(e) => setVetPrograms(e.target.checked)} />
              Explorer check
            </label>
            <span className="flex items-center gap-2">
              Examples:
              {SAMPLES.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  onClick={() => {
                    setTx(s.tx)
                    setNetwork('mainnet-beta')
                    void run(s.tx, 'mainnet-beta')
                  }}
                  className="text-sand-1600 underline decoration-border-medium underline-offset-4 hover:decoration-sand-1600"
                >
                  {s.label}
                </button>
              ))}
            </span>
            <button type="button" onClick={() => void run()} disabled={!tx.trim() || loading} className={buttonClassName({ className: 'ml-auto' })}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
              {loading ? 'Simulating…' : 'Simulate'}
            </button>
          </div>
        </section>

        {error ? (
          <p role="alert" className="flex items-center gap-2 border border-red-500/50 bg-red-500/5 px-4 py-3 text-sm text-red-600">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        ) : null}

        {result ? <Report result={result} /> : null}
      </PageShell>
    </div>
  )
}
