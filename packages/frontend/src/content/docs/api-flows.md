HTTP reference for the Flow Engine's public endpoints: list published flows, read one flow's inputs, and run it to get unsigned, simulated transactions. For what a flow is and how to write one, see [Flow Engine](/docs/flow-engine). The same operations are MCP tools (`list_flows`, `get_flow_metadata`, `estimate_flow`), described in [MCP Server](/docs/mcp).

## Overview

| Method | Path | Description |
| --- | --- | --- |
| GET | `/flows` | List and search published flows. |
| GET | `/flows/{slug}` | One flow's metadata, inputs and declared outputs. |
| **POST** | `/flows/{slug}/estimate` | Run a flow with your inputs. Returns unsigned transactions and every step's output. |

Base URL: `https://api.orquestra.dev`. No authentication is needed for these three endpoints. Flows never sign and never send.

Publishing a flow is not part of this public surface. It needs an ingest key and is done through the MCP `publish_flow` tool after a passing `simulate_flow` run. See [Build your own](/docs/flow-engine).

## Responses

Every flow response is JSON with an `ok` boolean.

- `ok: true`: the request worked. Other fields depend on the endpoint.
- `ok: false`: the request failed. `kind` says what kind of failure it is and `reason` is a readable message.

Run responses (`/estimate`) also carry `watermark: "estimate"`. It marks the result as a preview: nothing was signed, sent or paid for.

| `kind` | Status | Meaning |
| --- | --- | --- |
| `not_found` | 404 | No published flow with that slug. |
| `invalid_input` | 400 | Bad `txVersion`, `txVersion: "v1"` while v1 is disabled on the server, or an RPC URL that is not allowed. |
| `run_error` | 422 | A step failed with these inputs. `nodeId` names the step. |
| `rpc_rate_limited` | 503 | The Solana RPC is out of quota. Wait `retryAfter` seconds. |
| `system_error` | 500 | A server problem. Not necessarily caused by the flow or the inputs. Retry, and report it if it persists. |

## Rate limits

| Limit | Scope | Value |
| --- | --- | --- |
| General API | Per IP, shared with `/api/*` | 100 requests / 60 s |
| Balance diffs (`includeDiffs: true`) | Per IP, shared with every endpoint that offers diffs | 60 / 60 s |

Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (Unix seconds). Over the general limit you get `429` with a `Retry-After` header:

```json
{
  "error": "Too Many Requests",
  "message": "Rate limit exceeded. Try again in 42 seconds.",
  "retryAfter": 42
}
```

