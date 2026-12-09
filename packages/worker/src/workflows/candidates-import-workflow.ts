import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from 'cloudflare:workers'
import { processCandidates, type SyncEnv } from '../services/idl-sync'
import { buildBackgroundRpcUrlList } from '../utils/solana-rpc'
import { recordWorkflowInstance } from '../services/workflow-registry'
import { generateId } from '../utils/id'
import { hibernateEvery } from '../utils/workflow-helpers'
import { finalizeSyncRunFailed } from '../services/sync-runs'
import { sendWorkflowReport } from '../services/telegram'
import { backgroundAi } from '../utils/ai-flags'

const TAG = '[candidates-import-workflow]'

/**
 * Candidates per durable step. Each candidate costs ~2-4 subrequests (RPC
 * fetch + ownership check + D1 writes). The Workflows engine can pack
 * several fast consecutive steps into ONE Worker invocation, and the
 * 1000-subrequest limit accumulates across them — so chunks are kept small
 * and a periodic step.sleep forces hibernation (= fresh invocation budget).
 */
const CHUNK = 100

/**
 * Chunks between forced hibernations. Worst-case cost is 4 subrequests/candidate
 * (see comment above) — 3 chunks × 100 = 300 candidates × 4 = 1200, already over
 * the 1000-subrequest budget, which is what actually tripped "Too many API
 * requests by single Worker invocation" on real runs. 2 chunks × 100 × 4 = 800
 * keeps a safety margin even at worst case.
 */
const CHUNKS_PER_BREATHER = 2

/** Chunks per instance (~6k candidates) — keeps step count far below limits. */
const MAX_CHUNKS = 60

/** Safety valve on self-continuation depth (60 × 6k = 360k candidates max). */
const MAX_ROUNDS = 60

/**
 * Consecutive RPC-rate-limited chunks to sleep through before giving up on
 * this run. Each pause sleeps max(60 s, Retry-After) doubled per pause (60 s,
 * 120 s, 240 s). After that the quota is assumed drained (e.g. monthly
 * credits), the run ends WITHOUT a continuation, and the next cron retries.
 */
const MAX_RPC_PAUSES = 3
const RPC_PAUSE_MAX_SEC = 15 * 60

type Env = SyncEnv & {
  CANDIDATES_IMPORT_WORKFLOW: any
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
}

export type CandidatesImportParams = {
  trigger?: string
  /**
   * 'import'     — process pending candidates + due no_idl rechecks (hourly cron)
   * 'full-sweep' — walk the ENTIRE candidate pool ignoring recheck_after
   *                (weekly "all IDL" scan)
   */
  mode?: 'import' | 'full-sweep'
  /** Continuation round (0 = first instance of a run) */
  round?: number
  /** Sweep marker: rows last checked before this ISO timestamp are due */
  sweepStart?: string
}

