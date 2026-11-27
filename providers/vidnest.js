'use strict';

const axios = require('axios');
const { isSafePublicUrl } = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

const VIDNEST_BASE_URL = 'https://first.vidnest.fun';
const DECRYPT_URL =
  process.env.DECRYPT_SERVER_URL || 'https://aesdec.nuvioapp.space/decrypt';
const PASSPHRASE = 'A7kP9mQeXU2BWcD4fRZV+Sg8yN0/M5tLbC1HJQwYe6o=';
const SERVERS = ['hollymoviehd', 'primesrc', 'flixhq', 'vidlink'];

const API_HEADERS = {
  accept: '*/*',
  origin: 'https://vidnest.fun',
  referer: 'https://vidnest.fun/',
  'user-agent':
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36'
};

async function decryptVidnestPayload(encryptedB64) {
  const res = await axios.post(
    DECRYPT_URL,
    { encryptedData: encryptedB64, passphrase: PASSPHRASE },
    { timeout: 7000, headers: { 'Content-Type': 'application/json' } }
  );
  if (res.data && res.data.decrypted) {
    return JSON.parse(res.data.decrypted);
  }
  return null;
}

async function fetchVidnestServer(serverName, ctx) {
  const mediaType = ctx.type === 'series' ? 'tv' : 'movie';
  let apiUrl =
    mediaType === 'tv' && ctx.season && ctx.episode
      ? `${VIDNEST_BASE_URL}/${serverName}/tv/${encodeURIComponent(
          ctx.tmdbId
        )}/${Number(ctx.season)}/${Number(ctx.episode)}`
      : `${VIDNEST_BASE_URL}/${serverName}/movie/${encodeURIComponent(ctx.tmdbId)}`;

  if (serverName === 'flixhq') {
    apiUrl += '?server=upcloud';
  }

  const res = await axios.get(apiUrl, {
    timeout: 9000,
    headers: API_HEADERS
  });
  let payload = res.data;
  if (payload && payload.encrypted && payload.data) {
    payload = await decryptVidnestPayload(payload.data);
  }
  if (!payload) return [];

  const rawSources = Array.isArray(payload.sources)
    ? payload.sources
    : Array.isArray(payload.streams)
      ? payload.streams
      : typeof payload.url === 'string'
        ? [{ url: payload.url, subtitles: payload.subtitles }]
        : typeof payload.data === 'string'
          ? [{ url: payload.data }]
          : [];

  const out = [];
  for (const src of rawSources) {
    const videoUrl = src && (src.file || src.url || src.src || src.link);
    if (!videoUrl || !isSafePublicUrl(videoUrl)) continue;

    const quality = detectQualityLabel(src.label || src.quality || videoUrl);
    const lang = src.language ? ` [${src.language}]` : '';
    out.push({
      name: `Vidnest ${quality === 'Auto' ? '1080p' : quality}`,
      title: `${ctx.title} — ${serverName}${lang}`,
      url: videoUrl,
      quality: quality === 'Auto' ? '1080p' : quality,
      codecs: ['H.264'],
      provider: 'Vidnest',
      headers: { Referer: 'https://vidnest.fun/' },
      behaviorHints: { notWebReady: true }
    });
  }
  return out;
}

/**
 * Vidnest Multi-Server Direct HLS Provider (English & Hindi).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.tmdbId) return [];

  const settled = await Promise.allSettled(
    SERVERS.map((srv) => fetchVidnestServer(srv, ctx))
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
