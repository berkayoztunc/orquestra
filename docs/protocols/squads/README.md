# Squads v4 (SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf)

Flows that end in a Squads multisig **proposal** instead of a direct transaction. They use
the `squads.propose@1` node; see [../../squads.md](../../squads.md). No IDL project is
needed: the vault comes from `resolve.pda@1`, and the Squads instructions are built by the
node itself.

## `flows/`

| Slug | Inputs | What it proposes |
|---|---|---|
| `squads-sol-transfer` | `multisig`, `member`, `recipient`, `lamports`, `memo?`, `autoApprove?` | SOL transfer from vault 0 |
| `squads-create-proposal` | `multisig`, `member`, `transaction`, `memo?` (auto summary), `autoApprove?`, `maxTxVersion?` (v0) — vault index and encoding detected, inner simulation always strict | Any unsigned tx (vault as authority) → vault transaction + proposal; large ones via the transaction buffer as several ordered txs |

`squads-sol-transfer` compiled, passed `flow-lint`, and ran end-to-end on mainnet on
2026-12-19 against a real 2-of-5 multisig: the inner preflight and the member transaction
simulation both succeeded. Published 2026-12-19 (content hash `8353e34e…877b`) after a
successful production `simulate_flow`; verified with the public
`POST /flows/squads-sol-transfer/estimate`.

`squads-create-proposal` ran end-to-end on a local mainnet fork (surfpool, throwaway keys,
deployed Squads v4 program): legacy source tx → 2 v0 member txs via the buffer → second
member approved → executed. The buffer route was also run at ~2.9 KB and ~8 KB inner
messages, as v0 (4 and 9 txs) and v1 (1 and 3 txs), each executed successfully. Published
2026-12-19 after a successful production `simulate_flow` against a real 2-of-4 multisig.
