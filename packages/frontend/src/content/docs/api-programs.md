These endpoints read public program metadata: the project catalog, raw IDLs, instruction schemas, generated docs, AI analysis, and `llms.txt`. They are all `GET`, need no authentication, and change nothing on chain.

Authentication, error format, network selection and the `secure` / provenance rules are covered once in the [API overview](/docs/api). To turn an instruction into a transaction, go to [Build transactions](/docs/api/build). For PDAs and on-chain account data, see [Accounts & PDAs](/docs/api/accounts).

## Common behaviour

| Topic | Behaviour |
| --- | --- |
| Base URL | `https://api.orquestra.dev` |
| Auth | Not required. A valid `Authorization: Bearer <session-token>` also returns your own private projects on endpoints marked **owner-aware** below. Invalid tokens are ignored, not rejected. |
| Rate limit | Every `/api/*` path: 100 requests per minute per IP. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`. Over the limit: `429` with `Retry-After`. `/project/{projectId}/llms.txt` and `/api/discovery/sitemap` are not rate limited. |
| Response cache | Anonymous `GET`s on some endpoints are cached server-side (see each section). Cached responses carry `X-Cache: HIT-EDGE`, `HIT-KV` or `MISS`. Requests with an `Authorization` or `X-API-Key` header skip the cache. |
| Private projects | Anonymous callers never see private projects. Some endpoints answer `404`, others `403`; each section lists which. |
| RPC errors | Endpoints that touch Solana RPC can return `503` with code `RPC_RATE_LIMITED` and a `Retry-After` header. |

Error bodies are JSON with an `error` string. Only a few errors also carry a `code`.

```json
{ "error": "Project not found or not public" }
```

## List and search programs

`GET /api/projects`

Lists public projects, or runs a full-text search when `search` is set. Owner-aware: with a Bearer token, your private projects are included.

Without `search`, results are sorted by `sort`. With `search`, results are ranked by 7-day activity, then text relevance, and `sort` is ignored. A `search` value that looks like a base58 address (32–44 chars) is first matched exactly against `program_id`.

Manually uploaded IDLs are hidden unless you pass `secure=false`. See [Manual-IDL projects](/docs/api).

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `search` | query | string | — | Free text over name, aliases, tags, category and description. Max 100 characters. |
| `page` | query | integer | `1` | Page number, 1-based. Invalid values fall back to `1`. |
| `limit` | query | integer | `20` | Page size. Capped at `100`. Invalid values fall back to `20`. |
| `sort` | query | `active` \| `recent` \| `new` | `active` | Browse mode only. `active` = 7-day unique users, then 7-day transactions. `recent` = last updated. `new` = created date. |
| `verified` | query | `1` | — | Only verified projects. |
| `has_ai_docs` | query | `1` | — | Only projects with an AI analysis. |
| `secure` | query | boolean | `true` | `false`, `0` or `no` includes manually uploaded IDLs. |
| `uploaded` | query | `user` | — | Only manually uploaded IDLs. Implies `secure=false`. |

There is no `category` filter. Search for the category name instead.

### Example

```bash
curl "https://api.orquestra.dev/api/projects?search=staking&limit=2"
```

```json
{
  "projects": [
    {
      "id": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
      "name": "marinade_finance",
      "description": "Liquid staking protocol",
      "program_id": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
      "is_public": 1,
      "updated_at": "2026-12-01T10:22:31.000Z",
      "username": "example-user",
      "avatar_url": "https://avatars.githubusercontent.com/u/1",
      "category": "staking",
      "tags": "liquid-staking,msol",
      "aliases": "marinade",
      "is_verified": 1,
      "unique_users_7d": 1234,
      "tx_count_7d": 56789,
      "fees_sol_7d": 12.5,
      "has_ai_docs": 1,
      "relevance_score": 8.21,
      "match_type": "description"
    }
  ],
  "pagination": { "page": 1, "limit": 2, "total": 7, "totalPages": 4 },
  "search": { "query": "staking", "relevance_ranked": true }
}
```

Field differences by mode:

| Mode | Extra fields per project | `search` object |
| --- | --- | --- |
| Browse (no `search`) | `icon_url`, `website`, `category_source` | absent |
| Search | `relevance_score`, `match_type` (`name`, `aliases`, `tags`, `category`, `description`) | present |

`tags` and `aliases` are comma-separated strings. Metric fields are `null` when no metrics exist yet.

### Caching

Anonymous responses are cached for 30 seconds. No `Cache-Control` header is sent.

### Errors

| Status | Body | When |
| --- | --- | --- |
| `400` | `Search term too long (max 100 characters)` | `search` over 100 characters |
| `500` | `Failed to list projects` | Server error |

## Get a project

`GET /api/projects/{projectId}`

Returns one project with its latest IDL version, provenance, staleness, socials and category. Owner-aware. Use it when you already have a project ID.

This endpoint does not apply `secure`. Manually uploaded projects are returned, with `provenance.origin: "manual"` and a `notice`.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/projects/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90
```

