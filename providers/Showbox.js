'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { getRequestConfig } = require('../utils/requestContext');
const {
  applyProxyUrl,
  isSafePublicUrl,
  DEFAULT_USER_AGENT
} = require('../utils/httpClient');
const {
  extractCodecDetails,
  parseSizeToBytes,
  formatBytes,
  detectQualityLabel
} = require('../utils/decoders');

const FEBAPI_BASE = 'https://febapi.nuvioapp.space/api/media';
const TMDB_API_BASE = 'https://api.themoviedb.org/3';
const DEFAULT_REGION = 'USA7';

const PROVIDER_PRIORITY = {
  ShowBox: 1,
  'Xprime.tv': 2,
  HollyMovieHD: 3,
  'Soaper TV': 4
};

function getShowboxProxy() {
  if (process.env.SHOWBOX_PROXY_URLS) {
    return process.env.SHOWBOX_PROXY_URLS;
  }
  if (
    process.env.SHOWBOX_USE_ROTATING_PROXY === 'true' &&
    process.env.SHOWBOX_PROXY_URL_ALTERNATE
  ) {
    return [
      process.env.SHOWBOX_PROXY_URL_VALUE,
      process.env.SHOWBOX_PROXY_URL_ALTERNATE
    ].filter(Boolean);
  }
  return process.env.SHOWBOX_PROXY_URL_VALUE || '';
}

function getFebboxProxy() {
  return process.env.FEBBOX_PROXY_URLS || getShowboxProxy();
}

function normalizeCookieToken(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\r\n\0;]/g, '').trim();
  return cleaned.startsWith('ui=') ? cleaned.slice(3).trim() : cleaned;
}

/**
 * Loads server-owner FebBox tokens from `cookies.txt` (one token per line, comments `#` ignored).
 */
function loadCookiesFromDisk(customPath = null) {
  if (process.env.VERCEL) return [];
  const target = customPath || path.join(process.cwd(), 'cookies.txt');
  try {
    if (!fs.existsSync(target)) return [];
    const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
    return lines
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map(normalizeCookieToken)
      .filter(Boolean);
  } catch (_err) {
    return [];
  }
}

/**
 * Queries `https://www.febbox.com/console/user_cards` to check monthly quota & VIP status.
 */
async function checkCookieQuota(rawCookie) {
  const token = normalizeCookieToken(rawCookie);
  if (!token) {
    return { ok: false, remaining_mb: -1, error: 'Empty cookie' };
  }

  try {
    const url = applyProxyUrl(
      'https://www.febbox.com/console/user_cards',
      getFebboxProxy()
    );
    const res = await axios.get(url, {
      timeout: 8000,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        Cookie: `ui=${token}`
      }
    });

    const data = res.data && (res.data.data || res.data);
    const limitMb = Number(
      (data && (data.traffic_limit_mb ?? data.flow_limit_mb ?? 102400)) || 102400
    );
    const usageMb = Number(
      (data && (data.traffic_usage_mb ?? data.flow_use_mb ?? 0)) || 0
    );
    const remainingMb = Math.max(0, limitMb - usageMb);

    return {
      ok: true,
      cookie: token,
      traffic_limit_mb: limitMb,
      traffic_usage_mb: usageMb,
      remaining_mb: remainingMb,
      reset_at: (data && data.reset_at) || null,
      is_vip: Boolean(data && (data.is_vip || data.vip))
    };
  } catch (err) {
    return {
      ok: false,
      cookie: token,
      remaining_mb: -1,
      error: err.message
    };
  }
}

/**
 * Checks all candidate FebBox cookies in parallel and selects the one with the highest
 * remaining monthly gigabytes (falling back cleanly to the first cookie if quota checks fail).
 */
async function selectBestCookie(cookiesInput = []) {
  const normalized = (Array.isArray(cookiesInput) ? cookiesInput : [cookiesInput])
    .map(normalizeCookieToken)
    .filter(Boolean);

  if (normalized.length === 0) return null;
  if (normalized.length === 1) return normalized[0];

  const checks = await Promise.all(normalized.map((c) => checkCookieQuota(c)));
  const working = checks
    .filter((c) => c.ok && c.remaining_mb >= 0)
    .sort((a, b) => b.remaining_mb - a.remaining_mb);

  return working.length > 0 ? working[0].cookie : normalized[0];
}

/**
 * Converts an IMDb ID (`tt1375666`) into TMDB metadata (`{ tmdbId, imdbId, title, originalTitle, year, type }`)
 * via TMDB `/find/{imdbId}?external_source=imdb_id`, strictly respecting `expectedType` (`movie` vs `tv`).
 */
