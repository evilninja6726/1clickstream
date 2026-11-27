'use strict';

const cheerio = require('cheerio');
const { URL } = require('url');
const { RedisCache } = require('../utils/redisCache');
const { getProviderDomain } = require('../utils/domainResolver');
const {
  createProxiedSession,
  validateStreamUrl,
  isSafePublicUrl
} = require('../utils/httpClient');
const { resolveShortenerToDirectCdn } = require('../utils/cloudExtractors');
const {
  detectQualityLabel,
  extractCodecDetails,
  parseSizeToBytes
} = require('../utils/decoders');

const cache = new RedisCache('uhdmovies');

function debugLog(...args) {
  if (
    process.env.UHDMOVIES_DEBUG === 'true' ||
    process.env.DEBUG === 'true'
  ) {
    console.log('[UHDMovies]', ...args);
  }
}

/**
 * Walks backwards up to 5 HTML sibling tags (`prev()`) to read quality/codec headers
 * (`4K | HDR | DV | IMAX | BluRay`, DeepWiki Page 4.2).
 */
function findBackwardQualityHeader($, el) {
  let cursor = $(el).closest('p, div');
  for (let step = 0; step < 5; step++) {
    const prev = cursor.prev();
    if (!prev || prev.length === 0) break;
    const txt = prev.text().replace(/\s+/g, ' ').trim();
    if (/2160p|1080p|720p|4k|uhd|bluray|web-dl|remux|hevc/i.test(txt)) {
      return txt;
    }
    cursor = prev;
  }
  return $(el).closest('p, div').text().replace(/\s+/g, ' ').trim();
}

/**
 * UHDMovies 4K/HDR/Remux Scraper Provider (DeepWiki Page 4.2).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({
    proxyUrl: process.env.UHDMOVIES_PROXY_URL || ''
  });
  const baseDomain = await getProviderDomain('uhdmovies');
  const searchCacheKey = `search_${ctx.type}_${ctx.tmdbId}${
    ctx.type === 'series' && ctx.season ? `_s${ctx.season}` : ''
  }`;

  try {
    let postUrl = await cache.getFromCache(searchCacheKey, 'search');
    if (!postUrl) {
      const query =
        ctx.type === 'series' && ctx.season
          ? `${ctx.title} Season ${ctx.season}`
          : `${ctx.title} ${ctx.type === 'movie' && ctx.year ? ctx.year : ''}`.trim();
      const searchUrl = `${baseDomain}/?s=${encodeURIComponent(query)}`;
      debugLog('Searching:', searchUrl);

      const res = await session.get(searchUrl);
      const $ = cheerio.load(String(res.data || ''));
      const targetYear = String(ctx.year || '');
      const lowerTitle = ctx.title.toLowerCase();

      $('.box-inner-p a[href], article a[href], .entry-title a[href], h1 a[href], h2 a[href]').each((_i, a) => {
        if (postUrl) return;
        const text = $(a).text().trim();
        const href = $(a).attr('href');
        if (!href || !text.toLowerCase().includes(lowerTitle)) return;
        if (ctx.type === 'movie' && targetYear && !text.includes(targetYear)) {
          return;
        }
        if (ctx.type === 'series' && ctx.season) {
          const wantS = new RegExp(`(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`, 'i');
          if (/season\s*\d+|\bs\d{1,2}\b/i.test(text) && !wantS.test(text)) {
            return;
          }
        }
        try {
          const candidate = new URL(href, baseDomain).toString();
          if (isSafePublicUrl(candidate)) postUrl = candidate;
        } catch (_e) {}
      });

      if (!postUrl) return [];
      await cache.saveToCache(searchCacheKey, postUrl, 'search', null, 86400);
    }

    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));
    const rawLinks = [];

    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      // Stateful season-block tracker (`inTargetSeason`) per DeepWiki Page 4.2
      let inTargetSeason = false;
      const wantSeasonRe = new RegExp(
        `(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`,
        'i'
      );
      const anySeasonRe = /(?:season\s*\d+|\bs\d{1,2}\b)/i;
      const wantEpRe = new RegExp(
        `(?:episode\\s*0*${ctx.episode}\\b|\\be0*${ctx.episode}\\b)`,
        'i'
      );

      $('.entry-content')
        .children()
        .each((_i, block) => {
          const text = $(block).text().replace(/\s+/g, ' ').trim();
          if (/^h[1-5]$/i.test(block.tagName || '') || anySeasonRe.test(text)) {
            if (wantSeasonRe.test(text)) {
              inTargetSeason = true;
            } else if (anySeasonRe.test(text) && !wantEpRe.test(text)) {
              inTargetSeason = false;
            }
          }
          if (!inTargetSeason) return;

          $(block)
            .find('a[href]')
            .each((_j, a) => {
              const btnText = $(a).text().trim();
              const href = $(a).attr('href');
              if (href && wantEpRe.test(btnText)) {
                const header = findBackwardQualityHeader($, a);
                rawLinks.push({ href, header });
              }
            });
        });
    } else {
      $('.entry-content a[href]').each((_i, a) => {
        const href = $(a).attr('href') || '';
        if (
          !/unblockedgames|examzculture|\?sid=|driveseed|driveleech|tech\./i.test(
            href
          )
        ) {
          return;
        }
        const header = findBackwardQualityHeader($, a);
        // Filter multi-movie collection posts by targetYear
        if (
          ctx.year &&
          /\b(19|20)\d{2}\b/.test(header) &&
          !header.includes(String(ctx.year))
        ) {
          return;
        }
        rawLinks.push({ href, header });
      });
    }

    const resolved = await Promise.allSettled(
      rawLinks.slice(0, 8).map(async (item) => {
        const fullShort = new URL(item.href, postUrl).toString();
        const directUrl = await resolveShortenerToDirectCdn(
          fullShort,
          session,
          async (u) => (await validateStreamUrl(u)).valid
        );
        if (!directUrl) return null;

        const quality = detectQualityLabel(item.header);
        const codecs = extractCodecDetails(item.header);
        const sizeMatch = item.header.match(/([\d.]+\s*(?:GB|MB))/i);
        const sizeStr = sizeMatch ? sizeMatch[1] : '';

        return {
          name: `UHDMovies ${quality}`,
          title: `${item.header.slice(0, 120)}${sizeStr ? `\n📦 ${sizeStr}` : ''}`,
          url: directUrl,
          quality,
          codecs,
          size: sizeStr,
          sizeBytes: parseSizeToBytes(sizeStr),
          provider: 'UHDMovies',
          behaviorHints: { notWebReady: true }
        };
      })
    );

    return resolved
      .filter((r) => r.status === 'fulfilled' && r.value)
      .map((r) => r.value);
  } catch (err) {
    debugLog('Error:', err.message);
    return [];
  }
}

module.exports = { getStreams, findBackwardQualityHeader };
