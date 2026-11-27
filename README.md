# 1ClickStream (`org.1clickstream.streams`)

**100% Direct HTTP/HTTPS & HLS Stream Addon for Stremio & Nuvio — Zero Torrents / Zero P2P.**

- **Live Configurator UI:** https://1clickstream.vercel.app/configure
- **Direct Manifest URL:** `https://1clickstream.vercel.app/manifest.json`
- **1-Click Stremio Install:** `stremio://1clickstream.vercel.app/manifest.json`

`1clickstream` is a full-featured, security-hardened direct-stream aggregation engine built on the Nuvio Streams architecture. When you click any movie or series episode, `1clickstream` fans out across **34+ direct cloud APIs, HLS players, Indian regional sources, anime sources, and link-unwrapping scrapers** in parallel—returning ready-to-play MP4, MKV, and `.m3u8` links strictly in **English and Indian languages** without torrents or paid debrid requirements.

---

## Key Features

- **34+ Parallel Direct HTTP / HLS Providers (English & Indian Languages Only):**
  - **Cloud Bridge:** `ShowBox / FebBox` (4K, Dolby Vision, HDR10+, Atmos, TrueHD, multi-cookie 100 GB/month quota pool)
  - **Direct Mobile & OTT APIs:** `Castle` (EN + Hindi/Tamil/Telugu/Malayalam/Kannada), `NetMirror` (Netflix/PrimeVideo/Hotstar OTT), `DooFlix`, `StreamFlix`, `MovieBlast` (HMAC-SHA256 signed EN/HI/TE), `MovieBox` (HMAC-MD5 signed), `DahmerMovies` (raw 4K/1080p MKV/MP4)
  - **Encrypted HLS & Direct Web Players:** `VidLink`, `VidRock` (AES-256-GCM), `Vidnest` (EN/HI), `PlayIMDb` (EN/HI), `VidZee`, `MP4Hydra`, `Vixsrc` (with Wyzie subtitles), `SoaperTV`, `VidSrc`, `HDRezka`
  - **Indian Regional & Dual-Audio Specialists:** `Einthusan` (Hindi, Tamil, Telugu, Malayalam, Kannada, Bengali, Marathi, Punjabi), `DesiFlix`, `VegaMovies`, `MultiMovies`, `DVDPlay` (Malayalam/Tamil/Hindi), `MalluMV` (Malayalam/Tamil/Telugu/Kannada/Hindi), `UHDMovies`, `4KHDHub`, `HDHub4u`, `MoviesDrive`, `MoviesMod`, `DramaDrip`, `TopMovies`
  - **Anime & Indian Dubbed Cartoons:** `HiAnime`, `AnimePahe`, `ToonStream` (Hindi/English dubs), `PureToons` (Hindi/English dubs)
- **Strict Language Guard:** Backend stream filter automatically retains only English, Indian regional languages (`Hindi`, `Tamil`, `Telugu`, `Malayalam`, `Kannada`, `Bengali`, `Marathi`, `Punjabi`), and Dual/Multi-Audio streams while dropping foreign single-language dubs.
- **Multi-Tenant Request Isolation:** Uses Node.js `AsyncLocalStorage` (`utils/requestContext.js`) so simultaneous users never share cookies, regions, or filters.
- **Android-Safe URL Personalization:** Encodes settings in `/key=value/` URL path segments and stamps a unique SHA-1 addon ID (`org.1clickstream.streams_<hash>`).
- **Two-Layer Caching:** Layer-1 30-minute stream cache (`addon.js`) + Layer-2 `RedisCache` (`utils/redisCache.js`) with Upstash TLS, 4-minute `PING` keep-alive, local JSON fallback, and self-healing Redis backfill.
- **Security Hardened (Strix Audited):** SSRF private-IP/metadata blocking, path-traversal containment on disk caches, prototype-pollution safe JSON parsing, zero `eval()`/`vm2`, and automatic secret log masking.

---

## Quick Start

### 1. Local Node.js (`>= 18`)
```bash
cp .env.example .env
# Add your free TMDB_API_KEY from https://www.themoviedb.org/settings/api
npm install
npm start
```
Open **http://localhost:7000/configure** to customize providers, FebBox cookies, OSS region, and quality/codec filters, or install directly via `http://localhost:7000/manifest.json`.

### 2. Docker Compose
```bash
cp .env.example .env
# Set TMDB_API_KEY in .env (PORT=7000 is pre-aligned with docker-compose.yml)
docker compose up -d --build

# Optional: start with bundled Redis container
docker compose --profile with-redis up -d --build
```

### 3. Standalone Provider CLI Debugger
Test any provider directly in your terminal without launching Stremio:
```bash
npm run scraper -- --provider vixsrc --tmdb 27205 --imdb tt1375666 --title "Inception" --year 2010
```

### 4. Lint & Test Suite
```bash
npm run lint
npm test
```
