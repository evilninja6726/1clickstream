'use strict';

require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const { getRouter } = require('stremio-addon-sdk');

const baseManifest = require('./manifest.json');
const {
  addonInterface,
  loadProviderRegistry,
  parseQuality
} = require('./addon');
const {
  requestContext,
  getRequestConfig
} = require('./utils/requestContext');
const { DEFAULT_USER_AGENT } = require('./utils/httpClient');
const { handleStreamProxyRequest } = require('./utils/streamProxy');

const SENSITIVE_KEYS = new Set(['cookie', 'cookies', 'scraper_api_key']);
const ALLOWED_CONFIG_KEYS = new Set([
  'cookie',
  'cookies',
  'region',
  'providers',
  'min_qualities',
  'exclude_codecs',
  'scraper_api_key',
  'useRelativeEpisodeNumber'
]);

/**
 * Safe JSON parser that strips prototype-pollution vectors (`__proto__`, `constructor`, `prototype`).
 */
function safeJsonParse(rawStr, fallback = null) {
  if (typeof rawStr !== 'string' || !rawStr.trim()) return fallback;
  try {
    return JSON.parse(rawStr, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return undefined;
      }
      return value;
    });
  } catch (_err) {
    return fallback;
  }
}

/**
 * Normalizes a FebBox `ui` JWT cookie string and strips CR/LF header-injection characters.
 */
function normalizeFebBoxCookie(rawCookie) {
  if (!rawCookie || typeof rawCookie !== 'string') return '';
  const cleaned = rawCookie.replace(/[\r\n\0;]/g, '').trim();
  if (!cleaned) return '';
  return cleaned.startsWith('ui=') ? cleaned.slice(3).trim() : cleaned;
}

/**
 * Extracts per-user configuration from `?query` parameters AND `/key=value/` path segments
 * (Android Stremio strips query strings, so path segments take precedence per DeepWiki Page 3.1).
 */
function parsePathAndQueryConfig(reqUrl, queryObj = {}) {
  const config = Object.create(null);

  // 1. Seed from query string first (lower priority)
  if (queryObj && typeof queryObj === 'object') {
    for (const [k, v] of Object.entries(queryObj)) {
      if (ALLOWED_CONFIG_KEYS.has(k) && v !== undefined && v !== '') {
        config[k] = v;
      }
    }
  }

  // 2. Parse `/key=value/` path segments (higher priority)
  const pathname = String(reqUrl || '').split('?')[0];
  const segments = pathname.split('/').filter(Boolean);

  for (const seg of segments) {
    if (
      seg === 'stream' ||
      seg === 'manifest.json' ||
      seg === 'configure' ||
      seg.endsWith('.json')
    ) {
      break;
    }
    const eqIndex = seg.indexOf('=');
    if (eqIndex <= 0) continue;

    const rawKey = seg.slice(0, eqIndex).trim();
    if (!ALLOWED_CONFIG_KEYS.has(rawKey)) continue;

    let decodedVal = seg.slice(eqIndex + 1);
    try {
      decodedVal = decodeURIComponent(decodedVal);
    } catch (_err) {
      // Keep raw segment if percent-decoding fails
    }
    config[rawKey] = decodedVal;
  }

  // Normalize structured fields
  if (config.cookie) {
    config.cookie = normalizeFebBoxCookie(String(config.cookie));
  }
  if (config.cookies) {
    const parsedCookies = Array.isArray(config.cookies)
      ? config.cookies
      : safeJsonParse(String(config.cookies), []);
    if (Array.isArray(parsedCookies)) {
      config.cookies = parsedCookies
        .map((c) => normalizeFebBoxCookie(String(c || '')))
        .filter(Boolean);
      if (!config.cookie && config.cookies.length > 0) {
        config.cookie = config.cookies[0];
      }
    } else {
      delete config.cookies;
    }
  }

  if (config.region) {
    config.region = String(config.region)
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .toUpperCase()
      .slice(0, 16);
  }

  if (config.providers && typeof config.providers === 'string') {
    config.providers = config.providers
      .split(',')
      .map((p) => p.trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''))
      .filter(Boolean)
      .join(',');
  }

  if (typeof config.min_qualities === 'string') {
    config.min_qualities = safeJsonParse(config.min_qualities, {});
  }
  if (typeof config.exclude_codecs === 'string') {
    config.exclude_codecs = safeJsonParse(config.exclude_codecs, {});
  }
  if (config.scraper_api_key) {
    config.scraper_api_key = String(config.scraper_api_key)
      .replace(/[\r\n\0]/g, '')
      .trim();
  }

  return { ...config };
}

