/**
 * `squads.propose@1` — wraps already-built instructions into a Squads v4 multisig
 * proposal. The inner instructions must use the multisig's VAULT PDA as their
 * signer/authority (derive it with `resolve.pda@1`, or pass in an unsigned
 * `transaction` built that way by any Orquestra tool). Output `instructions` go into
 * `solana.compose_transaction@1` with `feePayer` = the creator (a multisig member)
 * and `txVersion` = this node's `recommendedTxVersion`.
 *
 * Small proposals are one member transaction: vault_transaction_create +
 * proposal_create (+ proposal_approve). Large ones (over the packet limit) take the
 * Squads transaction-buffer route — buffer_create → buffer_extend… →
 * vault_transaction_create_from_buffer + proposal_create (+ approve) — and compose
 * packs them into several transactions that must land in order.
 *
 * The member signs; the vault only moves after the multisig's own threshold
 * approves and someone executes it in Squads.
 *
 * Effect 'read': fetches the multisig account (members, threshold, next
 * transaction index), lookup tables, free buffer slots, and by default simulates
 * the inner instructions as the vault. Thin wrapper over `services/squads.ts`.
 */

import { decodeUnsignedTransaction, describeProposal, proposeToSquads, type ProposeToSquadsResult } from '../../services/squads'
import type { FlowInstruction, NodeContext, NodeImplementation } from '../types'
import { registerNode } from '../node-registry'

interface SquadsProposeNodeInput {
  multisig: string
  creator: string
  /** Inner instructions (bare $refs, `?` allowed). Either this or `transaction`. */
  instructions?: (FlowInstruction | null | undefined)[]
  /** Unsigned legacy/v0/v1 transaction whose instructions the vault should run (e.g. a flow input). */
  transaction?: string
  /** Default: detected. */
  encoding?: 'base58' | 'base64'
  /** Default: detected from the instructions (the vault that signs them / pays the source tx). */
  vaultIndex?: number
  /** Default: a short summary of what the proposal runs. Pass "" for no memo. */
  memo?: string
  autoApprove?: boolean
  draft?: boolean
  simulateInner?: boolean
  failOnInnerSimulation?: boolean
  lookupTableAddresses?: string[]
  ephemeralSigners?: number
  maxTxVersion?: 'v0' | 'v1'
  strategy?: 'auto' | 'single' | 'buffer'
}

type SquadsProposeNodeOutput = ProposeToSquadsResult & { sourceTransactionVersion?: string }

const truthy = (v: unknown): boolean => v === true || v === 'true'
const optNumber = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Number(v))

const squadsProposeNode: NodeImplementation<SquadsProposeNodeInput, SquadsProposeNodeOutput> = {
  type: 'squads.propose',
  major: 1,
  effect: 'read',
  async run(input: SquadsProposeNodeInput, ctx: NodeContext): Promise<SquadsProposeNodeOutput> {
    // `?`-refs to instructions that don't exist resolve to null/undefined — drop them.
    const listed = (input.instructions ?? []).filter((ix): ix is FlowInstruction => Boolean(ix))
    const hasTx = typeof input.transaction === 'string' && input.transaction.trim() !== ''
    if (hasTx && listed.length > 0) throw new Error('squads.propose: pass `instructions` or `transaction`, not both')
    if (!hasTx && listed.length === 0) throw new Error('squads.propose: nothing to propose — pass `instructions` or `transaction`')

    const decoded = hasTx
      ? await decodeUnsignedTransaction(input.transaction!, input.encoding === 'base64' || input.encoding === 'base58' ? input.encoding : 'auto', ctx.rpcUrl)
      : undefined
    const inner = decoded ? decoded.instructions : listed

    const result = await proposeToSquads({
      multisig: input.multisig,
      creator: input.creator,
      instructions: inner,
      vaultIndex: optNumber(input.vaultIndex),
      vaultHint: decoded?.feePayer,
      memo: input.memo === undefined || input.memo === null ? describeProposal(inner) : input.memo || undefined,
      autoApprove: truthy(input.autoApprove),
      draft: truthy(input.draft),
      simulateInner: input.simulateInner === undefined ? undefined : truthy(input.simulateInner),
      failOnInnerSimulation: truthy(input.failOnInnerSimulation),
      lookupTableAddresses: [...(input.lookupTableAddresses ?? []), ...(decoded?.lookupTableAddresses ?? [])],
      ephemeralSigners: optNumber(input.ephemeralSigners),
      maxTxVersion: input.maxTxVersion === 'v0' || input.maxTxVersion === 'v1' ? input.maxTxVersion : undefined,
      strategy: input.strategy === 'single' || input.strategy === 'buffer' ? input.strategy : 'auto',
      txV1Disabled: ctx.txV1Disabled,
      rpcUrl: ctx.rpcUrl,
    })
    return decoded ? { ...result, sourceTransactionVersion: decoded.version } : result
  },
}

registerNode(squadsProposeNode as unknown as NodeImplementation)
