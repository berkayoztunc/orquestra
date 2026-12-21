# Plan: Simülasyon Bakiye Değişimleri, Hata Çözümleme ve `explain_transaction`

> **Durum:** Uygulandı (2026-12-21), commit ve deploy bekliyor — bkz. §6 Uygulama Notları  
> **Kapsam:**  
> 1. Simülasyonda bakiye/hesap değişimleri (`balanceChanges`) ve hata çözümleme (`decodedError`) eksiklerinin kapatılması  
> 2. İmzalanmamış işlem çözümleyici ve güvenlik duvarı (`explain_transaction` / `POST /api/tx/explain`)  
> **Prensip:** Feature flag yok. Mevcut canlı akışlara sıfır etki — eklemeli (additive) mimari, opt-in parametreler, izole modüller, sıfır D1 migration ve sıkı test.  
> **rev.2 değişiklik özeti:** §0'daki araştırma bulguları. En önemlileri: 429 cooldown'u canlı akışlarla paylaşılıyor (R1), mevcut `simulateTransactionRpc` hata türlerini ayırt edemiyor (R3), Codama v1 `decodedError` düzeltmesi opt-in değil (R2), mint hesaplarının token hesabı sanılması (D1), pre/post slot uyuşmazlığı (D2), doğrulanmamış IDL ile risk kararı (D5).

---

## 0. Araştırma Bulguları (rev.2)

Her bulgu koddan doğrulandı; `[Agave]` işaretli olanlar Agave RPC davranışıdır, Adım 3'te `wrangler dev` ile gerçek RPC'de teyit edilecek.

### Canlı sistemi etkileyebilecekler

| # | Bulgu | Kanıt | Plandaki karşılığı |
|---|---|---|---|
| R1 | 429 circuit breaker per-isolate **ve per-URL** paylaşılıyor. Explain ucunun ürettiği 429, aynı isolate'teki canlı `build_instruction` / `simulate_*` / flow çağrılarını cooldown boyunca `RpcRateLimitedError` ile düşürür. | `utils/rpc-guard.ts:30` `cooldownUntil` Map; `utils/solana-rpc.ts:254` `rpcFetch` her 429'da `noteRpcRateLimited(url)` çağırıyor | §1.5 RPC bütçesi, Adım 2.4 |
| R2 | `buildCodamaTx` `decodedError: null` sabit dönüyor. Bunu doldurmak **mevcut yanıtı değiştirir** (opt-in değil). Ayrıca `Custom(code)` CPI'daki başka programdan gelebilir; top-level IDL ile eşleştirmek yanlış hata adı üretir. | `services/tx-builder.ts:744` | Adım 2.2, ayrı madde |
| R3 | `simulateTransactionRpc` tüm hataları (429, timeout, `-32602`, `RpcRateLimitedError`) yakalayıp düz `err` string'ine çeviriyor. `-32602` fallback'i bu fonksiyonla yapılamaz; değiştirmek tüm canlı yolları etkiler. | `services/tx-builder.ts:1725-1768` | Adım 1.2: ayrı `simulateWithAccountsRpc` |
| R4 | `buildRateLimit` tek bucket (`prefix: 'rl:build'`, 30/dk/IP). Explain aynı limiter'ı kullanırsa kullanıcının build bütçesini tüketir. | `middleware/rate-limit.ts:117` | Ayrı `explainRateLimit` (5/dk) + `diffRateLimit` (60/dk) |
| R5 | Analytics UI tool adlarını sabit map'ten okuyor; 21 eklenmezse `tool_21` görünür. Migration yorumu hâlâ "0–7". | `frontend/src/pages/Analytics.tsx:10-33`, `migrations/009_analytics.sql:8` | Adım 2.3 |
| R6 | `inspectSolanaEntity` timeout'u **20 s** (plan 5 s varsayıyordu), dış Explorer MCP'ye gidiyor. | `services/solana-explorer.ts:21` | Adım 1.4: `Promise.race` sarmalayıcı |
| R7 | Squads'taki ALT çözümü her tablo için ayrı `getAccountInfo` atıyor (`Promise.all`, web3.js `Connection`). Kopyalanırsa ALT sayısı kadar RPC = 429 riski. | `services/squads.ts:302` | Adım 1.3: tek batch `getMultipleAccounts` |
| R8 | IDL decode yardımcıları export edilmemiş: `decodeValue`, `decodeDefinedType`, `decodeCodamaNode`. | `services/account-parser.ts:225,308,493` | Adım 2.0: yalnızca `export` eklenir |