```json
{
  "project": {
    "id": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
    "user_id": "system",
    "name": "marinade_finance",
    "description": "Liquid staking protocol",
    "program_id": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
    "is_public": 1,
    "is_verified": 1,
    "verified_at": "2026-10-02T08:00:00.000Z",
    "custom_docs": null,
    "created_at": "2026-03-14T12:00:00.000Z",
    "updated_at": "2026-12-01T10:22:31.000Z",
    "username": "orquestra",
    "avatar_url": null,
    "latestVersion": 3,
    "latestVersionDate": "2026-12-01T10:22:31.000Z",
    "provenance": {
      "origin": "onchain",
      "idlSource": "anchor",
      "verifiedOnChain": true,
      "notice": null
    },
    "idlStaleness": null,
    "socials": {
      "website": "https://example.com",
      "twitter": null,
      "discord": null,
      "telegram": null,
      "github": null
    },
    "category": "staking",
    "categoryTags": ["liquid-staking", "msol"],
    "iconUrl": null,
    "isVerifiedIdentity": false,
    "apiKeyCount": 0,
    "isOwner": false
  }
}
```

| Field | Meaning |
| --- | --- |
| `latestVersion` | Newest stored IDL version number. `0` when the project has no IDL. |
| `provenance` | Where the IDL came from. See [IDL provenance](/docs/api). |
| `idlStaleness` | `null`, or an object when the program was upgraded after the stored IDL and there is no on-chain IDL to sync from: `stale`, `programId`, `programDataAddress`, `programDeploySlot`, `programDeployedAt`, `idlVersion`, `idlCreatedAt`, `checkedAt`. |
| `socials` | Owner-set links win. Helius-verified data fills in `website`, `twitter`, `discord`. |
| `isVerifiedIdentity` | `true` when the category data came from Helius. |
| `apiKeyCount` | Always `0` unless you are the owner. |

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found` | Unknown ID |
| `403` | `Access denied` | Private project, not the owner |
| `500` | `Failed to get project` | Server error |

## Resolve a program ID

`GET /api/projects/by-program/{programId}`

Finds the Orquestra project for a Solana program ID. Owner-aware. Use it when you start from an on-chain address.

If no project exists yet, Orquestra reads the program's on-chain Anchor IDL from mainnet-beta, creates a public project for it, and returns it. That first response is smaller: it has `id`, `user_id`, `name`, `description`, `program_id`, `is_public`, `created_at`, `updated_at`, `username`, `avatar_url`, `latestVersion`, `latestVersionDate`, `socials` (empty), `apiKeyCount`, `isOwner`, and no `provenance`. Later calls return the full shape from [Get a project](#get-a-project).

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `programId` | path | string (base58) | — | Solana program address. |
| `secure` | query | boolean | `true` | `false`, `0` or `no` returns projects whose latest IDL was uploaded manually. The owner always sees their own. |

### Example

```bash
curl https://api.orquestra.dev/api/projects/by-program/MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD
```

The response is `{ "project": { ... } }`, same as [Get a project](#get-a-project).

### Errors

| Status | Body / code | When |
| --- | --- | --- |
| `404` | code `MANUAL_IDL_HIDDEN` | Latest IDL is a manual upload and `secure` is not `false` |
| `404` | `Program not found on-chain or does not have an Anchor IDL` | Not in Orquestra and no on-chain Anchor IDL |
| `403` | `Access denied` | Private project, not the owner |
| `503` | code `RPC_RATE_LIMITED` | Solana RPC rate limit during the on-chain lookup |
| `500` | `Failed to look up program` (+ `details`) | Server error |

```json
{
  "error": "This program's IDL was uploaded manually and no on-chain IDL exists, so it is hidden by default. Pass secure=false to include it, and only if you trust the uploader.",
  "code": "MANUAL_IDL_HIDDEN"
}
```

## Get an IDL

`GET /api/{projectId}/idl`

Returns the latest raw IDL exactly as stored (Anchor or Codama JSON), with provenance. Owner-aware. Use it when you need the full IDL, for example to generate a client.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/idl
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "programId": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
  "idl": {
    "address": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
    "metadata": { "name": "marinade_finance", "version": "0.1.0", "spec": "0.1.0" },
    "instructions": [ "…" ],
    "accounts": [ "…" ],
    "types": [ "…" ]
  },
  "provenance": { "origin": "onchain", "idlSource": "anchor", "verifiedOnChain": true, "notice": null }
}
```