export class CandidatesImportWorkflow extends WorkflowEntrypoint<Env, CandidatesImportParams> {
  async run(event: WorkflowEvent<CandidatesImportParams>, step: WorkflowStep) {
    const trigger = event.payload?.trigger ?? 'cron'
    const mode = event.payload?.mode ?? 'import'
    const round = event.payload?.round ?? 0
    // For full sweeps the marker is fixed on round 0 and carried through
    // continuations, so each row is visited exactly once per sweep.
    const sweepStart =
      mode === 'full-sweep'
        ? event.payload?.sweepStart ?? new Date().toISOString().replace('T', ' ').slice(0, 19)
        : undefined

    const startedAt = Date.now()
    console.log(`${TAG} started (trigger=${trigger}, mode=${mode}, round=${round})`)

    const runId = await step.do(
      'init run',
      { timeout: '15 seconds', retries: { limit: 2, delay: 3000, backoff: 'exponential' } },
      async () => {
        const runId = generateId()
        await this.env.DB
          .prepare(
            "INSERT INTO sync_runs (id, started_at, trigger, status) VALUES (?, CURRENT_TIMESTAMP, ?, 'running')",
          )
          .bind(runId, mode === 'full-sweep' ? 'full-sweep' : 'import')
          .run()
        return runId
      },
    )

    let checked = 0
    let imported = 0
    let queueEmpty = false
    let rpcPauses = 0
    let rpcExhausted = false

    try {
      for (let i = 0; i < MAX_CHUNKS; i++) {
        const result = await step.do(
          `${mode} chunk ${i + 1} of ${MAX_CHUNKS} (round ${round})`,
          { timeout: '5 minutes', retries: { limit: 2, delay: 15000, backoff: 'exponential' } },
          async () => {
            const rpcUrls = buildBackgroundRpcUrlList(this.env)
            const r = await processCandidates(
              this.env.DB,
              rpcUrls,
              backgroundAi(this.env),
              Date.now(), // fresh wall clock per step — the step timeout is the limit
              0,
              CHUNK,
              sweepStart ? { sweepBefore: sweepStart } : undefined,
              this.env.HELIUS_API_KEY,
            )
            return { checked: r.checked, imported: r.imported, rpcRateLimitedRetryAfterSec: r.rpcRateLimitedRetryAfterSec ?? null }
          },
        )

        checked += result.checked
        imported += result.imported

        // RPC out of quota: candidates not reached were left untouched, so
        // sleep and retry rather than read the short chunk as an empty queue.
        if (result.rpcRateLimitedRetryAfterSec != null) {
          rpcPauses++
          if (rpcPauses > MAX_RPC_PAUSES) {
            rpcExhausted = true
            console.warn(`${TAG} RPC still rate limited after ${MAX_RPC_PAUSES} pauses — ending run`)
            break
          }
          const pauseSec = Math.min(
            RPC_PAUSE_MAX_SEC,
            Math.max(60, result.rpcRateLimitedRetryAfterSec) * 2 ** (rpcPauses - 1),
          )
          console.warn(`${TAG} RPC rate limited — pausing ${pauseSec}s (pause ${rpcPauses}/${MAX_RPC_PAUSES})`)
          await step.sleep(`rpc cooldown after chunk ${i + 1}`, `${pauseSec} seconds`)
          continue
        }
        rpcPauses = 0

        if (result.checked === 0) {
          queueEmpty = true
          break
        }

        // Hibernate periodically so the next chunks get a fresh Worker
        // invocation (resets the per-invocation subrequest counter).
        await hibernateEvery(step, i + 1, CHUNKS_PER_BREATHER, `chunk ${i + 1}`)
      }
    } catch (err) {
      // Best-effort: never leave the sync_runs row stuck at 'running'.
      await step.do(
        'finalize run (failed)',
        { timeout: '15 seconds', retries: { limit: 3, delay: 3000, backoff: 'exponential' } },
        async () => finalizeSyncRunFailed(this.env.DB, runId, {
          total_checked: 0,
          total_programs: 0,
          candidates_checked: checked,
          candidates_imported: imported,
        }),
      )
      await sendWorkflowReport(this.env, {
        workflow: 'candidates-import',
        trigger,
        instanceId: event.instanceId,
        startedAt,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }

    await step.do(
      'finalize run',
      { timeout: '15 seconds', retries: { limit: 3, delay: 3000, backoff: 'exponential' } },
      async () => {
        await this.env.DB
          .prepare(
            `UPDATE sync_runs
             SET completed_at = CURRENT_TIMESTAMP, status = 'complete',
                 total_checked = 0, total_programs = 0,
                 candidates_checked = ?, candidates_imported = ?
             WHERE id = ?`,
          )
          .bind(checked, imported, runId)
          .run()
      },
    )

    // Self-continue while work remains — each instance stays small and durable.
    const willContinue = !queueEmpty && !rpcExhausted && round < MAX_ROUNDS
    if (willContinue) {
      await step.do(
        'spawn continuation',
        { timeout: '30 seconds', retries: { limit: 2, delay: 5000, backoff: 'exponential' } },
        async () => {
          const params: CandidatesImportParams = {
            trigger: 'continuation',
            mode,
            round: round + 1,
            sweepStart,
          }
          const instance = await this.env.CANDIDATES_IMPORT_WORKFLOW.create({ params })
          await recordWorkflowInstance(this.env.DB, {
            instanceId: instance.id,
            workflow: 'candidates-import',
            trigger: 'continuation',
            params,
          })
          console.log(`${TAG} continuation spawned (round ${round + 1}, instance ${instance.id})`)
        },
      )
    }

    const summary = { runId, mode, round, checked, imported, queueEmpty, rpcRateLimited: rpcExhausted }
    console.log(`${TAG} complete`, summary)
    // Only the final instance of a logical run reports — continuation rounds
    // stay silent (see willContinue above).
    if (!willContinue) {
      await sendWorkflowReport(this.env, { workflow: 'candidates-import', trigger, instanceId: event.instanceId, startedAt, ok: true, result: summary })
    }
    return summary
  }
}