/**
 * Scrubs sensitive tokens (`cookie`, `cookies`, `scraper_api_key`) as `[MASKED]` / `[PRESENT: ****]`
 * before writing server logs (DeepWiki Page 2.1 & 3.1).
 */
function maskSensitiveConfig(config = {}) {
  const masked = {};
  for (const [k, v] of Object.entries(config)) {
    if (SENSITIVE_KEYS.has(k) && v) {
      if (Array.isArray(v)) {
        masked[k] = v.map(() => '[MASKED]');
      } else {
        masked[k] = '[PRESENT: ****]';
      }
    } else {
      masked[k] = v;
    }
  }
  return masked;
}

/**
 * Builds a personalized clone of `manifest.json` with SHA-1 unique addon ID,
 * region display branding, and redacted ScraperAPI indicator (DeepWiki Page 3.3).
 */
function buildPersonalizedManifest(userConfig = {}) {
  const cloned = JSON.parse(JSON.stringify(baseManifest));
  const cookie = userConfig.cookie || '';
  const region = userConfig.region ? String(userConfig.region).toUpperCase() : '';
  const providers = userConfig.providers
    ? String(userConfig.providers).toLowerCase()
    : '';
  const hasPersonalization = Boolean(
    cookie ||
      region ||
      providers ||
      userConfig.min_qualities ||
      userConfig.exclude_codecs ||
      userConfig.scraper_api_key
  );

  if (hasPersonalization) {
    const hashSeed = `${cookie || 'nocookie'}-${region || 'noregion'}-${
      providers || 'allproviders'
    }`;
    const shortHash = crypto
      .createHash('sha1')
      .update(hashSeed)
      .digest('hex')
      .slice(0, 8);
    cloned.id = `${baseManifest.id}_${shortHash}`;
  }

  if (region) {
    cloned.name = `${baseManifest.name} (${region} Region)`;
  }

  const configFields = [];
  if (cookie) {
    configFields.push({
      key: 'userFebBoxCookie',
      type: 'password',
      default: `ui=${cookie}`
    });
  }
  if (region) {
    configFields.push({
      key: 'userRegionChoice',
      type: 'text',
      default: region
    });
  }
  if (providers) {
    configFields.push({
      key: 'selectedProviders',
      type: 'text',
      title: 'Enabled Providers',
      default: providers
    });
  }
  if (userConfig.min_qualities && Object.keys(userConfig.min_qualities).length > 0) {
    configFields.push({
      key: 'minQualities',
      type: 'text',
      default: JSON.stringify(userConfig.min_qualities)
    });
  }
  if (userConfig.scraper_api_key) {
    // Security: NEVER write the actual ScraperAPI key into manifest.json!
    configFields.push({
      key: 'hasScraperApiKey',
      type: 'text',
      default: 'true'
    });
  }
  cloned.config = configFields;

  return cloned;
}

