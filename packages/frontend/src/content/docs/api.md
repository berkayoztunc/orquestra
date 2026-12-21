The REST API is the same surface the MCP server and the web app use. This page covers what every endpoint shares. The endpoint pages are:

| Page | What it covers |
| --- | --- |
| [Programs & IDL](/docs/api/programs) | Search programs, resolve a program id, read instructions, accounts, errors, events, types, docs and `llms.txt`. |
| [Build Transactions](/docs/api/build) | `POST /api/{projectId}/instructions/{name}/build` — unsigned legacy, v0 or v1 transactions, optional simulation and balance changes. |
| [Simulate & Explain](/docs/api/simulate) | `POST /api/tx/simulate` and `POST /api/tx/explain` — run any transaction, see balance changes and risk signals. |
| [Accounts & PDAs](/docs/api/accounts) | Derive PDAs, fetch and decode accounts, query program-owned accounts with filters. |
| [Flows API](/docs/api/flows) | List published flows and run them: a few inputs in, simulated unsigned transactions out. |

Machine-readable: [OpenAPI spec](https://api.orquestra.dev/openapi.json) · [API catalog](https://api.orquestra.dev/.well-known/api-catalog).

## Base URL

```text
https://api.orquestra.dev
```

All request and response bodies are JSON. Send `Content-Type: application/json` on POST requests.

## Typical sequence

1. `GET /api/projects/by-program/{programId}` — resolve the program to a project id (or search with `GET /api/projects?search=`).
2. `GET /api/{projectId}/instructions` — the instruction's accounts and arguments.
3. `GET /api/{projectId}/pda` and `POST /api/{projectId}/pda/derive` — fill in PDA accounts.
4. `POST /api/{projectId}/instructions/{name}/build` with `simulate: true` — the unsigned transaction and the simulation result.
5. `POST /api/tx/explain` — optional: what the transaction does and what it moves, before signing.
6. Sign and send it yourself. See [Sign & Send](/docs/sign-and-send).

## Authentication

Reading public programs, building, simulating and explaining need **no authentication**. Credentials matter only for private projects and for managing your own projects and keys.

| Header | Use it for |
| --- | --- |
| `Authorization: Bearer <token>` | Your own private projects, project settings, API keys and lists. The token comes from the GitHub sign-in on orquestra.dev. |

Project API keys created on a project page are not checked by the endpoints on these pages yet; you do not need to send one.

Requests that carry an `Authorization` or `X-API-Key` header skip the shared response cache, so they always get fresh data.

## Rate limits

Limits are per client IP, over a 60-second window.

| Scope | Limit |
| --- | --- |
| All `/api/*` and `/flows/*` requests | 100 / minute |
| `POST …/instructions/{name}/build` and `POST /api/tx/simulate` | 30 / minute (also counted in the 100) |
| `POST /api/tx/explain` | 5 / minute |
| Balance changes (`includeDiffs: true` on build, simulate or flows) | 60 / minute. Over the limit the request still succeeds, without balance changes, and says why. |
| MCP tool calls (`/mcp`) | 30 / minute |

Every rate-limited response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (Unix seconds). Over the limit you get:

```json
{
  "error": "Too Many Requests",
  "message": "Rate limit exceeded. Try again in 42 seconds.",
  "retryAfter": 42
}
```

with status `429` and a `Retry-After` header.

## Errors

Errors are JSON with an `error` message, and a stable `code` where a client can act on it:

```json
{ "error": "RPC host \"example.com\" is not allowlisted. …", "code": "RPC_URL_NOT_ALLOWED" }
```

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | — | Missing or invalid input. The message names the field. |
| 400 | `RPC_URL_NOT_ALLOWED` | The `rpcUrl` host is not on the allowlist. See below. |
| 400 | `INVALID_TRANSACTION` | The transaction given to simulate or explain could not be decoded. |
| 403 | `MANUAL_IDL_BLOCKED` | Build refused: the program's IDL was uploaded manually. See [IDL provenance](#idl-provenance). |
| 404 | `MANUAL_IDL_HIDDEN` | Program hidden: its IDL was uploaded manually. |
| 404 | — | Project, instruction or account not found. |
| 429 | — | Rate limit. See above. |
| 503 | `RPC_RATE_LIMITED` | The Solana RPC is rate-limiting Orquestra. Retry after `retryAfter` seconds. |

Simulation failures are **not** HTTP errors. A build with `simulate: true` returns `200` with `simulationError` set, the logs, and — when the program's IDL defines it — the decoded error name.

## Networks and RPC URLs

Endpoints that touch the chain accept `network`: `mainnet-beta` (default), `devnet` or `testnet`. GET endpoints take it as `?network=`, POST endpoints in the body.

You can also pass your own `rpcUrl`. To keep the service from being used to call arbitrary hosts, only these hosts are accepted:

| Host | Notes |
| --- | --- |
| `api.mainnet-beta.solana.com`, `api.devnet.solana.com`, `api.testnet.solana.com` | Public Solana RPC |
| `*.helius-rpc.com` | Helius |
| `*.quiknode.pro` | QuickNode |
| `*.rpcpool.com` | Triton |

Any other host returns `400 RPC_URL_NOT_ALLOWED`. Responses only ever echo the RPC **host** (`rpcUrlHost`), never the full URL, so an API key inside it is not exposed.

## Encodings

Unsigned transactions come back as `serializedTransaction`:

- `encoding: "base58"` (default for legacy and v0 builds) or `"base64"` (default for v1, and the format the Solana RPC and most wallets expect).
- `base58` is refused for transactions over 1232 bytes.

`POST /api/tx/simulate` reads `base64` unless you pass `encoding: "base58"`. `POST /api/tx/explain` accepts either and detects which one it got.

## IDL provenance

Project detail, by-program, `/instructions`, `/docs` and build responses carry a `provenance` object (`origin`, `idlSource`, `verifiedOnChain`, `notice`) describing where the IDL came from.

- `origin: "onchain"` — the IDL was read from the program's on-chain IDL account (`anchor` or `pmp`).
- `origin: "manual"` — **no on-chain IDL exists**; the project owner uploaded the IDL. It is not verified against the chain, so check instruction names, accounts and arguments before signing. `notice` explains this, and the same warning is added to `llms.txt`, docs and MCP tool output.

When a program has an on-chain IDL, an upload or update is replaced by the on-chain IDL, and the response `warnings` list any differences. If the chain cannot be reached, uploads fail with `503 ONCHAIN_IDL_CHECK_FAILED` instead of guessing.

## Manual-IDL projects (secure)

Projects whose IDL was **uploaded manually** are unverified and may be malicious, so they are excluded by default. Pass `secure=false` to opt in explicitly. `secure` defaults to `true`; only an explicit `false` changes it.

| Surface | Default | With `secure=false` |
| --- | --- | --- |
| `GET /api/projects` (browse and search) | Not listed | Listed |
| `GET /api/projects/by-program/{programId}` | `404` (`MANUAL_IDL_HIDDEN`); the owner still sees it | Returned |
| `POST /api/{projectId}/instructions/{name}/build` | `403` (`MANUAL_IDL_BLOCKED`); the owner may still build | Builds, response carries `provenance` |
| MCP `search_programs`, `build_instruction`, `simulate_instruction` | Hidden / refused | Allowed, with the manual-IDL warning |

`GET /api/projects?uploaded=user` returns only manually uploaded projects (it implies `secure=false`).

Use `?secure=false` on GET routes, and `"secure": false` in the build body. Only do this when the user explicitly asked for that program and trusts its uploader: a manual IDL is just the uploader's claim about what a program does, and anyone can upload one for a program id they do not control.

## REST or MCP

- **REST** — backends, bots, dashboards, custom signing services. You control every call.
- **MCP** — AI agents. The `/mcp` endpoint exposes the same operations as tools, plus server instructions that tell the agent the right order (find → inspect → build → simulate → explain). See [MCP Server](/docs/mcp).
