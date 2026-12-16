# ORE (oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv)

ORE is a Steel program and publishes no on-chain IDL (no PMP metadata, no Anchor IDL
account), so the IDL sync cannot keep it current. Its Orquestra project
(`6alwvs9936laepljczqumb`) holds a manually uploaded IDL, which fell behind the program
upgrade of 2026-12-04 and broke every ORE flow.

## `ore-idl.json`

Based on `regolith-labs/ore` `api/idl.json` 4.0.0, whose account layouts match mainnet
(Board 40, Config 232, Treasury 48, Miner 752, Round 952 bytes). Corrections:

| Instruction | Fix (source: `api/src/sdk.rs`, `api/src/instruction.rs`) |
|---|---|
| `deploy` | `treasury` (writable) after `round`; 12 accounts |
| `checkpoint` | `authority` and `automation` added; `board` writable; miner PDA by `authority` |
| `claimSol` | `board` writable |
| `claimOre` | `board` and `mint` writable; new `bps: u64` arg |
| `bury`, `newVar` | discriminators 24 and 19 |
| `automate` | `reload: u64` arg |
| `setAdmin` | removed (discriminant 15 is now `UpdateProtocolConfig`) |

`deploy`, `checkpoint`, `claimSol` and `claimOre` were verified on 2026-12-16 by building
them with `services/tx-builder.ts` from this file and simulating on mainnet. The other
instructions were not simulated.

## `flows/`

The five published ORE flows, rewritten without any `accounts_by_filter` scan: Board and
Miner are read from their PDAs with `resolve.account_data@1`, a missing miner fails with a
clear `logic.assert@1` message, and `entropyVar` is the entropy program PDA
`["var", board, 0u64]`. Slugs, inputs and outputs are unchanged, except that
`ore-claim-ore` gains an optional `bps` input (default `10000`, 100%). All five ran
successfully in the flow engine against this IDL on 2026-12-16.

## Rolling out

1. The project owner uploads `ore-idl.json` as a new version (project page, or
   `PUT /api/idl/6alwvs9936laepljczqumb`). Do not use `POST /api/ingest/idl`: it records the
   IDL as on-chain (`anchor`/`pmp`) and would drop the manual-IDL disclosure.
2. Simulate each flow (`simulate_flow`), then publish it (`publish_flow`, ingest key).
