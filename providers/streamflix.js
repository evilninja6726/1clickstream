'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');

const STREAMFLIX_API_BASE = 'https://api.streamflix.app';
const CONFIG_URL = `${STREAMFLIX_API_BASE}/config/config-streamflixapp.json`;
const DATA_URL = `${STREAMFLIX_API_BASE}/data.json`;
const CACHE_TTL_MS = 10 * 60 * 1000;

let cachedConfig = { data: null, expiresAt: 0 };
let cachedCatalog = { data: null, expiresAt: 0 };

async function getStreamFlixConfig() {
  if (cachedConfig.data && Date.now() < cachedConfig.expiresAt) {
    return cachedConfig.data;
  }
  const res = await axios.get(CONFIG_URL, {
    timeout: 8000,
    headers: { 'User-Agent': DEFAULT_USER_AGENT }
  });
  cachedConfig = { data: res.data || {}, expiresAt: Date.now() + CACHE_TTL_MS };
  return cachedConfig.data;
}

async function getStreamFlixCatalog() {
  if (cachedCatalog.data && Date.now() < cachedCatalog.expiresAt) {
    return cachedCatalog.data;
  }
  const res = await axios.get(DATA_URL, {
    timeout: 10000,
    headers: { 'User-Agent': DEFAULT_USER_AGENT }
  });
  cachedCatalog = {
    data: (res.data && res.data.data) || [],
    expiresAt: Date.now() + CACHE_TTL_MS
  };
  return cachedCatalog.data;
}

/**
 * StreamFlix Direct Cloud Provider (`api.streamflix.app`, English & Hindi).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const [config, catalog] = await Promise.all([
      getStreamFlixConfig(),
      getStreamFlixCatalog()
    ]);
    if (!Array.isArray(catalog) || catalog.length === 0) return [];

    const words = ctx.title.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = catalog.filter((item) => {
      if (!item || !item.moviename) return false;
      const lower = String(item.moviename).toLowerCase();
      return words.every((w) => lower.includes(w));
    });
    if (matches.length === 0) return [];

    const selected = matches[0];
    const streams = [];
    const headers = {
      Referer: STREAMFLIX_API_BASE,
      'User-Agent': DEFAULT_USER_AGENT
    };

    if (ctx.type === 'movie' && selected.movielink) {
      for (const base of config.premium || []) {
        const u = `${base}${selected.movielink}`;
        if (isSafePublicUrl(u)) {
          streams.push({
            name: 'StreamFlix 1080p',
            title: `${selected.moviename} — Premium Direct [EN/HI]`,
            url: u,
            quality: '1080p',
            codecs: ['H.264'],
            provider: 'StreamFlix',
            headers,
            behaviorHints: { notWebReady: true }
          });
        }
      }
      for (const base of config.movies || []) {
        const u = `${base}${selected.movielink}`;
        if (isSafePublicUrl(u)) {
          streams.push({
            name: 'StreamFlix 720p',
            title: `${selected.moviename} — Standard Direct [EN/HI]`,
            url: u,
            quality: '720p',
            codecs: ['H.264'],
            provider: 'StreamFlix',
            headers,
            behaviorHints: { notWebReady: true }
          });
        }
      }
    } else if (ctx.type === 'series' && selected.moviekey && ctx.season && ctx.episode) {
      // Query Firebase RTDB REST JSON endpoint directly (serverless-safe, no WebSocket needed!)
      const rtdbUrl = `https://chilflix-410be-default-rtdb.asia-southeast1.firebasedatabase.app/Data/${encodeURIComponent(
        selected.moviekey
      )}/seasons/${Number(ctx.season)}/episodes.json`;
      let epLink = null;
      let epName = '';

      try {
        const epRes = await axios.get(rtdbUrl, { timeout: 7000 });
        const eps = epRes.data;
        const epData = Array.isArray(eps)
          ? eps[Number(ctx.episode) - 1]
          : eps && eps[String(Number(ctx.episode) - 1)];
        if (epData && epData.link) {
          epLink = epData.link;
          epName = epData.name || '';
        }
      } catch (_e) {}

      for (const base of config.premium || []) {
        const u = epLink
          ? `${base}${epLink}`
          : `${base}tv/${selected.moviekey}/s${ctx.season}/episode${ctx.episode}.mkv`;
        if (isSafePublicUrl(u)) {
          streams.push({
            name: 'StreamFlix 1080p',
            title: `${selected.moviename} S${ctx.season}E${ctx.episode}${
              epName ? ` — ${epName}` : ''
            }`,
            url: u,
            quality: '1080p',
            codecs: ['H.264'],
            provider: 'StreamFlix',
            headers,
            behaviorHints: { notWebReady: true }
          });
        }
      }
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
