'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');

const ENCODING_PRIORITY = {
  'UTF-8': 1,
  ASCII: 1,
  CP1252: 2,
  CP1250: 3,
  CP850: 4
};

/**
 * Extracts the master `.m3u8` URL from Vixsrc embed HTML using 3 strategies (DeepWiki Page 4.4):
 * 1. `window.masterPlaylist` JS object (`url`, `token`, `expires`)
 * 2. Direct `.m3u8` URL regex
 * 3. Inline `<script>` scan
 */
function extractVixsrcMasterM3u8(html) {
  if (!html || typeof html !== 'string') return null;

  // Strategy 1: window.masterPlaylist = { params: { token: '...', expires: '...' }, url: '...' }
  const playlistBlock = html.match(/window\.masterPlaylist\s*=\s*\{([\s\S]*?)\};/);
  if (playlistBlock) {
    const block = playlistBlock[1];
    const urlMatch = block.match(/url\s*:\s*['"](https?:\/\/[^'"]+)['"]/);
    const tokenMatch = block.match(/['"]?token['"]?\s*:\s*['"]([^'"]+)['"]/);
    const expiresMatch = block.match(/['"]?expires['"]?\s*:\s*['"]([^'"]+)['"]/);

    if (urlMatch && urlMatch[1]) {
      const base = urlMatch[1];
      const sep = base.includes('?') ? '&' : '?';
      const query = new URLSearchParams();
      if (tokenMatch && tokenMatch[1]) query.set('token', tokenMatch[1]);
      if (expiresMatch && expiresMatch[1]) query.set('expires', expiresMatch[1]);
      query.set('h', '1');
      query.set('lang', 'en');
      const full = `${base}${sep}${query.toString()}`;
      if (isSafePublicUrl(full)) return full;
    }
  }

  // Strategy 2 & 3: Direct `.m3u8` regex across HTML/script blocks
  const directMatch = html.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/i);
  if (directMatch && isSafePublicUrl(directMatch[0])) {
    return directMatch[0];
  }

  return null;
}

async function fetchWyzieSubtitles(ctx) {
  try {
    const params = {
      id: ctx.imdbId || ctx.tmdbId,
      language: 'en'
    };
    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      params.season = ctx.season;
      params.episode = ctx.episode;
    }

    const res = await axios.get('https://sub.wyzie.ru/search', {
      params,
      timeout: 6000,
      headers: { 'User-Agent': DEFAULT_USER_AGENT }
    });

    if (!Array.isArray(res.data)) return [];
    const sorted = [...res.data].sort((a, b) => {
      const encA = ENCODING_PRIORITY[String(a.encoding || '').toUpperCase()] || 99;
      const encB = ENCODING_PRIORITY[String(b.encoding || '').toUpperCase()] || 99;
      return encA - encB;
    });

    return sorted
      .filter((s) => s && isSafePublicUrl(s.url))
      .slice(0, 8)
      .map((s, idx) => ({
        id: `wyzie-en-${idx}`,
        url: s.url,
        lang: s.language || 'eng'
      }));
  } catch (_err) {
    return [];
  }
}

/**
 * Vixsrc Adaptive HLS `.m3u8` Provider + Wyzie English Subtitles (DeepWiki Page 4.4).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.tmdbId) return [];

  const pageUrl =
    ctx.type === 'series' && ctx.season && ctx.episode
      ? `https://vixsrc.to/tv/${encodeURIComponent(ctx.tmdbId)}/${Number(
          ctx.season
        )}/${Number(ctx.episode)}`
      : `https://vixsrc.to/movie/${encodeURIComponent(ctx.tmdbId)}`;

  try {
    const [pageRes, subtitles] = await Promise.all([
      axios.get(pageUrl, {
        timeout: 12000,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: 'https://vixsrc.to/'
        }
      }),
      fetchWyzieSubtitles(ctx)
    ]);

    const masterM3u8 = extractVixsrcMasterM3u8(String(pageRes.data || ''));
    if (!masterM3u8) return [];

    return [
      {
        name: 'Vixsrc Auto',
        title: `${ctx.title || 'Stream'} — Adaptive HLS (Auto 1080p/720p)`,
        url: masterM3u8,
        quality: 'Auto',
        codecs: ['H.264'],
        provider: 'Vixsrc',
        subtitles,
        headers: { Referer: pageUrl },
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: {
            request: { Referer: pageUrl }
          }
        }
      }
    ];
  } catch (_err) {
    return [];
  }
}

module.exports = {
  getStreams,
  extractVixsrcMasterM3u8
};