function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '32kb' }));

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Static mounts (`/static` assets and `/` web configuration UI)
  app.use('/static', express.static(path.join(__dirname, 'static')));
  app.use(express.static(path.join(__dirname, 'views')));

  // ==========================================================================
  // 5-Stage Middleware Pipeline (DeepWiki Page 3.1)
  // ==========================================================================

  // 1. Config Extraction + Secret Masking
  app.use((req, _res, next) => {
    req.userConfig = parsePathAndQueryConfig(req.originalUrl || req.url, req.query);
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
      .split(',')[0]
      .trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || '')
      .split(',')[0]
      .trim();
    req.userConfig._publicOrigin =
      process.env.PUBLIC_BASE_URL ||
      (host ? `${proto}://${host}` : baseManifest.homepage);
    if (
      process.env.DEBUG === 'true' &&
      Object.keys(req.userConfig).length > 0
    ) {
      console.log('[1ClickStream] Request config:', maskSensitiveConfig(req.userConfig));
    }
    next();
  });

  // 2. Per-Request AsyncLocalStorage Isolation
  app.use((req, _res, next) => {
    requestContext.run({ config: req.userConfig || {} }, next);
  });

  // 3. Legacy Globals Compatibility Shim
  app.use((req, _res, next) => {
    const cfg = req.userConfig || {};
    global.currentRequestConfig = cfg;
    global.currentRequestUserCookie = cfg.cookie || null;
    global.currentRequestRegionPreference = cfg.region || null;
    next();
  });

  // 4. Path-Based Stream URL Rewriter (`/:params/stream/:type/:id.json` -> `/stream/:type/:id.json`)
  app.use((req, _res, next) => {
    const streamIdx = req.url.indexOf('/stream/');
    if (streamIdx > 0) {
      req.url = req.url.slice(streamIdx);
    }
    next();
  });

  // 5. Response Cleanup Middleware (wipes legacy globals immediately after response completes)
  app.use((_req, res, next) => {
    const clearGlobals = () => {
      global.currentRequestConfig = null;
      global.currentRequestUserCookie = null;
      global.currentRequestRegionPreference = null;
    };
    res.on('finish', clearGlobals);
    res.on('close', clearGlobals);
    next();
  });

  // ==========================================================================
  // HTTP Routes
  // ==========================================================================

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      name: baseManifest.name,
      version: baseManifest.version,
      uptimeSeconds: Math.round(process.uptime())
    });
  });

  // Matches `/configure` and `/:customParams/configure`
  app.get(/.*\/configure$/, (_req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'index.html'));
  });

  // Intercepts `/manifest.json` and `/:customParams/manifest.json` before SDK router
  app.get(/.*\/manifest\.json$/, (_req, res) => {
    const userConfig = getRequestConfig();
    const personalized = buildPersonalizedManifest(userConfig);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(personalized);
  });

  // Two-stage FebBox Cookie Validator (`POST /api/validate-cookie`, DeepWiki Page 2.2)
  app.post('/api/validate-cookie', async (req, res) => {
    const rawCookie = req.body && req.body.cookie;
    const token = normalizeFebBoxCookie(rawCookie);

    if (!token || token.length < 16) {
      return res.status(400).json({
        valid: false,
        error: 'Please provide a valid FebBox ui cookie token.'
      });
    }

    // Stage 1: Test via febapi/andresdev movie probe with `ui-token` header
    try {
      const stage1 = await axios.get('https://febbox.andresdev.org/movie/950396', {
        timeout: 10000,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          'ui-token': token
        },
        validateStatus: () => true
      });

      if (stage1.status === 429) {
        return res.status(429).json({
          valid: false,
          rateLimited: true,
          error: 'Validation endpoint rate-limited (HTTP 429). Try again shortly.'
        });
      }

      if (
        stage1.status === 200 &&
        stage1.data &&
        (Array.isArray(stage1.data.sources) || Array.isArray(stage1.data.links))
      ) {
        const list = stage1.data.sources || stage1.data.links || [];
        if (list.length > 0) {
          return res.json({
            valid: true,
            stage: 'febapi_probe',
            streamsFound: list.length
          });
        }
      }
    } catch (_err) {
      // Proceed to Stage 2 fallback
    }

    // Stage 2 Fallback: Scrape public FebBox share (`cbaV67Kp`) -> `POST /file/player`
    try {
      const shareUrl = 'https://www.febbox.com/share/cbaV67Kp';
      const shareRes = await axios.get(shareUrl, {
        timeout: 10000,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Cookie: `ui=${token}`
        }
      });
      const html = String(shareRes.data || '');
      const $ = cheerio.load(html);
      const fid =
        $('[data-id]').first().attr('data-id') ||
        (html.match(/fid['"]?\s*[:=]\s*['"]?(\d+)/i) || [])[1];
      const shareKey =
        (html.match(/share_key['"]?\s*[:=]\s*['"]([^'"]+)['"]/i) || [])[1] ||
        'cbaV67Kp';

      if (fid) {
        const body = new URLSearchParams({
          fid: String(fid),
          share_key: String(shareKey)
        }).toString();
        const playerRes = await axios.post(
          'https://www.febbox.com/file/player',
          body,
          {
            timeout: 10000,
            headers: {
              'User-Agent': DEFAULT_USER_AGENT,
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
              'X-Requested-With': 'XMLHttpRequest',
              Cookie: `ui=${token}`,
              Referer: shareUrl
            }
          }
        );
        const rawPlayer =
          typeof playerRes.data === 'string'
            ? playerRes.data
            : JSON.stringify(playerRes.data || {});
        if (/https?:\/\/[^\s"']+\.(?:mp4|mkv|m3u8)/i.test(rawPlayer)) {
          return res.json({ valid: true, stage: 'febbox_share_player' });
        }
      }

      return res.json({
        valid: false,
        error: 'Cookie did not return playable sources from FebBox.'
      });
    } catch (err) {
      return res.status(502).json({
        valid: false,
        error: `Cookie validation request failed: ${err.message}`
      });
    }
  });

  // FebBox Live Quota & VIP Flow Proxy (`POST /api/febbox-flow`, DeepWiki Page 2.2)
  app.post('/api/febbox-flow', async (req, res) => {
    const rawCookie = req.body && req.body.cookie;
    const token = normalizeFebBoxCookie(rawCookie);
    if (!token || token.length < 16) {
      return res.status(400).json({
        ok: false,
        error: 'Valid FebBox ui cookie is required.'
      });
    }

    try {
      const showbox = require('./providers/Showbox');
      const quota = await showbox.checkCookieQuota(token);
      if (!quota.ok) {
        return res.status(502).json(quota);
      }
      return res.json(quota);
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error: err.message
      });
    }
  });

  // ShowBox Region Diagnostics (`GET /api/region-status`, DeepWiki Page 3.1)
  app.get('/api/region-status', (_req, res) => {
    const statusPayload = {
      availability: global.regionAvailabilityStatus || {},
      usedFallback: Boolean(global.usedRegionFallback),
      lastRequestedRegion: global.lastRequestedRegion || null
    };
    global.usedRegionFallback = false;
    res.json(statusPayload);
  });

  // Signed HLS & Byte-Range Header-Injecting Stream Proxy for Web Players (e.g. FableArc / Stremio Web)
  app.options('/api/proxy-stream/:sig/:payload/:filename', handleStreamProxyRequest);
  app.get('/api/proxy-stream/:sig/:payload/:filename', handleStreamProxyRequest);

  // External Scraper Worker Endpoint (`GET /api/streams/:provider/:tmdbId`, DeepWiki Page 2.1 & 4)
  app.get('/api/streams/:provider/:tmdbId', async (req, res) => {
    const providerKey = String(req.params.provider || '').toLowerCase();
    const tmdbId = String(req.params.tmdbId || '').replace(/[^0-9]/g, '');
    const type = req.query.type === 'series' || req.query.type === 'tv' ? 'series' : 'movie';
    const season = req.query.season ? parseInt(String(req.query.season), 10) : null;
    const episode = req.query.episode ? parseInt(String(req.query.episode), 10) : null;

    const registry = loadProviderRegistry();
    const entry = registry[providerKey];
    if (!entry || !tmdbId) {
      return res.status(404).json({ streams: [], error: 'Unknown provider or invalid TMDB ID' });
    }

    try {
      const showbox = require('./providers/Showbox');
      const mediaInfo = await showbox.fetchTmdbMetadata(
        tmdbId,
        type === 'series' ? 'tv' : 'movie'
      );
      const streams = await entry.run({
        type,
        expectedTmdbType: type === 'series' ? 'tv' : 'movie',
        imdbId: mediaInfo ? mediaInfo.imdbId : null,
        tmdbId,
        title: mediaInfo ? mediaInfo.title : '',
        originalTitle: mediaInfo ? mediaInfo.originalTitle : '',
        year: mediaInfo ? mediaInfo.year : '',
        season,
        episode,
        mediaInfo: mediaInfo || { tmdbId },
        userConfig: getRequestConfig()
      });
      return res.json({ streams: Array.isArray(streams) ? streams : [] });
    } catch (err) {
      return res.status(500).json({ streams: [], error: err.message });
    }
  });

  // Stremio SDK Router Fallback (`createCustomRouter`)
  const sdkRouter = getRouter(addonInterface);
  app.use(sdkRouter);

  // Clean error handler for malformed JSON or oversized bodies (HTTP 413/400)
  app.use((err, _req, res, next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({ ok: false, error: 'Request payload too large' });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ ok: false, error: 'Malformed JSON body' });
    }
    return next(err);
  });

  return app;
}

const app = createApp();

function startServer(port = Number(process.env.PORT) || 7000) {
  return app.listen(port, () => {
    console.log(`========================================================`);
    console.log(`  1ClickStream Addon Server listening on port ${port}`);
    console.log(`  Configure UI : http://localhost:${port}/configure`);
    console.log(`  Manifest URL : http://localhost:${port}/manifest.json`);
    console.log(
      `  Custom URL   : http://localhost:${port}/region=USA7/providers=showbox,vidzee,vixsrc/manifest.json`
    );
    console.log(`========================================================`);
  });
}

if (require.main === module) {
  startServer();
}

// Export `app` directly as the default function so `@vercel/node` invokes Express natively,
// while attaching named helpers onto `app` for test & module destructuring compatibility.
app.app = app;
app.createApp = createApp;
app.startServer = startServer;
app.parsePathAndQueryConfig = parsePathAndQueryConfig;
app.maskSensitiveConfig = maskSensitiveConfig;
app.buildPersonalizedManifest = buildPersonalizedManifest;
app.normalizeFebBoxCookie = normalizeFebBoxCookie;
app.safeJsonParse = safeJsonParse;
app.parseQuality = parseQuality;

module.exports = app;
