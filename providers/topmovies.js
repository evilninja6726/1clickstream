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

const cache = new RedisCache('topmovies');

/**
 * TopMovies Movies-Only Scraper Provider (DeepWiki Page 4.2):
 * Parses `<h3>` download sections -> unwraps `leechpro.blog` timed-content boxes ->
 * 6-step SID -> Driveleech 4-button waterfall.
 */
async function getStreams(ctx) {
  // Movies only per DeepWiki Page 4.2
  if (!ctx || !ctx.title || ctx.type === 'series') {
    return [];
  }

  const session = createProxiedSession({
    proxyUrl: process.env.TOPMOVIES_PROXY_URL || ''
  });

  try {
    const baseDomain = await getProviderDomain('topmovies');
    const searchKey = `search_movie_${ctx.tmdbId}`;
    let postUrl = await cache.getFromCache(searchKey, 'search');

    if (!postUrl) {
      const query = `${ctx.title} ${ctx.year || ''}`.trim();
      const res = await session.get(`${baseDomain}/?s=${encodeURIComponent(query)}`);
      const $ = cheerio.load(String(res.data || ''));
      const lower = ctx.title.toLowerCase();

      $('article a[href], h2.title a[href]').each((_i, a) => {
        if (postUrl) return;
        const txt = $(a).text().trim();
        const href = $(a).attr('href');
        if (!href || !txt.toLowerCase().includes(lower)) return;
        if (ctx.year && !txt.includes(String(ctx.year))) return;
        try {
          const full = new URL(href, baseDomain).toString();
          if (isSafePublicUrl(full)) postUrl = full;
        } catch (_e) {}
      });

      if (!postUrl) return [];
      await cache.saveToCache(searchKey, postUrl, 'search', null, 86400);
    }

    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));
    const rawItems = [];

    $('h3').each((_i, h3) => {
      const header = $(h3).text().replace(/\s+/g, ' ').trim();
      if (!/2160p|1080p|720p|480p|4k/i.test(header)) return;

      const linkEl = $(h3).next('p, div').find('a[href]').first();
      const href = linkEl.attr('href');
      if (href) {
        rawItems.push({ href, header });
      }
    });

    const settled = await Promise.allSettled(
      rawItems.slice(0, 8).map(async (item) => {
        const fullUrl = new URL(item.href, postUrl).toString();
        const directUrl = await resolveShortenerToDirectCdn(
          fullUrl,
          session,
          async (u) => (await validateStreamUrl(u)).valid
        );
        if (!directUrl) return null;

        const quality = detectQualityLabel(item.header);
        const codecs = extractCodecDetails(item.header);
        const sizeMatch = item.header.match(/([\d.]+\s*(?:GB|MB))/i);
        const sizeStr = sizeMatch ? sizeMatch[1] : '';

        return {
          name: `TopMovies ${quality}`,
          title: `${item.header.slice(0, 120)}${sizeStr ? `\n📦 ${sizeStr}` : ''}`,
          url: directUrl,
          quality,
          codecs,
          size: sizeStr,
          sizeBytes: parseSizeToBytes(sizeStr),
          provider: 'TopMovies',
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
