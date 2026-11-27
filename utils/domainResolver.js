'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('./httpClient');

const DOMAIN_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours per DeepWiki Section 4 & 4.2

const PHISHER_DOMAINS_URL =
  'https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json';
const SAURABH_URLS_JSON =
  'https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json';

const DEFAULT_DOMAINS = Object.freeze({
  uhdmovies: 'https://uhdmovies.email',
  moviesmod: 'https://moviesmod.build',
  dramadrip: 'https://dramadrip.com',
  topmovies: 'https://topmovies.rodeo',
  hdhub4u: 'https://hdhub4u.frl',
  '4khdhub': 'https://4khdhub.fans',
  moviesdrive: 'https://moviesdrive.design',
  gdflix: 'https://gdflix.dev'
});

let phisherCache = { data: null, expiresAt: 0 };
let saurabhCache = { data: null, expiresAt: 0 };

function normalizeOrigin(rawUrl, fallback) {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return isSafePublicUrl(withProto) ? withProto : fallback;
}

async function fetchDomainDirectory(url, cacheObj) {
  if (cacheObj.data && Date.now() < cacheObj.expiresAt) {
    return cacheObj.data;
  }
  try {
    const res = await axios.get(url, {
      timeout: 6000,
      headers: { 'User-Agent': DEFAULT_USER_AGENT }
    });
    if (res.data && typeof res.data === 'object') {
      cacheObj.data = res.data;
      cacheObj.expiresAt = Date.now() + DOMAIN_CACHE_TTL_MS;
      return res.data;
    }
  } catch (_err) {
    // Fall back gracefully to cached or built-in defaults
  }
  return cacheObj.data || {};
}

/**
 * Resolves the active base domain for a given scraper provider, automatically
 * healing domain rotations every 4 hours via upstream domain registries.
 * @param {string} providerKey
 * @returns {Promise<string>}
 */
async function getProviderDomain(providerKey) {
  const key = String(providerKey || '').toLowerCase();
  const fallback = DEFAULT_DOMAINS[key] || '';

  // Allow explicit env override e.g. UHDMOVIES_DOMAIN_URL
  const envKey = `${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BASE_URL`;
  if (process.env[envKey] && isSafePublicUrl(process.env[envKey])) {
    return normalizeOrigin(process.env[envKey], fallback);
  }

  if (key === 'moviesdrive' || key === 'gdflix') {
    const data = await fetchDomainDirectory(SAURABH_URLS_JSON, saurabhCache);
    const candidate = data[key] || data[key.toUpperCase()] || data[`${key}_url`];
    return normalizeOrigin(candidate, fallback);
  }

  const data = await fetchDomainDirectory(PHISHER_DOMAINS_URL, phisherCache);
  const aliases = {
    uhdmovies: ['UHDMovies', 'uhdmovies'],
    moviesmod: ['MoviesMod', 'moviesmod'],
    dramadrip: ['DramaDrip', 'dramadrip'],
    topmovies: ['TopMovies', 'topmovies'],
    hdhub4u: ['HDHub4u', 'hdhub4u', 'HDHUB4u'],
    '4khdhub': ['4khdhub', '4KHDHub']
  }[key] || [key];

  for (const alias of aliases) {
    if (data && typeof data[alias] === 'string') {
      return normalizeOrigin(data[alias], fallback);
    }
  }

  return fallback;
}

/**
 * Probes a domain with a quick GET/HEAD check to verify liveness (used by MoviesMod).
 * @param {string} domainUrl
 * @param {number} [timeoutMs=5000]
 * @returns {Promise<boolean>}
 */
async function verifyDomain(domainUrl, timeoutMs = 5000) {
  if (!isSafePublicUrl(domainUrl)) return false;
  try {
    const res = await axios.get(domainUrl, {
      timeout: timeoutMs,
      maxRedirects: 4,
      headers: { 'User-Agent': DEFAULT_USER_AGENT },
      validateStatus: (status) => status >= 200 && status < 400
    });
    return Boolean(res && res.status < 400);
  } catch (_err) {
    return false;
  }
}

function resetDomainCache() {
  phisherCache = { data: null, expiresAt: 0 };
  saurabhCache = { data: null, expiresAt: 0 };
}

module.exports = {
  DEFAULT_DOMAINS,
  DOMAIN_CACHE_TTL_MS,
  getProviderDomain,
  verifyDomain,
  resetDomainCache
};
