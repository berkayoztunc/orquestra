# Architecture

Orquestra is a Bun monorepo with a Cloudflare backend and a React frontend.

## Packages

| Path | Purpose |
| --- | --- |
| `packages/frontend` | React dashboard built with Vite and Tailwind |
| `packages/worker` | Hono API, MCP server, auth, docs, and Cloudflare bindings |
| `packages/shared` | Shared TypeScript types and helpers |
| `packages/cli` | Local discovery utilities for scanning programs and IDLs |
| `agents` | Agent skill contracts for Orquestra MCP workflows |
| `docs` | GitBook documentation |

## Backend

The worker uses:

- Hono for routing
- Cloudflare Workers for runtime
- Cloudflare D1 for relational data
- Cloudflare KV for IDL and docs cache
- Cloudflare AI for optional categorization and analysis
- Web Crypto API for JWT handling
- Streamable HTTP MCP transport for `/mcp`

## Frontend

The dashboard uses:

- React 18
- TypeScript
- Vite
- Tailwind CSS
- Zustand stores
- GitHub OAuth session state

## Core Flow

1. A user uploads an IDL from the dashboard or ingest endpoint.
2. The worker validates and parses the IDL.
3. The project and IDL version are stored in D1.
4. The latest IDL and generated docs are cached in KV.
5. Public project data becomes available through REST, `llms.txt`, OpenAPI, and MCP.
6. Agents or clients inspect instructions, derive PDAs, fetch account data, simulate calls, or build unsigned transactions.

## Supported IDL Formats

- Anchor IDL
- Codama IDL, spec 1.x (`codama-v1`)
- Codama IDL, spec 2.x (`codama-v2`)

`detectIdlKind` (`services/codama-v2/detect.ts`) picks the format from the raw JSON: a Codama `rootNode` whose `version` major is 2 or higher is v2, a lower major is v1, and anything else is Anchor. IDLs are stored exactly as uploaded; Orquestra never converts one format into another.

Codama v2 has its own module, `services/codama-v2/`, separate from the v1 code. Its codec is checked against the official `@codama/dynamic-codecs` through golden vectors (`packages/worker/tests/fixtures/codama-v2/golden.json`).

The API takes raw integers; fixed-point amounts are `value × base^scale`. Large integers may be sent as strings. The instruction resolver fills defaults on its own: PDAs, injected/provided values, account data, conditionals, and the program id. Custom `codama.resolver` values cannot run on the server, so callers pass them in.

Every format supports instruction inspection and PDA derivation. Account decoding depends on recognizable account discriminators and type definitions in the IDL.

Kill switch: `CODAMA_V2_DISABLED=1` rejects Codama v2 IDLs at upload, at ingest, and at REST build.
