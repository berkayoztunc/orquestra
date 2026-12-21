Orquestra turns a Solana program's IDL into something you can call: it lists the program's instructions, builds unsigned transactions from an instruction name plus accounts and arguments, simulates them, and explains what a transaction will do before anyone signs it. Signing and sending always stay with you.

## Choose how to use it

| You are building… | Use | Start here |
| --- | --- | --- |
| An AI agent or chat assistant that acts on Solana | The **MCP server** (`https://api.orquestra.dev/mcp`) | [MCP Server](/docs/mcp) |
| A backend, bot, dashboard or wallet flow | The **REST API** (`https://api.orquestra.dev`) | [REST API Overview](/docs/api) |
| A common action (stake, swap, transfer…) with few inputs | A published **flow** | [Flows API](/docs/api/flows) · [Flow Engine](/docs/flow-engine) |
| Local scripts or signing in your own process | The **CLI** and npm **packages** | [CLI](/docs/cli) · [Published Packages](/docs/packages) |

All of them use the same IDL registry and the same transaction builder, so a transaction built over MCP is the same as one built over REST.

## How a transaction is made

1. **Find the program.** Search the registry, or resolve a program id you already know.
2. **Read its instructions.** Each instruction lists the accounts and arguments it needs.
3. **Fill in the accounts.** Derive PDAs and look up accounts where needed.
4. **Build — and simulate.** Orquestra returns an unsigned transaction. With `simulate: true` it also runs it against the RPC and decodes a failure into the program's own error name.
5. **Check, then sign.** Explain the transaction (balance changes, risk signals) and sign it in your wallet or signer.

Missing token accounts are handled for you: when a signer's associated token account (ATA) is one of the instruction's accounts and does not exist yet, the build puts an idempotent create-ATA instruction in front of it. See [Build Transactions](/docs/api/build#missing-token-accounts-atas).

## First transaction over REST

Resolve a program id to its Orquestra project:

```bash
curl https://api.orquestra.dev/api/projects/by-program/{programId}
```

List its instructions — names, accounts and arguments:

```bash
curl https://api.orquestra.dev/api/{projectId}/instructions
```

Build one, with a simulation:

```bash
curl -X POST https://api.orquestra.dev/api/{projectId}/instructions/{instructionName}/build \
  -H "Content-Type: application/json" \
  -d '{
    "accounts": { "user": "<wallet>", "vault": "<vault>" },
    "args": { "amount": "1000000" },
    "feePayer": "<wallet>",
    "simulate": true,
    "encoding": "base64"
  }'
```

`serializedTransaction` in the response is the unsigned transaction to sign. `simulationError` is `null` when the simulation succeeded. Next: [Sign & Send](/docs/sign-and-send).

Before signing a transaction you did not build yourself, explain it:

```bash
curl -X POST https://api.orquestra.dev/api/tx/explain \
  -H "Content-Type: application/json" \
  -d '{ "serializedTransaction": "<base64 or base58>" }'
```

Or paste it into the [Transaction Simulator](/simulator).

## First transaction with an AI agent

Add the MCP server to your client, for example Claude Code:

```bash
claude mcp add --transport http orquestra https://api.orquestra.dev/mcp
```

Then ask in plain words, for example: *"Find the Marinade program on Orquestra, build a deposit of 1 SOL for my wallet `<wallet>`, simulate it, and explain it before I sign."* The agent uses `search_programs`, `list_instructions`, `build_instruction` and `explain_transaction`. Other clients: [MCP Server](/docs/mcp#clients).

## Good to know

- **Nothing is signed or sent by Orquestra.** Every transaction comes back unsigned.
- **Mainnet by default.** Pass `network` (`devnet`, `testnet`) or your own `rpcUrl` from an allowlisted provider. See [Networks and RPC URLs](/docs/api#networks-and-rpc-urls).
- **Manually uploaded IDLs are hidden by default.** They are not verified on chain. See [IDL provenance](/docs/api#idl-provenance).
- **Rate limits are per IP.** See [Rate limits](/docs/api#rate-limits).