### Caching

Anonymous responses are cached for 60 seconds, with `Cache-Control: public, max-age=0, s-maxage=60`.

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found or not public` | Unknown ID, private project, or no IDL |
| `500` | `Failed to get IDL` | Server error |

## Get a specific IDL version

`GET /api/idl/{projectId}`

Returns one stored IDL version. Without `version`, returns the latest. Owner-aware. Adds `idlKind` (`anchor`, `codama-v1`, `codama-v2`) and `idlSpecVersion` (Codama spec version, else `null`). This endpoint has no `provenance` field; read it from [Get a project](#get-a-project).

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |
| `version` | query | integer | latest | IDL version number from [List IDL versions](#list-idl-versions). |

### Example

```bash
curl "https://api.orquestra.dev/api/idl/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90?version=2"
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "projectName": "marinade_finance",
  "programId": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
  "version": 2,
  "idl": { "…": "…" },
  "idlKind": "anchor",
  "idlSpecVersion": null,
  "cpiMd": null,
  "createdAt": "2026-08-20T09:15:00.000Z"
}
```

When the IDL is served from the IDL cache, the response is shorter: `projectId`, `idl`, `idlKind`, `idlSpecVersion`, and `"source": "cache"`. Do not rely on `version` or `programId` being present.

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `IDL not found` | Unknown or private project, or no such version |
| `500` | `Failed to get IDL` (+ `details`) | Server error |

## List IDL versions

`GET /api/idl/{projectId}/versions`

Lists every stored IDL version, newest first. Owner-aware.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/idl/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/versions
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "versions": [
    { "id": "b7e1d0c2-5a4f-4c3b-9e8d-7f6a5b4c3d2e", "version": 3, "created_at": "2026-12-01T10:22:31.000Z" },
    { "id": "c8f2e1d3-6b5a-4d4c-8f9e-8a7b6c5d4e3f", "version": 2, "created_at": "2026-08-20T09:15:00.000Z" }
  ]
}
```

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found` | Unknown or private project |
| `500` | `Failed to list versions` | Server error |

## List instructions

`GET /api/{projectId}/instructions`

Returns a parsed summary of every instruction: accounts with signer/writable flags and arguments with readable types. Use it to pick an instruction before you [build a transaction](/docs/api/build). Public projects only; a Bearer token does not unlock private projects here.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/instructions
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "programName": "marinade_finance",
  "programId": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
  "idlStandard": "anchor",
  "idlSpecVersion": null,
  "instructions": [
    {
      "name": "deposit",
      "docs": ["Deposit SOL and receive mSOL"],
      "accountCount": 2,
      "argCount": 1,
      "accounts": [
        { "name": "state", "isMut": true, "isSigner": false, "isOptional": false },
        { "name": "transferFrom", "isMut": true, "isSigner": true, "isOptional": false }
      ],
      "args": [
        { "name": "lamports", "type": "u64", "isDefinedType": false, "definedTypeName": null, "fields": null }
      ]
    }
  ],
  "provenance": { "origin": "onchain", "idlSource": "anchor", "verifiedOnChain": true, "notice": null }
}
```

`idlStandard` is `anchor` or `codama`. For Codama IDLs, accounts with a fixed program address are left out of `accounts`, so `accountCount` can be lower than the raw IDL.

