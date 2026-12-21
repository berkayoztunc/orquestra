---
name: orquestra-mcp-tools
description: |
  Reference for the Orquestra MCP tools (one server, 24 tools) — parameters, return shapes,
  and usage examples. Use when calling any Orquestra MCP tool directly, debugging
  tool responses, or understanding what inputs each tool requires.
  Triggers: "orquestra tool", "search_programs", "list_instructions", "build_instruction",
  "list_pda_accounts", "derive_pda", "read_llms_txt", "get_ai_analysis",
  "simulate_instruction", "inspect_entity", "explain_transaction", "ensure_token_accounts", "read_docs", "orquestra docs", "ATA", "token account missing", "list_flows", "estimate_flow",
  "propose_to_squads", "mcp tool params", "what does this tool return",
  "tool not working", "tool input schema", "orquestra api tool".
---

# Orquestra MCP — Tool Reference

MCP server: `https://api.orquestra.dev/mcp`

All tools accept and return JSON. `projectId` is the Orquestra internal ID returned
by `search_programs` (NOT the Solana program address).

---

## 1. `search_programs`

Find Solana programs by name, keyword, or on-chain program ID.

**Inputs**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `query` | string | ✅ | Program name, keyword, or base58 program address |
| `limit` | number | ❌ | Max results (default: 10) |

**Example**
```
search_programs({ query: "marinade" })
search_programs({ query: "JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB" })
```

**Returns** — list of matches, each with:
- `id` — Orquestra projectId (use this in all other tools)
- `name` — program name
- `program_id` — on-chain Solana address
- `description` — protocol summary

---

## 2. `list_instructions`

List all instructions a program exposes — names, arguments, and required accounts.

**Inputs**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `projectId` | string | ✅ | Orquestra project ID from `search_programs` |

**Returns** — Markdown table per instruction:
- Instruction name
- Args: `name`, type
- Accounts: `name`, writable flag, signer flag

---

## 3. `build_instruction`

Build an unsigned Solana transaction. Returns base64-encoded wire transaction.

**Inputs**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `projectId` | string | ✅ | Orquestra project ID |
| `instructionName` | string | ✅ | Exact instruction name (case-sensitive) |
| `accounts` | object | ✅ | Map of `accountName → base58 pubkey` |
| `args` | object | ✅ | Map of `argName → value` (types must match IDL) |
| `feePayer` | string | ✅ | Base58 pubkey of fee payer wallet |
| `network` | string | ❌ | `"mainnet-beta"` (default) \| `"devnet"` |

**Returns**
- `transaction` — base64-encoded unsigned wire transaction
- `riskLevel` — `"LOW"` \| `"MEDIUM"` \| `"HIGH"`
- `riskReasons` — string[] explaining the risk
- `estimatedFee` — lamports
- `accounts` — resolved account list with pubkeys + flags

**Errors**
- Missing required account → error names the exact missing field
- Wrong arg type → error names field + expected type
- Program not found → use `search_programs` first

---

## 4. `simulate_instruction`

Preflight a transaction against the Solana RPC. Decodes Anchor errors. Never signs.

**Inputs** — same as `build_instruction` (projectId, instructionName, accounts, args, feePayer, network)

**Returns**
- `success` — boolean
- `computeUnitsConsumed` — number
- `decodedError` — `{ name, code, msg }` if Anchor error found
- `logs` — last RPC log lines
- `err` — raw RPC error on failure

**When to use**: always run between `build_instruction` and signing. Catches wrong
accounts, missing seeds, and logic errors before touching the wallet.

---

## 5. `list_pda_accounts`

List all PDA-derivable account types for a program and their seed schemas.

**Inputs**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `projectId` | string | ✅ | Orquestra project ID |

**Returns** — per PDA account:
- Account type name
- Seeds: `name`, `kind` (`const` \| `account` \| `arg`), `type`

---

## 6. `derive_pda`

Derive the address of a PDA from its seeds.

**Inputs**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `projectId` | string | ✅ | Orquestra project ID |
| `accountType` | string | ✅ | Account type name from `list_pda_accounts` |
| `seeds` | object | ✅ | Map of `seedName → value` (pubkey strings, numbers, etc.) |
| `network` | string | ❌ | `"mainnet-beta"` \| `"devnet"` |

**Returns**
- `address` — derived base58 PDA address
- `bump` — canonical bump seed (0–255)

---

## 7. `read_llms_txt`

Fetch the full AI-optimized Markdown documentation for a program.

