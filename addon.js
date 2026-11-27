'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const Redis = require('ioredis');
const { addonBuilder } = require('stremio-addon-sdk');

const manifest = require('./manifest.json');
const { getRequestConfig } = require('./utils/requestContext');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('./utils/httpClient');
const { sanitizeCacheSegment, resolveSafeCachePath } = require('./utils/redisCache');
const { wrapStreamWithProxyIfNeeded } = require('./utils/streamProxy');

const STREAM_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes (Layer-1 stream cache)
const DEFAULT_PROVIDER_TIMEOUT_MS = process.env.VERCEL ? 10500 : 25000;

const ALLOWED_AUDIO_LANG_RE =
  /\b(?:english|eng|dual(?:[\s._-]*audio)?|multi(?:[\s._-]*audio)?|original|hindi|hin|tamil|tam|telugu|tel|malayalam|mal|kannada|kan|bengali|bangla|ben|marathi|mar|punjabi|pan|gujarati|odia|urdu|indian|desi|bollywood|tollywood|kollywood|mollywood|sandalwood)\b/i;

const DISALLOWED_SINGLE_DUB_RE =
  /\b(?:french|vf|vff|vfq|vostfr|truefrench|spanish|latino|castellano|espanol|español|german|deutsch|italian|italiano|russian|rus|dublado|portuguese|português|pt-br|arabic|persian|farsi|turkish|türkçe|polish|lektor|napisy|ukrainian|indonesian|vietnamese|thai|hungarian|czech)\b|[А-Яа-яЁё]{3,}/i;

let streamRedisClient = null;
let streamRedisReady = false;

function getStreamCacheDir() {
  const root = process.env.VERCEL ? '/tmp' : process.cwd();
  return path.join(root, '.streams_cache');
}

function initStreamRedisIfNeeded() {
  if (
    streamRedisClient ||
    process.env.DISABLE_STREAM_CACHE === 'true' ||
    process.env.USE_REDIS_CACHE !== 'true' ||
    !process.env.REDIS_URL
  ) {
    return;
  }
  try {
    const isTls = process.env.REDIS_URL.startsWith('rediss://');
    streamRedisClient = new Redis(process.env.REDIS_URL, {
      tls: isTls ? {} : undefined,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: true,
      retryStrategy: (times) => (times > 5 ? null : Math.min(times * 500, 5000)),
      reconnectOnError: (err) => Boolean(err && err.message && err.message.includes('READONLY'))
    });
    streamRedisClient.on('ready', () => {
      streamRedisReady = true;
    });
    streamRedisClient.on('error', () => {
      streamRedisReady = false;
    });
  } catch (_err) {
    streamRedisClient = null;
    streamRedisReady = false;
  }
}

/**
 * Generates Layer-1 stream cache key (`streams_{provider}_{type}_{id}[_s{S}e{E}][_custom_{region}_{10charCookieMD5}]`).
 */
function getStreamCacheKey(providerKey, type, tmdbId, season, episode, userConfig = {}) {
  const epPart =
    type === 'series' && season && episode ? `_s${season}e${episode}` : '';
  let customPart = '';
  const region = userConfig.region ? sanitizeCacheSegment(userConfig.region) : '';
  const cookieRaw =
    userConfig.cookie ||
    (Array.isArray(userConfig.cookies) && userConfig.cookies.length > 0
      ? userConfig.cookies.join('|')
      : '');
  if (region || cookieRaw) {
    const cookieHash = cookieRaw
      ? crypto.createHash('md5').update(String(cookieRaw)).digest('hex').slice(0, 10)
      : 'nocookie';
    customPart = `_custom_${region || 'default'}_${cookieHash}`;
  }
  return sanitizeCacheSegment(
    `streams_${providerKey}_${type}_${tmdbId}${epPart}${customPart}`
  );
}

