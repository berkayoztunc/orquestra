# MCP Tools

Orquestra exposes a stateless Streamable HTTP MCP server at:

```text
https://api.orquestra.dev/mcp
```

Local development endpoint:

```text
http://localhost:8787/mcp
```

Only public projects are available through MCP. Private projects are not exposed.

This one server carries every Orquestra tool (24): program discovery and transaction building,
Squads proposals, `inspect_entity` (Solana Explorer), and the Flow Engine tools. The Flow Engine
tools used to need a second connection to `/flow/mcp`. That endpoint still works (flow tools only,
server name `orquestra-flows`) for existing configs, but it is no longer documented. Configure
`/mcp` alone.

## Client Configuration

Claude Code:

```json
{
  "mcpServers": {
    "orquestra": {
      "type": "http",
      "url": "https://api.orquestra.dev/mcp"
    }
  }
}
```

Claude Desktop with Streamable HTTP wrapper:

```json
{
  "mcpServers": {
    "orquestra": {
      "command": "npx",
      "args": [
        "-y",
        "@modelcontextprotocol/client-streamable-http",
        "https://api.orquestra.dev/mcp"
      ]
    }
  }
}
```

Cursor:

```json
{
  "mcpServers": {
    "orquestra": {
      "url": "https://api.orquestra.dev/mcp"
    }
  }
}
```

VS Code:

```json
{
  "servers": {
    "orquestra": {
      "type": "http",
      "url": "https://api.orquestra.dev/mcp"
    }
  }
}
```

## Scope Keys

Pass `X-Scope-Key` to limit `search_programs` to one saved program list.

```json
{
  "mcpServers": {
    "orquestra": {
      "type": "http",
      "url": "https://api.orquestra.dev/mcp",
      "headers": {
        "X-Scope-Key": "sk_your_scope_key_here"
      }
    }
  }
}
```

Scope keys are generated from the dashboard's Lists page. Regenerating a scope key invalidates the old key.

## Tool List

### `search_programs`

Search public projects by text query or exact Solana program ID.

Inputs:

- `query` - optional text search
- `programId` - optional exact base58 program ID
- `limit` - 1 to 20, default 10
- `secure` - boolean, default `true`. Set `false` to include manually uploaded (no on-chain IDL) programs, which are hidden by default

Returns matching project IDs, names, program IDs, descriptions, and authors.

> **Hidden by default (`secure`).** Programs whose IDL was uploaded manually (no on-chain IDL) are **not returned** by
> `search_programs`, and `build_instruction` / `simulate_instruction` **refuse** them, unless the call passes `secure: false`.
> Agents must only set `secure: false` when the user explicitly asked for that program and trusts the uploader. An exact
> `programId` lookup that matches only a hidden program says so and tells the caller to pass `secure=false`.
>
> **Manually uploaded IDLs.** If a project's IDL was uploaded by its owner and no on-chain IDL exists for the program,
> `list_instructions`, `build_instruction`, `simulate_instruction` and `read_llms_txt` start their output with a
> "Manually uploaded IDL — no on-chain IDL" warning. Treat such an IDL's accounts and arguments as unverified and check
> them before signing.

### `list_instructions`

List all instructions for a project.

Inputs:

- `projectId`

Returns instruction names, docs, argument schemas, account metas, signer flags, writable flags, and optional flags.

Use this before `build_instruction`.

### `build_instruction`

Build an unsigned Solana transaction for a project instruction.

Inputs:

- `projectId`
- `secure` - default `true`; a project with a manually uploaded IDL (no on-chain IDL) is refused unless `secure: false`
- `instruction`
- `accounts`
- `args`
- `feePayer`
- `recentBlockhash` - optional
- `network` - optional `mainnet-beta`, `devnet`, or `testnet`
- `rpcUrl` - optional RPC URL override. Must be an https URL on an allowlisted RPC provider (`api.*.solana.com`, `helius-rpc.com`, `quiknode.pro`, `rpcpool.com`); anything else is rejected with 400.
- `simulate` - optional boolean
- `encoding` - optional `base58` or `base64` (defaults to `base64` when `txVersion` is `v1`)
- `txVersion` - optional `legacy` | `v0` | `v1`. Omitted = legacy (unchanged). `v1` = Transaction v1: 4096 bytes, max 64 inline accounts, no lookup tables, limits measured automatically. The signer/wallet must support v1.
- `txConfig` - optional, `v1` only: `{ priorityFeeLamports?, computeUnitLimit?, loadedAccountsDataSizeLimit?, heapSize? }` (rejected for other versions)
- `remainingAccounts` - optional list of `{ pubkey, isSigner?, isWritable? }` appended after the instruction accounts
- `namedRemainingAccounts` - optional, Codama v2 only: named remaining-account groups listed by `list_instructions` (group name → pubkeys)

