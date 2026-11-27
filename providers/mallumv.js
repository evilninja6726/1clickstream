'use strict';

const { URL } = require('url');
const { createProxiedSession, isSafePublicUrl } = require('../utils/httpClient');
const { extractHubCloud, extractPixelDrain } = require('../utils/cloudExtractors');
const { detectQualityLabel } = require('../utils/decoders');

const BASE_URL = process.env.MALLUMV_BASE_URL || 'https://mallumv.gay';

/**
 * MalluMV South Indian & Hindi Direct Cloud Provider (Malayalam, Tamil, Telugu, Kannada, Hindi).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title || ctx.type === 'series') return [];

  const session = createProxiedSession();

  try {
    const searchRes = await session.get(
      `${BASE_URL}/search.php?q=${encodeURIComponent(ctx.title.trim())}`
    );
    const searchHtml = String(searchRes.data || '');
    if (searchHtml.includes('No Result Found')) return [];

    const pageMatches = [...searchHtml.matchAll(/<a href="(movie\/\d+\/[^"]+\.xhtml)">/gi)];
    if (pageMatches.length === 0) return [];

    const movieUrl = new URL(`/${pageMatches[0][1]}`, BASE_URL).toString();
    const movieRes = await session.get(movieUrl);
    const movieHtml = String(movieRes.data || '');

    const confirmLinks = [];
    for (const m of movieHtml.matchAll(/href="(\/confirm\/\d+\/\d+\/[^"]+\.xhtml)"[^>]*>([^<]*)</gi)) {
      confirmLinks.push({
        url: new URL(m[1], BASE_URL).toString(),
        label: m[2].trim() || ctx.title
      });
    }
    if (confirmLinks.length === 0) return [];

    const settled = await Promise.allSettled(
      confirmLinks.slice(0, 4).map(async (cItem) => {
        if (/\.zip\b/i.test(cItem.label)) return [];
        const confRes = await session.get(cItem.url);
        const confHtml = String(confRes.data || '');
        const internalMatch = confHtml.match(
          /href="(\/internal\/\d+\/\d+\/[^"]+\.xhtml)"/i
        );
        if (!internalMatch) return [];

        const internalUrl = new URL(internalMatch[1], BASE_URL).toString();
        const intRes = await session.get(internalUrl);
        const intHtml = String(intRes.data || '');

        const quality = detectQualityLabel(cItem.label);
        const out = [];

        const hcMatch = intHtml.match(/href=["'](https?:\/\/[^"']*hubcloud\.[^"']*)["']/i);
        if (hcMatch && isSafePublicUrl(hcMatch[1])) {
          const extracted = await extractHubCloud(hcMatch[1], session);
          for (const ex of extracted) {
            if (isSafePublicUrl(ex.url)) {
              out.push({
                name: `MalluMV ${quality === 'Auto' ? '1080p' : quality}`,
                title: `${cItem.label} [${ex.sourceType}]`,
                url: ex.url,
                quality: quality === 'Auto' ? '1080p' : quality,
                codecs: ['H.264'],
                provider: 'MalluMV',
                behaviorHints: { notWebReady: true }
              });
            }
          }
          return out;
        }

        const pdMatch = intHtml.match(/href=["'](https?:\/\/[^"']*pixeldrain\.[^"']*)["']/i);
        if (pdMatch) {
          const pd = extractPixelDrain(pdMatch[1]);
          if (pd) {
            out.push({
              name: `MalluMV ${quality === 'Auto' ? '1080p' : quality}`,
              title: `${cItem.label} [Pixeldrain]`,
              url: pd,
              quality: quality === 'Auto' ? '1080p' : quality,
              codecs: ['H.264'],
              provider: 'MalluMV',
              behaviorHints: { notWebReady: true }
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
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