**Inputs**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `projectId` | string | ✅ | Orquestra project ID |

**Returns** — full Markdown document structured for LLM context windows:
- Instruction tables (name, args, accounts)
- Account type descriptions
- Error code reference

Use this to ground any AI with accurate program context before building transactions.

---

## 8. `get_ai_analysis`

Fetch Orquestra's AI-generated analysis of a Solana program.

**Inputs**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `projectId` | string | ✅ | Orquestra project ID |

**Returns**
- Protocol description
- Category tags
- Risk notes
- Usage statistics (if available)

---

## 9. `inspect_entity`

Solana Explorer's decoded view of an address or signature (proxied from the official
Solana Explorer MCP).

```json
{ "identifier": "<base58 address or tx signature>", "cluster": "mainnet-beta" }
```

Returns `{ entity: { kind, ... }, errors }`. For a program: `upgradeable`,
`upgrade_authority`, `verification.status` (verified build + repo), `security_metadata`,
`idl.source`, `multisig`. Use it to vet a program before building against it.

## Token accounts (ATAs)

A swap/transfer into a token the wallet never held needs its associated token account (ATA).
Do not improvise:

- `build_instruction` / `simulate_instruction` add an idempotent create-ATA instruction in front
  automatically (`ensureAtas`, default true) when the signer's ATA is one of the instruction
  accounts. The response says "Creates token accounts first". Pass `ensureAtas: false` only if the
  program creates the ATA itself (`init`).
- `ensure_token_accounts` — check / create up front:

```json
{ "owner": "<wallet>", "mints": ["<mint>", "..."], "network": "mainnet-beta" }
```

Returns each ATA (exists / missing, Token vs Token-2022) and one unsigned transaction creating the
missing ones; sign + send it first, then build the swap.

## 10. `explain_transaction`

Decode, label and simulate an unsigned transaction (legacy / v0 / v1) before signing.

```json
{ "serializedTransaction": "<base64 or base58>", "encoding": "auto", "network": "mainnet-beta",
  "includeSimulation": true, "includeDiffs": true, "vetPrograms": false }
```

Returns Markdown + a JSON summary (`riskLevel`, `signingWarning`, `simulationSuccess`,
`decodedError`, instructions with `nameTrust`). If the text starts with `> ⚠️`, show that
warning to the user and get explicit confirmation before signing: it fires on high risk
(token approve, authority change, close to a third party, owner change...) or when ≥ 5 SOL /
≥ 100 USDC leaves the signer. `nameTrust: unverified` names come from a manually uploaded
or stale IDL — labels only. 5 calls/min.

`simulate_instruction`, `simulate_transaction`, `estimate_flow`, `simulate_flow` take
`includeDiffs: true` (default false) for balance changes; 60 diff requests/min.

## 11. `read_docs`

The orquestra.dev docs, from inside the agent. Use it when unsure how a parameter, limit or error
works instead of guessing.

```json
{}                                                   // index: pages + their sections
{ "query": "ensureAtas" }                            // search
{ "page": "api/build", "section": "Missing token accounts" }  // one section
```

Same pages as MCP resources: `orquestra://docs/<slug>`.

## More tools on the same server

| Group | Tools | Notes |
|-------|-------|-------|
| Accounts | `fetch_pda_data`, `get_program_data`, `simulate_transaction` | decode PDAs, filtered getProgramAccounts, raw tx preflight |
| Squads v4 | `get_squads_multisig`, `propose_to_squads` | build with the vault as authority, then propose; large proposals return several txs to send in order |
| Flow Engine | `list_flows`, `get_flow_metadata`, `estimate_flow` | try `list_flows` first: a published flow turns inputs straight into unsigned tx(s) |
| Flow authoring | `get_flow_schema`, `validate_flow`, `simulate_flow`, `publish_flow` | `publish_flow` needs an ingest key and goes live |

`https://api.orquestra.dev/flow/mcp` is a legacy alias serving only the flow tools; use `/mcp`.

## Common Mistakes

| Mistake | Fix |
|---------|-----|
| Passing Solana program address as `projectId` | Use `search_programs` first — `projectId` ≠ program address |
| Guessing instruction name | Use `list_instructions` — names are case-sensitive |
| Missing account in `build_instruction` | Use `list_pda_accounts` + `derive_pda` to resolve |
| `simulate_instruction` fails with Anchor error | Read `decodedError.msg` — it names the exact constraint violation |
| Wrong arg type (e.g. string instead of u64) | Check IDL type from `list_instructions` |
