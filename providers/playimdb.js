'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { detectQualityLabel, extractCodecDetails } = require('../utils/decoders');

const BASE_API = 'https://streamdata.vaplayer.ru/api.php';
const HEADERS = {
  Origin: 'https://nextgencloudfabric.com',
  Referer: 'https://nextgencloudfabric.com/',
  'User-Agent': DEFAULT_USER_AGENT
};

/**
 * PlayIMDb Direct TMDB Multi-Audio Provider (English & Hindi Dual-Audio).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.tmdbId) return [];

  const isTv = ctx.type === 'series';
  let url = `${BASE_API}?tmdb=${encodeURIComponent(ctx.tmdbId)}&type=${
    isTv ? 'tv' : 'movie'
  }`;
  if (isTv) {
    if (!ctx.season || !ctx.episode) return [];
    url += `&season=${Number(ctx.season)}&episode=${Number(ctx.episode)}`;
  }

  try {
    const res = await axios.get(url, { timeout: 9000, headers: HEADERS });
    const body = res.data || {};
    const data = body.data || {};
    const urls = Array.isArray(data.stream_urls) ? data.stream_urls : [];
    if (urls.length === 0) return [];

    const fileName = String(data.file_name || '');
    const quality = detectQualityLabel(fileName || '1080p');
    const codecs = extractCodecDetails(fileName || 'H.264');
    const lowerName = fileName.toLowerCase();

    let langLabel = 'English / Original';
    if (
      lowerName.includes('dual') ||
      (lowerName.includes('hindi') && lowerName.includes('english'))
    ) {
      langLabel = 'Dual-Audio [EN + HI]';
    } else if (lowerName.includes('multi')) {
      langLabel = 'Multi-Audio';
    } else if (lowerName.includes('hindi')) {
      langLabel = 'Hindi';
    }

    const subtitles = Array.isArray(body.default_subs)
      ? body.default_subs
          .filter((s) => s && isSafePublicUrl(s.url))
          .map((s, idx) => ({
            id: s.code || `playimdb-sub-${idx}`,
            url: s.url,
            lang: s.lang || 'eng'
          }))
      : [];

    return urls
      .filter((u) => isSafePublicUrl(u))
      .map((streamUrl, idx) => ({
        name: `PlayIMDb ${quality === 'Auto' ? '1080p' : quality}`,
        title: `${ctx.title} — Server ${idx + 1} [${langLabel}]`,
        url: streamUrl,
        quality: quality === 'Auto' ? '1080p' : quality,
        codecs,
        provider: 'PlayIMDb',
        subtitles,
        headers: HEADERS,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: { request: HEADERS }
        }
      }));
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
