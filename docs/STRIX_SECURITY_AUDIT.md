# Strix Application Security Audit Report — `1clickstream`

**Target Asset:** `/Users/rajat/personal/temp_/1clickstream` (White-Box Source + Live Local HTTP Instance)  
**Methodology:** `usestrix/strix` (`application-security-testing` & `find-security-vulnerabilities-in-code`)

---

## 1. Asset & Trust Boundary Map

- **Entrypoints (`server.js`):**
  - `GET /`, `GET *configure` (Browser Configurator UI)
  - `GET *manifest.json` (Path/Query user config parser -> Dynamic Manifest JSON)
  - `GET /:params/stream/:type/:id.json` (Stremio Stream Handler)
  - `POST /api/validate-cookie`, `POST /api/febbox-flow`, `GET /api/region-status`
  - `GET /api/streams/:provider/:tmdbId` (External Scraper Worker Endpoint)
- **Untrusted Inputs:**
  1. Attacker-controlled URL path segments (`/key=value/`), query params, and JSON POST bodies.
  2. Untrusted upstream HTML/JS/M3U8 responses returned by 16 external streaming & scraping sites.

---

## 2. Validated Controls & Remediated Vulnerability Classes

| # | Vulnerability Class | Attack Vector Tested | Mitigation in `1clickstream` | Live PoC Verification |
|---|---|---|---|---|
| 1 | **SSRF (Server-Side Request Forgery)** | Malicious scraped redirect or `?destination=` proxy pointing to `169.254.169.254`, `127.0.0.1`, `[::1]`, RFC1918, or `file://` | `isSafePublicUrl()` + `isPrivateOrReservedHost()` in `utils/httpClient.js` enforced across `createProxiedSession`, `applyProxyUrl`, `linkResolver`, `decoders`, and `applyAllStreamFilters` | Verified (`tests/strix-security.test.js` PoC 1) |
| 2 | **Arbitrary File Read/Write (Path Traversal)** | Crafted `tmdbId` / `provider` / `cacheKey` containing `../../../` or `\0` written to `.streams_cache/` or `.*_cache/` | `sanitizeCacheSegment()` + `path.resolve()` prefix containment check in `resolveSafeCachePath()` (`utils/redisCache.js`) | Verified (`tests/strix-security.test.js` PoC 2) |
| 3 | **Remote Code Execution (`eval` / `vm2` Sandbox Escape)** | Reference standalone `animepahe-scraper.js` used deprecated `vm2` / `eval` on untrusted Kwik player JS | Replaced completely with pure string/radix math in `unpackDeanEdwards()` & `unpackKwikScript()` (`utils/decoders.js`); enforced by `scripts/lint.js` | Verified (`npm run lint` + `tests/core-and-providers.test.js`) |
| 4 | **Cross-Tenant Session/Cookie Leakage** | Simultaneous Stremio requests on single-threaded Node.js sharing `global.currentRequestUserCookie` | Isolated every HTTP request inside `AsyncLocalStorage` (`utils/requestContext.js`) + immediate `finish`/`close` cleanup | Verified (25-user concurrent race test in `tests/server-and-isolation.test.js`) |
| 5 | **Prototype Pollution** | Crafted JSON in `/min_qualities={"__proto__":...}/` | `safeJsonParse()` reviver strips `__proto__`, `constructor`, and `prototype` (`server.js`) | Verified (`tests/strix-security.test.js` PoC 3) |
| 6 | **CRLF Header Injection & Secret Leakage** | Newlines/semicolons in `cookie` param; `scraper_api_key` echoed in `manifest.json` or server logs | `normalizeFebBoxCookie()` strips `\r\n\0;`; `manifest.json` records only `hasScraperApiKey: "true"`; `maskSensitiveConfig()` masks secrets in logs | Verified (`tests/strix-security.test.js` PoC 4) |
| 7 | **DOM XSS & Payload DoS** | Unsanitized API error strings in `views/index.html`; multi-MB JSON POST bodies | UI uses strict `textContent` updates; `express.json({ limit: '32kb' })` returns HTTP `413`; `nosniff` + `SAMEORIGIN` headers set | Verified (`tests/strix-security.test.js` PoC 5) |

---

## 3. Audit Status & Coverage Notes

- **Confirmed Exploitable Vulnerabilities Remaining:** **0**
- **Dependency Audit (`npm audit`):** Verified during installation; zero `vm2` or unsafe eval dependencies included.
- **Coverage Scope:** Full white-box source review + local live HTTP server dynamic verification (`npm test`). External third-party streaming origins (`febbox.com`, `vidzee.wtf`, etc.) were intentionally mocked/not attacked per Strix authorization rules.