### Caching

Anonymous responses are cached for 60 seconds, with `Cache-Control: public, max-age=0, s-maxage=60`.

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found or not public` | Unknown or private project, or no IDL |
| `500` | `Failed to list instructions` | Server error |

## Get an instruction

`GET /api/{projectId}/instructions/{name}`

Returns one instruction in more detail than the list: each account also has `pda` (the IDL's PDA seed definition, or `null`), and each argument has `defaultValue`, a placeholder value for its type (`0`, `false`, `""`, the system program address, …), not a default the program applies. Public projects only.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |
| `name` | path | string | — | Instruction name exactly as in the IDL. Case-sensitive. |

### Example

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/instructions/deposit
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "programId": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
  "instruction": {
    "name": "deposit",
    "docs": ["Deposit SOL and receive mSOL"],
    "accounts": [
      { "name": "state", "isMut": true, "isSigner": false, "isOptional": false, "pda": null },
      { "name": "transferFrom", "isMut": true, "isSigner": true, "isOptional": false, "pda": null }
    ],
    "args": [
      { "name": "lamports", "type": "u64", "defaultValue": 0, "isDefinedType": false, "definedTypeName": null, "fields": null }
    ]
  },
  "provenance": { "origin": "onchain", "idlSource": "anchor", "verifiedOnChain": true, "notice": null }
}
```

For Codama IDLs, `pda` and `defaultValue` are always `null`. Use [Accounts & PDAs](/docs/api/accounts) for seed schemas.

### Caching

Anonymous responses are cached for 60 seconds, with `Cache-Control: public, max-age=0, s-maxage=60`.

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found or not public` | Unknown or private project |
| `404` | `Instruction "<name>" not found` | No instruction with that exact name |
| `500` | `Failed to get instruction` | Server error |

## List accounts, errors, events and types

`GET /api/{projectId}/accounts`
`GET /api/{projectId}/errors`
`GET /api/{projectId}/events`
`GET /api/{projectId}/types`

Return one section of the parsed IDL each. Public projects only. These responses have no `provenance` field.

| Endpoint | Array key | Item fields |
| --- | --- | --- |
| `/accounts` | `accounts` | `name`, `kind`, `docs`, `discriminator`, `fields[]` (`name`, `type`). Codama adds `discriminatorKind`, `discriminatorValue`, `size`, and `docs` per field. |
| `/errors` | `errors` | Anchor: the IDL's error entries (`code`, `name`, `msg`). Codama: `name`, `code`, `msg`. |
| `/events` | `events` | `name`, `discriminator`, `fields[]` (`name`, `type`). Codama events have an empty `discriminator`. |
| `/types` | `types` | `name`, `kind` (`struct`, `enum`, …), `fields[]` (`name`, `type`). Enums have an empty `fields`. |

Every response also has `projectId` and `programName`.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/errors
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "programName": "marinade_finance",
  "errors": [
    { "code": 6000, "name": "WrongReserveOwner", "msg": "Wrong reserve owner. Must be a system account" },
    { "code": 6001, "name": "NonEmptyReserveData", "msg": "Reserve must have no data" }
  ]
}
```

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/accounts
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "programName": "marinade_finance",
  "accounts": [
    {
      "name": "TicketAccountData",
      "kind": "struct",
      "docs": [],
      "discriminator": [133, 77, 18, 98, 211, 1, 231, 3],
      "fields": [
        { "name": "stateAddress", "type": "publicKey" },
        { "name": "beneficiary", "type": "publicKey" },
        { "name": "lamportsAmount", "type": "u64" }
      ]
    }
  ]
}
```

To fetch and decode live account data, see [Accounts & PDAs](/docs/api/accounts).

### Caching

Anonymous responses are cached for 60 seconds, with `Cache-Control: public, max-age=0, s-maxage=60`.

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found or not public` | Unknown or private project, or no IDL |
| `500` | `Failed to get accounts` / `errors` / `events` / `types` | Server error |

## Get generated docs

`GET /api/{projectId}/docs`

Returns Markdown documentation generated from the IDL, or the owner's custom docs if they wrote some. Owner-aware. A provenance and staleness warning is prepended to the Markdown when it applies; owners cannot remove it.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |
| `format` | query | `json` \| `md` \| `markdown` | `json` | `md` / `markdown` returns the Markdown as `text/plain`. |
| `refresh` | query | `1` \| `true` | — | Regenerate from the IDL instead of serving cached docs. Ignored for custom docs. |