async function convertImdbToTmdb(imdbId, expectedType = 'movie') {
  const apiKey = process.env.TMDB_API_KEY;
  if (!imdbId || !apiKey) return null;

  try {
    const url = `${TMDB_API_BASE}/find/${encodeURIComponent(imdbId)}`;
    const res = await axios.get(url, {
      params: { api_key: apiKey, external_source: 'imdb_id' },
      timeout: 10000,
      headers: { 'User-Agent': DEFAULT_USER_AGENT }
    });

    const data = res.data || {};
    const wantTv = expectedType === 'tv' || expectedType === 'series';
    const primaryBucket = wantTv ? data.tv_results : data.movie_results;
    const secondaryBucket = wantTv ? data.movie_results : data.tv_results;
    const hit =
      (Array.isArray(primaryBucket) && primaryBucket[0]) ||
      (Array.isArray(secondaryBucket) && secondaryBucket[0]);

    if (!hit || !hit.id) return null;

    const rawDate = hit.release_date || hit.first_air_date || '';
    const year = rawDate ? String(rawDate).slice(0, 4) : '';

    return {
      tmdbId: String(hit.id),
      imdbId,
      title: hit.title || hit.name || '',
      originalTitle: hit.original_title || hit.original_name || hit.title || hit.name || '',
      year,
      type: wantTv ? 'tv' : 'movie'
    };
  } catch (_err) {
    return null;
  }
}

/**
 * Fetches TMDB title/year/IMDb metadata directly when Stremio supplies a `tmdb:12345` ID.
 */
async function fetchTmdbMetadata(tmdbId, expectedType = 'movie') {
  const apiKey = process.env.TMDB_API_KEY;
  if (!tmdbId || !apiKey) return { tmdbId: String(tmdbId || '') };

  const mediaEndpoint = expectedType === 'tv' || expectedType === 'series' ? 'tv' : 'movie';
  try {
    const res = await axios.get(
      `${TMDB_API_BASE}/${mediaEndpoint}/${encodeURIComponent(tmdbId)}`,
      {
        params: { api_key: apiKey, append_to_response: 'external_ids' },
        timeout: 10000,
        headers: { 'User-Agent': DEFAULT_USER_AGENT }
      }
    );
    const d = res.data || {};
    const rawDate = d.release_date || d.first_air_date || '';
    return {
      tmdbId: String(d.id || tmdbId),
      imdbId: (d.external_ids && d.external_ids.imdb_id) || d.imdb_id || null,
      title: d.title || d.name || '',
      originalTitle: d.original_title || d.original_name || d.title || d.name || '',
      year: rawDate ? String(rawDate).slice(0, 4) : '',
      type: mediaEndpoint
    };
  } catch (_err) {
    return { tmdbId: String(tmdbId) };
  }
}

function qualityNumericRank(stream) {
  const q = String(stream.quality || stream.name || '').toLowerCase();
  if (/\borg\b|original/.test(q)) return 4320;
  if (/2160|4k|uhd/.test(q)) return 2160;
  if (/1440|2k/.test(q)) return 1440;
  if (/1080|fhd/.test(q)) return 1080;
  if (/720|\bhd\b/.test(q)) return 720;
  if (/480|\bsd\b/.test(q)) return 480;
  if (/360/.test(q)) return 360;
  if (/cam/.test(q)) return 100;
  return 540; // Adaptive Auto HLS sits between 480p and 720p
}

/**
 * Three-tier stream sorter (DeepWiki Page 4.1 `sortStreamsByQuality`):
 * 1. Resolution (`ORG` -> `2160p` -> `1080p` -> `720p` -> `480p` -> `360p`)
 * 2. File size in bytes descending
 * 3. Provider priority (`ShowBox > Xprime.tv > HollyMovieHD > Soaper TV`)
 */
function sortStreamsByQuality(streams = []) {
  if (!Array.isArray(streams)) return [];
  return [...streams].sort((a, b) => {
    const qDiff = qualityNumericRank(b) - qualityNumericRank(a);
    if (qDiff !== 0) return qDiff;

    const sizeA = parseSizeToBytes(a.sizeBytes || a.size || a.title || '');
    const sizeB = parseSizeToBytes(b.sizeBytes || b.size || b.title || '');
    if (sizeB !== sizeA) return sizeB - sizeA;

    const prioA = PROVIDER_PRIORITY[a.provider] || 99;
    const prioB = PROVIDER_PRIORITY[b.provider] || 99;
    return prioA - prioB;
  });
}

async function queryFebApiEndpoint(mediaPath, region, cookie) {
  let targetUrl = `${FEBAPI_BASE}/${mediaPath.replace(/^\/+/, '')}`;
  if (cookie) {
    targetUrl += `?cookie=${encodeURIComponent(cookie)}`;
  }
  const proxiedUrl = applyProxyUrl(targetUrl, getShowboxProxy());
  const res = await axios.get(proxiedUrl, {
    timeout: 30000,
    headers: { 'User-Agent': DEFAULT_USER_AGENT }
  });
  return res.data;
}

