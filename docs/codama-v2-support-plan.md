# Codama IDL v2 Support — Plan

**Goal:** accept Codama spec **v2** IDLs (upload, ingest, PMP sync) and serve them end to end — docs, summary, REST, MCP, tx building, PDA derivation, account decoding, flow engine, frontend — with **full coverage of v2 capabilities**. Anchor and Codama v1 programs keep running on today's code, unchanged.

Source spec: <https://github.com/codama-idl/spec/blob/main/MIGRATION.md#from-1x-to-20>

---

## 0. Decisions (2026-12-16)

1. **No conversion.** We never upgrade v1 → v2 or downgrade v2 → v1. An IDL is served in the format it arrived in: v2 → new v2 path, v1 → existing Codama path, Anchor → existing Anchor path.
2. **We never modify IDLs.** Stored raw, exactly as uploaded/synced. Our job is to turn them into an API and expose that via MCP. (No "download as v2" feature.)
3. **Fixed-point values:** the API takes and returns **raw integers** (as strings for 64/128-bit). The UI converts to/from human decimals using `scale`/`base`/`unit`.
4. **All v2 capabilities are in scope**, including `codama.extraArgument` (exposed as inputs in REST/MCP), `codama.resolver`, `returnData`, `provides`, path expressions, `accountLink`, value labels, units, plugins, `textNode`.
5. No dependency on `@codama/upgrade` (not needed). `@codama/node-types@2.x` may be used as a **types-only** devDependency once it leaves RC; until then we keep our own v2 type definitions.

---

## 1. Where we are today

- `detectIDLFormat()` (`packages/worker/src/services/idl-parser.ts:97`) returns `'codama'` for `kind === 'rootNode' && standard === 'codama'`, else `'anchor'`. No spec version awareness.
- The Codama path is hand-written against **v1** shapes, spread across ~12 files:

| Area | File |
|---|---|
| Types / validate / helpers | `services/idl-parser.ts` |
| Shared types | `packages/shared/src/types.ts:325+` |
| Tx encoding | `services/tx-builder.ts:346+` |
| Account decode | `services/account-parser.ts:407+` |
| Account sizing / discriminators | `services/program-accounts.ts:232+` |
| PDA | `services/pda.ts:614+` |
| Docs | `services/doc-generator.ts:490+` |
| Summary | `services/idl-summary.ts:349+` |
| MCP / REST | `routes/mcp.ts:484+, 747+, 816+`, `routes/api.ts:1125+, 1190+` |
| Request validation | `services/validation.ts:152` |
| Ingest / upload / sync inserts | `routes/ingest.ts:136, 277`, `routes/idl.ts:234, 524`, `services/idl-sync.ts:229, 458` |
| Frontend upload preview | `frontend/src/components/IDLUpload.tsx:331`, `pages/ProjectDetail.tsx:508` (assumes Anchor shape — wrong even for v1) |

**A v2 IDL today:** detected as `'codama'`, fails `validateCodamaIDL` (`program.name` → `identifier`, `arguments` → `data`), so upload/ingest reject it. PMP sync may store it without validation, after which consumers silently return empty/`unknown`.

Frontend mostly consumes worker-normalized shapes (`ix.args`, `pda.seeds`, summary) → most work is backend.

---

## 2. Architecture: three-way dispatch, isolated v2 module

```
raw IDL ──► detectIdlKind() ──┬─ 'anchor'     → existing Anchor code       (untouched)
                              ├─ 'codama-v1'  → existing Codama code       (untouched)
                              └─ 'codama-v2'  → services/codama-v2/*       (new)
```

**Detection** (`codama-v2/detect.ts` or extend `idl-parser.ts`):
- `rootNode` + `standard: 'codama'` + `version` major `2` → `codama-v2`.
- `rootNode` + major `1` (or missing version but `program.name` present) → `codama-v1`.
- Fallback when `version` is missing: shape (`program.identifier` → v2, `program.name` → v1).
- Major ≥ 3 → reject with a clear "unsupported Codama spec version" error.
- `detectIDLFormat()` keeps returning `'anchor' | 'codama'` so existing callers/DB values stay valid; call sites that branch on Codama add a v1/v2 sub-dispatch via `detectIdlKind()`.

