Connect Orquestra to any MCP-capable assistant and let your agent inspect Solana IDLs, derive PDAs, fetch live on-chain account data, build unsigned transactions, propose to Squads multisigs, and find, run or author Flow Engine flows, all through **one MCP server**.

## Workflow

1. **Discover a program** — use `search_programs` to find public Solana projects by keyword or exact program ID.
2. **Inspect and prepare** — call `list_instructions`, `list_pda_accounts`, and `derive_pda` to gather exact call inputs.
3. **Build transactions** — use `build_instruction` to get a base58 unsigned transaction your app or wallet can sign.
4. **Query program data** — call `get_program_data` to search program-owned accounts with `accountType`, `dataSize`, `memcmp`, and fixed IDL field filters.
5. **Use a ready-made flow** — `list_flows` then `estimate_flow` turns a few inputs into an unsigned transaction, no IDL work needed. See [Flow Engine](/docs/flow-engine).
6. **Check before you trust** — `inspect_entity` shows Solana Explorer's view of any address or signature: verified build, upgrade authority, security.txt, decoded transactions.
7. **Explain before you sign** — `explain_transaction` decodes any unsigned transaction, simulates it, lists balance changes and flags risky instructions. A `⚠️` warning on top means: show it to the user first.

## Endpoint

```text
https://api.orquestra.dev/mcp
```

## Clients

**Claude Desktop** — `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "orquestra": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/client-streamable-http", "https://api.orquestra.dev/mcp"]
    }
  }
}
```

Save, then fully restart Claude Desktop to reload MCP servers.

**Claude Code** — fastest via CLI:

```bash
claude mcp add --transport http orquestra https://api.orquestra.dev/mcp
```

Or edit the config directly — `.claude/settings.json` (project) or `~/.claude/settings.json` (global):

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

Run `/mcp` in Claude Code to confirm the orquestra server is connected. The streamable HTTP transport works with no local install.

**Cursor** — `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global)

```json
{
  "mcpServers": {
    "orquestra": {
      "url": "https://api.orquestra.dev/mcp"
    }
  }
}
```

Save and reload window to make tools available in your agent panel.

**VS Code (GitHub Copilot)** — `.vscode/mcp.json` (project) or user-level MCP settings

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

Reload VS Code and check the Copilot MCP panel for Orquestra server status.

**Grok (xAI API)** — Grok connects to remote MCP servers through the xAI Responses API. Orquestra's endpoint uses Streamable HTTP, which xAI supports:

```bash
curl https://api.x.ai/v1/responses \
  -H "Authorization: Bearer $XAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "grok-4.3",
    "input": "Find the Jupiter program and list its instructions",
    "tools": [{
      "type": "mcp",
      "server_url": "https://api.orquestra.dev/mcp",
      "server_label": "orquestra"
    }]
  }'
```

Use any Grok model that supports tool calling; model names change, so check the [xAI remote MCP docs](https://docs.x.ai/developers/tools/remote-mcp). To limit what Grok can call, add `allowed_tool_names` to the tool entry (for example `["search_programs", "list_instructions"]`). Signing stays on your side, as with every other client.

## Tools

These tools are read-oriented plus transaction building, live account fetching, and simulation. Signing and broadcasting stay on your client side. One endpoint serves all 24 tools.

| Tool | Description |
| --- | --- |
| `search_programs` | Search public projects in Orquestra by keyword or by exact program ID. Manually uploaded IDLs (no on-chain IDL) are hidden unless `secure: false` is passed. |
| `list_instructions` | List all instructions, args, and account metas for a project. |
| `build_instruction` | Build and serialize a Solana instruction transaction. Legacy by default; optional `txVersion` (`legacy`, `v0`, `v1`) and `txConfig` (v1 only). Refuses projects with a manually uploaded IDL (no on-chain IDL) unless `secure: false` is passed. |
| `list_pda_accounts` | Show PDA-derivable accounts and seed schemas from the IDL. |
| `derive_pda` | Derive a PDA with your provided seed values and return the bump. |
| `read_llms_txt` | Read full AI-focused markdown docs for a selected project. Starts with a warning when the IDL is a manual upload with no on-chain IDL. |
| `get_ai_analysis` | Get AI analysis summary, tags, and metadata for a project. |
| `fetch_pda_data` | Fetch a Solana account by address and decode its fields using the project IDL. Accepts an optional cluster param (mainnet-beta, devnet, testnet). |
| `get_program_data` | Query `getProgramAccounts` for a project's program ID. Supports discriminator filters, `dataSize`, raw `memcmp`, fixed-field IDL filters, decoded results, Helius V2 pagination, and optional raw base64. |
| `simulate_instruction` | Accepts the same optional `txVersion`/`txConfig`. Preflight an instruction against the RPC without signing. Returns success/failure, compute units, and a decoded Anchor error name when a custom program error is hit. Use before signing to catch mistakes early. Missing token accounts are handled for you: when a signer's ATA is one of the instruction accounts and does not exist yet, `build_instruction` and `simulate_instruction` put an idempotent create-ATA instruction in front (`ensureAtas`, default on; pass `false` to skip). Optional `includeDiffs: true` (also on `simulate_transaction`, `estimate_flow`, `simulate_flow`) adds balance changes; 60 diff requests per minute. |
| `simulate_transaction` | Preflight a full transaction against the RPC without signing, for cases involving multiple instructions. |
| `read_docs` | Read these docs from inside the agent: no arguments for the index, `query` to search, `page` (+ `section`) for one page or section. The same pages are also MCP resources at `orquestra://docs/<slug>`. |
| `ensure_token_accounts` | Check a wallet's associated token accounts (ATAs) for up to 10 mints (Token or Token-2022, detected from the mint) and get one unsigned transaction that creates the missing ones (idempotent, rent ≈ 0.002 SOL each). Use before a swap or transfer into a token the wallet never held. |
| `explain_transaction` | Explain an unsigned transaction (legacy, v0 with lookup tables, v1) before signing: every instruction labelled (built-in programs + public IDLs), simulation, balance changes, inner instructions, decoded error, program provenance and risk signals. Starts with a `⚠️` warning on high risk or when ≥ 5 SOL / ≥ 100 USDC leaves the signer. 5 calls per minute. |
| `get_squads_multisig` | Read a Squads v4 multisig: members and permissions, threshold, time lock, next transaction index, vault address and balance. |
| `propose_to_squads` | Wrap a built transaction (vault as authority) into a Squads v4 proposal; returns the unsigned base58/base64 transaction(s) for a member to sign: one, or several in order for a large proposal (Squads transaction buffer). See [Squads Proposals](/docs/squads). |
| `inspect_entity` | Solana Explorer's decoded view of any address or transaction signature, served by the official Solana Explorer MCP: token mints and accounts, program upgradeability, verified-build status, security.txt, IDL source, upgrade-authority multisig, and IDL-decoded transactions. |