Codama v2 values are raw: integers as numbers or decimal strings, fixed-point amounts as the raw integer (`value × base^scale`), dates and durations as ticks, enums as the variant name or `{ "<variant>": data }`, and bytes as base64. Optional arguments and accounts with IDL defaults (PDAs, injected values, account data, conditionals) are filled on their own.

Returns:

- Serialized transaction
- Encoding
- Network and RPC host
- Blockhash metadata
- Estimated fee
- Risk level and risk reasons
- Accounts used
- Optional simulation result and decoded Anchor error

Signing is not performed by Orquestra MCP.

### `simulate_instruction`

Preflight an instruction without signing.

Inputs:

- `projectId`
- `secure` - default `true`; a project with a manually uploaded IDL (no on-chain IDL) is refused unless `secure: false`
- `instruction`
- `accounts`
- `args`
- `feePayer`
- `network`
- `rpcUrl`
- `txVersion` / `txConfig` - optional, same as `build_instruction`

Returns:

- Success or failure
- Compute units when available
- RPC logs
- Raw error
- Decoded Anchor error when available
- Build risk metadata

Use this before asking a user to sign a transaction.

### `get_squads_multisig`

Read a Squads v4 multisig.

Inputs:

- `multisig` - the multisig account (not the vault)
- `vaultIndex` - default `0`
- `ephemeralSigners` - optional count; lists the ephemeral signer addresses for the next proposal
- `network` / `rpcUrl`

Returns members with Initiate/Vote/Execute permissions, threshold, time lock, last and next
transaction index, config authority, and the vault address with its SOL balance.

### `propose_to_squads`

Wrap instructions into a Squads v4 proposal. See [Squads Proposals](squads.md).

Inputs:

- `multisig` - the multisig account
- `member` - member wallet with Initiate permission; the only signer of the result
- `transaction` + optional `encoding` (`base58`/`base64`, detected when omitted) - an unsigned legacy/v0/v1 tx built with the vault as authority, e.g. from `build_instruction` (lookup tables are resolved and reused); **or** `instructions` - `{ programId, keys, data(base64) }[]`
- `lookupTableAddresses` - optional ALTs to compress the inner message
- `ephemeralSigners` - optional, detected by default
- `txVersion` - `auto` (default: v0 when it fits 1232 bytes, else v1 up to 4096), `v0` or `v1`; `v0` keeps every member tx v0 (more of them when large)
- `strategy` - `auto` (default: one tx when it fits, else the Squads transaction buffer), `single`, `buffer`
- `strict` - fail instead of warn when the inner instructions fail as the vault
- `vaultIndex` - detected when omitted: the vault (0-15) that signs the instructions, else the source tx fee payer, else `0`
- `memo`, `autoApprove` (needs Vote), `draft`
- `network` / `rpcUrl`

Returns the unsigned member transaction(s) (base58 and base64): one, or for a large proposal
(inner message up to 10,128 bytes) the ordered buffer create/extend… + create-from-buffer
transactions to send in order. Also the proposal/transaction PDAs and index, the threshold,
the inner preflight (run as the vault), each transaction's simulation, and warnings.

### `list_pda_accounts`

List PDA-derivable accounts and seed schemas.

Inputs:

- `projectId`

Returns account names, instructions, seed names, seed kinds, seed types, descriptions, and custom PDA programs when present.

### `derive_pda`

Derive a PDA from IDL seed metadata.

Inputs:

- `projectId`
- `instruction`
- `account`
- `seedValues`

Returns:

- PDA address
- Bump
- Program ID used for derivation
- Seeds used

For Codama v1 IDLs, `account` is the PDA name and `instruction` is not used by the derivation logic. For Codama v2 IDLs, `account` is a program PDA name, or, when `instruction` is given, an instruction account whose default is a PDA.

### `read_llms_txt`

Fetch the full AI-ready Markdown docs for a public project.

Inputs:

