# Squads v4 (SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf)

Flows that end in a Squads multisig **proposal** instead of a direct transaction. They use
the `squads.propose@1` node; see [../../squads.md](../../squads.md). No IDL project is
needed: the vault comes from `resolve.pda@1`, and the Squads instructions are built by the
node itself.

## `flows/`

| Slug | Inputs | What it proposes |
|---|---|---|
| `squads-sol-transfer` | `multisig`, `member`, `recipient`, `lamports`, `memo?`, `autoApprove?` | SOL transfer from vault 0 |

`squads-sol-transfer` compiled, passed `flow-lint`, and ran end-to-end on mainnet on
2026-12-19 against a real 2-of-5 multisig: the inner preflight and the member transaction
simulation both succeeded. It is **not published yet**, because it needs the worker deploy
that adds `squads.propose@1`.
