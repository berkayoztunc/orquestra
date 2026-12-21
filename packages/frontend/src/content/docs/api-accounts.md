Read program state through a project's IDL: list the PDAs a program defines, derive their addresses, fetch and decode a single account, and scan all accounts a program owns with filters.

All four endpoints sit under `https://api.orquestra.dev/api/{projectId}`. For authentication, rate limits, the error format and the `network` / `rpcUrl` rules, see [REST API](/docs/api).

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/{projectId}/pda` | List PDA-derivable accounts and their seed schemas. |
| POST | `/api/{projectId}/pda/derive` | Derive one PDA address from seed values. |
| GET | `/api/{projectId}/pda/fetch/{address}` | Fetch one account and decode it against the IDL. |
| POST | `/api/{projectId}/program-accounts/query` | Scan program-owned accounts with filters and decode the results. |

## Access

- Public projects need no credentials.
- A private project is visible only to its owner. Send the owner's session token as `Authorization: Bearer <token>` on `pda/derive`, `pda/fetch` and `program-accounts/query`. These routes do not read `X-API-Key`.
- `GET /pda` reads the public summary only. It returns `404` for a private project, even for its owner.
- Every `/api/*` route shares the general API rate limit of 100 requests per minute.

All four endpoints work with Anchor, Codama v1 and Codama v2 IDLs. Where the formats behave differently, it is noted below.

## List PDAs

`GET /api/{projectId}/pda`

Returns every account the IDL marks as a PDA, with the seeds needed to derive it.

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string | — | Orquestra project ID. |

```bash
curl https://api.orquestra.dev/api/{projectId}/pda
```

```json
{
  "projectId": "{projectId}",
  "programId": "8EoLpKsbb3hxgWstdSkuvx1AeMKn7HPNkC3XjfpvL7Pt",
  "pdaAccounts": [
    {
      "instruction": "initialize_vault",
      "account": "vault",
      "seeds": [
        { "kind": "const", "description": "vault" },
        { "kind": "account", "name": "authority", "type": "pubkey" },
        { "kind": "arg", "name": "vault_id", "type": "u64" }
      ],
      "customProgram": null
    }
  ]
}
```

### Fields

| Field | Description |
| --- | --- |
| `instruction` | Instruction that declares the account. Empty string for a Codama PDA defined in `program.pdas`. |
| `account` | Account name in the instruction, or the PDA name for `program.pdas` entries. Pass it as `account` to `pda/derive`. |
| `seeds[].kind` | `const`, `arg`, `account` or `account_field`. |
| `seeds[].name` | Key to use in `seedValues`. Missing on `const` seeds. |
| `seeds[].description` | Constant seed as text, or `0x…` hex when it is not valid UTF-8. Codama `programIdPdaSeedNode` seeds show `program_id`. |
| `seeds[].type` | Declared type of the seed, when the IDL resolves it (`u64`, `pubkey`, `string`…). It sets how your value is encoded. |
| `customProgram` | Program the PDA is derived under, when it is not the project's program (for example an associated token account). `null` otherwise. |

The same account can appear once per instruction that declares it. In Anchor IDLs, a seed path with a dot (for example `board.round_id`) is listed as `account_field`.

## Derive a PDA

`POST /api/{projectId}/pda/derive`

Computes the address and bump. Nothing is read from the chain.

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string | — | Orquestra project ID. |
| `instruction` | body | string | `""` | Instruction that declares the account. Required for Anchor. Ignored for Codama v1. For Codama v2, it restricts the lookup to that instruction's accounts. |
| `account` | body | string | — | Required. Account name from `GET /pda`, or a Codama PDA name. |
| `seedValues` | body | object | `{}` | Seed values keyed by `seeds[].name`. Constant seeds are filled in for you. |

```bash
curl -X POST https://api.orquestra.dev/api/{projectId}/pda/derive \
  -H "Content-Type: application/json" \
  -d '{
    "instruction": "initialize_vault",
    "account": "vault",
    "seedValues": {
      "authority": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      "vault_id": 12
    }
  }'
```

```json
{
  "pda": "6qBu99VFQ5fKwYiWkseEHZJFeVaPP3PUxiCJcL284Z3z",
  "bump": 255,
  "programId": "8EoLpKsbb3hxgWstdSkuvx1AeMKn7HPNkC3XjfpvL7Pt",
  "seeds": [
    { "kind": "const", "description": "vault", "hex": "7661756c74" },
    {
      "kind": "account",
      "name": "authority",
      "value": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      "hex": "6752055c20b3e9d8746656ddf73855507f87ab6d87523e4c76a7fa36096a99eb"
    },
    { "kind": "arg", "name": "vault_id", "value": 12, "hex": "0c00000000000000" }
  ]
}
```

`programId` is the program the address was derived under. `seeds[].hex` is the exact byte string used for each seed, so you can check the encoding.

Pass `pda` as the account address when you [build an instruction](/docs/api/build).

### Seed values

Each seed is encoded from its declared `type`. Strings and numbers are written raw: there is no length prefix.

| Seed type | Give | Encoded as |
| --- | --- | --- |
| `pubkey` / `publicKey` (and `account` seeds) | base58 address string | 32 bytes |
| `u8` … `u128`, `i8` … `i128` | number, or decimal string for values above 2^53 | little-endian at the declared width |
| `string` | string | UTF-8 bytes |
| `bool` | `true` / `false` | 1 byte |
| `bytes` (Codama) | base64 string | decoded bytes |

Each seed can be at most 32 bytes.

Format notes:

- **Anchor.** A type the table does not list, such as `[u8; 32]`, `Vec<u8>` or a defined type, is encoded as the UTF-8 text of the value you send. That gives a valid but wrong address, so do not rely on it. An `account` seed must be a valid base58 public key. Anchor seeds with a dotted path (`board.round_id`) need the parent account's on-chain data, and this endpoint does not fetch it: the request fails. Use the MCP `derive_pda` tool for those seeds.
- **Codama v1.** Seeds are looked up in `program.pdas` first, then in instruction accounts that have a PDA default, matched by `account` name. The first match wins. The PDA is always derived under the project's program.
- **Codama v2.** Integers may be numbers, bigints or decimal strings. `bytes` seeds accept a base64 string, a byte array, or `{ "encoding": "...", "data": "..." }`. Out-of-range or malformed values are errors. For an instruction-account PDA, key `seedValues` by the account or argument the seed refers to (the `name` shown by `GET /pda`).

### Errors

| Status | Body | When |
| --- | --- | --- |
| 400 | `error: "Invalid PDA request"`, `details: [{ field, message }]` | Body is not an object, `account` is missing, or `seedValues` is not an object. |
| 404 | `error: "Project not found or not public"` | Unknown project, or a private project you do not own. |
| 400 | `error: "Failed to derive PDA"`, `details: "<message>"` | Anything else: unknown instruction or account, missing seed value (`Missing seed value for arg "vault_id"`), invalid public key, seed longer than 32 bytes. |
| 503 | `code: "RPC_RATE_LIMITED"` | Shared RPC rate limit. See [REST API](/docs/api). |

## Fetch an account

`GET /api/{projectId}/pda/fetch/{address}`

Reads one account with `getAccountInfo` (commitment `confirmed`) and decodes it with the project's IDL. Any address works, not only PDAs.

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string | — | Orquestra project ID. |
| `address` | path | string | — | Base58 account address, 32–44 characters. |
| `network` | query | string | `mainnet-beta` | `mainnet-beta`, `devnet`, `testnet`, or an allowlisted `https://` RPC URL. An unrecognized name falls back to mainnet. |

```bash
curl "https://api.orquestra.dev/api/{projectId}/pda/fetch/6qBu99VFQ5fKwYiWkseEHZJFeVaPP3PUxiCJcL284Z3z?network=devnet"
```

```json
{
  "address": "6qBu99VFQ5fKwYiWkseEHZJFeVaPP3PUxiCJcL284Z3z",
  "accountType": "Vault",
  "programId": "8EoLpKsbb3hxgWstdSkuvx1AeMKn7HPNkC3XjfpvL7Pt",
  "lamports": 1510320,
  "executable": false,
  "rentEpoch": 18446744073709552000,
  "cluster": "devnet",
  "slot": 331045872,
  "data": {
    "authority": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    "mint": "FMKhgb414brK2FRxtdCodnL3DEg8JHPv3YYtyBrGRJVg",
    "amount": 2500000000,
    "id": 12,
    "bump": 255
  },
  "raw": "0wjoKwKYdXdnUgVcILPp2HRmVt33OFVQf4erbYdSPkx2p/o2CWqZ69U4YQCyST2kRjDjvIlAJYiwcJbLjlMFybfeuBPEpCCzAPkClQAAAAAMAAAAAAAAAP8="
}
```

| Field | Description |
| --- | --- |
| `accountType` | IDL account type matched by discriminator. `null` when nothing matches; `data` is then `null` too. |
| `programId` | The account's **owner** as reported by the RPC. It is not checked against the project's program. |
| `cluster` | `mainnet-beta`, `devnet`, `testnet`, or `custom` for a URL. |
| `slot` | Slot of the RPC read. |
| `data` | Decoded fields, or `null`. |
| `raw` | Full account data, base64. Always present. |
| `valueLabels` | Codama v2 only, when the IDL declares display labels for a decoded value: field name → label. |
| `parseError` | Present when the type matched but decoding failed. `data` is `null`. |

### Decoded values

- `u64` / `i64`: a JSON number when it fits in 2^53, otherwise a decimal string. `u128` / `i128`: always a string.
- Public keys: base58 strings. `bytes`: base64 strings.
- Codama v2 fixed-point, date-time and duration values are the raw integer, not scaled.

### Errors

| Status | Body | When |
| --- | --- | --- |
| 400 | `error: "Invalid address: must be a base58 public key (32-44 chars)"` | Address has the wrong length. |
| 404 | `error: "Project not found or not public"` | Unknown or inaccessible project. |
| 404 | `error: "Account not found"`, `address`, `cluster` | The account does not exist on that cluster. |
| 502 | `error: "RPC request failed"`, `details`, `rpcHost` | The RPC call failed. This includes RPC rate limiting and an address that is not valid base58. |
| 500 | `error: "Failed to fetch account"`, `details` | Other failures, including a `network` URL that is not allowlisted. |

## Query program accounts

`POST /api/{projectId}/program-accounts/query`

Runs `getProgramAccounts` against the project's program with your filters, then decodes each result with the IDL. Commitment is `confirmed`.

All parameters go in the JSON body. A `network` query string parameter is ignored on this route.

| Name | In | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `projectId` | path | string | — | Orquestra project ID. |
| `accountType` | body | string | — | IDL account name. Adds the type's discriminator filter and enables `fieldFilters`. |
| `fieldFilters` | body | array | — | Up to 10 `{ field, bytes }`. Needs `accountType`. Each one becomes a `memcmp` at the field's offset. |
| `memcmp` | body | array | — | Up to 10 `{ offset, bytes }` raw filters. `offset` is a byte offset from the start of the account data. |
| `dataSize` | body | integer | — | Exact account data length in bytes. |
| `limit` | body | integer | `25` | Accounts to return, 1–100. |
| `paginationKey` | body | string | — | Cursor from a previous response. Helius only. |
| `changedSinceSlot` | body | integer | — | Only accounts changed since this slot. Helius only. |
| `includeRaw` | body | boolean | `false` | Add base64 `raw` data to every account. |
| `network` | body | string | `mainnet-beta` | `mainnet-beta`, `devnet`, `testnet`, or an allowlisted `https://` RPC URL. |
| `rpcUrl` | body | string | — | Allowlisted `https://` RPC URL. Takes precedence over `network`. |

At least one selector is required: `accountType`, `dataSize`, `memcmp`, `fieldFilters`, `paginationKey` or `changedSinceSlot`. There is no unfiltered scan.

`bytes` in `memcmp` and `fieldFilters` is **base58**. It is passed to the RPC as-is.

### Filter options

- **`accountType`.** Anchor: adds a `memcmp` at offset 0 with the 8-byte discriminator. No `dataSize` is added, because on-chain accounts can be longer than the IDL's declared fields. Codama: uses the discriminators the IDL declares, and adds a `dataSize` filter for a size discriminator unless you set `dataSize` yourself.
- **`fieldFilters`.** `field` is a field name from the account type. Nested struct fields use dot paths, for example `config.admin`. The server works out the offset from the IDL. Anchor offsets start after the 8-byte discriminator.
- **`memcmp`.** Use it when you already know the byte layout, or for fields `fieldFilters` cannot reach.
- **`dataSize`.** Exact match on account length.

The response lists every filter that was sent in `filtersApplied`, with `source` showing where each `memcmp` came from (`accountType:Vault`, `field:authority`, `memcmp`).

### Example: vaults owned by one authority

Take an Anchor account `Vault` with fields `authority: pubkey`, `mint: pubkey`, `amount: u64`, `id: u64`, `bump: u8`. Its layout:

| Bytes | Field |
| --- | --- |
| 0–7 | discriminator |
| 8–39 | `authority` |
| 40–71 | `mint` |
| 72–79 | `amount` |
| 80–87 | `id` |
| 88 | `bump` |

With a field filter, the server resolves the offset:

```bash
curl -X POST https://api.orquestra.dev/api/{projectId}/program-accounts/query \
  -H "Content-Type: application/json" \
  -d '{
    "accountType": "Vault",
    "fieldFilters": [
      { "field": "authority", "bytes": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" }
    ],
    "limit": 10,
    "network": "devnet"
  }'
```

The same query with raw `memcmp`. The discriminator is `sha256("account:Vault")[0..8]` in base58, and a public key's base58 form is already its 32 bytes in base58:

```json
{
  "memcmp": [
    { "offset": 0, "bytes": "cJJWPqNMczr" },
    { "offset": 8, "bytes": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" }
  ],
  "limit": 10,
  "network": "devnet"
}
```

Without `accountType`, results are still decoded: each account's type is detected from its discriminator.

To filter on a number, send its little-endian bytes in base58. `id = 12` as a `u64` is `0c00000000000000`, which is `31R5AgpvJDD`:

```json
{ "accountType": "Vault", "fieldFilters": [{ "field": "id", "bytes": "31R5AgpvJDD" }] }
```

### Response

```json
{
  "projectId": "{projectId}",
  "programId": "8EoLpKsbb3hxgWstdSkuvx1AeMKn7HPNkC3XjfpvL7Pt",
  "cluster": "devnet",
  "slot": 331045901,
  "paginationKey": null,
  "rpcMethod": "getProgramAccounts",
  "rpcPages": 1,
  "scanIncomplete": false,
  "filtersApplied": [
    { "type": "memcmp", "offset": 0, "bytes": "cJJWPqNMczr", "source": "accountType:Vault" },
    { "type": "memcmp", "offset": 8, "bytes": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", "source": "field:authority" }
  ],
  "count": 2,
  "accounts": [
    {
      "address": "6qBu99VFQ5fKwYiWkseEHZJFeVaPP3PUxiCJcL284Z3z",
      "lamports": 1510320,
      "owner": "8EoLpKsbb3hxgWstdSkuvx1AeMKn7HPNkC3XjfpvL7Pt",
      "executable": false,
      "rentEpoch": 18446744073709552000,
      "accountType": "Vault",
      "data": {
        "authority": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
        "mint": "FMKhgb414brK2FRxtdCodnL3DEg8JHPv3YYtyBrGRJVg",
        "amount": 2500000000,
        "id": 12,
        "bump": 255
      }
    },
    {
      "address": "5ii2tuKGm8LJ6CZ43wZbxdjAdNUmmMFC9qB82Awr7zpD",
      "lamports": 1510320,
      "owner": "8EoLpKsbb3hxgWstdSkuvx1AeMKn7HPNkC3XjfpvL7Pt",
      "executable": false,
      "rentEpoch": 18446744073709552000,
      "accountType": "Vault",
      "data": {
        "authority": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
        "mint": "FMKhgb414brK2FRxtdCodnL3DEg8JHPv3YYtyBrGRJVg",
        "amount": 0,
        "id": 13,
        "bump": 252
      }
    }
  ]
}
```

| Field | Description |
| --- | --- |
| `rpcMethod` | `getProgramAccounts` or `getProgramAccountsV2` (Helius). |
| `rpcPages` | RPC pages fetched. Always `1` for `getProgramAccounts`. |
| `paginationKey` | Cursor for the next page, or `null`. Only set by `getProgramAccountsV2`. |
| `scanIncomplete` | `true` when paging stopped on its budget before reaching `limit` or the end of the program. A short or empty result is then not proof that no more accounts match. |
| `filtersApplied` | Every `dataSize` and `memcmp` filter sent to the RPC. |
| `count` | Number of entries in `accounts`. |
| `accounts[].raw` | Base64 data. Present when `includeRaw` is `true`, when decoding failed, or when no account type matched. |
| `accounts[].parseError` | Present when decoding failed. |

Decoded values follow the same rules as [Fetch an account](#decoded-values).

### Pagination

Pagination only works when the RPC is Helius.

- The server uses `getProgramAccountsV2` when the resolved RPC host ends in `helius-rpc.com`, when you send `paginationKey` or `changedSinceSlot`, or when a plain `getProgramAccounts` call fails with an error that points to V2.
- With V2, the server keeps requesting pages until it has `limit` matches or the scan ends. It stops after 10 pages or 8 seconds, then sets `scanIncomplete: true` and returns the cursor.
- To continue, send the same filters with `paginationKey` from the last response. A resumed page can repeat some accounts already returned, but it does not skip any.
- `paginationKey` or `changedSinceSlot` sent to a non-Helius RPC fails with an RPC error.

### Limitations

- **Without Helius there is no paging.** `getProgramAccounts` returns every match, and the server keeps the first `limit` (at most 100). `paginationKey` is `null` and nothing in the response says results were cut. Narrow the filters instead.
- **Dynamic-size fields.** `fieldFilters` needs a fixed byte offset. A `string`, `Vec`, `bytes`, map, set or enum field, and every field after it, cannot be filtered: the request fails with `not offset-resolvable`. A field inside a nested struct is reachable as long as the fields before it are fixed-size. For accounts you can address directly, derive the PDA and use [Fetch an account](#fetch-an-account).
- **Option fields.** In Anchor and Codama v1 IDLs, offsets after an `Option<T>` field assume the option is `Some`. Accounts where it is `None` are laid out differently and will not match.
- **Filter count.** The API accepts up to 10 `memcmp` and 10 `fieldFilters`, plus the ones `accountType` adds. Standard Solana RPC nodes reject a request with more than 4 filters in total.
- **Timeout.** Each RPC call has a 20-second timeout. Scanning a large program without a selective filter can fail.

### Errors

| Status | Body | When |
| --- | --- | --- |
| 400 | `error: "Request body must be a JSON object"` | Missing or non-object body. |
| 400 | `error: "Invalid program account query"`, `details: [{ field, message }]` | A parameter fails validation, or no selector was given (`field: "filters"`). |
| 400 | `error: "Invalid program account query"`, `details: "<message>"` | `accountType` or a field is not in the IDL, `fieldFilters` without `accountType`, or a field that is not offset-resolvable. |
| 400 | `code: "RPC_URL_NOT_ALLOWED"` | `rpcUrl` or a URL `network` is not on the allowlist. |
| 404 | `error: "Project not found or not public"` | Unknown or inaccessible project. |
| 503 | `code: "RPC_RATE_LIMITED"`, `retryAfter` | Shared RPC rate limit, with a `Retry-After` header. |
| 500 | `error: "Failed to query program accounts"`, `details` | RPC errors and other failures. |

The same query is available to agents as the MCP `get_program_data` tool. See [MCP](/docs/mcp).
