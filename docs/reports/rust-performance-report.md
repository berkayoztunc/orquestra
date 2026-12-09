# Backend Rust Performans Raporu

Tarih: 2026-12-09 · Kapsam: `packages/worker` (Hono API, MCP, Flow Engine, Workflows, Agent). Frontend kapsam dışı.

## Özet

- **Backend'i Rust'a taşımak gecikmeyi ölçülebilir ölçüde azaltmaz.** Production'da başarılı isteklerin CPU süresi p50 **3.4 ms**, wall süresi p50 **386 ms**. Yani CPU, toplam sürenin yaklaşık **%1'i**. Kalan süre ağ beklemesi: Solana RPC, D1, KV, Workers AI. Rust bu beklemeyi kısaltamaz.
- **Flow Engine Rust için iyi bir aday değil.** Plan publish sırasında bir kez derlenip `plan_json` olarak saklanıyor. Çalışma sırasında küçük bir interpreter, katmanlara (strata) göre `Promise.all` ile resolver'ları çağırıyor. Resolver'ların hepsi RPC veya HTTP çağrısı, yani I/O bekliyor.
- Rust/Wasm'a değebilecek tek gerçek CPU noktası **PDA türetme** (ed25519 curve kontrolü). Ama bunun yarısı birkaç satır JS değişikliğiyle kazanılıyor (aşağıda ölçüldü).
- Daha büyük kazançlar Rust dışında: unbounded `getProgramAccounts`, istek başına MCP server kurulumu, 4.6 MB bundle ve yanıt döndüren ama exception ile biten çok sayıda invocation.

## 1. Production ölçümleri (son 7 gün, `orquestra-worker-prod`)

Kaynak: Cloudflare GraphQL `workersInvocationsAdaptive`. CPU ve wall süreleri ms cinsinden.

| Sonuç | İstek | CPU p50 | CPU p99 | Wall p50 | Wall p99 |
|---|---:|---:|---:|---:|---:|
| success | 104,601 | 3.4 | 20.6 | 386 | 1,360 |
| scriptThrewException | **549,048** | 0.9 | 5.0 | 1.3 | 7.7 |
| clientDisconnected | 151 | 7.2 | 29,714 | 386 | — |
| exceededResources | 3 | 32,000 | 32,000 | — | — |

Son 24 saatte `api.orquestra.dev` HTTP trafiği:

| Path | İstek/gün |
|---|---:|
| `/mcp` | ~118,000 |
| `/api/admin/sync/*`, `/api/stats` (8 endpoint) | her biri ~1,440 (dakikada bir polling) |
| `/flow/mcp` | ~300 |

Not: `wrangler.toml` içinde `[observability] enabled = false`. Bu yüzden exception mesajları ve route bazında CPU verisi okunamadı.

## 2. Rust'a taşıma: engeller

| Bileşen | Rust karşılığı | Durum |
|---|---|---|
| `agents` (FlowAuthorAgent DO) | yok | Sıfırdan yeniden yazmak gerekir |
| `ai`, `workers-ai-provider` | yok | Workers AI çağrıları elle yazılır |
| `@modelcontextprotocol/sdk` | `rmcp` | Workers ve Wasm için hazır değil |
| 12 Workflow | `workers-rs` dokümanında yok | Desteklenmiyor ya da deneysel (doğrulanmadı) |
| D1 | var | `workers-rs` içinde hâlâ "alpha" |
| `@solana/kit`, `web3.js` | `solana-sdk` crate'leri | `wasm32-unknown-unknown` sorunları, büyük binary |

Mevcut bundle 4.6 MB (gzip 872 KB). Paket bazında: `ai` 954 KB, `web3.js` 437 KB, `zod` 389 KB, `agents` 320 KB, `yaml` 272 KB, `pako` 224 KB, `ajv` 204 KB. Rust'a geçince bu küçülmez, Wasm + JS glue olarak yine büyük kalır.

## 3. CPU noktaları ve ölçümler

Mikro benchmark: Node (V8), rastgele girdiler.

| İşlem | Maliyet | Nerede | Not |
|---|---:|---|---|
| `isOnCurve` (BigInt, 2× `modPow`) | **~190 µs** | `services/pda.ts:40`, `services/idl-fetcher.ts:80` (kopya) | PDA başına ortalama ~2 deneme, yani **~0.4 ms/PDA** |
| `isOnCurve`, tek `modPow` (Legendre) | **~95 µs** | önerilen | Sonuçlar 3,000 girdide eskisiyle birebir aynı |
| SHA-256 (`crypto.subtle`) | ~8.5 µs | discriminator, PDA | Zaten native |
| base58 encode (32 B) | ~3.4 µs | `account-parser.ts:18` | Önemsiz |
| `JSON.parse`, 2.7 MB gPA yanıtı (5k hesap) | ~3 ms | `program-accounts.ts` | V8 native, Wasm'da daha yavaş olur |