### Example

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/docs
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "docs": "# marinade_finance\n\n…",
  "provenance": { "origin": "onchain", "idlSource": "anchor", "verifiedOnChain": true, "notice": null },
  "isCustom": false,
  "source": "summary-cache",
  "sections": {
    "overview": "…",
    "instructions": "…",
    "accounts": "…",
    "programAccounts": "…",
    "types": "…",
    "errors": "…",
    "events": "…"
  }
}
```

| Field | When present |
| --- | --- |
| `isCustom` | Always. `true` when the owner wrote the docs. |
| `source` | `summary-cache` or `cache` when served from a cache. Absent when freshly generated or custom. |
| `sections` | Generated docs, except when `source` is `cache`. Absent for custom docs. |

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found` | Unknown ID |
| `404` | `Project not found or not public` | Private project, or no IDL |
| `500` | `Failed to get documentation` | Server error |

## Get AI analysis

`GET /api/projects/{projectId}/ai-analysis`

Returns the latest AI-generated analysis of the program: a short description, capabilities, key instructions, risks, integration notes, and suggested instruction flows. Owner-aware. Use it for a quick overview before reading the full IDL. The text is model output; verify it against the IDL.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/projects/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/ai-analysis
```

```json
{
  "analysis": {
    "id": "d9a0b1c2-7e6f-4a5b-8c9d-0e1f2a3b4c5d",
    "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
    "idlVersionId": "b7e1d0c2-5a4f-4c3b-9e8d-7f6a5b4c3d2e",
    "idlVersion": 3,
    "shortDescription": "Liquid staking: deposit SOL, receive mSOL.",
    "detailedAnalysis": {
      "summary": "…",
      "tags": ["staking", "liquid-staking"],
      "instructionCount": 24,
      "accountCount": 3,
      "errorCount": 80,
      "eventCount": 0,
      "capabilities": ["Stake SOL for mSOL"],
      "keyInstructions": [{ "name": "deposit", "purpose": "Stake SOL and mint mSOL" }],
      "accountsOverview": ["State: global protocol config"],
      "risks": ["…"],
      "integrationNotes": ["…"],
      "instructionFlows": [
        { "name": "Stake", "steps": ["1. deposit"], "description": "…" }
      ],
      "crossProgramAccounts": [
        { "account": "tokenProgram", "program": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "note": "SPL Token" }
      ]
    },
    "modelUsed": "example-model",
    "generatedAt": "2026-12-01T10:30:00.000Z",
    "createdAt": "2026-12-01T10:30:00.000Z"
  }
}
```

`instructionFlows` and `crossProgramAccounts` are optional. `detailedAnalysis` is `null` if the stored analysis cannot be parsed.

When no analysis exists yet, the status is still `200`:

```json
{ "analysis": null, "message": "No AI analysis available for this project" }
```

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found` | Unknown ID |
| `403` | `Access denied` | Private project, not the owner |
| `500` | `Failed to fetch AI analysis` (+ `details`) | Server error |

## Get known addresses

`GET /api/{projectId}/addresses`

Lists addresses the project owner labelled, such as config accounts, vaults or mints. Owner-aware. Useful for filling instruction accounts that are not PDAs.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/addresses
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "addresses": [
    {
      "id": "e1f2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b",
      "label": "mSOL mint",
      "address": "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So",
      "description": "Liquid staking token mint",
      "created_at": "2026-04-01T12:00:00.000Z"
    }
  ]
}
```

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found` | Unknown ID |
| `404` | `Project not found or not public` | Private project, not the owner |
| `500` | `Failed to list known addresses` | Server error |

## Get external API notes

`GET /api/{projectId}/external-apis`

