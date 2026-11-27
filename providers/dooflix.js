'use strict';

const axios = require('axios');
const { isSafePublicUrl } = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

const BASE_API = 'https://panel.watchkaroabhi.com';
const DOOFLIX_KEY =
  process.env.DOOFLIX_API_KEY || 'qNhKLJiZVyoKdi9NCQGz8CIGrpUijujE';
const STREAM_REFERER = 'https://molop.art/';
const HEADERS = {
  'X-Package-Name': 'com.king.moja',
  'User-Agent': 'dooflix',
  'X-App-Version': '305'
};

/**
 * DooFlix Direct TMDB API Provider (English & Hindi).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.tmdbId) return [];

  const requestUrl =
    ctx.type === 'series'
      ? `${BASE_API}/api/3/tv/${encodeURIComponent(
          ctx.tmdbId
        )}/season/${Number(ctx.season || 1)}/episode/${Number(
          ctx.episode || 1
        )}/links?api_key=${encodeURIComponent(DOOFLIX_KEY)}`
      : `${BASE_API}/api/3/movie/${encodeURIComponent(
          ctx.tmdbId
        )}/links?api_key=${encodeURIComponent(DOOFLIX_KEY)}`;

  try {
    const res = await axios.get(requestUrl, {
      timeout: 9000,
      headers: HEADERS
    });
    const links = (res.data && res.data.links) || [];
    if (!Array.isArray(links) || links.length === 0) return [];

    const settled = await Promise.allSettled(
      links.slice(0, 6).map(async (linkObj) => {
        if (!linkObj || !isSafePublicUrl(linkObj.url)) return null;
        const hop = await axios.get(linkObj.url, {
          timeout: 6000,
          maxRedirects: 0,
          validateStatus: (s) => s >= 200 && s < 400,
          headers: {
            Referer: STREAM_REFERER,
            'User-Agent': HEADERS['User-Agent']
          }
        });
        const finalUrl =
          (hop.headers && hop.headers.location) || linkObj.url;
        if (!isSafePublicUrl(finalUrl)) return null;

        const quality = detectQualityLabel(linkObj.quality || linkObj.host || '1080p');
        return {
          name: `DooFlix ${quality}`,
          title: `${ctx.title} — ${linkObj.host || 'Direct Server'} [EN/HI]`,
          url: finalUrl,
          quality,
          codecs: ['H.264'],
          provider: 'DooFlix',
          headers: {
            Referer: STREAM_REFERER,
            'User-Agent': HEADERS['User-Agent']
          },
          behaviorHints: { notWebReady: true }
        };
      })
    );

    return settled
      .filter((r) => r.status === 'fulfilled' && r.value)
      .map((r) => r.value);
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
