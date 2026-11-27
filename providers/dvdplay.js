'use strict';

const { URL } = require('url');
const { createProxiedSession, isSafePublicUrl } = require('../utils/httpClient');
const { extractHubCloud } = require('../utils/cloudExtractors');
const { detectQualityLabel } = require('../utils/decoders');

const BASE_URL = process.env.DVDPLAY_BASE_URL || 'https://dvdplay.cv';

/**
 * DVDPlay Regional Direct Cloud Provider (Malayalam, Tamil, Hindi via HubCloud / Pixeldrain).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession();

  try {
    const plusQuery = ctx.title.trim().replace(/\s+/g, '+');
    const searchRes = await session.get(`${BASE_URL}/search.php?q=${plusQuery}`);
    const searchHtml = String(searchRes.data || '');

    const pageMatches = [...searchHtml.matchAll(/<a href="([^"]+)"[^>]*>\s*<p class="home">/gi)];
    if (pageMatches.length === 0) return [];

    const moviePageUrl = new URL(pageMatches[0][1], BASE_URL).toString();
    if (!isSafePublicUrl(moviePageUrl)) return [];

    const detailRes = await session.get(moviePageUrl);
    const detailHtml = String(detailRes.data || '');
    const dlMatches = [...detailHtml.matchAll(/href="(\/download\/file\/[^"]+)"/gi)];
    if (dlMatches.length === 0) return [];

    const streams = [];
    const settled = await Promise.allSettled(
      dlMatches.slice(0, 4).map(async (m) => {
        const dlPageUrl = new URL(m[1], BASE_URL).toString();
        const dlRes = await session.get(dlPageUrl);
        const dlHtml = String(dlRes.data || '');
        const hcMatches = [...dlHtml.matchAll(/href=["'](https?:\/\/hubcloud\.[^"']+)["']/gi)];

        const out = [];
        for (const hc of hcMatches.slice(0, 3)) {
          const extracted = await extractHubCloud(hc[1], session);
          for (const item of extracted) {
            if (!isSafePublicUrl(item.url)) continue;
            const quality = detectQualityLabel(dlHtml);
            out.push({
              name: `DVDPlay ${quality === 'Auto' ? '1080p' : quality}`,
              title: `${ctx.title} — ${item.sourceType} [Malayalam / Tamil / Hindi]`,
              url: item.url,
              quality: quality === 'Auto' ? '1080p' : quality,
              codecs: ['H.264'],
              provider: 'DVDPlay',
              behaviorHints: { notWebReady: true }
            });
          }
        }
        return out;
      })
    );

    for (const r of settled) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        streams.push(...r.value);
      }
    }
    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