- `projectId`

Returns generated or custom docs with overview, instructions, accounts, types, errors, events, PDA docs, known addresses, external API notes, and examples.

### `get_ai_analysis`

Fetch AI-generated analysis for a project.

Inputs:

- `projectId`

Returns summary, tags, instruction count, account count, error count, event count, model name, and generation timestamp when available.

### `fetch_pda_data`

Fetch a Solana account and decode it with the project IDL.

Inputs:

- `projectId`
- `address`
- `cluster` - optional `mainnet-beta`, `devnet`, or `testnet`

Returns:

- Account type when detected
- Owner
- SOL balance
- Cluster and slot
- Decoded fields when the account discriminator matches
- Raw base64 preview when the account type is unknown

### `get_program_data`

Query program-owned accounts with Solana `getProgramAccounts`.

Inputs:

- `projectId`
- `accountType` - optional IDL account type name
- `network` - optional `mainnet-beta`, `devnet`, or `testnet`
- `rpcUrl` - optional RPC URL override. Must be an https URL on an allowlisted RPC provider (`api.*.solana.com`, `helius-rpc.com`, `quiknode.pro`, `rpcpool.com`); anything else is rejected with 400.
- `dataSize` - optional exact account data length
- `memcmp` - optional raw byte-offset filters
- `fieldFilters` - optional fixed-offset IDL field filters; requires `accountType`
- `limit` - 1 to 100, default 25
- `paginationKey` - optional Helius V2 cursor for the next page
- `changedSinceSlot` - optional Helius V2 incremental update slot
- `includeRaw` - optional boolean

Returns:

- Program ID, cluster, slot, filters applied, and count
- RPC method used and next `paginationKey` when available
- Account address, owner, lamports, executable flag, and rent epoch
- Detected account type
- Decoded fields when the IDL matches
- Raw base64 only when requested, unknown, or parse-failed

Use `accountType` to auto-apply discriminator filters. Use `dataSize` for exact layout size, raw `memcmp` for advanced byte offsets, and `fieldFilters` only for fixed-offset fields. Helius RPC URLs use `getProgramAccountsV2` automatically and can be paged with `paginationKey`. Dynamic account fields may require manual `dataSize` or raw offsets.

### `inspect_entity`

Solana Explorer's decoded view of an address or signature. Orquestra calls the official Solana
Explorer MCP (`https://explorer.solana.com/mcp`, tool `inspect_entity`) and returns its payload
unchanged (memoized for 30 s per isolate). Service: `packages/worker/src/services/solana-explorer.ts`.
Internal code can call `inspectSolanaEntity(identifier, cluster)` directly.

Inputs:

- `identifier` - base58 address (32 bytes) or transaction signature (64 bytes)
- `cluster` - `mainnet-beta` (default), `devnet`, `testnet`

Returns `{ entity: { kind, ... }, errors }`. Programs include upgradeability, upgrade authority,
verified-build status (repo, hash), security.txt, IDL source (PMP or Anchor) and whether the
upgrade authority is a multisig. Token mints include supply, decimals, authorities and Token-2022
extensions. Signatures return slot, fee, status, signers and instructions decoded through on-chain
IDLs. Unknown accounts owned by a program with an on-chain IDL come back decoded.

### Token accounts (ATAs)

A wallet that never held a token has no associated token account (ATA) for it; a swap or transfer
that uses it fails in simulation (`AccountNotInitialized` and similar). Service:
`packages/worker/src/services/ata.ts`.

- `build_instruction` / `simulate_instruction` / REST build: `ensureAtas` (default **true**). When an
  account of the instruction is the ATA of a signer or the fee payer (owner = signer, mint = another
  instruction account, token program passed by the instruction) and it does not exist, an idempotent
  `CreateIdempotent` instruction (rent paid by the fee payer) is put in front, in the same
  transaction. The response lists them in `createdAssociatedTokenAccounts`. Detection is pure hashing;
  one `getMultipleAccounts` (ATAs + mints) runs only when a candidate exists; an RPC failure never
  fails the build. With nothing missing the bytes are unchanged. `ensureAtas: false` when the program
  creates the ATA itself with Anchor `init` (a pre-created account would make that fail). Not applied
  to flows (they use `resolve.ata@1`).
