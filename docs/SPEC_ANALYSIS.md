# 1ClickStream — Complete Architectural & Engineering Analysis

**Project Name:** `1clickstream` (`org.1clickstream.streams`)  
**Workspace Root:** `/Users/rajat/personal/temp_/1clickstream`  
**Reference Specification:** `tapframe/NuvioStreamsAddon` (All 24 DeepWiki Pages, Commit `085cb6d1`)  
**Tooling Stack (Scoped Exclusively to `1clickstream/`):**
- **ECC (`Everything-Claude-Code`):** Antigravity project rules, TDD workflow, verification loop, production audit (`1clickstream/.agents/`)
- **Strix (`usestrix/strix`):** White-box code vulnerability review & live AppSec exploitation verification (`application-security-testing`, `find-security-vulnerabilities-in-code`)
- **find-skills (`npx skills`):** Scoped local agent skill discovery & lockfile (`1clickstream/skills-lock.json`)
- **Graphify (`graphifyy`):** Persistent AST + semantic knowledge graph (`1clickstream/graphify-out/`)

---

## 1. Complete Synthesis of All 24 Specification Pages

### 1.1 Core Value Proposition & Protocol (`1-overview`, `2-getting-started`, `3.3-manifest`)
- **Zero Torrents (`p2pNotSupported: true`):** Resolves **100% direct HTTP/HTTPS MP4, MKV, and HLS `.m3u8` streams** across **16 provider modules** (14 core production providers wired into `addon.js` + Anime specialists `HiAnime` & `AnimePahe` + CLI prototypes).
- **Dual Compatibility (Stremio + Nuvio Ecosystem):**
  - Serves standard Stremio Addon SDK endpoints (`/manifest.json`, `/stream/:type/:id.json`) supporting `movie` and `series` for `tt` (IMDb) and `tmdb:` ID prefixes.
  - Supports external microservice delegation (`/api/streams/:provider/:tmdbId`) and personalized path-encoded URLs (`/:params/manifest.json`, `/:params/stream/:type/:id.json`).
- **Mandatory vs. Optional External Dependencies:**
  - **Required (Live Mode):** `TMDB_API_KEY` for resolving IMDb IDs (`tt1234567` or `tt0903747:1:2`) to TMDB numeric IDs, titles, original titles, and release years.
  - **Optional Enhancements:** FebBox `ui` JWT cookie(s) (single or multi-cookie 100 GB/month quota pool), `REDIS_URL` (`redis://` or `rediss://`), per-provider proxy URLs (`?destination=`), `MOVIEBOX_PRIMARY_KEY` (HMAC-MD5 signing), `GA_MEASUREMENT_ID` + `GA_API_SECRET`.

### 1.2 Three-Layer Runtime Architecture (`3-core-architecture`, `3.1-http-server`, `3.2-stream-handler`, `3.4-caching-system`)

| Layer | File(s) | Responsibilities |
|---|---|---|
| **Layer 1: HTTP Server & Multi-Tenant Isolation** | `server.js`, `utils/requestContext.js`, `views/index.html` | Static UI (`/` & `/configure`), 5-stage middleware pipeline (`/key=value/` Android Stremio path parser -> `AsyncLocalStorage` isolation -> legacy compat shim -> URL rewriter -> response cleanup), dynamic `manifest.json` cloning with SHA-1 personalized ID (`org.1clickstream.streams_<8hex>`), secret masking (`[MASKED]`), cookie health/quota APIs (`/api/validate-cookie`, `/api/febbox-flow`, `/api/region-status`). |
| **Layer 2: Stream Orchestrator** | `addon.js` | Splits `tt1234567:S:E`, calls `convertImdbToTmdb(imdbId, expectedType)`, checks Layer-1 stream cache (30m TTL, bypassed for `ShowBox` & `PStream`), fans out to all enabled providers in parallel via non-rejecting `fetchWithTimeout(..., 30000)` + `fetchWithRetry` (`1s -> 2s -> 4s`), runs `parseQuality()` numeric ladder (`org=4320`, `2160`, `1080`, `720`, `480`, `360`, `cam=100`), applies `excludeDV` / `excludeHDR` codec filters, deduplicates URLs, sorts via `sortStreamsByQuality()`, and dispatches fire-and-forget anonymous GA4 telemetry. |
| **Layer 3: Two-Tier Persistence** | `addon.js`, `utils/redisCache.js` | **Top-Level Stream Cache (`DISABLE_STREAM_CACHE`):** 30m TTL on resolved stream lists. **Provider-Level `RedisCache` (`DISABLE_CACHE`):** `ioredis` primary (TLS auto-detect on `rediss://`, 500ms-5s retry, `READONLY` reconnect, 4-minute `PING` heartbeat) + local disk JSON fallback (`.streams_cache/` or `/tmp/` on Vercel) with permanent Redis auto-backfill on disk hits. |