### Yanlış veri üretebilecekler (güvenlik duvarı için kritik)

| # | Bulgu | Düzeltme |
|---|---|---|
| D1 | Token programına ait **writable mint** (ör. `MintTo`) ilk 72 byte'ı okunursa token hesabı sanılır. | Hesap tipi: `len == 165` → token account; `len == 82` → mint; `len > 165` → Token-2022, `data[165]` = `AccountType` (`1` mint, `2` account). Diğer uzunluklar → atla. |
| D2 | Pre-state (`getMultipleAccounts`) ve simulate farklı slotlarda çalışır; AMM havuzu gibi yoğun hesaplarda başkalarının tx'leri "senin diff'in" gibi görünür. | Simulate'e `minContextSlot: preSlot` ver; `post.context.slot - preSlot > 0` ise `approximate: true` + `slotGap` döndür. |
| D3 | Fee payer'ın post-lamports değeri ücreti içerir; ayrıştırılmazsa ücret "transfer" gibi görünür. | Ücret **yerel** hesaplanır (ekstra RPC yok): legacy/v0 → `5000 × numSignatures + ceil(cuPrice × cuLimit / 1e6)` (ComputeBudget ix'lerinden); v1 → `5000 × numSignatures + config.priorityFeeLamports` (v1'de priority fee **toplam lamports**, per-CU değil — `tx-v1.ts:52`). Çıktıda `feeLamports` ayrı alan, `solChanges` fee hariç `netDelta` ile. |
| D4 | v0'da writable hesapların bir kısmı ALT'tan gelir; v1'de ALT yok, ComputeBudget yerine **config bölümü** var. | Diff hedefleri decode **sonrası** çözülmüş anahtar listesinden çıkarılır. v1 config (CU limit, priority fee, loaded data limit, heap) explain çıktısında gösterilir. |
| D5 | `program_id` global tekil (`005_unique_program_id.sql`) ama IDL'i program sahibi olmayan biri yüklemiş olabilir (`idl_source = 'manual'`). Kötü niyetli IDL `drain`'i `deposit` gibi isimlendirebilir. | Risk motoru **asla IDL isimlerine güvenmez**: risk sinyalleri yalnızca built-in decoder'lar (System/Token/ATA/BPF Loader) + bakiye diff + owner değişimi + signer yapısından çıkar. `manual` veya `stale` IDL ile çözülen her ix `nameTrust: 'unverified'` + `MANUAL_IDL_NOTICE` taşır. |
| D6 | wSOL (native mint) hesabında hem `lamports` hem `amount` değişir → çift sayım. | `isNative` (offset 109 `COption` tag) set ise SOL değişimi token değişimine bağlanır, toplamda tek gösterilir. |
| D7 | Confidential Transfer (Token-2022) bakiyeleri şifreli; görünür `amount` gerçek hareketi yansıtmayabilir. | Extension TLV'de `ConfidentialTransferAccount` varsa `warnings[]`'a not, `uiDelta` "kısmi". |
| D8 | Kullanıcının getirdiği tx'in blockhash'i bayat olabilir → `BlockhashNotFound` "hata" diye raporlanır. | Yalnızca **explain** yolunda `replaceRecentBlockhash: true`. `[Agave]` `sigVerify` ile birlikte kullanılamaz — zaten `false`. Mevcut simulate yollarına uygulanmaz. |
| D9 | `[Agave]` `accounts.addresses` uzunluğu tx'in hesap sayısını aşarsa `-32602` "Too many accounts provided" döner. `-32602` yalnızca `innerInstructions` desteksizliği demek değildir. | Adresler zaten tx hesaplarının alt kümesi (writable + feePayer, ≤ 64). Fallback'te önce hata mesajı loglanır (`rpcUrlHost` ile), `innerInstructions` kaldırılıp **bir kez** denenir; ikinci `-32602`'de diff `unavailable`. |

### Doğrulanan varsayımlar
- `fetchIDL` görünürlük kontrolünü cache'ten **önce** yapıyor (`idl-fetch.ts:50`, `getVisibleProject`) → `fetchIDLByProgramId` bunun üstüne kurulursa private IDL sızmaz.
- `MemoCache` (`utils/memo-cache.ts`, varsayılan 50 kayıt / 60 s), `rpcUrlHost`, `RPC_TIMEOUTS` (`simulate: 15s`, `accountInfo: 8s`), `resolveSolanaRpcUrl` + allowlist (SSRF koruması) mevcut ve yeniden kullanılabilir.
- `MCP_TOOL` 0–20 dolu, 21 boş; `analytics_daily.tool_id` üzerinde `CHECK` yok → migration gerekmez.
- `idl-provenance.ts` `idlProvenance`, `MANUAL_IDL_NOTICE`, `latestIdlSource` sağlıyor → provenance için yeni kod gerekmez.
- `squads.ts` `decodeUnsignedTransaction` legacy/v0/v1 decode ediyor ama ComputeBudget'ı **siliyor** ve v1 config'i atıyor → explain için ayrı decoder gerekli (karar korunur).

---

## 1. Canlı Sistemi Koruma Prensipleri

1. **Eklemeli API/MCP yüzeyi:** `POST /api/tx/explain` ve MCP `explain_transaction` yenidir. Mevcut endpoint, parametre veya response alanı silinmez, yeniden adlandırılmaz, tipi bozulmaz.
2. **Mevcut uçlarda `includeDiffs` varsayılan `false`:** `simulate_instruction`, `simulate_transaction`, `estimate_flow`, `simulate_flow`, `POST /api/tx/simulate`, `POST /api/:projectId/instructions/:name/build`. Parametre gönderilmezse **aynı kod dalı, aynı fonksiyon (`simulateTransactionRpc`), aynı RPC çağrı sayısı**.
3. **Dokunulmayan kod:** `squads.ts` (`decodeUnsignedTransaction`, `fetchLookupTableAccounts`), `simulateTransactionRpc`, `DecodedAnchorError` tipi, `decodeAnchorErrorFromLogs`, `buildTransaction`'ın Anchor ve Codama v2 yolları. `account-parser.ts`'te yalnızca 3 fonksiyona `export` eklenir (davranış değişmez).
4. **Sıfır D1 migration.**
5. **RPC bütçesi ve izolasyon (R1, R4, R7):**
   - Explain ucu kendi limiter'ını kullanır: `explainRateLimit` (`prefix: 'rl:explain'`, **5/dk/IP**). MCP tarafında `explain_transaction` için de aynı 5/dk anahtarı (mevcut 30/dk tool-call limiter'ına ek).
   - **Diff talepleri ayrı limit:** `includeDiffs: true` gelen her istek (explain, `/tx/simulate`, build, flow estimate/simulate, MCP `simulate_*` / `estimate_flow` / `simulate_flow`) ek olarak `diffRateLimit` (`prefix: 'rl:diff'`, **60/dk/IP**) bucket'ından düşer. Limit aşılırsa istek **reddedilmez**: diff atlanır, normal simülasyon döner, `balanceChangesUnavailableReason: 'diff_rate_limited'`. `includeDiffs` göndermeyen istekler bu bucket'a hiç dokunmaz.
   - Explain çağrısı başına **sabit RPC tavanı** (`MAX_RPC_CALLS_PER_EXPLAIN = 4`): ALT batch (0–1) + pre-state batch (0–1) + simulate (1, `-32602` fallback ile en fazla 2) + mint decimals batch (0–1, cache miss'te). Tavan aşılacaksa opsiyonel adım atlanır ve `unavailableReason: 'rpc_budget'` döner.
   - `rpcUrl` verilmemişse explain ve diff **varsayılan RPC ile çalışır** (karar §5.2); explain'de varsayılan `includeDiffs` = **`true`**. Ancak isolate'te varsayılan RPC için `rpcCooldownRemainingSec(url) > 0` ise diff/simülasyon **hiç denenmez** (`unavailableReason: 'rpc_cooling_down'`) — breaker'ı tekrar tetiklemez.
   - Bir explain çağrısında 429 alınırsa kalan opsiyonel adımlar iptal edilir (zincirleme 429 yok).
6. **Fail-open:** Diff, decimals, ALT, Explorer adımlarında hata/timeout/429 → ana decode sonucu korunur, yalnızca ilgili alan `null` + `unavailableReason`. Retry yalnızca D9'daki tek `-32602` durumu.
7. **CPU/bellek sınırları:** `MAX_TX_BYTES = 4096` (v1 tavanı), `MAX_INSTRUCTIONS = 64`, `MAX_INNER_DEPTH = 5`, `MAX_DIFF_ACCOUNTS = 64`, `MAX_MINT_LOOKUPS = 16`, `MAX_ALT = 8`, `MAX_VET_PROGRAMS = 5`. Her instruction kendi `try/catch`'inde çözülür (`decoded: false` + ham veri).
8. **Gizlilik ve loglama:** `fetchIDLByProgramId` yalnızca public projeleri döndürür. Tam `rpcUrl` loglanmaz (`rpcUrlHost`). Gelen tx base64'ü loglanmaz.

---

## 2. Hedef Mimari

```text
Ham / Oluşturulmuş İşlem (legacy | v0 | v1, base64 | base58)
   │
   ├─► services/tx-decode.ts  (squads.ts dokunulmaz)
   │      └─► ix'ler + çözülmüş ALT anahtarları (tek batch) + feePayer + ComputeBudget / v1 config + signer yapısı
   │
   ├─► services/idl-fetch.ts → fetchIDLByProgramId (public-only) + idlSource
   │      ├─► Instruction decoder: Built-in → Anchor / Codama v1 / Codama v2
   │      └─► services/tx-error-decoder.ts (hata veren programın IDL'i ile, CPI farkında)
   │
   ├─► services/simulation-diff.ts  (opt-in)
   │      ├─► pre: getMultipleAccounts (writable + feePayer, ≤ 64) → preSlot
   │      ├─► simulateWithAccountsRpc (accounts + innerInstructions + minContextSlot)
   │      └─► diff: SOL (fee ayrık), SPL/Token-2022 (tip tespiti), created/closed, ownerChanges, slotGap
   │
   └─► services/tx-explainer.ts  (POST /api/tx/explain + MCP explain_transaction)
          ├─► risk: built-in decoder + diff + signer yapısı (IDL isimlerine güvenmez)
          ├─► provenance: idlSource + staleness; opsiyonel vetPrograms (≤ 5, 5 s race)
          └─► çıktı: instructions + cpi + balanceChanges + decodedError + risk + warnings
```

---

## 3. Uygulama Adımları

### Adım 1 — Yeni Saf Modüller + Birim Testler
*Mevcut hiçbir dosyaya dokunulmaz.*

1. **`services/tx-error-decoder.ts`**
   - `extractInstructionErrorTarget(err, logs, topLevelIxs)`: `InstructionError = [ixIndex, detail]` → top-level indeks. Loglardaki `Program <id> invoke [N]` / `Program <id> failed: ...` yığınından **gerçekten hata veren** program (CPI olabilir).
   - `decodeTransactionError(err, logs, topLevelIxs, resolveIdlByProgramId)`:
     - Anchor: mevcut `decodeAnchorErrorFromLogs` (değişmeden).
     - Codama v1/v2: `Custom(code)` **yalnızca hata veren programın IDL'i** ile eşleştirilir. Program çözülemezse `decodedError: null`, `decodedErrorContext.reason: 'failing_program_unknown'`.
     - Çıktı: `{ decodedError: DecodedAnchorError | null, decodedErrorContext: { instructionIndex, programId, viaCpi, idlSource } }` — `DecodedAnchorError` tipi değişmez.

2. **`services/simulation-diff.ts`**
   - `simulateWithAccountsRpc(rpcUrl, wireBase64, { addresses, innerInstructions, minContextSlot, replaceRecentBlockhash })`: `rpcFetch` üstünde **yeni** fonksiyon. `RpcRateLimitedError`'u yutmaz, yukarı fırlatır; JSON-RPC `error.code`'u yapılandırılmış döner (R3).
   - Hedef hesaplar: çözülmüş anahtarlardan `isWritable` + `feePayer`, en fazla 64 → aşarsa `truncated: true`.
   - Pre-state: tek `getMultipleAccounts` (`encoding: 'base64'`, `commitment: 'processed'`) → `preSlot = context.slot`.
   - Post-state: `accounts: { encoding: 'base64', addresses }`, `innerInstructions: true`, `minContextSlot: preSlot`. D9 fallback.
   - Diff:
     - `feeLamports` (D3, yerel hesap), `solChanges[]` (`netDelta` = fee hariç).
     - `tokenChanges[]`: D1 tip tespiti; `mint` 0..32, `owner` 32..64, `amount` 64..72 (LE u64, `bigint`). Kapanan hesapta `mint`/`owner` pre'den. D6 wSOL, D7 confidential uyarısı.
     - `decimals`: tek batch mint sorgusu; `new MemoCache<number>(500, 6 * 60 * 60_000)` (immutable). `rawDelta` string, `uiDelta` string (float hassasiyet kaybı yok).
     - `createdAccounts`, `closedAccounts` (lamports → nereye gitti), `ownerChanges` (pre.owner ≠ post.owner).
     - `approximate: boolean`, `slotGap: number` (D2).
   - Hata → `balanceChanges: null`, `balanceChangesUnavailableReason`.

3. **`services/tx-decode.ts`**
   - legacy / v0 / v1 (`@solana/kit` decoder, `squads.ts` ile aynı yaklaşım), `base64` / `base58` / `auto`.
   - ALT çözümü: **tek** `getMultipleAccounts` ile tüm tablolar; ALT hesap verisi kit ile parse edilir (R7). `MAX_ALT = 8`.
   - ComputeBudget ix'leri **korunur**; v1 config bölümü (`priorityFeeLamports`, `computeUnitLimit`, `loadedAccountsDataSizeLimit`, `heapSize`) ayrıca döner (D4).
   - Çıktı ayrıca: `numSignatures`, `requiredSigners[]` (fee payer dışı signer tespiti için), `hasNonZeroSignatures` (imzalı tx mi).

4. **`services/tx-explainer.ts`**
   - Built-in decoder'lar (IDL/DB maliyeti yok): System (Transfer, CreateAccount, Assign, Allocate, TransferWithSeed…), Token/Token-2022 (Transfer, TransferChecked, Approve, ApproveChecked, Revoke, SetAuthority, CloseAccount, MintTo, Burn…), ATA (Create, CreateIdempotent), ComputeBudget, Memo, BPF Loader Upgradeable (Upgrade, SetAuthority).
   - IDL decoder'lar (her ix ayrı `try/catch`): Anchor (discriminator + `decodeValue`/`decodeDefinedType`), Codama v1 (`decodeCodamaNode`), Codama v2 (`decodeFromBytes`). Her sonuç `idlSource` + `nameTrust: 'verified' | 'unverified'` (D5).
   - CPI: RPC `innerInstructions` dönerse çöz (`MAX_INNER_DEPTH`); dönmezse log ağacı.
   - Risk sinyalleri (yalnızca güvenilir kaynaklardan, D5):
     - Token `SetAuthority` / `Approve(Checked)` (delegate + miktar) / `CloseAccount` (hedef `feePayer` değilse), System `Assign`, BPF Loader `Upgrade` / `SetAuthority`.
     - Diff'ten: `ownerChanges`, fee payer'dan büyük net SOL çıkışı, token çıkışı.
     - Yapısal: fee payer dışı zorunlu signer, IDL'siz program veya CPI, `manual`/`stale` IDL.
     - **Yüksek değer eşikleri (karar §5.3):** `HIGH_VALUE_THRESHOLDS = { SOL: 5, USDC: 100 }` (tek sabit dosyası, kolay ayarlanır). Signer'lara (fee payer + zorunlu signer'lar) ait hesaplardan **net çıkış** eşiği geçerse `high_value_outflow` sinyali:
       - SOL: fee hariç `netDelta` toplamı ≤ −5 SOL (wSOL dahil, D6 ile tek sayım).
       - USDC: mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` (mainnet) / `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (devnet), `uiDelta` ≤ −100. Decimals cache'ten, bilinmiyorsa sabit 6.
       - Eşik **giriş** (alınan) değerde uyarı üretmez; yalnızca çıkış.
       - Diff yoksa (`includeDiffs: false` veya unavailable) built-in decoder'dan okunan `Transfer`/`TransferChecked` miktarlarıyla aynı kontrol (yalnızca top-level, yaklaşık).
     - Seviye: `low | medium | high | unknown` (`unknown` = simülasyon yapılamadı ve IDL'siz program var). `high_value_outflow` en az `medium`; `SetAuthority`/`Assign`/`ownerChanges`/BPF `Upgrade` ile birlikteyse `high`.
   - **Uyarı metni (karar §5.3):** Çıktıda `warnings[]` (`{ code, severity, message }`) + `riskLevel === 'high'` veya `high_value_outflow` varsa üst düzey `signingWarning: string`. Örnekler:
     - `⚠️ YÜKSEK RİSK: Bu işlem token hesabınızın yetkisini başka bir adrese devrediyor (SetAuthority). İmzalamadan önce doğrulayın.`
     - `⚠️ Yüksek tutar: Bu işlem cüzdanınızdan 250 USDC çıkışı yapıyor (eşik: 100 USDC).`
     - `⚠️ Yüksek tutar: Bu işlem cüzdanınızdan 7.2 SOL çıkışı yapıyor (eşik: 5 SOL, ücret hariç).`
     - Metinler İngilizce üretilir (API/MCP dili); yukarıdakiler Türkçe örnek. MCP Markdown çıktısında `signingWarning` **ilk satırda**, blockquote olarak.
   - Yüksek değer uyarısı yalnızca explain'e özgü değil: `includeDiffs: true` olan simulate/build/flow yanıtlarında da `balanceChanges.warnings[]` aynı eşiklerle doldurulur (risk motoru olmadan, sadece tutar kontrolü).
   - `vetPrograms` (varsayılan `false`): ≤ 5 benzersiz program, her biri `Promise.race([inspectSolanaEntity(...), timeout(5000)])` (R6), toplam en fazla 5 s, fail-open.

5. **Unit testler (`packages/worker/tests/`) — mock RPC + fixture IDL, gerçek ağ yok:**
   - `tx-error-decoding.test.ts`: Anchor log/hex/dec; Codama v1/v2 `Custom(code)`; **CPI'da hata veren program ≠ top-level → yanlış isim üretilmemesi** (R2); çoklu ix `InstructionError`.
   - `simulation-diff.test.ts`: SOL (fee ayrık, legacy ve v1 fee formülü), SPL/Token-2022 delta; **writable mint'in token hesabı sanılmaması** (D1); Token-2022 extension'lı hesap (len > 165); wSOL çift sayım yok (D6); confidential uyarısı; decimals cache; created/closed/ownerChanges; `slotGap > 0` → `approximate` (D2); truncation; `getMultipleAccounts` hatasında fail-open; 429'da retry yok ve `RpcRateLimitedError` yukarı çıkıyor; `-32602` → tek fallback; ikinci `-32602` → unavailable.
   - `tx-explainer.test.ts`: legacy / v0 (ALT, tek batch) / v1 (config bölümü); ComputeBudget korunması; built-in decoder'lar; Anchor/Codama v1/v2 decode; çözülemeyen ix'te graceful degrade; risk uyarıları; **manual IDL ile `drain` → `deposit` isimlendirmesinin risk seviyesini düşürmemesi** (D5); private proje IDL'inin dönmemesi; `vetPrograms` 5 s race; RPC tavanı (`MAX_RPC_CALLS_PER_EXPLAIN`); cooldown'daki RPC'de simülasyon denenmemesi (R1); **eşik testleri**: 5 SOL / 100 USDC çıkışında uyarı var, 4.99 SOL / 99.99 USDC'de yok, girişte yok, fee eşiğe dahil değil, wSOL+SOL tek sayılıyor, `riskLevel: 'high'`'da `signingWarning` MCP Markdown'ın ilk satırında; **rate limit**: 6. explain çağrısı 429, 61. diff talebi diff'siz normal yanıt (`diff_rate_limited`).
   - `regression-no-diffs.test.ts`: `includeDiffs` verilmeden `simulateInstruction` / `simulateRawTransaction` / `composeTransaction` çağrılarında `rpcFetch` mock'una giden istek gövdelerinin ve sayısının değişmediği (snapshot).

---

### Adım 2 — Cerrahi Entegrasyon

0. **`services/account-parser.ts`**: `decodeValue`, `decodeDefinedType`, `decodeCodamaNode`'a yalnızca `export` eklenir (R8).

1. **`services/idl-fetch.ts`**: `fetchIDLByProgramId(programId, env)` — `SELECT id FROM projects WHERE program_id = ?` → mevcut `fetchIDL(id, env)` (görünürlük + memo onda). Sonuç `program_id` başına ayrıca `MemoCache`'lenir (negatif sonuç dahil, 60 s).

2. **`services/tx-builder.ts`**
   - `simulateInstruction`, `simulateRawTransaction`, `composeTransaction`: opsiyonel `options?: { includeDiffs?: boolean; resolveIdlByProgramId?: ... }`. `includeDiffs !== true` → mevcut dal **aynen** (`simulateTransactionRpc`). `true` → `simulation-diff.ts`; yanıta `balanceChanges?` ve `decodedErrorContext?` eklenir.
   - **Ayrı madde — mevcut yanıtı değiştirir (R2):** `buildCodamaTx` (satır 744) `decodedError` artık `decodeTransactionError` ile doldurulur; yalnızca hata veren program = ix'in programı ise eşleşir, aksi halde `null` kalır. Davranış değişikliği: Codama v1 programlarında `null` → `{ code, name, msg }`. Tip aynı (`DecodedAnchorError | null`), istemci kırılmaz. Ayrı commit, ayrı deploy notu.

3. **`services/analytics.ts`** + **`frontend/src/pages/Analytics.tsx`**: `MCP_TOOL.explain_transaction = 21` ve `MCP_TOOL_NAMES[21] = 'explain_transaction'` (core tool listesine). `009_analytics.sql:8` yorumu "see services/analytics.ts" olarak düzeltilir (yorum, migration değil) (R5).

4. **`middleware/rate-limit.ts`** (mevcut limiter'lar değişmez):
   - `explainRateLimit = rateLimiter({ limit: 5, windowSec: 60, prefix: 'rl:explain' })`.
   - Yeni `consumeRateLimit(c, { limit: 60, windowSec: 60, prefix: 'rl:diff' }): Promise<boolean>` — body parse edildikten sonra handler içinden çağrılır (`includeDiffs` body'de olduğu için middleware olamaz). Aynı KV sayaç mantığı, KV hatasında `true` (fail-open, mevcut davranışla tutarlı). MCP'de IP yerine mevcut MCP limiter'ın kullandığı kimlik anahtarı.

5. **`routes/api.ts`**
   - `POST /api/tx/explain` (`explainRateLimit`): `{ serializedTransaction, encoding?: 'auto'|'base64'|'base58', network?, rpcUrl?, includeSimulation?: boolean = true, includeDiffs?: boolean = true, vetPrograms?: boolean = false }`. `rpcUrl` → `resolveSolanaRpcUrl` (allowlist). Hata eşlemesi mevcut `rpcErrorResponse` + `RpcUrlNotAllowedError` desenleriyle.
   - `POST /api/tx/simulate` ve `/:projectId/instructions/:name/build`: opsiyonel `includeDiffs` (varsayılan `false`); `true` ise `consumeRateLimit(rl:diff)`.

6. **`routes/mcp.ts`**: `explain_transaction` aracı (Markdown özet + JSON: risk, uyarılar, ix ağacı, bakiye farkları, provenance, hata). `signingWarning` varsa Markdown'ın ilk satırı; tool açıklamasına "high risk veya yüksek tutar uyarısı varsa kullanıcıya göstermeden imzalatma" notu. `simulate_instruction`, `simulate_transaction`: opsiyonel `includeDiffs`. MCP docs (`frontend/src/content/docs/mcp.md`, skill `orquestra-mcp-tools`) araç sayısı 21 → 22.

7. **`routes/flows.ts`, `routes/flow-mcp.ts`**: `estimate`, `estimate_flow`, `simulate_flow` → opsiyonel `includeDiffs` geçişi.

---

### Adım 3 — Doğrulama (Canlıya Çıkmadan Önce)

1. **Otomatik:**
   ```bash
   bun run test
   bun run type-check
   bun run lint
   bun run knip
   bun run build:worker
   ```
2. **`wrangler dev` ile gerçek RPC:**
   - Gerçek legacy, v0 (ALT'li) ve v1 imzasız tx'lerde `explain_transaction` ve `includeDiffs: true`.
   - `[Agave]` maddelerini teyit et: `accounts.addresses` limiti ve `-32602` mesajı (D9), `replaceRecentBlockhash` + `sigVerify: false` (D8), `minContextSlot` davranışı (D2), fee payer post-lamports'ın ücreti içerdiği (D3). v1 tx'in hedef RPC'de simüle edilebildiği (yoksa `unavailableReason: 'tx_version_unsupported'`).
   - `includeDiffs` verilmeden `simulate_instruction`, `simulate_transaction`, `estimate_flow` yanıtları ve RPC çağrı sayısı öncekiyle aynı.
   - Negatif senaryolar: malformed base64/base58, 4096 byte üstü, bilinmeyen program, private proje programı, `approve`/`closeAccount`/`setAuthority`, mock 429 (breaker sonrası canlı `build_instruction`'ın etkilenmediği — explain'in cooldown'da RPC'ye gitmediği), timeout.
3. **Deploy sırası:** (a) Adım 1 + Adım 2.0–2.1, 2.3–2.7 (eklemeli); (b) R2 Codama v1 `decodedError` ayrı commit. Deploy kullanıcı onayıyla.

---

### Adım 4 — Frontend (Opsiyonel, Ayrı Adım)

Backend canlıda doğrulandıktan sonra `frontend/src/pages/Flows.tsx`'te yalnızca yanıtta `balanceChanges` veya `decodedError` **varsa** render eden sade bir bölüm. `approximate: true` ise "yaklaşık" etiketi; `nameTrust: 'unverified'` ix isimleri uyarı rozetiyle. "Explain Tx" görünümü sonra değerlendirilir.

---

## 4. Özet Kontrol Listesi

- [ ] Adım 1: `tx-error-decoder.ts`, `simulation-diff.ts` (+ `simulateWithAccountsRpc`), `tx-decode.ts`, `tx-explainer.ts` + 4 test paketi
- [ ] Adım 2: `account-parser.ts` export, `idl-fetch.ts`, `tx-builder.ts` (opt-in `includeDiffs`), `analytics.ts` + `Analytics.tsx`, `rate-limit.ts`, `api.ts`, `mcp.ts`, `flows.ts`, `flow-mcp.ts`, MCP docs
- [ ] Adım 2 (ayrı commit): Codama v1 `decodedError` — mevcut yanıt değişir
- [ ] Adım 3: otomatik kontroller + `wrangler dev` + `[Agave]` maddelerinin teyidi
- [ ] Adım 4: opsiyonel `Flows.tsx` görünümü

## 5. Kararlar (2026-12-21)

1. **Explain rate limit:** 5/dk/IP (`rl:explain`), REST ve MCP.
2. **Varsayılan RPC:** Kullanıcı `rpcUrl` vermezse explain ve diff varsayılan RPC ile çalışır. Diff talepleri ayrıca 60/dk/IP (`rl:diff`); aşımda diff atlanır, istek düşmez. R1 korumaları (RPC tavanı, cooldown'da denememe) geçerli.
3. **Uyarı metni:** `riskLevel: 'high'` veya signer'lardan **≥ 5 SOL** ya da **≥ 100 USDC** net çıkış olduğunda `signingWarning` + `warnings[]` döner; MCP Markdown'da ilk satır. Eşikler `HIGH_VALUE_THRESHOLDS` sabitinde.

## 6. Uygulama Notları (2026-12-21)

- **Yeni modüller:** `services/tx-decode.ts`, `services/simulation-diff.ts`, `services/tx-error-decoder.ts`, `services/tx-explainer.ts`.
- **Entegrasyon:** `tx-builder.ts` (opt-in `DiffOptions` + `BuildHooks.simulate`; `includeDiffs` yoksa `simulateTransactionRpc` aynen çağrılır), `api.ts` (`POST /api/tx/explain`, `includeDiffs` opt-in), `mcp.ts` (`explain_transaction`, `includeDiffs`), `flows.ts` / `flow-mcp.ts` / `NodeContext.includeDiffs`, `rate-limit.ts` (`explainRateLimit`, `consumeRateLimit`, `DIFF_RATE_LIMIT`), `idl-fetch.ts` (`fetchIDLByProgramId`), `account-parser.ts` (instruction arg decoder'ları eklendi, mevcutlar değişmedi), `analytics.ts` + `Analytics.tsx` (21), MCP dokümanları.
- **R2 (davranış değişikliği):** `buildCodamaTx` artık `decodeCodamaV1ErrorForProgram` ile `decodedError` döndürüyor — yalnızca loglarda hata veren program build edilen program ise. Ayrı commit önerilir.
- **Plandan sapmalar:**
  - `account-parser.ts` iç fonksiyonları export edilmedi; onların yerine iki yeni export eklendi (`deserializeAnchorInstructionArgs`, `deserializeCodamaInstructionArgs`).
  - RPC bütçesinde simülasyon önceliklidir: bütçe < 2 ise pre-state okunmaz, simülasyon yine çalışır.
  - USDC decimals mint okunamazsa sabit 6 kabul edilir.
  - Codama v2 `fieldDiscriminatorNode` alanı `path` ile adlandırıyor (plan `name` varsaymıştı).
  - `009_analytics.sql` yorumu değiştirilmedi (uygulanmış migration).
- **Doğrulama:** 566 test (63 yeni), `type-check`, `lint` (0 hata), `knip` temiz.
- **[Agave] teyidi (public mainnet RPC, yalnızca simülasyon):** `accounts.addresses` + `innerInstructions` + `minContextSlot` + `replaceRecentBlockhash` birlikte kabul ediliyor; bayat blockhash değiştiriliyor; fee payer post-lamports ücreti içeriyor (D3 doğru); slot farkı 0. `-32602` "Too many accounts" mesajı ve v1 simülasyonu gerçek RPC'de denenmedi.
- **Yapılmadı:** `wrangler dev` uçtan uca HTTP testi, Adım 4 (frontend), deploy.
