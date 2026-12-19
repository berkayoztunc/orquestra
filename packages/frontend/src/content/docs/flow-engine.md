## What is a flow

A **flow** is a ready-made transaction recipe. You give it a few inputs, such as a wallet, a mint and an amount. The Flow Engine finds every other account, builds the instructions and simulates the result. You get an **unsigned** transaction back and sign it yourself.

| Without a flow | With a flow |
| --- | --- |
| Find, derive and order every account (often 20+) | Give 3–5 inputs |
| Encode the instruction arguments yourself | Plain values: addresses, numbers, true/false |
| Hope the transaction works | It has already been simulated against the live chain |

Flows never sign and never hold funds. Browse and try them on [Flows](/flows).

## Connect

Flows are part of the Orquestra MCP server. One line connects them:

```bash
claude mcp add --transport http orquestra https://api.orquestra.dev/mcp
```

Other clients: [MCP Server](/docs/mcp).

## Run a flow

1. **`list_flows`**: find one by text, intent or protocol. Each result lists its inputs.
2. **`estimate_flow`**: run it with your inputs. Returns the unsigned transaction(s), already simulated.
3. Sign and send with your own wallet ([Sign & Send](/docs/sign-and-send)).

The same run over REST:

```bash
curl -X POST https://api.orquestra.dev/flows/<slug>/estimate \
  -H "Content-Type: application/json" \
  -d '{ "inputs": { ... }, "network": "mainnet-beta" }'
```

## Build your own

No flow for your case? Your agent can write one. The server never writes flows itself, it only checks and runs them.

| Step | Tool | What happens |
| --- | --- | --- |
| 1 | `get_flow_schema` | Returns the flow language and every building block, with an example |
| 2 | (you) | Write the flow as JSON |
| 3 | `validate_flow` | Checks the structure. Fast, no chain access |
| 4 | `simulate_flow` | Runs it for real against the chain. Nothing is published |
| 5 | `publish_flow` | Puts it in the catalog. Needs an ingest key, and only a flow that passed step 4 |

Repeat steps 3 and 4 until the simulation passes.

**How a flow is built.** A flow is a short chain of steps. The first steps look things up: PDAs, token accounts, on-chain state, quotes. Then a step builds each instruction from the program's IDL, and the last step puts them into one transaction. A step marked optional (`?`) is left out when it isn't needed, for example creating a token account that already exists.

## Transaction format

Flows return a **v0** transaction by default. Pass `txVersion: "v1"` for larger transactions (up to 4096 bytes and 64 accounts, no lookup tables), or `"legacy"`.

## When something fails

| Message | Meaning | What to do |
| --- | --- | --- |
| Compile failed | The flow JSON is wrong | Fix the flow |
| Run failed | A step failed with these inputs. The step is named | Check the inputs that step uses |
| Not found | No published flow with that slug | Call `list_flows` |
| System error | A server problem | Retry later |
