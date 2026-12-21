Simulate a transaction you already have, or explain it before anyone signs it. Neither endpoint needs a wallet, a signature or an API key.

`POST /api/tx/simulate` runs a raw preflight and returns logs, compute units and, on request, balance changes. `POST /api/tx/explain` also decodes every instruction, names the programs, decodes the error and scores the risk.

The same explainer runs in the browser at [orquestra.dev/simulator](https://orquestra.dev/simulator) and for agents as the `explain_transaction` MCP tool ([MCP Server](/docs/mcp)).

## Which endpoint

| Need | Use |
| --- | --- |
| Does this transaction succeed, and how many compute units does it use? | `POST /api/tx/simulate` |
| Same, plus what SOL and tokens move | `POST /api/tx/simulate` with `includeDiffs: true` |
| What does each instruction do, who must sign, and is it risky? | `POST /api/tx/explain` |
| Simulate an instruction Orquestra builds from an IDL | `simulate: true` on the build endpoint ([Build transactions](/docs/api/build)) |

Both endpoints read `network` and `rpcUrl` the same way as the rest of the API: a named cluster (default `mainnet-beta`) or an allowlisted HTTPS RPC. See [REST API](/docs/api) for the allowlist and the shared error format.

## Simulate

```text
POST https://api.orquestra.dev/api/tx/simulate
```

Sends the transaction to the RPC's `simulateTransaction` with `sigVerify: false`, so unsigned transactions work. The blockhash is replaced at simulation time (`replaceRecentBlockhash: true`), so a transaction whose `recentBlockhash` has expired still simulates. Pass `"replaceRecentBlockhash": false` to check the blockhash as well.

### Body

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `serializedTransaction` | string | — | Required. Wire bytes of a legacy, v0 or v1 transaction. Signed or unsigned. |
| `encoding` | `"base64"` \| `"base58"` | `"base64"` | How `serializedTransaction` is encoded. No auto-detection here. |
| `network` | string | `"mainnet-beta"` | `mainnet-beta`, `devnet`, `testnet`, or an allowlisted HTTPS RPC URL. |
| `rpcUrl` | string | — | Allowlisted HTTPS RPC URL. Takes precedence over `network`. |
| `includeDiffs` | boolean | `false` | Also return [balance changes](#balance-changes). Counts against the diff budget. |
| `replaceRecentBlockhash` | boolean | `true` | `false` simulates with the transaction's own blockhash, so an expired one fails with `BlockhashNotFound`. |

### Example

```bash
curl -X POST https://api.orquestra.dev/api/tx/simulate \
  -H "Content-Type: application/json" \
  -d '{
    "serializedTransaction": "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA...",
    "encoding": "base64",
    "network": "devnet",
    "includeDiffs": true
  }'
```

### Response

```json
{
  "success": true,
  "computeUnits": 6153,
  "logs": [
    "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]",
    "Program log: Memo (len 5): \"hello\"",
    "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr consumed 6153 of 200000 compute units",
    "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success"
  ],
  "err": null,
  "balanceChanges": {
    "feeLamports": "5000",
    "feeExact": true,
    "sol": [
      {
        "address": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
        "preLamports": "1250000000",
        "postLamports": "1249995000",
        "deltaLamports": "-5000",
        "netDeltaLamports": "0",
        "netDeltaSol": "0",
        "isSigner": true,
        "isFeePayer": true
      }
    ],
    "tokens": [],
    "createdAccounts": [],
    "closedAccounts": [],
    "ownerChanges": [],
    "truncated": false,
    "approximate": false,
    "slotGap": 0,
    "preSlot": 331204117,
    "simulationSlot": 331204117,
    "warnings": []
  }
}
```

| Field | Description |
| --- | --- |
| `success` | `true` when `err` is `null`. |
| `computeUnits` | Compute units the simulation consumed, as reported by the RPC (`unitsConsumed`); includes built-in programs such as System. |
| `logs` | Program logs from the RPC. Empty when the RPC call itself failed. |
| `err` | The RPC's transaction error (for example `{"InstructionError":[0,{"Custom":6001}]}`), or a plain message string when the RPC call failed. |
| `balanceChanges` | Only with `includeDiffs: true`. `null` when no diff could be made. |
| `balanceChangesUnavailableReason` | Only when `balanceChanges` is `null`. See [Why a diff is missing](#why-a-diff-is-missing). |

`success: false` always means the **transaction** failed. When the RPC itself fails (timeout, JSON-RPC error, rate limit) you get an HTTP error instead — see below. `/api/tx/simulate` does not decode program errors; use `/api/tx/explain` for that.

### Errors

| Status | `code` | When |
| --- | --- | --- |
| 400 | — | Body is not JSON, `serializedTransaction` is missing, or `encoding` is not `base64`/`base58`. |
| 400 | `RPC_URL_NOT_ALLOWED` | `rpcUrl` or a URL `network` is not on the allowlist. |
| 400 | `INVALID_TRANSACTION` | `serializedTransaction` is not valid in the given `encoding`, or does not decode to a transaction-sized byte string. |
| 429 | — | Over 30 requests per minute (see [Rate limits](#rate-limits)). |
| 502 | `RPC_ERROR` | The RPC could not run the simulation (timeout, JSON-RPC error). Retry, or pass another `rpcUrl`. |
| 503 | `RPC_RATE_LIMITED` | The RPC is rate-limiting. Retry after `retryAfter` seconds. |
| 500 | — | Anything else. |

## Explain

```text
POST https://api.orquestra.dev/api/tx/explain
```

Decodes the transaction, labels every instruction, simulates it with balance changes and inner instructions, decodes the error if it fails, and returns risk signals plus a `signingWarning` to show before asking for a signature.

### Accepted input

- **Legacy, v0 and v1** wire transactions, signed or unsigned.
- **v0 with address lookup tables.** The tables are read from the chosen network in one batched `getMultipleAccounts` call. A missing table or index is a 400.
- **A web3.js-style transaction object**, as plain JSON or as base58/base64 of that JSON: `{ "feePayer", "recentBlockhash", "instructions": [{ "programId", "keys": [{ "pubkey", "isSigner", "isWritable" }], "data" }] }`. It is compiled to an unsigned legacy transaction and the response says `"encoding": "json"`. `data` may be a base58 or base64 string, a byte array, or a Node `Buffer` JSON (`{ "type": "Buffer", "data": [...] }`). `recentBlockhash` is optional.

With `encoding: "auto"`, text that contains a character outside the base58 alphabet is read as base64; otherwise base58 is tried first, then base64. Text that starts with `{` is always read as a transaction object.

Limits: at most 8192 characters of text, 4096 bytes of transaction, 64 instructions and 8 lookup tables. At most 256 inner instructions are labelled.

### Body

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `serializedTransaction` | string | — | Required. Wire transaction or transaction object (see above). |
| `encoding` | `"auto"` \| `"base64"` \| `"base58"` | `"auto"` | How the text is encoded. |
| `network` | string | `"mainnet-beta"` | `mainnet-beta`, `devnet`, `testnet`, or an allowlisted HTTPS RPC URL. |
| `rpcUrl` | string | — | Allowlisted HTTPS RPC URL. Takes precedence over `network`. |
| `includeSimulation` | boolean | `true` | Simulate the transaction. `false` decodes only: no RPC call except lookup tables. |
| `includeDiffs` | boolean | `true` | Compute [balance changes](#balance-changes). Ignored when `includeSimulation` is `false`. Counts against the diff budget. |
| `vetPrograms` | boolean | `false` | Look up each non-built-in program in Solana Explorer (verified build, upgrade authority, security.txt, IDL). At most 5 programs, 5-second overall deadline; the rest are marked `skipped`. Not run with a custom RPC URL. |

The simulation uses `sigVerify: false` and `replaceRecentBlockhash: true`, so a stale blockhash does not make it fail.

### Example

```bash
curl -X POST https://api.orquestra.dev/api/tx/explain \
  -H "Content-Type: application/json" \
  -d '{
    "serializedTransaction": "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA...",
    "network": "mainnet-beta"
  }'
```

### Response

A 6 SOL transfer from the fee payer. Nothing is dangerous, but the amount is over the 5 SOL threshold, so the risk is `medium` and `signingWarning` is set.

```json
{
  "version": "legacy",
  "encoding": "base64",
  "feePayer": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  "recentBlockhash": "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N",
  "numSignatures": 1,
  "hasSignatures": false,
  "requiredSigners": [],
  "lookupTableAddresses": [],
  "computeBudget": {},
  "estimatedFeeLamports": "5000",
  "instructions": [
    {
      "index": 0,
      "programId": "11111111111111111111111111111111",
      "programName": "System Program",
      "name": "transfer",
      "decoded": true,
      "decoder": "builtin",
      "nameTrust": "builtin",
      "args": { "lamports": "6000000000" },
      "accounts": [
        { "name": "from", "pubkey": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", "isSigner": true, "isWritable": true },
        { "name": "to", "pubkey": "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "isSigner": false, "isWritable": true }
      ],
      "dataBase64": "AgAAAAC8oGUBAAAA"
    }
  ],
  "innerInstructions": [],
  "cpiPrograms": null,
  "programs": [
    { "programId": "11111111111111111111111111111111", "programName": "System Program", "source": "builtin", "nameTrust": "builtin" }
  ],
  "simulation": {
    "ran": true,
    "success": true,
    "err": null,
    "logs": [
      "Program 11111111111111111111111111111111 invoke [1]",
      "Program 11111111111111111111111111111111 success"
    ],
    "unitsConsumed": 150
  },
  "balanceChanges": {
    "feeLamports": "5000",
    "feeExact": true,
    "sol": [
      {
        "address": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
        "preLamports": "8000000000",
        "postLamports": "1999995000",
        "deltaLamports": "-6000005000",
        "netDeltaLamports": "-6000000000",
        "netDeltaSol": "-6",
        "isSigner": true,
        "isFeePayer": true
      },
      {
        "address": "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
        "preLamports": "1000000000",
        "postLamports": "7000000000",
        "deltaLamports": "6000000000",
        "netDeltaLamports": "6000000000",
        "netDeltaSol": "6",
        "isSigner": false,
        "isFeePayer": false
      }
    ],
    "tokens": [],
    "createdAccounts": [],
    "closedAccounts": [],
    "ownerChanges": [],
    "truncated": false,
    "approximate": false,
    "slotGap": 0,
    "preSlot": 331204117,
    "simulationSlot": 331204117,
    "warnings": [
      {
        "code": "high_value_outflow",
        "severity": "warning",
        "message": "High value: this transaction sends 6 SOL out of your wallet (threshold: 5 SOL, fee excluded)."
      }
    ]
  },
  "decodedError": null,
  "decodedErrorContext": null,
  "risk": {
    "level": "medium",
    "signals": [
      {
        "code": "high_value_outflow",
        "severity": "medium",
        "message": "High value: this transaction sends 6 SOL out of your wallet (threshold: 5 SOL, fee excluded)."
      }
    ]
  },
  "warnings": [
    {
      "code": "high_value_outflow",
      "severity": "warning",
      "message": "High value: this transaction sends 6 SOL out of your wallet (threshold: 5 SOL, fee excluded)."
    }
  ],
  "signingWarning": "⚠️ High value: this transaction sends 6 SOL out of your wallet (threshold: 5 SOL, fee excluded)."
}
```

### Top-level fields

| Field | Description |
| --- | --- |
| `version` | `legacy`, `v0` or `v1`. |
| `encoding` | How the input was read: `base64`, `base58` or `json`. |
| `feePayer`, `recentBlockhash` | From the message. |
| `numSignatures`, `hasSignatures` | Signature slots, and whether any slot is already filled. |
| `requiredSigners` | Signers other than the fee payer. |
| `lookupTableAddresses` | v0 lookup tables used by the transaction. |
| `computeBudget` | Only the values that are set: `computeUnitLimit`, `computeUnitPriceMicroLamports`, `priorityFeeLamports` (v1 total), `loadedAccountsDataSizeLimit`, `heapSize`. |
| `estimatedFeeLamports` | 5000 lamports per signature plus the priority fee, computed locally. |
| `instructions` | Top-level instructions, in order. |
| `innerInstructions` | CPI instructions from the simulation, or `null` when the RPC did not return them. |
| `cpiPrograms` | When `innerInstructions` is `null`: programs called via CPI, read from `invoke [N]` log lines (`instructionIndex`, `programId`, `depth`). Otherwise `null`. |
| `programs` | Every program that appears, with its provenance (see below). |
| `simulation` | `ran`, `success` (`null` if it did not run), `err`, `logs`, `unitsConsumed`, and `unavailableReason` when it did not run. |
| `balanceChanges`, `balanceChangesUnavailableReason` | See [Balance changes](#balance-changes). |
| `decodedError`, `decodedErrorContext` | See [Error decoding](#error-decoding). |
| `risk` | `level` and `signals`. See [Risk](#risk). |
| `warnings` | Balance-diff warnings, or estimated outflow warnings when there is no diff. |
| `signingWarning` | Text to show before asking for a signature, or `null`. |

### Instructions

| Field | Description |
| --- | --- |
| `index` | Top-level position. For inner instructions: the top-level instruction they ran under. |
| `stackHeight` | Inner instructions only. 2 or more is CPI depth. |
| `programId`, `programName` | `programName` is the built-in name or the Orquestra project name. |
| `name`, `args` | Decoded instruction name and arguments. Large integers are strings. `null` when not decoded. |
| `decoded`, `decodeError` | Whether decoding worked, and why not. |
| `decoder` | `builtin`, `anchor`, `codama`, `codama-v2`, or `null`. |
| `nameTrust` | `builtin`, `verified`, `unverified`, or `null`. |
| `accounts` | `pubkey`, `isSigner`, `isWritable`, and `name` when the decoder knows it. |
| `dataBase64` | Raw instruction data. Empty for inner instructions the RPC returned already parsed. |
| `idlSource` | Source of the IDL used, for IDL-decoded instructions. |

Built-in decoders cover System, SPL Token, Token-2022, Associated Token Account, Compute Budget, Memo and the BPF Upgradeable Loader. Stake, Vote, Address Lookup Table, Ed25519 and Secp256k1 are named but not decoded. Other programs are decoded with their public Orquestra IDL (Anchor, Codama v1 or Codama v2), one lookup per program per request.

### Program provenance

Each `programs[]` entry has `programId`, `programName`, `source` (`builtin`, `idl` or `unknown`), `nameTrust`, and `idlSource` for IDL programs. With `vetPrograms: true` it also has `vetting`: `status` (`ok`, `timeout`, `error`, `skipped`), a `summary` of the Explorer fields about verification, upgradeability, authority, multisig, security and IDL, or an `error`.

### Errors

| Status | `code` | When |
| --- | --- | --- |
| 400 | — | Body is not JSON, `serializedTransaction` is missing, or `encoding` is not `auto`/`base64`/`base58`. |
| 400 | `INVALID_TRANSACTION` | The input cannot be decoded: bad encoding, too large, too many instructions or lookup tables, a missing lookup table, or an invalid transaction object. |
| 400 | `RPC_URL_NOT_ALLOWED` | `rpcUrl` or a URL `network` is not on the allowlist. |
| 429 | — | Over 5 requests per minute (see [Rate limits](#rate-limits)). |
| 503 | `RPC_RATE_LIMITED` | The RPC rate-limited the lookup-table read. `retryAfter` and a `Retry-After` header are set. |
| 500 | — | Anything else. |

A failed simulation is not an HTTP error. It returns 200 with `simulation.success: false`, an `err`, and a `simulation_failed` signal. An RPC failure during simulation returns 200 with `simulation.ran: false` and `simulation.unavailableReason`.

## Balance changes

Balance changes compare the writable accounts (plus the fee payer) before and after the simulation. They are opt-in on `/api/tx/simulate` and on the build and flow endpoints (`includeDiffs: true`, see [Build transactions](/docs/api/build)), and on by default on `/api/tx/explain`. The shape is the same everywhere.

How it works: one `getMultipleAccounts` reads the pre-state, then `simulateTransaction` returns the post-state of the same accounts, pinned to the pre-state slot with `minContextSlot`. If the RPC routes the simulation to a node that has not reached that slot yet, it is retried once without the pin and the slot difference is reported. Diffs never fail a request: if anything goes wrong, `balanceChanges` is `null` and `balanceChangesUnavailableReason` says why.

### SOL

Each `sol[]` entry is a system-owned or program-owned account whose lamports changed.

- `deltaLamports` is post − pre, as the RPC reports it. For the fee payer it includes the fee.
- `netDeltaLamports` adds the fee back for the fee payer: what the instructions themselves moved. For every other account it equals `deltaLamports`. `netDeltaSol` is the same value in SOL.
- `feeLamports` is the fee, computed locally: 5000 lamports per signature plus the priority fee. `feeExact` is `false` when the transaction sets a compute-unit price but no limit, so the default limit had to be assumed.
- The fee payer is listed even when only the fee changed it (then `netDeltaLamports` is `"0"`).

All amounts are strings.

### Tokens

Each `tokens[]` entry is an SPL Token or Token-2022 token account whose balance changed: `address`, `mint`, `owner`, `programId`, `preAmount`, `postAmount`, `rawDelta`, `uiDelta`, `decimals`, `ownerIsSigner`, `isNative`, `confidential`.

- `rawDelta` is in base units. `uiDelta` applies `decimals`. When the mint's decimals cannot be read, `decimals` and `uiDelta` are `null`; `rawDelta` is always set.
- **wSOL**: wrapped SOL accounts have `isNative: true` and 9 decimals. A token account's own lamports (rent, and the wrapped amount) are not repeated in `sol[]`, so wrapping or unwrapping is not counted twice.
- **Token-2022 confidential transfers**: `confidential: true` and a `confidential_balance` warning. Encrypted balances are not visible; the diff only shows the public amount.

### Accounts

- `createdAccounts[]`: `address`, `owner`, `lamports`, `space` — accounts that did not exist before.
- `closedAccounts[]`: `address`, `previousOwner`, `lamports` — accounts that no longer exist after.
- `ownerChanges[]`: `address`, `from`, `to` — accounts that changed program owner. On `/api/tx/explain` each one is also an `owner_change` risk signal.

### Accuracy

- `preSlot` and `simulationSlot` are the slots of the two reads. `slotGap` is the absolute difference. When it is above 0, `approximate` is `true` and an `approximate_diff` warning is added: busy accounts may include other transactions' changes.
- At most 64 accounts are compared. With more writable accounts, `truncated` is `true` and a `diff_truncated` warning is added.
- No diff is made for a transaction that fails in simulation (`simulation_failed`).

### Warnings

| `code` | `severity` | Meaning |
| --- | --- | --- |
| `high_value_outflow` | `warning` | The signers' own accounts lose 5 SOL or more (fee excluded; wSOL counts as SOL), or 100 USDC or more. Inflows never warn. |
| `approximate_diff` | `info` | The simulation ran at a later slot than the pre-state read. |
| `diff_truncated` | `info` | Only the first 64 writable accounts were compared. |
| `confidential_balance` | `info` | A token account uses Token-2022 confidential transfers. |

The thresholds are 5 SOL and 100 USDC (mainnet and devnet USDC mints). On `/api/tx/explain` without a diff, the same thresholds are checked against top-level System `transfer`/`transferWithSeed` and Token `transferChecked` instructions from a signer, and the message ends with `(estimated from the instructions — no simulation)`.

### Why a diff is missing

| `balanceChangesUnavailableReason` | Meaning | Simulation |
| --- | --- | --- |
| `diff_rate_limited` | Over the 60 per minute diff budget. | Runs |
| `not_requested` | `/api/tx/explain` only: `includeDiffs` or `includeSimulation` is `false`. | Runs unless `includeSimulation` is `false` |
| `simulation_failed` | The transaction fails in simulation. | Ran, failed |
| `pre_state_failed` | The pre-state read failed. | Runs |
| `no_accounts_returned` | The RPC did not return the post-state accounts. | Ran |
| `rpc_budget` | The request's RPC call budget ran out. | Runs if a call is left, otherwise not |
| `rpc_cooling_down` | Orquestra recently hit a rate limit on this RPC endpoint and is waiting; nothing was sent. | Did not run |
| `rpc_rate_limited` | The RPC answered with a rate limit. | Did not run |
| `invalid_params` | The RPC rejected the request as invalid (`-32602`), even after one retry without inner instructions. | Did not run |
| `simulation_error` | The simulate call itself failed (network, timeout, other RPC error). | Did not run |
| `diff_error` | The diff could not be computed, or (`/api/tx/simulate`) the transaction could not be decoded for diffing. | Runs |

On `/api/tx/explain`, when the simulation did not run, `simulation.unavailableReason` holds the same value.

## Error decoding

`/api/tx/explain` decodes a failed simulation against the program that actually failed, not the top-level one. The failing program is read from the logs (`Program <id> failed:` inside the `invoke [N]` stack), so a Token error raised inside a DEX call is not named with the DEX's IDL.

`decodedError` is `{ code, name, msg }` or `null`. `decodedErrorContext` has:

| Field | Description |
| --- | --- |
| `instructionIndex` | Top-level instruction that failed (`InstructionError[0]`). |
| `programId` | Program that failed — a CPI callee when `viaCpi` is `true`. |
| `viaCpi` | The failing program was called via CPI. |
| `customCode` | The `Custom(code)` value, when present. |
| `idlSource` | Source of the IDL the code was matched against. `logs` means no IDL was available and the name comes from the program's own `AnchorError … Error Number: N` log line, accepted only when `N` equals the custom code and the program was not called via CPI. |
| `reason` | Why `decodedError` is `null`: `not_instruction_error`, `failing_program_unknown`, `no_idl` or `no_match`. |

Codes are matched against Anchor, Codama v1 and Codama v2 error tables. Built-in programs have no IDL here, so their errors give `reason: "no_idl"`.

## Risk

`risk.level` is one of:

| Level | When |
| --- | --- |
| `high` | At least one signal has severity `high`. |
| `medium` | At least one signal has severity `medium`, none `high`. |
| `unknown` | Nothing `high`, the simulation did not run, and a top-level program has no public IDL. |
| `low` | Anything else. |

Signals are sorted by severity, highest first. `signingWarning` is set when the level is `high` (it lists the high signals) or when there is a `high_value_outflow` warning. Show it before asking for a signature.

### Signals

| `code` | Severity | Meaning |
| --- | --- | --- |
| `token_set_authority` | high if the current authority signs, else medium | Token or Token-2022 `setAuthority` on a token account or mint. |
| `token_approve` | high | Token `approve`/`approveChecked`: a delegate may spend from the account. The message says `UNLIMITED` for the maximum u64. |
| `token_close_account` | low if the rent goes to a signer; high if the owner signs and the rent goes elsewhere; else medium | Token `closeAccount`. |
| `system_assign` | high if the account is the fee payer, else medium | System `assign`/`assignWithSeed`: the account's owner program changes. |
| `nonce_authority_change` | high | System `authorizeNonceAccount`: a durable nonce account gets a new authority. |
| `program_upgrade` | high | BPF Upgradeable Loader `upgrade`. |
| `program_setAuthority` | high | BPF Upgradeable Loader `setAuthority`. |
| `program_setAuthorityChecked` | high | BPF Upgradeable Loader `setAuthorityChecked`. |
| `program_close` | high | BPF Upgradeable Loader `close`. |
| `owner_change` | high if the account is a signer, else medium | From the balance diff: an account changes program owner. |
| `extra_signers` | medium | Signers besides the fee payer must sign. |
| `unknown_program` | medium | A top-level program has no public IDL in Orquestra; its instructions cannot be decoded. |
| `unknown_cpi_program` | low | A program called via CPI has no public IDL in Orquestra. |
| `unverified_idl` | medium | Instruction names come from an unverified IDL (uploaded manually, or out of date with the chain). |
| `high_value_outflow` | high if another signal is high, else medium | 5 SOL or more, or 100 USDC or more, leaves the signers. |
| `simulation_failed` | info | The transaction fails in simulation. |
| `already_signed` | info | The transaction already carries at least one signature. |

Instruction signals are read from top-level and inner (CPI) instructions. A signal tied to one instruction has `instructionIndex`.

### Names never set the risk

Risk comes only from the built-in decoders, the simulated balance diff and the signer structure. It never comes from IDL instruction names: an uploaded IDL can call a drain `deposit`.

`nameTrust` tells you how far to trust a name:

| `nameTrust` | Meaning |
| --- | --- |
| `builtin` | Decoded by Orquestra's own decoder for a built-in program. |
| `verified` | From a public Orquestra IDL that is not manual and matches the on-chain IDL. |
| `unverified` | From a manually uploaded IDL, or one out of date with the chain. Adds an `unverified_idl` signal. |

An unverified name cannot lower the risk level. See [IDL provenance](/docs/api) for where IDLs come from.

## Rate limits

Limits are per client IP, per minute.

| Limit | Applies to | Over the limit |
| --- | --- | --- |
| 30 / min | `/api/tx/simulate` — the same counter as the build endpoint | 429 |
| 5 / min | `/api/tx/explain` | 429 |
| 60 / min | Diff budget, shared by every request that computes balance changes (build, flows, `/api/tx/simulate`, `/api/tx/explain`, and the MCP tools) | The request still runs, without diffs: `balanceChanges: null`, `balanceChangesUnavailableReason: "diff_rate_limited"` |

`/api/tx/explain` uses one unit of the diff budget on every call with the defaults. Pass `includeDiffs: false` to save it.

Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. A 429 has a `Retry-After` header and this body:

```json
{
  "error": "Too Many Requests",
  "message": "Rate limit exceeded. Try again in 42 seconds.",
  "retryAfter": 42
}
```

The MCP tool `explain_transaction` has its own limit of 5 calls per minute.

### RPC call budget

To protect shared RPC endpoints, one explain request makes at most 4 RPC calls:

1. lookup tables (v0 only, one batched read),
2. pre-state (`getMultipleAccounts`),
3. `simulateTransaction` (plus one retry without inner instructions if the RPC answers `-32602`, or without `minContextSlot` if it answers `-32016`),
4. mint decimals for changed token balances (one batched read, up to 16 mints; cached).

The pre-state read is skipped when fewer than 2 calls are left, so the simulation itself always has one. Rate-limit answers (429) are never retried. `/api/tx/simulate` with `includeDiffs` uses the same 4-call budget, lookup-table read included.
