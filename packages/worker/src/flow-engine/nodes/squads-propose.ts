/**
 * `squads.propose@1` — wraps already-built instructions into a Squads v4 multisig
 * proposal. The inner instructions must use the multisig's VAULT PDA as their
 * signer/authority (derive it with this node's `vault` output, or pass it in as
 * a flow input). Output `instructions` = [vault_transaction_create,
 * proposal_create, (proposal_approve)] — feed them into
 * `solana.compose_transaction@1` with `feePayer` = the creator (a multisig
 * member). The member signs; the vault only moves after the multisig's own
 * threshold approves and someone executes it in Squads.
 *
 * Output `recommendedTxVersion` ('v0' up to 1232 bytes, else 'v1' up to 4096) can be
 * wired straight into compose_transaction's `txVersion`, so big proposals just work.
 *
 * Effect 'read': fetches the multisig account (members, threshold, next
 * transaction index), any lookup tables, and by default simulates the inner
 * instructions as the vault.
 * Thin wrapper over `services/squads.ts`.
 */

import { proposeToSquads, type ProposeToSquadsResult } from '../../services/squads'
import type { FlowInstruction, NodeContext, NodeImplementation } from '../types'
import { registerNode } from '../node-registry'

export interface SquadsProposeNodeInput {
  multisig: string
  creator: string
  instructions: (FlowInstruction | null | undefined)[]
  vaultIndex?: number
  memo?: string
  autoApprove?: boolean
  draft?: boolean
  simulateInner?: boolean
  lookupTableAddresses?: string[]
  ephemeralSigners?: number
}

const squadsProposeNode: NodeImplementation<SquadsProposeNodeInput, ProposeToSquadsResult> = {
  type: 'squads.propose',
  major: 1,
  effect: 'read',
  async run(input: SquadsProposeNodeInput, ctx: NodeContext): Promise<ProposeToSquadsResult> {
    return proposeToSquads({
      multisig: input.multisig,
      creator: input.creator,
      // `?`-refs to instructions that don't exist resolve to null/undefined — drop them.
      instructions: (input.instructions ?? []).filter((ix): ix is FlowInstruction => Boolean(ix)),
      vaultIndex: input.vaultIndex === undefined ? undefined : Number(input.vaultIndex),
      memo: input.memo,
      autoApprove: input.autoApprove === true || (input.autoApprove as unknown) === 'true',
      draft: input.draft === true || (input.draft as unknown) === 'true',
      simulateInner: input.simulateInner,
      lookupTableAddresses: input.lookupTableAddresses,
      ephemeralSigners: input.ephemeralSigners === undefined ? undefined : Number(input.ephemeralSigners),
      txV1Disabled: ctx.txV1Disabled,
      rpcUrl: ctx.rpcUrl,
    })
  },
}

registerNode(squadsProposeNode as unknown as NodeImplementation)
