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
const {
  resolveShortenerToDirectCdn,
  cinematickitloadBypass
} = require('../utils/cloudExtractors');
const {
  detectQualityLabel,
  extractCodecDetails,
  parseSizeToBytes
} = require('../utils/decoders');

const cache = new RedisCache('dramadrip');

/**
 * DramaDrip Asian Drama & Movie Scraper Provider (DeepWiki Page 4.2):
 * Parses WordPress Gutenberg blocks (`h2.wp-block-heading`, `.su-spoiler-content`)
 * and unwraps `href.li`, `cinematickit`, and `modpro` safelinks into Driveseed streams.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({
    proxyUrl: process.env.DRAMADRIP_PROXY_URL || ''
  });

  try {
    const baseDomain = await getProviderDomain('dramadrip');
    const searchKey = `search_${ctx.type}_${ctx.tmdbId}`;
    let postUrl = await cache.getFromCache(searchKey, 'search');

    if (!postUrl) {
      const searchRes = await session.get(
        `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`
      );
      const $ = cheerio.load(String(searchRes.data || ''));
      const lower = ctx.title.toLowerCase();

      $('article a[href], h2.entry-title a[href]').each((_i, a) => {
        if (postUrl) return;
        const txt = $(a).text().trim();
        const href = $(a).attr('href');
        if (href && txt.toLowerCase().includes(lower)) {
          try {
            const full = new URL(href, baseDomain).toString();
            if (isSafePublicUrl(full)) postUrl = full;
          } catch (_e) {}
        }
      });

      if (!postUrl) return [];
      await cache.saveToCache(searchKey, postUrl, 'search', null, 86400);
    }

    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));
    const rawTargets = [];

    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      const wantSeasonRe = new RegExp(
        `(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`,
        'i'
      );

      $('h2.wp-block-heading, .su-spoiler').each((_i, block) => {
        const headingText = $(block).text().replace(/\s+/g, ' ').trim();
        if (!wantSeasonRe.test(headingText)) return;

        const scope = $(block).hasClass('su-spoiler')
          ? $(block).find('.su-spoiler-content')
          : $(block).nextUntil('h2.wp-block-heading');

        scope.find('a[href]').each((_j, a) => {
          const href = $(a).attr('href');
          const label = `${headingText} ${$(a).text().trim()}`;
          if (href && !/\.zip\b|batch/i.test(label)) {
            rawTargets.push({ href, label, needsEpisodeFilter: true });
          }
        });
      });
    } else {
      $(
        '.entry-content h2.wp-block-heading, .entry-content h3, .su-spoiler-content'
      ).each((_i, el) => {
        const headingText = $(el).text().replace(/\s+/g, ' ').trim();
        const nextScope = $(el).hasClass('su-spoiler-content')
          ? $(el)
          : $(el).next('p, div, .wp-block-buttons');
        nextScope.find('a[href]').each((_j, a) => {
          const href = $(a).attr('href');
          if (href) {
            rawTargets.push({
              href,
              label: `${headingText} ${$(a).text().trim()}`,
              needsEpisodeFilter: false
            });
          }
        });
      });
    }

    const candidateLinks = [];
    for (const item of rawTargets.slice(0, 6)) {
      const full = new URL(item.href, postUrl).toString();
      if (item.needsEpisodeFilter) {
        const epUrls = await cinematickitloadBypass(full, session, ctx.episode);
        for (const epUrl of epUrls) {
          candidateLinks.push({ url: epUrl, label: item.label });
        }
      } else {
        candidateLinks.push({ url: full, label: item.label });
      }
    }

    const settled = await Promise.allSettled(
      candidateLinks.slice(0, 8).map(async (c) => {
        const directUrl = await resolveShortenerToDirectCdn(
          c.url,
          session,
          async (u) => (await validateStreamUrl(u)).valid
        );
        if (!directUrl) return null;

        const quality = detectQualityLabel(c.label);
        const codecs = extractCodecDetails(c.label);
        const sizeMatch = c.label.match(/([\d.]+\s*(?:GB|MB))/i);
        const sizeStr = sizeMatch ? sizeMatch[1] : '';

        return {
          name: `DramaDrip ${quality}`,
          title: `${c.label.slice(0, 120)}${sizeStr ? `\n📦 ${sizeStr}` : ''}`,
          url: directUrl,
          quality,
          codecs,
          size: sizeStr,
          sizeBytes: parseSizeToBytes(sizeStr),
          provider: 'DramaDrip',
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