**Rule to keep the blast radius small:** the v2 module exposes **output-compatible functions** — same return shapes the v1 Codama functions produce today, plus additive fields. Each consumer gets a single extra branch, and REST/MCP/frontend contracts stay stable.

```
services/codama-v2/
  types.ts          v2 node types (what we consume)
  detect.ts         detectIdlKind(raw)
  validate.ts       validateCodamaV2(raw) → { valid, errors, warnings }
  identifiers.ts    matchIdentifier(a, b) — camelCase-form compare (spec guarantees uniqueness); original identifier is canonical
  text.ts           textOf(string | textNode), docs rendering, i18n plugin lookup
  plugins.ts        getPlugin(node, namespace); codama.resolver / codama.extraArgument parsers; unknown namespaces passed through
  path.ts           path-expression parser + evaluator ("amount", "config.fees[0]", "[0].x", "mint.data.decimals")
  transforms.ts     sizePrefix / fixedSize / pre/postOffset / sentinel / hiddenPrefix / hiddenSuffix (innermost first)
  codec.ts          encode(value, typeNode, ctx) / decode(reader, typeNode, ctx) — BigInt for 64/128-bit, values as strings
  type-string.ts    typeToString(node) for docs/summary/MCP
  instructions.ts   instructionInputs(ix): data fields + extraArguments + provides resolution, discriminator bytes, returnData
  accounts.ts       detectAccount(raw, idl), decodeAccount(...), fixedSize(...), discriminators
  pda.ts            listPdas(idl), derivePda(idl, programId, name, seeds)
  docs.ts           generateDocumentation(...)  (same output contract as doc-generator)
  summary.ts        buildSummary(...)          (same output contract as idl-summary)
  index.ts
```

Central loader: a `loadIdl(row)` used by `idl-registry.ts`, `idl-summary.ts:170` and any other `JSON.parse(row.idl_json)` site, returning `{ kind, raw }` (memoized per `idl_hash`, MemoCache conventions). No transformation, only kind tagging.

---

## 3. v2 capability coverage

### 3.1 Breaking structural changes (must handle for correctness)

| v2 node / change | What the v2 path does |
|---|---|
| `identifier` everywhere, `pluginNode.namespace` | lookups via `matchIdentifier`; API/MCP expose original identifier, still accept camel/snake aliases |
| `transforms[]` on every type node (incl. links) | codec + sizing apply transforms in order; type strings show them |
| `integerTypeNode` / `floatTypeNode` (`endian` default `le`, `shortU16`, optional `unit`) | codec, seed encoding, sizing; `unit` surfaced in arg metadata |
| `integerValueNode` / `floatValueNode` with **string** `value` | BigInt parsing; never `Number()` for ints |
| `fixedPointTypeNode {scale, base?, unit?, number}` | API raw integer; metadata exposes `scale`, `base`, `unit` for UI conversion |
| `dateTimeTypeNode {ticksPerSecond}`, `durationTypeNode` | codec = inner integer; metadata exposes kind + `ticksPerSecond`; UI shows date/duration pickers |
| `enumVariantTypeNode {identifier, data?}` (struct / tuple / any type) | codec, input schema, type strings, variant `docs` |
| `instructionNode.data` (optional; absent = no data) | args = struct fields of `data` (or single non-struct value) |
| `provides[]` + `injectedValueNode` | resolve injected defaults (e.g. `accountBumpValueNode`) at build time; field hidden from user inputs when fully resolvable |
| `dataValueNode {path}`, `accountDataValueNode {account, path}` | path evaluator over data / decoded account data (RPC fetch when needed) |
| `fieldDiscriminatorNode.path` | discriminator lookup by path |
| `instructionRemainingAccountsNode.identifier` | named remaining-accounts input in REST/MCP |
| `docs: string \| textNode` | `textOf()` |
| `accountNode.data` = any type node (incl. `definedTypeLinkNode`) | decode/size/summary resolve links; non-struct accounts shown as single value |
| `programNode.origin` removed → `plugins` | provenance badge from `plugins` (e.g. `anchor` namespace) |