Lists third-party HTTP APIs that the project owner documented (for example a quote or price API the program depends on). Orquestra does not call or proxy them. Owner-aware.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/external-apis
```

```json
{
  "projectId": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
  "endpoints": [
    {
      "id": "f2a3b4c5-d6e7-4f8a-9b0c-1d2e3f4a5b6c",
      "project_id": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
      "name": "Get APY",
      "method": "GET",
      "url": "https://api.example.com/v1/apy",
      "purpose": "Current staking APY",
      "parameters": [{ "name": "period", "description": "7d or 30d", "required": false }],
      "example_request": "curl https://api.example.com/v1/apy?period=7d",
      "response_notes": "Returns { apy: number }",
      "auth_notes": null,
      "created_at": "2026-05-10T09:00:00.000Z",
      "updated_at": "2026-05-10T09:00:00.000Z"
    }
  ]
}
```

### Errors

| Status | Body | When |
| --- | --- | --- |
| `404` | `Project not found` | Unknown ID |
| `404` | `Project not found or not public` | Private project, not the owner |
| `500` | `Failed to list external API endpoints` | Server error |

## Get llms.txt

`GET /project/{projectId}/llms.txt`

Returns one plain-text Markdown file for AI agents: a header with the project's REST endpoints and usage rules, then known addresses, external API notes, AI instruction flows and cross-program accounts, followed by the full generated (or custom) docs. A provenance and staleness warning is prepended when it applies. The MCP tool `read_llms_txt` returns the same content; see [MCP](/docs/mcp).

Note the path: `/project/…` (singular), not under `/api`. Public projects only; there is no owner access. There is no global `/llms.txt` on the API host.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string (UUID) | — | Orquestra project ID. |

### Example

```bash
curl https://api.orquestra.dev/project/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90/llms.txt
```

```text
# Orquestra llms.txt
Project: marinade_finance
Project ID: 3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90
Program ID: MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD
API Base: https://api.orquestra.dev/api/3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90

Available endpoints:
  GET  https://api.orquestra.dev/api/3f2a9c1e-…/instructions            — list all instructions
  …
```

### Caching

Cached for 60 seconds, with `Cache-Control: public, max-age=0, s-maxage=60`. Not rate limited.

### Errors

Errors are plain text, not JSON.

| Status | Body | When |
| --- | --- | --- |
| `404` | `Not Found` | Unknown ID, or no IDL |
| `403` | `Forbidden` | Private project |
| `500` | `Failed to generate llms.txt` | Server error |

## List IDL updates

`GET /api/updates`

Lists on-chain IDL changes detected by the daily sync, newest first. Use it to notice when a program you depend on was upgraded.

### Parameters

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `project_id` | query | string (UUID) | — | Only updates for this project. |
| `page` | query | integer | `1` | Page number, 1-based. |
| `limit` | query | integer | `20` | Page size. Capped at `100`. |

### Example

```bash
curl "https://api.orquestra.dev/api/updates?limit=1"
```

```json
{
  "updates": [
    {
      "id": "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d",
      "project_id": "3f2a9c1e-8b7d-4e21-9a55-0c6d2f1b7a90",
      "program_id": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD",
      "program_name": "marinade_finance",
      "old_version": 2,
      "new_version": 3,
      "old_hash": "9f86d081…",
      "new_hash": "2c26b46b…",
      "detected_at": "2026-12-01T10:22:31.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 1, "total": 42, "totalPages": 42 }
}
```

### Errors

| Status | Body | When |
| --- | --- | --- |
| `500` | `Failed to list updates` | Server error |

## List all program IDs

`GET /api/discovery/sitemap`

Returns the program ID and last update time of every public project, newest first. Manually uploaded IDLs are excluded. Use it to crawl or mirror the catalog without paging through `/api/projects`.

### Example

```bash
curl https://api.orquestra.dev/api/discovery/sitemap
```

```json
{
  "entries": [
    { "programId": "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD", "lastmod": "2026-12-01T10:22:31.000Z" }
  ],
  "generatedAt": "2026-12-21T09:00:00.000Z"
}
```

Sent with `Cache-Control: public, max-age=300`. Not rate limited. No parameters.

## Next steps

- [Build transactions](/docs/api/build) from an instruction.
- [Simulate](/docs/api/simulate) a built transaction before signing.
- [Accounts & PDAs](/docs/api/accounts): seed schemas, PDA derivation, account decoding.
- [Flows](/docs/api/flows): multi-step recipes.
- [MCP](/docs/mcp): the same data as agent tools (`search_programs`, `list_instructions`, `read_llms_txt`, `get_ai_analysis`).
