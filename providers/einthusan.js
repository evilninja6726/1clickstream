'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');

const EINTHUSAN_BASE = 'https://einthusan.asaddon.com';

const INDIAN_LANGUAGES = [
  { path: 'hindi', label: 'Hindi' },
  { path: 'tamil', label: 'Tamil' },
  { path: 'telugu', label: 'Telugu' },
  { path: 'malayalam', label: 'Malayalam' },
  { path: 'kannada', label: 'Kannada' },
  { path: 'bengali', label: 'Bengali' },
  { path: 'marathi', label: 'Marathi' },
  { path: 'punjabi', label: 'Punjabi' }
];

async function resolveWorkerProxy(rawUrl) {
  if (!isSafePublicUrl(rawUrl)) return null;
  if (!rawUrl.includes('workers.dev') && !/[?&]url=/.test(rawUrl)) {
    return rawUrl;
  }
  try {
    const res = await axios.get(rawUrl, {
      timeout: 6000,
      headers: { 'User-Agent': DEFAULT_USER_AGENT, Referer: rawUrl }
    });
    if (res.data && typeof res.data === 'object') {
      const candidate = res.data.url || res.data.stream;
      if (isSafePublicUrl(candidate)) return candidate;
    }
    if (typeof res.data === 'string' && isSafePublicUrl(res.data.trim())) {
      return res.data.trim();
    }
  } catch (_e) {}
  return rawUrl;
}

/**
 * Einthusan Dedicated South Asian HD Cinema Provider
 * (Hindi, Tamil, Telugu, Malayalam, Kannada, Bengali, Marathi, Punjabi).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.imdbId) return [];

  const isSeries = ctx.type === 'series' && ctx.season && ctx.episode;
  const pad2 = (n) => String(Number(n || 1)).padStart(2, '0');

  const settled = await Promise.allSettled(
    INDIAN_LANGUAGES.map(async (lang) => {
      const endpoint = isSeries
        ? `${EINTHUSAN_BASE}/${lang.path}/stream/series/${encodeURIComponent(
            ctx.imdbId
          )}:${pad2(ctx.season)}:${pad2(ctx.episode)}.json`
        : `${EINTHUSAN_BASE}/${lang.path}/stream/movie/${encodeURIComponent(
            ctx.imdbId
          )}.json`;

      const res = await axios.get(endpoint, {
        timeout: 7500,
        headers: { 'User-Agent': DEFAULT_USER_AGENT }
      });
      const list = (res.data && res.data.streams) || [];
      if (!Array.isArray(list) || list.length === 0) return [];

      const out = [];
      for (const item of list) {
        if (!item || !item.url || item.externalUrl) continue;
        const resolved = await resolveWorkerProxy(item.url);
        if (!resolved || !isSafePublicUrl(resolved)) continue;

        const idMatch = resolved.match(/\/content\/[DB]([^.?]+)\.mp4(?:\?(.+))?/i);
        if (idMatch) {
          const mediaCode = idMatch[1];
          const query = (idMatch[2] || '').replace(/&amp;/g, '&');
          const hdUrl = `https://cdn2.einthusan.io/etv/content/B${mediaCode}.mp4${
            query ? `?${query}` : ''
          }`;
          const sdUrl = `https://cdn1.einthusan.io/etv/content/D${mediaCode}.mp4${
            query ? `?${query}` : ''
          }`;

          if (lang.path === 'hindi' && isSafePublicUrl(hdUrl)) {
            out.push({
              name: `Einthusan 1080p`,
              title: `${ctx.title} — ${lang.label} [Direct MP4]`,
              url: hdUrl,
              quality: '1080p',
              codecs: ['H.264'],
              provider: 'Einthusan'
            });
          }
          if (isSafePublicUrl(sdUrl)) {
            out.push({
              name: `Einthusan 720p`,
              title: `${ctx.title} — ${lang.label} [Direct MP4]`,
              url: sdUrl,
              quality: '720p',
              codecs: ['H.264'],
              provider: 'Einthusan'
            });
          }
        } else {
          out.push({
            name: `Einthusan 1080p`,
            title: `${ctx.title} — ${lang.label}`,
            url: resolved,
            quality: '1080p',
            codecs: ['H.264'],
            provider: 'Einthusan'
          });
        }
      }
      return out;
    })
  );

  const streams = [];
  for (const r of settled) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      streams.push(...r.value);
    }
  }
  return streams;
}

module.exports = { getStreams };