### 3.2 Plugins

| Plugin | Behavior |
|---|---|
| `codama.extraArgument` `{identifier, type, defaultValue?, defaultValueStrategy?, docs?}` | **exposed as inputs** in REST/MCP/`list_instructions`, flagged `serialized: false`; used for resolver dependencies / derivations, never encoded into data |
| `codama.resolver` `{name, dependsOn?, docs?}` | node value can't be computed server-side → account/field marked `required: true, resolver: name, dependsOn` in metadata so the caller (or MCP agent) supplies it; docs explain the resolver |
| `i18n.*` on `textNode` | default content served; translations exposed in summary (`docsI18n`) for later UI use |
| unknown namespaces | passed through in summary metadata (`plugins: [...]`), ignored for logic |

### 3.3 New features

| Feature | Behavior |
|---|---|
| `instructionNode.returnData` | shown in docs/summary/`list_instructions`; `simulate_instruction` decodes `returnData` from simulation result |
| `sentinelCountNode` (strategy `required` / `optional` / `omitted`) | codec encodes/decodes per strategy |
| `publicKeyTypeNode.accountLink` + `.data` path segments | path evaluator follows links via RPC reads (cached, bounded depth, respects rpcFetch timeouts / RPC rate-limit breaker); used for `provides` like `mint.data.decimals` |
| Address units (`unit` = `publicKeyValueNode` / injection) on display nodes | resolve mint → token symbol where we know it, otherwise show address |
| `structFieldDisplayNode.valueLabels` | decoded account responses add `label` next to raw value; UI shows label |
| `instructionDisplayNode.interpolatedIntent` | rendered as human intent string in docs/summary; MCP `build_instruction` response includes the interpolated intent (useful for signer approval summary) |

---

## 4. Phases

### Phase 1 — Detection, validation, storage
- [ ] `detectIdlKind()` + v2 `validate.ts`; v1 validation untouched.
- [ ] Wire into `validateIDL` / `parseIDL` (`idl-parser.ts:456, 525`), `services/validation.ts:152`, program-name extraction in `routes/ingest.ts:136`, inserts in `routes/idl.ts:234, 524`, `routes/ingest.ts:277`, `services/idl-sync.ts:229, 458`.
- [ ] PMP sync runs the same validation; unsupported/invalid → flagged, not stored as a broken version.
- [ ] D1 migration: `ALTER TABLE idl_versions ADD COLUMN idl_spec_version TEXT` (`'1.x.y'`, `'2.x.y'`, NULL for Anchor). `idl_standard` values unchanged. Backfill from `rootNode.version` (read only, no IDL change).
- [ ] `loadIdl()` central loader.
- [ ] Kill switch `CODAMA_V2_DISABLED`: v2 IDLs rejected at ingest with a clear message; existing v2 projects return 503-style "temporarily unsupported".
- [ ] Fixtures: hand-written v2 IDL covering every node in §3 + at least one real v2 IDL from the codama repo test fixtures / a live PMP program.

### Phase 2 — Codec + transaction building
- [ ] `transforms.ts`, `codec.ts`, `instructions.ts` (data fields, discriminator, `provides`, extraArguments, remaining accounts).
- [ ] `tx-builder.ts`: v2 branch next to the Codama v1 branch.
- [ ] `flow-engine/nodes/build-instruction.ts` covered via `buildTransaction`; add one v2 flow fixture through `validate_flow` / `simulate_flow`.
- [ ] Tests: encode/decode round-trip per type node and transform; tx bytes vs. reference (`@codama/renderers-js` generated client as oracle in tests only, if practical).