### 1.3 Complete Provider Matrix (`4-providers` through `4.5-direct-api-providers`)

#### Group A — Flagship Cloud Bridge (`4.1`)
1. **ShowBox / FebBox (+ optional PStream) (`providers/Showbox.js`):**
   - Queries `FEBAPI` (`https://febapi.nuvioapp.space/api/media/{movie|tv}/{tmdbId}/oss={region}[/{s}/{e}]`), defaults to `USA7`.
   - `selectBestCookie()` checks `febbox.com/console/user_cards` across all configured cookies (`cookies` array, `cookie` param, or `cookies.txt`) in parallel and picks max `traffic_limit_mb - traffic_usage_mb`.
   - `extractCodecDetails()` tags `DV`, `HDR10+`, `HDR`, `SDR`, `AV1`, `H.265`, `H.264`, `Atmos`, `TrueHD`, `DTS-HD MA`, `DTS-HD`, `DTS`, `EAC3`, `AC3`, `AAC`, `Opus`, `MP3`, `10-bit`, `8-bit`.
   - `sortStreamsByQuality()` ranks by resolution (`ORG` -> `2160p` -> `1080p` -> `720p` -> `480p` -> `360p`), then byte size descending, then provider priority (`ShowBox > Xprime.tv > HollyMovieHD > Soaper TV`).

#### Group B — WordPress + SID + Driveseed/Driveleech Scrapers (`4.2`, `5.1`)
Shared infrastructure: `utils/domainResolver.js` (4-hour cached `phisher98/TVVVV` `domains.json`), `createProxiedSession(jar)` (manual cookie-jar injection across `?destination=` URL-rewriting proxies), and `utils/linkResolver.js` (dependency-injected 6-step SID bypass + 4-button Driveseed/Driveleech waterfall: `Instant Download` -> `Resume Worker Bot` -> `Direct Links ?type=1` -> `Resume Cloud`).
2. **UHDMovies (`providers/uhdmovies.js`):** Backward 5-sibling header walker, `targetYear` collection filter, stateful `inTargetSeason` episode tracker.
3. **MoviesMod (`providers/moviesmod.js`):** `verifyDomain()` liveness probe, `<h3>` TV / `<h4>` movie split, `.zip` batch filter, `modrefer.in` Base64 `?url=` + `modpro.blog` + `cinematickit.org` unwrappers.
4. **DramaDrip (`providers/dramadrip.js`):** Gutenberg `h2.wp-block-heading` & `.su-spoiler-content` parser, `bypassHrefli`, `cinematickitBypass`, `cinematickitloadBypass`.
5. **TopMovies (`providers/topmovies.js`):** Movies-only `<h3>` quality parser + `leechpro.blog` timed-box extractor.

#### Group C — Obfuscated Index + HubCloud/GDFlix Scrapers (`4.3`)
Shared infrastructure: 5-layer "Russian Nesting Doll" redirect decoder (`atob -> atob -> rot13 -> atob -> JSON.parse -> atob(json.o)`), HubCloud / HubDrive / GDFlix / Pixeldrain extractors.
6. **4KHDHub (`providers/4khdhub.js`):** 3-gate search filter (format `Movies`/`Series`, `±1` year, `fast-levenshtein < 5`), HubCloud FSL + PixelServer (`/u/` -> `/api/file/`), tiered `RedisCache` (`1d` search, `3d` redirect, `1h` HubCloud), `DISABLE_4KHDHUB_URL_VALIDATION=true` default.
7. **MoviesDrive (`providers/moviesdrive.js`):** Live `SaurabhKaperwan/Utils` domain lookup, 7-page search pagination, 3 episode naming formats (`S01E05`, `Season 1 Episode 5`, `1x05`), `0-100` title similarity, BuzzServer `hx-redirect` capture, GDFlix (`DIRECT DL`, `CLOUD DOWNLOAD [R2]`, `PixelDrain DL`, `Instant DL`), skips broken `10Gbps`, sorts by quality then host (`HubCloud > GDFlix > Pixeldrain > GDLink`).
8. **HDHub4u (`providers/hdhub4u.js`):** Uses pre-resolved `(title, year)` from `addon.js`, 4 CSS selector fallbacks, `string-similarity > 0.3`, 8-way `loadExtractor()` dispatcher (skips `linkrit`), 5s `axios.head` verification + `Content-Disposition` filename extraction, groups by `{quality}_{sourceType}`, ranks `10Gbps` then byte size, permanent cache.

