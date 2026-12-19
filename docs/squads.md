# Squads Proposals

Orquestra can turn any instruction it builds into a **Squads v4 multisig proposal**. A
member signs one transaction that stores the instructions as a vault transaction, opens a
proposal and, optionally, casts the member's vote. The vault moves only after the
multisig's threshold approves and the proposal is executed in Squads. Orquestra never
signs.

The user guide is the site page `/docs/squads`
(`packages/frontend/src/content/docs/squads.md`). This file covers the internals.

## Surfaces

| Surface | Where | Notes |
|---|---|---|
| MCP `get_squads_multisig` | `routes/mcp.ts` | Members and permissions, threshold, time lock, next index, vault address and balance. Analytics tool id 18. |
| MCP `propose_to_squads` | `routes/mcp.ts` | Takes an unsigned tx (base58 default, or base64) or raw instructions. Returns one v0 member tx as base58 and base64. Analytics tool id 19. |
| Flow node `squads.propose@1` | `flow-engine/nodes/squads-propose.ts` | Output `instructions` go into `solana.compose_transaction@1` with `feePayer` = member. |
| `compose_transaction` `encoding: 'base58'` | `services/tx-builder.ts` | Adds `unsignedTransactionBase58`. `unsignedTransaction` stays base64. |
| Flow `squads-sol-transfer` | `docs/protocols/squads/flows/` | Proposes a SOL transfer from vault 0. |

## Service: `packages/worker/src/services/squads.ts`

- **PDAs:** vault `["multisig", multisig, "vault", u8]`, transaction
  `["multisig", multisig, "transaction", u64le]`, proposal
  `[..., "transaction", u64le, "proposal"]`.
- **Multisig decode:** Anchor `Multisig` layout from IDL 2.1.0. The discriminator and the
  owner (the Squads program) are both checked.
- **Inner message:** compiled with web3.js `compileToV0Message` (the vault is payer), then
  serialized in Squads' compact `TransactionMessage` format: `u8` small-vec lengths, and
  `u16` for instruction data. This is not Borsh. It mirrors `@sqds/multisig`
  `transactionMessageToMultisigTransactionMessageBytes` without lookup tables. The SDK is
  deliberately not a dependency (it pulls in web3.js v1 and beet).
- **Instructions:** `vault_transaction_create` (`ephemeral_signers = 0`), `proposal_create`
  and `proposal_approve`, with hardcoded Anchor discriminators. Creator and rent payer are
  both the member.
- **Guards:** the creator must be a member with Initiate permission (plus Vote when
  `autoApprove` is set). Every inner signer must be the vault. `autoApprove` and `draft`
  are mutually exclusive.
- **Inner preflight:** `simulateTransaction` with the vault as fee payer,
  `sigVerify: false` and `replaceRecentBlockhash: true`. A failure becomes a *warning*,
  not an error.
- `instructionsFromUnsignedTransaction` decompiles legacy and v0 transactions (no ALTs)
  and drops ComputeBudget instructions.

## Verification

- `packages/worker/tests/squads.test.ts`: the PDAs and all three instructions are
  **byte-identical** to `@sqds/multisig` 2.1.4 output for the same inputs. It also covers
  the multisig decode, the guards, tx decompile, and a full flow run (PDA, transfer,
  propose, compose to base58).
- On 2026-12-19 a live mainnet dry run against a real 2-of-5 multisig succeeded. Nothing
  was signed. The member transaction simulated successfully, and the logs showed
  `VaultTransactionCreate`, `ProposalCreate` and `ProposalApprove` all succeeding. The
  `squads-sol-transfer` flow ran end-to-end the same way.
- The tests also check a lookup table plus 2 ephemeral signers against the SDK
  (byte-identical), v1 input decode, and v1 composition in a flow.
- Not yet done: a real signed proposal on devnet that is then approved and executed in
  the Squads app (including a v1 one, which also tests wallet support).

## Size, lookup tables, ephemeral signers

- **Size:** `estimateMemberTransactionBytes` counts the v0 size by hand, because web3.js
  `serialize()` throws past 1232 bytes. `recommendedTxVersion` is `v0` up to 1232 bytes,
  else `v1` (4096). The flow template wires it into compose `txVersion`; MCP
  `txVersion: auto` does the same. Over 4096 bytes it warns: use lookup tables or split.
  The limits come from `tx-v1.ts` constants, so they follow the network (the 8 KB tx v2
  work is in `services/tx-v2/*`, behind a flag, on edgenet).
- **Inner preflight** runs as v0, or as v1 with maximum CU and loaded-data limits when
  the inner message is over 1232 bytes.
- **Lookup tables:** `encodeSquadsTransactionMessage(vault, ixs, tables)` uses web3.js
  `compileToV0Message(tables)`, so program ids stay static. The lookups are serialized in
  Squads' small-vec format. A missing table is an error here, unlike `compose_transaction`.
- **Ephemeral signers:** PDAs `["multisig", transactionPda, "ephemeral_signer", u8]`. The
  count is detected by probing indexes 0-15 against the inner signers, or given
  explicitly. They are tied to the transaction index.
- **Input decode:** `decodeUnsignedTransaction` uses the kit decoders for legacy, v0 and v1
  (v1 `instructionHeaders`/`instructionPayloads`), and resolves lookup-table accounts.
  Roles are message-wide, so the fee payer reads back as writable everywhere.
- **Execution:** the execute transaction carries the inner *accounts*, not the data. Large
  data does not affect it, but many accounts do, and lookup tables are the fix for that.

Mainnet dry run on 2026-12-19: a 2,560-byte v1 member transaction with about 2.2 KB of
inner instructions simulated successfully, and the inner preflight passed as v1.

## Limits

- Squads v4 only.
- One member transaction, at most 4096 bytes with v1.
- `transactionIndex` (and the ephemeral signers) are read at build time. A concurrent
  proposal makes the member transaction fail cleanly, and rebuilding fixes it.

## Rolling out

1. Deploy the worker (`bun run deploy:worker`) and the frontend.
2. Publish `docs/protocols/squads/flows/squads-sol-transfer.json` with `publish_flow`. It
   needs an ingest key and goes live immediately.
3. Sign one real devnet proposal end-to-end, then approve and execute it in the Squads app.