### Phase 3 — Accounts, PDAs, path evaluation
- [ ] `accounts.ts`: detection by discriminators, decode, fixed-size calc (transforms change size), non-struct/linked account data, `valueLabels`.
- [ ] `pda.ts`: list/derive with `dataValueNode` / `accountDataValueNode` / integer seeds.
- [ ] `path.ts` with `accountLink` traversal (RPC, depth limit, cache).
- [ ] Wire `program-accounts.ts`, `account-parser.ts`, `services/pda.ts`, `routes/api.ts:1125, 1190`, `routes/mcp.ts:747, 816`; check `flow-engine/resolvers/pda.ts` seed formats.

### Phase 4 — Docs, summary, REST, MCP
- [ ] `docs.ts`, `summary.ts` — same output contracts, additive fields: `returnData`, `extraArguments`, `resolver`, `unit`, `fixedPoint {scale, base}`, `dateTime/duration`, `valueLabels`, `intent`, `plugins`.
- [ ] `routes/mcp.ts` `list_instructions` / `build_instruction` / `simulate_instruction` (returnData decode) / PDA tools; `routes/api.ts` endpoints.
- [ ] Responses carry `idlStandard` + `idlSpecVersion`.
- [ ] llms.txt generation for v2.
- [ ] Regression: Anchor + Codama v1 golden snapshots (summary, docs, `list_instructions`, PDA list, tx bytes, decoded account) captured **before** Phase 1 must stay byte-identical.

### Phase 5 — Shared types + frontend
- [ ] `packages/shared/src/types.ts`: add v2 node types alongside v1 (namespaced `CodamaV2*`), `IdlSpecVersion`, additive API fields.
- [ ] Upload / re-upload preview (`IDLUpload.tsx:331`, `ProjectDetail.tsx:508`): new `POST /api/idl/inspect` → `{ kind, specVersion, programName, instructionCount, errors, warnings }`; shows "Codama v2 · {identifier} · N instructions". Fixes the existing v1 preview bug too.
- [ ] Badge: `Anchor` · `Codama v1` · `Codama v2` on project page and cards.
- [ ] `InstructionExplorer.tsx`: returnData, units, fixed-point/date/duration hints, extraArguments (marked "not serialized"), resolver-required accounts, enum payloads, intent string.
- [ ] `TryItPanel.tsx`: fixed-point inputs — user types decimal, UI converts to raw integer string (`raw = value × base^scale`, exact decimal math, no floats); date/duration pickers → integer ticks; u64/u128 as strings; extraArguments inputs; named remaining accounts.
- [ ] Decoded account views: raw → human via fixed-point/unit/valueLabels.
- [ ] `PDAExplorer.tsx`: seed labels from paths.
- [ ] Upload help text: "Anchor, Codama v1 and Codama v2 IDLs supported".

### Phase 6 — CLI, docs, rollout
- [ ] `packages/cli/src/commands/check-idl.ts`: report kind + spec version.
- [ ] `docs/idl-sync.md`, agent/skill docs (public install URLs — re-check after edit), MCP tool descriptions mentioning extraArguments/resolvers.
- [ ] Deploy via Workers Builds → D1 migration → backfill `idl_spec_version` → re-sync PMP programs that previously failed validation.

---

## 5. Risks

| Risk | Mitigation |
|---|---|
| Regressions in Anchor / Codama v1 | v2 isolated in its own module; v1 code untouched; golden snapshots before/after |
| Duplicated logic between v1 and v2 Codama | Accepted trade-off of the "no conversion" decision; share only format-agnostic helpers (Borsh reader, base58, PDA hashing) |
| Spec still RC (`2.0.0-rc.1`), may shift | Own types; fixtures pinned to spec commit; validator warns (not errors) on unknown optional attributes |
| u64/u128 precision | BigInt end to end, integer values as strings in API |
| Cross-account path reads cost RPC | Depth limit, cache, existing rpcFetch timeouts + RPC rate-limit breaker |
| Identifier casing vs. existing flows / public names | Original identifier canonical, camel/snake aliases accepted |
| Resolver-backed values can't be computed server-side | Surface as required inputs with resolver name + dependsOn; MCP descriptions tell agents to supply them |