#### Group D — Direct API, Playlist & Anime Providers (`4.4`, `4.5`)
9. **VidZee (`providers/VidZee.js`):** Parallel `sr=3,4,5` (`player.vidzee.wtf/api/server`, 7s timeout), `Referer: https://core.vidzee.wtf/` attached to both fetch and `behaviorHints.proxyHeaders.request` / `headers`.
10. **MP4Hydra (`providers/MP4Hydra.js`):** `multipart/form-data` `POST` to `mp4hydra.org/info2?v=8`, 3-try slug fallback (`title+year` -> `original_title+year` -> `title`), `Beta` & `Beta#3` servers + bundled subtitles.
11. **Vixsrc (`providers/vixsrc.js`):** 3-strategy master `.m3u8` extractor (`window.masterPlaylist` with `token`/`expires`, direct `.m3u8` regex, `<script>` scan) + `sub.wyzie.ru/search` encoding-prioritized English subtitles (`UTF-8/ASCII > CP1252 > CP1250 > CP850`), returns `"Auto"` adaptive stream.
12. **MovieBox (`providers/moviebox.js`):** Mobile API client (`api.inmoviebox.com`) with `signRequest()` (`HMAC-MD5` signature in `x-tr-signature` + MD5 of reversed timestamp in `x-client-token`), weighted `0.5*wordOverlap + 0.3*substring + 0.2*levenshtein` confidence scoring, multi-audio language tagging.
13. **SoaperTV (`providers/soapertv.js`):** 5-step `soaper.cc` pipeline + `#hId` token + `getMInfoAjax`/`getEInfoAjax` + 30-minute in-memory `soaperCache`.
14. **VidSrc (`providers/vidsrcextractor.js`):** Direct IMDb embed (`vidsrc.xyz/embed/...`) -> dynamic `BASEDOM` (`cloudnestra.com`) -> `/rcp/` -> `/prorcp/` or `/srcrcp/` -> `parseMasterM3U8()` `#EXT-X-STREAM-INF` multi-resolution streams.
15. **HiAnime (`providers/hianime/index.js`):** Local `.hianime_cache/` slug & episode cache + `useRelativeEpisodeNumber` anime arc episode mapper -> `/api/v2/hianime/episode/sources`.
16. **AnimePahe (`providers/animepahe.js`):** `animepahe.ru/api?m=search` + 30-episode `/api?m=release` page math + `kwik.cx/e/{id}` safe string-based JS unpacker (no `eval` or vulnerable `vm2`!).

---

## 2. Engineering Improvements & Strix Security Hardening in `1clickstream`

While faithfully implementing every feature, route, env var, and provider from the 24-page specification, **1ClickStream** proactively fixes all documented codebase quirks and hardens security surfaces:

1. **Unified `AsyncLocalStorage` (`utils/requestContext.js`):** `server.js` imports and uses `utils/requestContext.js` directly as the single source of truth (instead of duplicating inline `AsyncLocalStorage`), while still maintaining backwards-compatible cleaned-up globals for legacy callers.
2. **Path Traversal Prevention in Disk Cache (`utils/redisCache.js` & `addon.js`):** Cache keys and `subDir` names derive partially from URL/provider/media IDs. All filesystem cache paths sanitize keys (`replace(/[^a-zA-Z0-9._-]/g, '_')`) and verify `path.resolve()` remains strictly inside the designated cache root directory.
3. **SSRF & Open-Proxy Hardening:**
   - `/api/validate-cookie` and `/api/febbox-flow` strictly pin outbound requests to allowlisted FebBox origins (`febbox.com`, `febbox.andresdev.org`) and sanitize cookie headers against CRLF header injection.
   - Stream output URLs and redirect resolvers reject non-`http(s):` schemes (`javascript:`, `file:`, `data:`) and private/loopback RFC1918/metadata IPs (`127.0.0.0/8`, `169.254.169.254`, `10.0.0.0/8`, `::1`) so malicious scraped pages cannot pivot into internal infrastructure.
4. **Zero `eval()` / Zero `vm2` RCE Risk:** Standalone and production Kwik (`animepahe`) & Pack-encoded JS deobfuscators use pure deterministic base-conversion / regex unpacking rather than `eval()` or deprecated `vm2` (which has multiple critical sandbox-escape CVEs).
5. **XSS & Prototype Pollution Prevention:**
   - JSON-parsed URL config segments (`min_qualities`, `exclude_codecs`, `cookies`) strip `__proto__`, `constructor`, and `prototype` keys via safe reviver.
   - Web configuration UI (`views/index.html`) uses `textContent` / DOM APIs rather than unsanitized `innerHTML` for API responses.
   - Express sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, and JSON body size limits (`express.json({ limit: '32kb' })`).
6. **Port Alignment (`PORT`):** Standardized default `PORT=7000` across `.env.example`, `Dockerfile`, and `docker-compose.yml` (with full override support via `process.env.PORT`, noting the legacy `7777` fallback clearly).
