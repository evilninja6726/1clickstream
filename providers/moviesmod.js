'use strict';

const cheerio = require('cheerio');
const { URL } = require('url');
const { RedisCache } = require('../utils/redisCache');
const {
  DEFAULT_DOMAINS,
  getProviderDomain,
  verifyDomain
} = require('../utils/domainResolver');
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

const cache = new RedisCache('moviesmod');

function debugLog(...args) {
  if (
    process.env.MOVIESMOD_DEBUG === 'true' ||
    process.env.DEBUG === 'true'
  ) {
    console.log('[MoviesMod]', ...args);
  }
}

async function getVerifiedMoviesModDomain() {
  const candidate = await getProviderDomain('moviesmod');
  const alive = await verifyDomain(candidate, 2500);
  return alive ? candidate : DEFAULT_DOMAINS.moviesmod;
}

/**
 * MoviesMod Scraper Provider (DeepWiki Page 4.2):
 * Probes `verifyDomain()`, splits TV `<h3>` seasons from Movie `<h4>` qualities,
 * skips `.zip` batch packs, and unwraps `modrefer.in` / `modpro.blog` -> SID -> Driveseed.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({
    proxyUrl: process.env.MOVIESMOD_PROXY_URL || '',
    timeoutMs: 4500
  });

  try {
    const baseDomain = await getVerifiedMoviesModDomain();
    const searchKey = `search_${ctx.type}_${ctx.tmdbId}`;
    let postUrl = await cache.getFromCache(searchKey, 'search');

    if (!postUrl) {
      const searchUrl = `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`;
      debugLog('Searching:', searchUrl);
      const res = await session.get(searchUrl);
      const $ = cheerio.load(String(res.data || ''));
      const lower = ctx.title.toLowerCase();

      $('article a[href], h2.title a[href], .latestPost a[href]').each((_i, a) => {
        if (postUrl) return;
        const txt = $(a).text().trim();
        const href = $(a).attr('href');
        if (!href || !txt.toLowerCase().includes(lower)) return;
        if (ctx.type === 'movie' && ctx.year && !txt.includes(String(ctx.year))) {
          return;
        }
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
    const tasks = [];

    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      // TV seasons live under <h3> headings
      $('h3').each((_i, h3) => {
        const heading = $(h3).text().replace(/\s+/g, ' ').trim();
        if (
          !new RegExp(`(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`, 'i').test(
            heading
          )
        ) {
          return;
        }
        if (/\.zip\b|batch/i.test(heading)) return;

        const linkContainer = $(h3).nextUntil('h3');
        linkContainer.find('a[href]').each((_j, a) => {
          const btnText = $(a).text().trim();
          const href = $(a).attr('href');
          if (!href || /\.zip\b|batch/i.test(btnText)) return;
          tasks.push({ href, heading, isEpisodeList: true });
        });
      });
    } else {
      // Movie qualities live under <h4> headings
      $('h4').each((_i, h4) => {
        const heading = $(h4).text().replace(/\s+/g, ' ').trim();
        if (!/2160p|1080p|720p|480p|4k/i.test(heading) || /\.zip\b/i.test(heading)) {
          return;
        }
        const nextBlock = $(h4).next('p, div');
        nextBlock.find('a[href]').each((_j, a) => {
          const href = $(a).attr('href');
          if (href && !/\.zip\b/i.test($(a).text())) {
            tasks.push({ href, heading, isEpisodeList: false });
          }
        });
      });
    }

    const expandedLinks = [];
    for (const t of tasks.slice(0, 6)) {
      const fullHref = new URL(t.href, postUrl).toString();
      if (t.isEpisodeList) {
        const epLinks = await cinematickitloadBypass(
          fullHref,
          session,
          ctx.episode
        );
        for (const epUrl of epLinks) {
          expandedLinks.push({ url: epUrl, heading: t.heading });
        }
      } else {
        expandedLinks.push({ url: fullHref, heading: t.heading });
      }
    }

    const settled = await Promise.allSettled(
      expandedLinks.slice(0, 8).map(async (item) => {
        const directUrl = await resolveShortenerToDirectCdn(
          item.url,
          session,
          async (u) => (await validateStreamUrl(u)).valid
        );
        if (!directUrl) return null;

        const quality = detectQualityLabel(item.heading);
        const codecs = extractCodecDetails(item.heading);
        const sizeMatch = item.heading.match(/([\d.]+\s*(?:GB|MB))/i);
        const sizeStr = sizeMatch ? sizeMatch[1] : '';

        return {
          name: `MoviesMod ${quality}`,
          title: `${item.heading.slice(0, 120)}${sizeStr ? `\n📦 ${sizeStr}` : ''}`,
          url: directUrl,
          quality,
          codecs,
          size: sizeStr,
          sizeBytes: parseSizeToBytes(sizeStr),
          provider: 'MoviesMod',
          behaviorHints: { notWebReady: true }
        };
      })
    );

    return settled
      .filter((r) => r.status === 'fulfilled' && r.value)
      .map((r) => r.value);
  } catch (err) {
    debugLog('Error:', err.message);
    return [];
  }
}

module.exports = { getStreams };
