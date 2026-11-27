'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('./httpClient');

const DOMAIN_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours per DeepWiki Section 4 & 4.2

const PHISHER_DOMAINS_URL =
  'https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json';
const SAURABH_URLS_JSON =
  'https://raw.githubusercontent.com/SaurabhKaperwan/Utils/refs/heads/main/urls.json';

const DEFAULT_DOMAINS = Object.freeze({
  uhdmovies: 'https://uhdmovies.ceo',
  moviesmod: 'https://moviesmod.free',
  dramadrip: 'https://dramadrip.com',
  topmovies: 'https://moviesleech.club',
  hdhub4u: 'https://new17.hdhub4u.cl',
  '4khdhub': 'https://4khdhub.one',
  moviesdrive: 'https://new5.moviesdrive.cyou',
  gdflix: 'https://new10.gdflix.io',
  vegamovies: 'https://vegamovies.lease',
  multimovies: 'https://m1.multimovies.courses',
  toonstream: 'https://toonstream.us',
  bollyflix: 'https://new1.bollyflix.tours',
  rogmovies: 'https://rogmovies.beauty',
  zinkmovies: 'https://zinkmovies.casa',
  movies4u: 'https://new9.movies4u.garden',
  hdmovie2: 'https://hdmovie2a.asia',
  hindmoviez: 'https://v5.hindmovie.im',
  filmycab: 'https://filmycab.club',
  goojara: 'https://ww1.goojara.to',
  kisskh: 'https://kisskh.co'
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

  // Prefer live verified mirrors for vegamovies (vegamovies.lease) and zinkmovies (phisher's zinkmovies.casa)
  if (key === 'vegamovies') {
    return fallback;
  }

  const saurabhData = await fetchDomainDirectory(SAURABH_URLS_JSON, saurabhCache);
  const saurabhCandidate =
    key === 'zinkmovies'
      ? null
      : saurabhData[key] || saurabhData[key.toUpperCase()] || saurabhData[`${key}_url`];
  // Note: Saurabh's `movies4u` entry points to google.com placeholder; skip google.com!
  if (
    typeof saurabhCandidate === 'string' &&
    isSafePublicUrl(saurabhCandidate) &&
    !/google\.com/i.test(saurabhCandidate)
  ) {
    return normalizeOrigin(saurabhCandidate, fallback);
  }

  const data = await fetchDomainDirectory(PHISHER_DOMAINS_URL, phisherCache);
  const aliases = {
    uhdmovies: ['UHDMovies', 'uhdmovies'],
    moviesmod: ['moviesmod', 'MoviesMod'],
    dramadrip: ['DramaDrip', 'dramadrip'],
    topmovies: ['topMovies', 'TopMovies', 'topmovies'],
    hdhub4u: ['HDHUB4u', 'HDHub4u', 'hdhub4u'],
    '4khdhub': ['4khdhub', '4KHDHub'],
    moviesdrive: ['moviesdrive', 'MoviesDrive'],
    vegamovies: ['vegamovies', 'VegaMovies'],
    multimovies: ['MultiMovies', 'multimovies'],
    toonstream: ['toonstream', 'ToonStream'],
    bollyflix: ['bollyflix', 'BollyFlix'],
    rogmovies: ['rogmovies', 'RogMovies'],
    zinkmovies: ['zinkmovies', 'ZinkMovies'],
    movies4u: ['movies4u', 'Movies4u'],
    hdmovie2: ['hdmovie2', 'HdMovie2'],
    hindmoviez: ['hindmoviez', 'HindMoviez'],
    filmycab: ['filmycab', 'FilmyCab']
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