### Flow Engine tools

| Tool | Description |
| --- | --- |
| `list_flows` | Search published flows by text, intent or protocol. Returns each flow's inputs and outputs. |
| `get_flow_metadata` | Full contract of one published flow by slug. |
| `estimate_flow` | Run a published flow: resolve accounts, build, compose and simulate. Returns the unsigned transaction(s). |
| `get_flow_schema` | FDL grammar and node catalog, for writing a new flow. |
| `validate_flow` | Static check of a draft flow (no RPC). |
| `simulate_flow` | Run a draft flow against real RPC. Nothing is published. |
| `publish_flow` | Publish a simulated flow (needs an ingest key). |

These used to live on a separate server at `/flow/mcp`. That endpoint still works for existing configs, but `/mcp` now carries everything, so one connection is enough.

## Manual-IDL programs (secure)

`search_programs`, `build_instruction` and `simulate_instruction` take a boolean `secure` (default `true`). While it is `true`, programs whose IDL was uploaded manually and has no on-chain IDL are **not returned and cannot be built**, because anyone can upload an IDL for a program ID they do not control. Set `secure: false` only when the user explicitly asks for such a program and trusts the uploader; results then carry a "Manually uploaded IDL — no on-chain IDL" warning.

## Try this prompt

Once the server is connected, paste either of these into your assistant. The full pipeline (research → resolve → build → simulate → sign) runs inside one prompt.

- *Single tool call:* "Use orquestra to list every instruction on the Marinade program."
- *Full conductor pipeline:* "Stake 1 SOL with Marinade. Simulate first, then ask me before signing."

> MCP only exposes projects marked as public. Private projects remain inaccessible even if project IDs are known.

## Scope Keys

Scope Keys let you restrict `search_programs` to a curated collection of programs you've saved in [My Lists](/lists). See the full [My Program Lists guide](/docs/lists) for what they are for and how they behave. Without a scope key, every public program is searchable — a scope key narrows results to only the programs in that list.

**How to use a scope key:**

1. Go to [My Lists](/lists), create a list, and add the programs you want to include.
2. Copy the scope key (`sk_…`) shown on the list.
3. Add it to your MCP client config as shown below.

**Claude Code / Cursor:**

```json
{
  "mcpServers": {
    "orquestra": {
      "type": "http",
      "url": "https://api.orquestra.dev/mcp",
      "headers": { "X-Scope-Key": "sk_your_scope_key_here" }
    }
  }
}
```

**Claude Desktop (via wrapper):**

```json
{
  "mcpServers": {
    "orquestra": {
      "command": "npx",
      "args": [
        "-y",
        "@modelcontextprotocol/client-streamable-http",
        "--header",
        "X-Scope-Key: sk_your_scope_key_here",
        "https://api.orquestra.dev/mcp"
      ]
    }
  }
}
```

You can regenerate a scope key at any time from My Lists — the old key stops working immediately. Regeneration does not affect the programs in the list.