PDA'nın matematiği şöyle: `x² = num/den` için Legendre(num/den) = Legendre(num·den). Bu sayede `den⁻¹` için yapılan ayrı `modPow` gereksiz hale geliyor. Bir PDA türetmesi ~0.4 ms'den ~0.2 ms'ye iner. Rust'ta `curve25519-dalek` ile bu biraz daha düşer, ama tahminen 10 PDA'lık bir transaction'da kazanç 1-2 ms civarında. Wasm modülü eklemeye değmez.

Flow resolver'ı `flow-engine/resolvers/pda.ts:101` zaten `PublicKey.findProgramAddressSync` kullanıyor (`@noble/curves`). Bu yol optimize, dokunmaya gerek yok.

## 4. Öncelikli öneriler (Rust gerektirmez)

1. **Exception oranını incele.** 7 günde 549k exception, 105k success'e karşı. HTTP seviyesinde 5xx görünmüyor, yani yanıt dönüldükten sonra exception oluşuyor. Olası kaynak `/mcp`: `enableJsonResponse: false` ile SSE stream açılıyor ve client stream kapanınca throw ediliyor (`routes/mcp.ts:1279`). Doğrulamak için önce observability açılmalı (`head_sampling_rate` düşük tutulabilir). Bu, faturayı ve hata sinyalini kirletiyor.
2. **Unbounded `getProgramAccounts`.** V1 yolu (Helius dışındaki RPC'ler) `limit` olmadan programın bütün hesaplarını çekiyor, sonra `slice(0, limit)` yapıyor (`program-accounts.ts:661-672`). Büyük programlarda bu onlarca MB demek: 128 MB bellek ve CPU limitine takılma riski. `exceededResources` / 32 s CPU vakaları bununla ilgili olabilir. Çözüm: V1'de `dataSlice` ile ön tarama, ya da V2'yi zorunlu tutup V1'e sadece filtreli sorgularda izin vermek.
3. **`/mcp` her istekte server kuruyor.** `createServer()` her istekte yeni `McpServer` oluşturuyor ve 11 tool'un zod şemasını yeniden kaydediyor (`routes/mcp.ts:298`). Günde ~118k istek var. Tool tanımlarını ve JSON şemalarını modül seviyesinde bir kez hazırlayıp sadece `env`/`scopeKey`'e bağlı kısmı istek başına bağlamak gerekiyor. Ayrıca stateless kullanımda `enableJsonResponse: true` hem SSE maliyetini hem olası exception'ları kaldırır.
4. **PDA `isOnCurve`.** Tek `modPow`'a indir ve iki kopyayı (`pda.ts` ile `idl-fetcher.ts`) tek util'de birleştir. Ölçülen kazanç 2×.
5. **Discriminator cache.** `detectAccountType` / `detectCodamaAccountType` her hesap ve her tip için `sha256("account:<Name>")` hesaplıyor (`account-parser.ts:90, 469`). Bunu IDL başına bir kez hesaplayıp `Map`'te tutmak yeterli.
6. **Admin polling.** 8 admin endpoint'i dakikada bir çağrılıyor (dashboard açık kaldığında). Tek bir birleşik `/api/admin/sync/overview` endpoint'i, ya da KV/response cache ile kısa TTL.
7. **Bundle.** `ai` + `agents` + `yaml` + `ajv` + `pako` yaklaşık 2 MB tutuyor ve sadece Flow Author agent ile bazı workflow'larda kullanılıyor. Agent ve AI workflow'larını ayrı bir worker'a taşıyıp (service binding veya RPC) ana API worker'ını küçültmek cold start süresini azaltır.

## 5. Rust ne zaman mantıklı olur?

- İleride yoğun hesaplama gelirse: toplu PDA tarama (binlerce seed), büyük hesap setlerinin borsh decode'u, imza doğrulama, ya da sunucu tarafında transaction simülasyonu (SVM).
- O durumda bile doğru model **karma yapı** olmalı: TS worker'ın içinden çağrılan küçük bir Rust → Wasm modülü (`wasm-bindgen`), ya da service binding ile bağlanan ayrı bir Rust worker. Router, Workflows, Agent ve MCP TS'te kalır.
- Karar vermeden önce observability açılıp route bazında CPU p99 ölçülmeli. 10-20 ms'yi geçen ve CPU ağırlıklı (wall süresinin büyük kısmını CPU'nun oluşturduğu) bir route yoksa Rust'ın getirisi olmaz.