Going over the diff limit does not fail the run. The flow still runs, without balance diffs. See [Balance diffs](#balance-diffs).

## List flows

```text
GET /flows
```

Returns published flows, sorted by slug.

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `q` | query | string | none | Case-insensitive substring match against slug, name, intent, protocol and program addresses. |
| `intent` | query | string | none | Exact match on intent, for example `swap`, `transfer`, `claim`. |
| `protocol` | query | string | none | Exact match on protocol, for example `spl-token`. |
| `limit` | query | integer | no limit | Return at most this many flows. Ignored when not a positive number. |

```bash
curl "https://api.orquestra.dev/flows?q=transfer&limit=1"
```

```json
{
  "ok": true,
  "flows": [
    {
      "slug": "spl-token-transfer-checked",
      "intent": "transfer",
      "protocol": "spl-token",
      "tier": "instruction",
      "meta": {
        "slug": "spl-token-transfer-checked",
        "name": "Transfer SPL Token (Checked)",
        "description": "Transfers SPL tokens from one wallet's associated token account to another's, creating the destination ATA if it doesn't exist yet.",
        "intent": "transfer",
        "protocol": "spl-token",
        "programs": ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"],
        "networks": ["mainnet-beta", "devnet"]
      },
      "inputs": {
        "mint": { "type": "pubkey", "description": "SPL token mint address" },
        "sourceOwner": { "type": "pubkey", "description": "Wallet sending tokens — signer and fee payer" },
        "destinationOwner": { "type": "pubkey", "description": "Wallet receiving tokens (ATA created if missing)" },
        "amount": { "type": "u64", "description": "Raw token amount (base units, per mint decimals)" },
        "decimals": { "type": "u8", "description": "Mint's decimals — checked against the on-chain mint by transferChecked" }
      },
      "outputs": {
        "transactions": { "type": "transaction[]", "description": "Unsigned transaction(s) ready for signing" }
      },
      "iconUrl": "https://orbmarkets.io/api/icons/solanaTokenIcon.svg"
    }
  ]
}
```

### Flow fields

| Field | Type | Description |
| --- | --- | --- |
| `slug` | string | Kebab-case id. Use it in `/flows/{slug}`. |
| `intent` | string | What the flow does, for example `swap`. |
| `protocol` | string \| null | Protocol label. |
| `tier` | string | `instruction`, `intent` or `composed`. |
| `meta` | object | `slug`, `name`, `intent`, and optional `description`, `protocol`, `programs`, `networks`. `networks` is informational; it is not enforced. |
| `inputs` | object | Input name → `{ type, description?, default? }`. See [Input types](#input-types). |
| `outputs` | object | Declared output name → `{ type, description? }`. Types: `transaction`, `transaction[]`, `json`, `u64`, `string`, `bool`. |
| `iconUrl` | string \| null | Logo of the flow's first program, when known. |

Errors: `500 system_error`.

## Get a flow

```text
GET /flows/{slug}
```

Returns one published flow: the same fields as one entry in [List flows](#list-flows), plus `ok`, at the top level.

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `slug` | path | string | required | Flow slug. |

```bash
curl https://api.orquestra.dev/flows/spl-token-transfer-checked
```

```json
{
  "ok": true,
  "slug": "spl-token-transfer-checked",
  "intent": "transfer",
  "protocol": "spl-token",
  "tier": "instruction",
  "meta": { "slug": "spl-token-transfer-checked", "name": "Transfer SPL Token (Checked)", "intent": "transfer", "protocol": "spl-token" },
  "inputs": {
    "mint": { "type": "pubkey", "description": "SPL token mint address" },
    "amount": { "type": "u64", "description": "Raw token amount (base units, per mint decimals)" }
  },
  "outputs": { "transactions": { "type": "transaction[]", "description": "Unsigned transaction(s) ready for signing" } },
  "iconUrl": "https://orbmarkets.io/api/icons/solanaTokenIcon.svg"
}
```

| Status | Body |
| --- | --- |
| 404 | `{ "ok": false, "kind": "not_found", "reason": "No published flow with slug \"…\"." }` |
| 500 | `system_error` |

### Input types

| Type | Send as |
| --- | --- |
| `pubkey` | Base58 address string. |
| `u64`, `i64` | Integer. Send as a string to avoid JSON number precision loss. |
| `u32`, `u16`, `u8`, `i32` | Integer. |
| `bps` | Integer basis points (10000 = 100%). |
| `string` | String. |
| `bool` | `true` / `false`. |

An input with a `default` may be left out; the default is used when the value is missing or `null`. The server does not check that the other inputs are present before running. A missing input usually fails inside the step that needs it, as a `run_error` with a low-level message. Send every input that has no `default`.

## Run a flow

```text
POST /flows/{slug}/estimate
```

Runs the flow's current published version: looks up accounts and state, builds the instructions, composes them into unsigned transactions and simulates each one against the chosen cluster. Nothing is signed, sent or paid for.

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `slug` | path | string | required | Flow slug. |
| `inputs` | body | object | `{}` | Input name → value, per the flow's `inputs`. |
| `network` | body | string | `mainnet` | `mainnet`, `mainnet-beta`, `devnet`, `testnet`, or an `https://` RPC URL. Unknown names fall back to mainnet. |
| `rpcUrlOverride` | body | string | none | `https://` RPC URL. Takes precedence over `network`. |
| `txVersion` | body | string | flow's choice, else `v0` | `legacy`, `v0` or `v1`. Applies to every compose step that does not set its own version. |
| `includeDiffs` | body | boolean | `false` | Add per-transaction balance changes to each simulation. See [Balance diffs](#balance-diffs). |

Caller-supplied RPC URLs (`rpcUrlOverride`, or a URL in `network`) are checked against an allowlist: the public Solana clusters plus `*.helius-rpc.com`, `*.quiknode.pro` and `*.rpcpool.com`. A rejected URL returns `400 invalid_input`.

`txVersion` behaves as on the build endpoint ([Transaction format](/docs/api)). Flows default to `v0`, not legacy. A body that is not valid JSON is treated as `{ "inputs": {} }`.

```bash
curl -X POST https://api.orquestra.dev/flows/spl-token-transfer-checked/estimate \
  -H "Content-Type: application/json" \
  -d '{
    "inputs": {
      "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "sourceOwner": "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1",
      "destinationOwner": "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
      "amount": "1000000",
      "decimals": 6
    },
    "network": "mainnet-beta"
  }'
```

```json
{
  "ok": true,
  "watermark": "estimate",
  "outputs": {
    "srcAta": {
      "address": "BmeV7UWExZeSboQXYW4biUVEx2SyYDVTdWhHoQEQcUFu",
      "exists": true,
      "createIx": null,
      "tokenProgram": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    },
    "dstAta": {
      "address": "FGETo8T8wMcN2wCjav8VK6eh3dLk63evNDPxzLSJra8B",
      "exists": true,
      "createIx": null,
      "tokenProgram": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    },
    "transferIx": {
      "instruction": {
        "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        "keys": [
          { "pubkey": "BmeV7UWExZeSboQXYW4biUVEx2SyYDVTdWhHoQEQcUFu", "isSigner": false, "isWritable": true }
        ],
        "data": "DEBCDwAAAAAABg=="
      },
      "riskLevel": "high",
      "riskReasons": ["2 writable account(s)", "instruction name \"transferChecked\" matches value-transfer keyword"]
    },
    "tx": {
      "transactions": [
        {
          "unsignedTransaction": "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA…",
          "wireFormat": "v0",
          "instructionCount": 1,
          "simulation": {
            "success": true,
            "computeUnits": 105,
            "logs": ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]", "…"],
            "err": null
          }
        }
      ],
      "risk": { "level": "medium", "reasons": ["2 writable account(s) across 1 instruction(s)"] }
    }
  }
}
```

### Outputs

`outputs` holds the output of every step that ran, keyed by the step's id. Steps skipped by a condition are absent. Step ids are chosen by the flow author, so they differ between flows; the declared output names from `GET /flows/{slug}` (for example `transactions`) are not keys here.

To find the transactions, look for the step output that has a `transactions` array (`tx` above). It is the output of the flow's compose step:

| Field | Type | Description |
| --- | --- | --- |
| `transactions[]` | array | Unsigned transactions, in the order they must land. Almost always one. |
| `transactions[].unsignedTransaction` | string | Base64 wire transaction. Sign this. |
| `transactions[].unsignedTransactionBase58` | string | Same bytes in base58. Only when the flow asks for base58. |
| `transactions[].wireFormat` | string | `legacy`, `v0` or `v1`. |
| `transactions[].instructionCount` | integer | Instructions in this transaction. |
| `transactions[].simulation` | object | `success`, `computeUnits`, `logs`, `err`, and with diffs `balanceChanges` / `balanceChangesUnavailableReason`. Absent when the flow turns simulation off. |
| `risk.level` | string | `low`, `medium` or `high`. |
| `risk.reasons` | string[] | Why. Includes notes such as a split into several transactions or skipped lookup tables. |

A failed simulation does **not** fail the run. The response is still `ok: true`; check `simulation.success` and `simulation.err` before you sign.

When the instructions do not fit one packet (1232 bytes; 4096 for `v1`), they are split into several transactions. Each one is simulated against current chain state, so a later transaction that depends on an earlier one can report a false failure. `risk.reasons` says when this happened.

Other step outputs are useful for display and checks: resolved addresses (`address`, `exists`), built instructions with `riskLevel` / `riskReasons`, quotes and decoded account state.

### Balance diffs

With `includeDiffs: true`, each `simulation` gains `balanceChanges`: what the transaction would move, read from the simulation.

```json
"simulation": {
  "success": true,
  "computeUnits": 105,
  "logs": ["…"],
  "err": null,
  "balanceChanges": {
    "feeLamports": "5000",
    "feeExact": true,
    "sol": [
      { "address": "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", "preLamports": "34599444844", "postLamports": "34599439844", "deltaLamports": "-5000", "netDeltaLamports": "0", "netDeltaSol": "0", "isSigner": true, "isFeePayer": true }
    ],
    "tokens": [
      { "address": "BmeV7UWExZeSboQXYW4biUVEx2SyYDVTdWhHoQEQcUFu", "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "owner": "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "preAmount": "27654684", "postAmount": "26654684", "rawDelta": "-1000000", "uiDelta": "-1", "decimals": 6, "ownerIsSigner": true, "isNative": false, "confidential": false }
    ],
    "createdAccounts": [],
    "closedAccounts": [],
    "ownerChanges": [],
    "truncated": false,
    "approximate": false,
    "slotGap": 0,
    "preSlot": 484025114,
    "simulationSlot": 484025114,
    "warnings": []
  }
}
```

`warnings[]` entries are `{ code, severity, message }` with severity `info`, `warning` or `critical`. The field set is the same as on the simulate endpoints; see [Simulate & Explain](/docs/api/simulate).

When diffs cannot be produced, `balanceChanges` is `null` and `balanceChangesUnavailableReason` says why: `rpc_cooling_down`, `rpc_rate_limited`, `rpc_budget`, `pre_state_failed`, `simulation_failed`, `simulation_error`, `no_accounts_returned`, `invalid_params` or `diff_error`.

Over the 60/min diff budget the run proceeds without diffs, and the reason is reported once at the **top level** of the response instead:

```json
{ "ok": true, "watermark": "estimate", "outputs": { "…": "…" }, "balanceChangesUnavailableReason": "diff_rate_limited" }
```

Each request with `includeDiffs: true` uses one unit of the diff budget, whether or not the run succeeds.

### Run errors

| Status | Body |
| --- | --- |
| 400 | `{ "ok": false, "kind": "invalid_input", "reason": "Invalid txVersion \"v2\" — expected one of: legacy, v0, v1" }` |
| 404 | `{ "ok": false, "watermark": "estimate", "kind": "not_found", "reason": "No published flow with slug \"…\"." }` |
| 422 | `run_error`, see below |
| 429 | General rate limit, see [Rate limits](#rate-limits) |
| 500 | `system_error` |
| 503 | `rpc_rate_limited`, with a `Retry-After` header |

A `run_error` names the failing step and returns the outputs of the steps that finished before it:

```json
{
  "ok": false,
  "watermark": "estimate",
  "kind": "run_error",
  "reason": "Invalid fee payer public key: abc",
  "nodeId": "tx",
  "partialOutputs": { "srcAta": { "address": "…", "exists": true, "createIx": null, "tokenProgram": "…" } }
}
```

`nodeId` is `null` when the failure is not tied to one step, for example `wallTimeMs budget exceeded` or `budget exceeded: rpcCalls`. Each flow has a time budget (default 4000 ms) and call budgets (default 20 RPC reads, 10 external calls).

An RPC quota failure during the run:

```json
{
  "ok": false,
  "watermark": "estimate",
  "kind": "rpc_rate_limited",
  "code": "RPC_RATE_LIMITED",
  "reason": "Solana RPC rate limit reached. Please retry shortly.",
  "retryAfter": 30,
  "nodeId": "srcAta"
}
```

An RPC quota failure outside the run itself returns `503` with the general shape `{ "error": "Solana RPC rate limit reached. Please retry shortly.", "code": "RPC_RATE_LIMITED", "retryAfter": 30 }`.

## End-to-end example

Send 1 USDC with the `spl-token-transfer-checked` flow.

**1. Find a flow.**

```bash
curl "https://api.orquestra.dev/flows?intent=transfer&protocol=spl-token"
```

Pick the `slug` from `flows[]`.

**2. Read its inputs.**

```bash
curl https://api.orquestra.dev/flows/spl-token-transfer-checked
```

`inputs` lists `mint`, `sourceOwner`, `destinationOwner`, `amount` and `decimals`. `amount` is in base units: 1 USDC is `"1000000"` at 6 decimals. `sourceOwner` is the signer and fee payer.

**3. Run it.**

```bash
curl -X POST https://api.orquestra.dev/flows/spl-token-transfer-checked/estimate \
  -H "Content-Type: application/json" \
  -d '{
    "inputs": {
      "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "sourceOwner": "<your wallet>",
      "destinationOwner": "<recipient wallet>",
      "amount": "1000000",
      "decimals": 6
    },
    "network": "mainnet-beta",
    "includeDiffs": true
  }'
```

If the recipient has no USDC account yet, the flow adds the create-account instruction and `dstAta.exists` is `false`.

**4. Check, then sign.**

1. Confirm `ok` is `true`.
2. Find the step output with `transactions` (`outputs.tx` here).
3. For each transaction, check `simulation.success` and, if you asked for diffs, `simulation.balanceChanges`.
4. Read `risk.reasons`.
5. Decode `unsignedTransaction` from base64, sign it with the `sourceOwner` wallet, and send it. With several transactions, send them in order.

The transactions carry a recent blockhash, so sign and send within about a minute or run the flow again. Signing code for each language is in [Sign & Send](/docs/sign-and-send).