async function getStreamFromCache(cacheKey) {
  if (process.env.DISABLE_STREAM_CACHE === 'true') return null;
  initStreamRedisIfNeeded();

  if (streamRedisClient && streamRedisReady) {
    try {
      const raw = await streamRedisClient.get(`streamcache:${cacheKey}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && (!parsed.expiry || Date.now() < parsed.expiry)) {
          return parsed.streams || null;
        }
      }
    } catch (_err) {
      // Fall back to disk
    }
  }

  try {
    const filePath = resolveSafeCachePath(getStreamCacheDir(), '', cacheKey);
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    if (parsed && parsed.expiry && Date.now() > parsed.expiry) {
      await fs.promises.unlink(filePath).catch(() => {});
      return null;
    }
    return parsed && Array.isArray(parsed.streams) ? parsed.streams : null;
  } catch (_err) {
    return null;
  }
}

async function saveStreamToCache(cacheKey, streams) {
  if (process.env.DISABLE_STREAM_CACHE === 'true' || !Array.isArray(streams)) {
    return false;
  }
  initStreamRedisIfNeeded();

  const envelope = {
    streams,
    expiry: Date.now() + STREAM_CACHE_TTL_MS,
    status: 'ok'
  };
  const serialized = JSON.stringify(envelope);

  if (streamRedisClient && streamRedisReady) {
    try {
      await streamRedisClient.setex(
        `streamcache:${cacheKey}`,
        Math.floor(STREAM_CACHE_TTL_MS / 1000),
        serialized
      );
    } catch (_err) {
      // Continue to disk write
    }
  }

  try {
    const dir = getStreamCacheDir();
    const filePath = resolveSafeCachePath(dir, '', cacheKey);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, serialized, 'utf8');
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * Numeric quality ladder (DeepWiki Page 3.2 `parseQuality`):
 * org=4320, 4k/2160=2160, 1440=1440, 1080=1080, 720/hd=720, 480/sd=480, 360=360, cam/camrip=100, unknown=0.
 * @param {string|number} qualityInput
 * @returns {number}
 */
function parseQuality(qualityInput) {
  if (typeof qualityInput === 'number' && Number.isFinite(qualityInput)) {
    return qualityInput;
  }
  const s = String(qualityInput || '').toLowerCase().trim();
  if (!s) return 0;
  if (/\borg\b|original/.test(s)) return 4320;
  if (/2160|4k|uhd/.test(s)) return 2160;
  if (/1440|2k/.test(s)) return 1440;
  if (/1080|fhd/.test(s)) return 1080;
  if (/720|\bhd\b/.test(s)) return 720;
  if (/480|\bsd\b/.test(s)) return 480;
  if (/360/.test(s)) return 360;
  if (/camrip|hdcam|\bcam\b/.test(s)) return 100;
  return 0;
}

/**
 * Filters streams by user codec exclusions (`excludeDV`, `excludeHDR`) (DeepWiki Page 3.2).
 * @param {Array<any>} streams
 * @param {{ excludeDV?: boolean, excludeHDR?: boolean }} [excludeCodecs]
 */
function filterStreamsByCodecs(streams, excludeCodecs = {}) {
  if (!Array.isArray(streams) || !excludeCodecs) return streams || [];
  const { excludeDV, excludeHDR } = excludeCodecs;
  if (!excludeDV && !excludeHDR) return streams;

  return streams.filter((stream) => {
    const codecs = Array.isArray(stream.codecs)
      ? stream.codecs.map((c) => String(c).toUpperCase())
      : [];
    const combinedText = `${stream.name || ''} ${stream.title || ''}`;

    if (excludeDV) {
      if (
        codecs.includes('DV') ||
        /\b(?:dovi|dolby[\s._-]*vision|dv)\b/i.test(combinedText)
      ) {
        return false;
      }
    }
    if (excludeHDR) {
      if (
        codecs.includes('HDR') ||
        codecs.includes('HDR10') ||
        codecs.includes('HDR10+') ||
        /\bhdr(?:10\+?)?\b/i.test(combinedText)
      ) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Enforces English & Indian languages only: drops streams explicitly tagged with
 * non-English / non-Indian single-audio dubs unless they also carry English, Indian,
 * or Dual/Multi-Audio tracks.
 * @param {Array<any>} streams
 * @returns {Array<any>}
 */
function filterStreamsByLanguage(streams) {
  if (!Array.isArray(streams)) return [];
  return streams.filter((stream) => {
    const combined = `${stream.name || ''} ${stream.title || ''} ${stream.description || ''}`;
    if (!DISALLOWED_SINGLE_DUB_RE.test(combined)) {
      return true;
    }
    return ALLOWED_AUDIO_LANG_RE.test(combined);
  });
}

/**
 * Applies minimum quality thresholds, codec exclusions, language guard, URL safety validation, and deduplication.
 */
function applyAllStreamFilters(streams, providerKey, userConfig = {}) {
  if (!Array.isArray(streams) || streams.length === 0) return [];

  let filtered = streams.filter(
    (s) => s && typeof s.url === 'string' && isSafePublicUrl(s.url)
  );

  filtered = filterStreamsByLanguage(filtered);

  const minQualities =
    userConfig.min_qualities && typeof userConfig.min_qualities === 'object'
      ? userConfig.min_qualities
      : {};
  const minLabel =
    minQualities[providerKey] ||
    minQualities[providerKey.toLowerCase()] ||
    minQualities.all;

  if (minLabel) {
    const threshold = parseQuality(minLabel);
    if (threshold > 0) {
      filtered = filtered.filter((s) => {
        const qScore = parseQuality(s.quality || `${s.name || ''} ${s.title || ''}`);
        // Keep adaptive "Auto" HLS streams unless threshold strictly exceeds 1080p
        if (qScore === 0 && /\bauto\b/i.test(String(s.quality || s.name || ''))) {
          return threshold <= 1080;
        }
        return qScore >= threshold;
      });
    }
  }

  if (userConfig.exclude_codecs && typeof userConfig.exclude_codecs === 'object') {
    filtered = filterStreamsByCodecs(filtered, userConfig.exclude_codecs);
  }

  return filtered;
}

/**
 * Non-rejecting timeout wrapper (DeepWiki Page 3.2 `fetchWithTimeout`):
 * Races `promise` against `timeoutMs` and ALWAYS resolves `{ streams, provider, error }`
 * so a hung/crashing scraper never aborts `Promise.all` across healthy providers.
 */
async function fetchWithTimeout(
  promise,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  providerName = 'unknown'
) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({
        streams: [],
        provider: providerName,
        error: `Timed out after ${timeoutMs}ms`
      });
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  try {
    const result = await Promise.race([
      Promise.resolve(promise).then((streams) => ({
        streams: Array.isArray(streams) ? streams : [],
        provider: providerName,
        error: null
      })),
      timeoutPromise
    ]);
    return result;
  } catch (err) {
    return {
      streams: [],
      provider: providerName,
      error: err && err.message ? err.message : String(err)
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Retries flaky HTTP/async operations up to `maxRetries` times with exponential backoff
 * (`1s -> 2s -> 4s`, DeepWiki Page 3.2 `fetchWithRetry`).
 */
async function fetchWithRetry(urlOrFn, options = {}, maxRetries = 3, baseDelayMs = 1000) {
  let lastError;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      if (typeof urlOrFn === 'function') {
        return await urlOrFn(attempt);
      }
      if (!isSafePublicUrl(urlOrFn)) {
        throw new Error(`Unsafe URL passed to fetchWithRetry: ${urlOrFn}`);
      }
      return await axios({
        url: urlOrFn,
        timeout: 12000,
        headers: { 'User-Agent': DEFAULT_USER_AGENT },
        ...options
      });
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries - 1) {
        const waitMs = baseDelayMs * 2 ** attempt;
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  throw lastError;
}

/**
 * Fire-and-forget anonymous Google Analytics 4 event sender (DeepWiki Page 3.2).
 * Uses fresh random `crypto.randomBytes(16)` client_id & session_id on every call.
 */
async function sendAnalyticsEvent(eventName, eventParams = {}) {
  const measurementId = process.env.GA_MEASUREMENT_ID;
  const apiSecret = process.env.GA_API_SECRET;
  if (!measurementId || !apiSecret) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const clientId = crypto.randomBytes(16).toString('hex');
    const sessionId = crypto.randomBytes(16).toString('hex');
    const endpoint = `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(
      measurementId
    )}&api_secret=${encodeURIComponent(apiSecret)}`;

    await axios.post(
      endpoint,
      {
        client_id: clientId,
        events: [
          {
            name: eventName,
            params: {
              session_id: sessionId,
              ...eventParams
            }
          }
        ]
      },
      { signal: controller.signal, timeout: 5000 }
    );
    return true;
  } catch (_err) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads provider modules lazily so unit tests or minimal setups work cleanly.
 */
function loadProviderRegistry() {
  const showbox = require('./providers/Showbox');
  return {
    showbox: {
      name: 'ShowBox',
      envToggle: null, // Always server-enabled per DeepWiki Page 2.1
      bypassStreamCache: true,
      run: (ctx) =>
        showbox.getStreamsFromTmdbId(
          ctx.type,
          ctx.tmdbId,
          ctx.season,
          ctx.episode,
          ctx.userConfig.region,
          ctx.userConfig.cookie,
          ctx.userConfig.scraper_api_key,
          ctx.mediaInfo
        )
    },
    vidzee: {
      name: 'VidZee',
      envToggle: 'ENABLE_VIDZEE_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/VidZee').getStreams(ctx)
    },
    mp4hydra: {
      name: 'MP4Hydra',
      envToggle: 'ENABLE_MP4HYDRA_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/MP4Hydra').getStreams(ctx)
    },
    vixsrc: {
      name: 'Vixsrc',
      envToggle: 'ENABLE_VIXSRC_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/vixsrc').getStreams(ctx)
    },
    moviebox: {
      name: 'MovieBox',
      envToggle: 'ENABLE_MOVIEBOX_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/moviebox').getStreams(ctx)
    },
    soapertv: {
      name: 'Soaper TV',
      envToggle: 'ENABLE_SOAPERTV_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/soapertv').getStreams(ctx)
    },
    vidsrc: {
      name: 'VidSrc',
      envToggle: 'ENABLE_VIDSRC_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/vidsrcextractor').getStreams(ctx)
    },
    uhdmovies: {
      name: 'UHDMovies',
      envToggle: 'ENABLE_UHDMOVIES_PROVIDER',
      externalEnvUrl: 'EXTERNAL_UHDMOVIES_URL',
      defaultEnabled: false,
      run: (ctx) => require('./providers/uhdmovies').getStreams(ctx)
    },
    moviesmod: {
      name: 'MoviesMod',
      envToggle: 'ENABLE_MOVIESMOD_PROVIDER',
      externalEnvUrl: 'EXTERNAL_MOVIESMOD_URL',
      defaultEnabled: false,
      run: (ctx) => require('./providers/moviesmod').getStreams(ctx)
    },
    dramadrip: {
      name: 'DramaDrip',
      envToggle: 'ENABLE_DRAMADRIP_PROVIDER',
      externalEnvUrl: 'EXTERNAL_DRAMADRIP_URL',
      defaultEnabled: false,
      run: (ctx) => require('./providers/dramadrip').getStreams(ctx)
    },
    topmovies: {
      name: 'TopMovies',
      envToggle: 'ENABLE_TOPMOVIES_PROVIDER',
      externalEnvUrl: 'EXTERNAL_TOPMOVIES_URL',
      defaultEnabled: false,
      run: (ctx) => require('./providers/topmovies').getStreams(ctx)
    },
    '4khdhub': {
      name: '4KHDHub',
      envToggle: 'ENABLE_4KHDHUB_PROVIDER',
      run: (ctx) => require('./providers/4khdhub').getStreams(ctx)
    },
    moviesdrive: {
      name: 'MoviesDrive',
      envToggle: 'ENABLE_MOVIESDRIVE_PROVIDER',
      run: (ctx) => require('./providers/moviesdrive').getStreams(ctx)
    },
    hdhub4u: {
      name: 'HDHub4u',
      envToggle: 'ENABLE_HDHUB4U_PROVIDER',
      run: (ctx) => require('./providers/hdhub4u').getStreams(ctx)
    },
    hianime: {
      name: 'HiAnime',
      envToggle: 'ENABLE_HIANIME_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/hianime').getStreams(ctx)
    },
    animepahe: {
      name: 'AnimePahe',
      envToggle: 'ENABLE_ANIMEPAHE_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/animepahe').getStreams(ctx)
    },
    castle: {
      name: 'Castle',
      envToggle: 'ENABLE_CASTLE_PROVIDER',
      run: (ctx) => require('./providers/castle').getStreams(ctx)
    },
    netmirror: {
      name: 'NetMirror',
      envToggle: 'ENABLE_NETMIRROR_PROVIDER',
      run: (ctx) => require('./providers/netmirror').getStreams(ctx)
    },
    dooflix: {
      name: 'DooFlix',
      envToggle: 'ENABLE_DOOFLIX_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/dooflix').getStreams(ctx)
    },
    streamflix: {
      name: 'StreamFlix',
      envToggle: 'ENABLE_STREAMFLIX_PROVIDER',
      run: (ctx) => require('./providers/streamflix').getStreams(ctx)
    },
    movieblast: {
      name: 'MovieBlast',
      envToggle: 'ENABLE_MOVIEBLAST_PROVIDER',
      run: (ctx) => require('./providers/movieblast').getStreams(ctx)
    },
    dahmermovies: {
      name: 'DahmerMovies',
      envToggle: 'ENABLE_DAHMERMOVIES_PROVIDER',
      run: (ctx) => require('./providers/dahmermovies').getStreams(ctx)
    },
    vidlink: {
      name: 'VidLink',
      envToggle: 'ENABLE_VIDLINK_PROVIDER',
      run: (ctx) => require('./providers/vidlink').getStreams(ctx)
    },
    vidnest: {
      name: 'Vidnest',
      envToggle: 'ENABLE_VIDNEST_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/vidnest').getStreams(ctx)
    },
    vidrock: {
      name: 'VidRock',
      envToggle: 'ENABLE_VIDROCK_PROVIDER',
      run: (ctx) => require('./providers/vidrock').getStreams(ctx)
    },
    playimdb: {
      name: 'PlayIMDb',
      envToggle: 'ENABLE_PLAYIMDB_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/playimdb').getStreams(ctx)
    },
    einthusan: {
      name: 'Einthusan',
      envToggle: 'ENABLE_EINTHUSAN_PROVIDER',
      run: (ctx) => require('./providers/einthusan').getStreams(ctx)
    },
    desiflix: {
      name: 'DesiFlix',
      envToggle: 'ENABLE_DESIFLIX_PROVIDER',
      run: (ctx) => require('./providers/desiflix').getStreams(ctx)
    },
    vegamovies: {
      name: 'VegaMovies',
      envToggle: 'ENABLE_VEGAMOVIES_PROVIDER',
      run: (ctx) => require('./providers/vegamovies').getStreams(ctx)
    },
    multimovies: {
      name: 'MultiMovies',
      envToggle: 'ENABLE_MULTIMOVIES_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/multimovies').getStreams(ctx)
    },
    dvdplay: {
      name: 'DVDPlay',
      envToggle: 'ENABLE_DVDPLAY_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/dvdplay').getStreams(ctx)
    },
    mallumv: {
      name: 'MalluMV',
      envToggle: 'ENABLE_MALLUMV_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/mallumv').getStreams(ctx)
    },
    toonstream: {
      name: 'ToonStream',
      envToggle: 'ENABLE_TOONSTREAM_PROVIDER',
      run: (ctx) => require('./providers/toonstream').getStreams(ctx)
    },
    puretoons: {
      name: 'PureToons',
      envToggle: 'ENABLE_PURETOONS_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/puretoons').getStreams(ctx)
    },
    bollyflix: {
      name: 'BollyFlix',
      envToggle: 'ENABLE_BOLLYFLIX_PROVIDER',
      run: (ctx) => require('./providers/bollyflix').getStreams(ctx)
    },
    rogmovies: {
      name: 'RogMovies',
      envToggle: 'ENABLE_ROGMOVIES_PROVIDER',
      run: (ctx) => require('./providers/rogmovies').getStreams(ctx)
    },
    zinkmovies: {
      name: 'ZinkMovies',
      envToggle: 'ENABLE_ZINKMOVIES_PROVIDER',
      run: (ctx) => require('./providers/zinkmovies').getStreams(ctx)
    },
    movies4u: {
      name: 'Movies4u',
      envToggle: 'ENABLE_MOVIES4U_PROVIDER',
      run: (ctx) => require('./providers/movies4u').getStreams(ctx)
    },
    hdmovie2: {
      name: 'HdMovie2',
      envToggle: 'ENABLE_HDMOVIE2_PROVIDER',
      run: (ctx) => require('./providers/hdmovie2').getStreams(ctx)
    },
    hindmoviez: {
      name: 'HindMoviez',
      envToggle: 'ENABLE_HINDMOVIEZ_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/hindmoviez').getStreams(ctx)
    },
    filmycab: {
      name: 'FilmyCab',
      envToggle: 'ENABLE_FILMYCAB_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/filmycab').getStreams(ctx)
    },
    goojara: {
      name: 'Goojara',
      envToggle: 'ENABLE_GOOJARA_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/goojara').getStreams(ctx)
    },
    kisskh: {
      name: 'KissKH',
      envToggle: 'ENABLE_KISSKH_PROVIDER',
      defaultEnabled: false,
      run: (ctx) => require('./providers/kisskh').getStreams(ctx)
    }
  };
}

/**
 * Two-Gate Provider Selection (DeepWiki Page 4):
 * Gate 1: Server `.env` (`ENABLE_<NAME>_PROVIDER !== 'false'`).
 * Gate 2: User's custom `providers` CSV/array allowlist in URL config.
 */
function isProviderEnabled(providerKey, entry, userConfig = {}) {
  if (entry.envToggle && process.env[entry.envToggle] === 'false') {
    return false;
  }

  const userProviders = userConfig.providers;
  if (userProviders) {
    const allowlist = (
      Array.isArray(userProviders)
        ? userProviders
        : String(userProviders).split(',')
    )
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    if (allowlist.length > 0) {
      return allowlist.includes(providerKey.toLowerCase());
    }
  }

  if (entry.defaultEnabled === false) {
    return Boolean(entry.envToggle && process.env[entry.envToggle] === 'true');
  }

  return true;
}

/**
 * Optional External Microservice Delegation (`USE_EXTERNAL_PROVIDERS=true`)
 * with automatic fallback to local provider execution on failure (DeepWiki Page 4).
 */
async function executeProviderWithCache(providerKey, entry, ctx) {
  const cacheKey = getStreamCacheKey(
    providerKey,
    ctx.type,
    ctx.tmdbId,
    ctx.season,
    ctx.episode,
    ctx.userConfig
  );

  if (!entry.bypassStreamCache) {
    const cachedStreams = await getStreamFromCache(cacheKey);
    if (cachedStreams) {
      return cachedStreams;
    }
  }

  let rawStreams = null;

  if (
    process.env.USE_EXTERNAL_PROVIDERS === 'true' &&
    entry.externalEnvUrl &&
    process.env[entry.externalEnvUrl]
  ) {
    const extBase = process.env[entry.externalEnvUrl].replace(/\/+$/, '');
    const extUrl = `${extBase}/api/streams/${encodeURIComponent(
      providerKey
    )}/${encodeURIComponent(ctx.tmdbId)}`;
    if (isSafePublicUrl(extUrl)) {
      try {
        const res = await axios.get(extUrl, {
          params: {
            type: ctx.type,
            season: ctx.season,
            episode: ctx.episode
          },
          timeout: 20000,
          headers: { 'User-Agent': DEFAULT_USER_AGENT }
        });
        if (res.data && Array.isArray(res.data.streams)) {
          rawStreams = res.data.streams;
        }
      } catch (_err) {
        // Seamless fallback to local scraper below
      }
    }
  }

  if (!rawStreams) {
    rawStreams = await entry.run(ctx);
  }

  const normalized = Array.isArray(rawStreams) ? rawStreams : [];
  if (!entry.bypassStreamCache && normalized.length > 0) {
    await saveStreamToCache(cacheKey, normalized);
  }
  return normalized;
}

/**
 * Parses Stremio ID strings:
 * - Movie: `tt1375666` or `tmdb:27205`
 * - Series: `tt0903747:1:2` or `tmdb:1396:1:2`
 */
function parseStremioRequestId(rawId) {
  const str = String(rawId || '').trim();
  const parts = str.split(':');

  if (parts[0] === 'tmdb' && parts[1]) {
    return {
      imdbId: null,
      tmdbId: parts[1],
      season: parts[2] ? parseInt(parts[2], 10) : null,
      episode: parts[3] ? parseInt(parts[3], 10) : null
    };
  }

  return {
    imdbId: parts[0] || null,
    tmdbId: null,
    season: parts[1] ? parseInt(parts[1], 10) : null,
    episode: parts[2] ? parseInt(parts[2], 10) : null
  };
}

/**
 * Main stream orchestration handler invoked by Stremio SDK (`defineStreamHandler`)
 * and external microservice endpoints.
 */
async function handleStreamRequest({ type, id }, overrides = {}) {
  const normalizedType = type === 'series' || type === 'tv' ? 'series' : 'movie';
  const expectedTmdbType = normalizedType === 'series' ? 'tv' : 'movie';
  const userConfig = overrides.userConfig || getRequestConfig() || {};
  const showbox = overrides.showboxModule || require('./providers/Showbox');

  const parsedId = parseStremioRequestId(id);
  let mediaInfo = overrides.mediaInfo || null;

  if (!mediaInfo) {
    if (parsedId.imdbId && parsedId.imdbId.startsWith('tt')) {
      mediaInfo = await showbox.convertImdbToTmdb(parsedId.imdbId, expectedTmdbType);
    } else if (parsedId.tmdbId) {
      mediaInfo = await showbox.fetchTmdbMetadata(parsedId.tmdbId, expectedTmdbType);
    }
  }

  if (!mediaInfo || !mediaInfo.tmdbId) {
    return { streams: [] };
  }

  const registry = overrides.registry || loadProviderRegistry();
  const timeoutMs = overrides.timeoutMs || DEFAULT_PROVIDER_TIMEOUT_MS;

  const ctx = {
    type: normalizedType,
    expectedTmdbType,
    imdbId: parsedId.imdbId || mediaInfo.imdbId || null,
    tmdbId: String(mediaInfo.tmdbId),
    title: mediaInfo.title || '',
    originalTitle: mediaInfo.originalTitle || mediaInfo.title || '',
    year: mediaInfo.year || '',
    season: parsedId.season,
    episode: parsedId.episode,
    mediaInfo,
    userConfig
  };

  const activeEntries = Object.entries(registry).filter(([key, entry]) =>
    isProviderEnabled(key, entry, userConfig)
  );

  // Parallel fan-out across all enabled providers with non-rejecting timeouts
  const settledResults = await Promise.all(
    activeEntries.map(([key, entry]) =>
      fetchWithTimeout(
        executeProviderWithCache(key, entry, ctx),
        timeoutMs,
        entry.name
      ).then((res) => ({
        key,
        ...res,
        streams: applyAllStreamFilters(res.streams, key, userConfig)
      }))
    )
  );

  const merged = [];
  const seenUrls = new Set();
  for (const res of settledResults) {
    for (const stream of res.streams) {
      const cleanUrl = stream.url.trim();
      if (!seenUrls.has(cleanUrl)) {
        seenUrls.add(cleanUrl);
        merged.push(stream);
      }
    }
  }

  const publicOrigin =
    userConfig._publicOrigin ||
    process.env.PUBLIC_BASE_URL ||
    manifest.homepage ||
    'https://1clickstream.vercel.app';
  const sortedStreams = showbox
    .sortStreamsByQuality(merged)
    .map((s) =>
      userConfig.disable_stream_proxy === 'true'
        ? s
        : wrapStreamWithProxyIfNeeded(s, publicOrigin)
    );

  // Fire-and-forget anonymous GA4 telemetry
  sendAnalyticsEvent('stream_request', {
    content_type: normalizedType,
    tmdb_id: ctx.tmdbId,
    providers_queried: activeEntries.length,
    streams_returned: sortedStreams.length
  }).catch(() => {});

  return { streams: sortedStreams };
}

const builder = new addonBuilder(manifest);
builder.defineStreamHandler((args) => handleStreamRequest(args));
const addonInterface = builder.getInterface();

module.exports = {
  addonInterface,
  handleStreamRequest,
  parseStremioRequestId,
  parseQuality,
  filterStreamsByCodecs,
  filterStreamsByLanguage,
  applyAllStreamFilters,
  fetchWithTimeout,
  fetchWithRetry,
  sendAnalyticsEvent,
  getStreamCacheKey,
  getStreamFromCache,
  saveStreamToCache,
  loadProviderRegistry,
  isProviderEnabled
};