function mapFebApiFilesToStreams(payload, regionLabel, providerLabel = 'ShowBox') {
  const streams = [];
  if (!payload || typeof payload !== 'object') return streams;

  const versions = Array.isArray(payload.versions)
    ? payload.versions
    : Array.isArray(payload.sources)
      ? [{ links: payload.sources }]
      : Array.isArray(payload.links)
        ? [{ links: payload.links }]
        : [];

  for (const ver of versions) {
    const links = Array.isArray(ver.links) ? ver.links : [];
    const verName = ver.name || ver.filename || '';

    for (const item of links) {
      const streamUrl = item.url || item.file || item.src;
      if (!streamUrl || !isSafePublicUrl(streamUrl)) continue;

      const rawLabel = `${item.quality || item.name || ''} ${verName} ${item.filename || ''}`;
      const quality = detectQualityLabel(item.quality || rawLabel);
      const codecs = extractCodecDetails(rawLabel);
      const sizeBytes = parseSizeToBytes(item.size || ver.size || '');
      const sizeStr =
        typeof item.size === 'string' && /[a-z]/i.test(item.size)
          ? item.size
          : formatBytes(sizeBytes);

      const codecBadge = codecs.length > 0 ? ` [${codecs.join(' · ')}]` : '';
      const sizeBadge = sizeStr ? `\n📦 ${sizeStr}` : '';

      streams.push({
        name: `${providerLabel} ${quality}`,
        title: `${verName || item.name || 'Direct Cloud Stream'}${codecBadge}${sizeBadge} 🌍 ${regionLabel}`,
        url: streamUrl,
        quality,
        codecs,
        size: sizeStr,
        sizeBytes,
        provider: providerLabel,
        behaviorHints: {
          bingeGroup: `1clickstream-showbox-${quality}`
        }
      });
    }
  }

  return streams;
}

/**
 * Fetches ShowBox / FebBox direct HTTP cloud streams for a TMDB ID (`getStreamsFromTmdbId`).
 * Retains `userScraperApiKey` in signature for backward compatibility (DeepWiki Page 4.1).
 */
async function getStreamsFromTmdbId(
  type,
  tmdbId,
  season = null,
  episode = null,
  regionPref = null,
  userCookie = null,
  _userScraperApiKey = null
) {
  if (!tmdbId) return [];

  const reqCfg = getRequestConfig();
  const requestedRegion = String(
    regionPref || reqCfg.region || global.currentRequestRegionPreference || DEFAULT_REGION
  )
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');

  global.lastRequestedRegion = requestedRegion;
  if (!global.regionAvailabilityStatus) {
    global.regionAvailabilityStatus = {};
  }

  // Build candidate cookie pool: URL multi-cookie -> URL single cookie -> disk cookies.txt
  const candidateCookies = [];
  if (Array.isArray(reqCfg.cookies) && reqCfg.cookies.length > 0) {
    candidateCookies.push(...reqCfg.cookies);
  }
  if (userCookie || reqCfg.cookie || global.currentRequestUserCookie) {
    candidateCookies.push(userCookie || reqCfg.cookie || global.currentRequestUserCookie);
  }
  if (candidateCookies.length === 0) {
    candidateCookies.push(...loadCookiesFromDisk());
  }

  const bestCookie = await selectBestCookie(candidateCookies);
  const isSeries = type === 'series' || type === 'tv';

  const buildPathForRegion = (reg) =>
    isSeries
      ? `tv/${encodeURIComponent(tmdbId)}/oss=${encodeURIComponent(reg)}/${Number(
          season || 1
        )}/${Number(episode || 1)}`
      : `movie/${encodeURIComponent(tmdbId)}/oss=${encodeURIComponent(reg)}`;

  let streams = [];
  try {
    const data = await queryFebApiEndpoint(
      buildPathForRegion(requestedRegion),
      requestedRegion,
      bestCookie
    );
    streams = mapFebApiFilesToStreams(data, requestedRegion, 'ShowBox');
    global.regionAvailabilityStatus[requestedRegion] = streams.length > 0 ? 'available' : 'empty';
  } catch (_err) {
    global.regionAvailabilityStatus[requestedRegion] = 'unavailable';
  }

  // Automatic fallback to USA7 if custom region failed or returned zero files
  if (streams.length === 0 && requestedRegion !== DEFAULT_REGION) {
    try {
      const fallbackData = await queryFebApiEndpoint(
        buildPathForRegion(DEFAULT_REGION),
        DEFAULT_REGION,
        bestCookie
      );
      streams = mapFebApiFilesToStreams(fallbackData, DEFAULT_REGION, 'ShowBox');
      if (streams.length > 0) {
        global.usedRegionFallback = true;
        global.regionAvailabilityStatus[DEFAULT_REGION] = 'available';
      }
    } catch (_err) {
      // Return empty cleanly
    }
  }

  return sortStreamsByQuality(streams);
}

module.exports = {
  getStreamsFromTmdbId,
  convertImdbToTmdb,
  fetchTmdbMetadata,
  sortStreamsByQuality,
  extractCodecDetails,
  selectBestCookie,
  checkCookieQuota,
  loadCookiesFromDisk
};