- `ensure_token_accounts` (MCP tool 22): `owner`, `mints` (≤ 10), optional `feePayer`, `network` /
  `rpcUrl`, `encoding`. Reports each ATA (exists / missing, Token vs Token-2022 from the mint owner,
  non-mints flagged) and returns one unsigned transaction creating the missing ones.
- A failed simulation whose logs point at a missing / uninitialized account adds a **Hint** line
  pointing the agent at the two options above. The MCP server `instructions` (sent on initialize)
  describe the same workflow.

### `read_docs`

The orquestra.dev documentation for agents (MCP tool 23). Content is generated from
`packages/frontend/src/content/docs` into `packages/worker/src/generated/docs-content.ts` by
`bun run gen:docs` (packages/worker); `tests/docs.test.ts` fails when it is stale and checks every
internal `/docs` link and anchor.

- no arguments → index (every page, its description and `##` sections)
- `{ query }` → up to 8 matching sections (every term must appear; heading hits rank higher)
- `{ page }` → whole page (slug `api/build`, a `/docs/...` path or a URL); `{ page, section }` → one section
- Every page is also an MCP resource `orquestra://docs/<slug>` (text/markdown). Site links are made absolute.

### `explain_transaction`

Explain an unsigned (or signed) transaction before anyone signs it. Services:
`packages/worker/src/services/tx-explainer.ts` (orchestration, built-in decoders, risk),
`tx-decode.ts` (legacy / v0 / v1 decode, lookup tables in one `getMultipleAccounts`),
`simulation-diff.ts` (balance diffs), `tx-error-decoder.ts` (error of the failing program, CPI-aware).
REST: `POST /api/tx/explain` (same inputs).

Inputs:

- `serializedTransaction` - base64 or base58 wire bytes (max 4096 bytes)
- `encoding` - `auto` (default), `base64`, `base58`
- `network` / `rpcUrl` - as in `simulate_transaction`
- `includeSimulation` (default true), `includeDiffs` (default true), `vetPrograms` (default false: Solana Explorer check of up to 5 programs, 5 s cap)

Returns Markdown (a `⚠️` signing warning first, when there is one) plus a JSON summary. The REST
response carries the full result: instructions (`name`, `args`, named accounts, `nameTrust`:
`builtin` | `verified` | `unverified`), `innerInstructions` or `cpiPrograms`, `simulation`,
`balanceChanges`, `decodedError` + `decodedErrorContext`, `programs` (provenance, vetting),
`risk { level, signals }`, `warnings`, `signingWarning`.

Risk comes only from built-in decoders (Token approve / setAuthority / closeAccount, System assign,
nonce authority, BPF Loader upgrade/authority), the balance diff (owner changes, outflows) and the
signer structure — never from IDL instruction names, which a manually uploaded IDL controls.
High-value threshold: ≥ 5 SOL or ≥ 100 USDC leaving the signer's accounts (fee excluded).

Limits: 5 calls per minute; diffs also count against the shared 60/min diff budget (over budget,
the call runs without diffs). At most 4 RPC calls per explain; a rate-limited RPC is not retried.

### Balance diffs on other tools

`simulate_instruction`, `simulate_transaction`, `estimate_flow`, `simulate_flow` and the REST
`/tx/simulate`, `/:projectId/instructions/:name/build` (with `simulate: true`) and
`/flows/:slug/estimate` accept `includeDiffs: true` (default false). Without it, the RPC requests
are exactly the ones sent before diffs existed. With it: `balanceChanges` (SOL with the fee
separated, SPL / Token-2022 deltas, created / closed accounts, owner changes, high-value warnings)
or `balanceChangesUnavailableReason`.

### Flow Engine tools

`list_flows`, `get_flow_metadata`, `estimate_flow`, `get_flow_schema`, `validate_flow`,
`simulate_flow`, `publish_flow`. See the [Flow Engine client guide](flow-engine-client-guide.md)
for inputs and the authoring workflow.

## Recommended Agent Flow

0. `list_flows`: if a published flow covers the task, `estimate_flow` it and skip to signing

1. `search_programs`
2. `read_llms_txt` or `get_ai_analysis` (and `inspect_entity` on the program ID to check verified build / upgrade authority)
3. `list_instructions`
4. `list_pda_accounts`
5. `derive_pda`
6. `fetch_pda_data` or `get_program_data`
7. `simulate_instruction`
8. `build_instruction`
9. Sign with a separate wallet or signer MCP after explicit user approval
