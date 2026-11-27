'use strict';

const cheerio = require('cheerio');
const stringSimilarity = require('string-similarity');
const { URL } = require('url');
const { RedisCache } = require('../utils/redisCache');
const { getProviderDomain } = require('../utils/domainResolver');
const { createProxiedSession, isSafePublicUrl } = require('../utils/httpClient');
const { loadExtractor } = require('../utils/cloudExtractors');
const {
  detectQualityLabel,
  extractCodecDetails,
  parseSizeToBytes
} = require('../utils/decoders');

const cache = new RedisCache('moviesdrive');
const MAX_SEARCH_PAGES = 7;

const HOST_PRIORITY = {
  HubCloud: 1,
  GDFlix: 2,
  Pixeldrain: 3,
  GDLink: 4
};

function debugLog(...args) {
  if (
    process.env.MOVIESDRIVE_DEBUG === 'true' ||
    process.env.DEBUG === 'true'
  ) {
    console.log('[MoviesDrive]', ...args);
  }
}

/**
 * Matches all 3 episode naming conventions on MoviesDrive (DeepWiki Page 4.3):
 * 1. `S01E05`
 * 2. `Season 1 Episode 5`
 * 3. `1x05`
 */
function matchesEpisodePattern(text, season, episode) {
  const s = Number(season);
  const e = Number(episode);
  if (!s || !e) return false;
  const patterns = [
    new RegExp(`\\bs0*${s}[\\s._-]*e0*${e}\\b`, 'i'),
    new RegExp(`season\\s*0*${s}\\s*(?:[-–·]\\s*)?episode\\s*0*${e}\\b`, 'i'),
    new RegExp(`\\b0*${s}x0*${e}\\b`, 'i'),
    new RegExp(`\\b(?:ep|episode)\\s*0*${e}\\b`, 'i')
  ];
  return patterns.some((re) => re.test(String(text || '')));
}

function scoreTitleSimilarity(queryTitle, candidateTitle) {
  const clean = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  return Math.round(
    stringSimilarity.compareTwoStrings(clean(queryTitle), clean(candidateTitle)) *
      100
  );
}

/**
 * MoviesDrive Multi-Page Scraper Provider (DeepWiki Page 4.3):
 * Paginates up to 7 search pages, handles 3 episode formats, extracts HubCloud
 * (skipping broken `10Gbps` links + capturing BuzzServer `hx-redirect`), GDFlix,
 * and Pixeldrain, caching permanently in `RedisCache`.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession();

  try {
    const baseDomain = await getProviderDomain('moviesdrive');
    const searchCacheKey = `search_v2_${ctx.type}_${ctx.imdbId || ctx.title.toLowerCase()}`;
    let matchedPostUrl = await cache.getFromCache(searchCacheKey, 'search');

    if (!matchedPostUrl) {
      let bestScore = 0;

      // 1. Modern MoviesDrive JSON Search API (`/search.php?q=...&page=1`) with exact IMDb ID matching
      try {
        const apiRes = await session.get(
          `${baseDomain}/search.php?q=${encodeURIComponent(ctx.title)}&page=1`,
          { headers: { Referer: `${baseDomain}/` }, timeout: 5000 }
        );
        const parsed =
          typeof apiRes.data === 'string' ? JSON.parse(apiRes.data) : apiRes.data;
        const hits = (parsed && parsed.hits) || [];

        for (const h of hits) {
          const doc = (h && h.document) || {};
          const permalink = String(doc.permalink || '');
          const postTitle = String(doc.post_title || '');
          if (!permalink) continue;

          const pathOnly = new URL(permalink, baseDomain).pathname;
          const candidateUrl = new URL(pathOnly, baseDomain).toString();
          if (!isSafePublicUrl(candidateUrl)) continue;

          if (ctx.imdbId && doc.imdb_id && doc.imdb_id === ctx.imdbId) {
            matchedPostUrl = candidateUrl;
            bestScore = 200;
            break;
          }

          const score = scoreTitleSimilarity(ctx.title, postTitle);
          const yearBonus =
            ctx.year && postTitle.includes(String(ctx.year)) ? 15 : 0;
          const total = score + yearBonus;
          if (total > bestScore && score >= 45) {
            bestScore = total;
            matchedPostUrl = candidateUrl;
          }
        }
      } catch (_e) {
        // Fall through to HTML pagination fallback
      }

      // 2. Legacy HTML Pagination Fallback
      if (!matchedPostUrl) {
        for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
          const searchUrl =
            page === 1
              ? `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`
              : `${baseDomain}/page/${page}/?s=${encodeURIComponent(ctx.title)}`;
          debugLog('Searching page', page, searchUrl);

          let res;
          try {
            res = await session.get(searchUrl);
          } catch (_e) {
            break;
          }

          const $ = cheerio.load(String(res.data || ''));
          const cards = $('article a[href], .thumb a[href], h2.entry-title a[href]');
          if (cards.length === 0) break;

          cards.each((_i, a) => {
            const text = $(a).attr('title') || $(a).text().trim();
            const href = $(a).attr('href');
            if (!href || !text) return;

            const score = scoreTitleSimilarity(ctx.title, text);
            const yearBonus =
              ctx.year && text.includes(String(ctx.year)) ? 15 : 0;
            const total = score + yearBonus;

            if (total > bestScore && score >= 45) {
              try {
                const full = new URL(href, baseDomain).toString();
                if (isSafePublicUrl(full)) {
                  bestScore = total;
                  matchedPostUrl = full;
                }
              } catch (_e) {}
            }
          });

          if (bestScore >= 85) break;
        }
      }

      if (!matchedPostUrl) return [];
      await cache.saveToCache(searchCacheKey, matchedPostUrl, 'search');
    }

    const epSuffix =
      ctx.type === 'series' && ctx.season && ctx.episode
        ? `_S${ctx.season}E${ctx.episode}`
        : '';
    const dlCacheKey = `download_links_${Buffer.from(matchedPostUrl)
      .toString('base64url')
      .slice(0, 48)}${epSuffix}`;

    let intermediateHostLinks = await cache.getFromCache(dlCacheKey, 'links');
    if (!Array.isArray(intermediateHostLinks)) {
      const postRes = await session.get(matchedPostUrl);
      const $ = cheerio.load(String(postRes.data || ''));
      const containerUrls = [];

      $('a[href]').each((_i, a) => {
        const href = $(a).attr('href') || '';
        if (/\/tag\//i.test(href)) return;
        const contextText = `${$(a).closest('p, h4, h5').prev().text()} ${$(a).text()}`;
        if (!/mdrive|hubcloud|gdflix|gdlink|pixeldrain/i.test(href)) return;

        if (ctx.type === 'series' && ctx.season) {
          const sRe = new RegExp(
            `(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`,
            'i'
          );
          if (!sRe.test(contextText) && /season\s*\d+/i.test(contextText)) {
            return;
          }
        }
        try {
          const resolved = new URL(href, matchedPostUrl).toString();
          if (isSafePublicUrl(resolved)) {
            containerUrls.push({ url: resolved, label: contextText.trim() });
          }
        } catch (_e) {}
      });

      // Prioritize highest resolutions (4K / 1080p) first
      const qScore = (txt) =>
        /2160p|\b4k\b/i.test(txt) ? 4 : /1080p/i.test(txt) ? 3 : /720p/i.test(txt) ? 2 : 1;
      containerUrls.sort((a, b) => qScore(b.label) - qScore(a.label));

      intermediateHostLinks = [];
      for (const item of containerUrls.slice(0, 5)) {
        if (/mdrive|archives/i.test(item.url)) {
          try {
            const subRes = await session.get(item.url);
            const $sub = cheerio.load(String(subRes.data || ''));
            $sub('a[href]').each((_j, a) => {
              const h = $sub(a).attr('href') || '';
              const blockTxt = `${$sub(a).closest('h5, p, div').prev().text()} ${$sub(
                a
              ).text()}`;
              if (
                ctx.type === 'series' &&
                ctx.season &&
                ctx.episode &&
                !matchesEpisodePattern(blockTxt, ctx.season, ctx.episode)
              ) {
                return;
              }
              if (/hubcloud|gdflix|gdlink|pixeldrain/i.test(h)) {
                const full = new URL(h, item.url).toString();
                if (isSafePublicUrl(full)) {
                  intermediateHostLinks.push({
                    url: full,
                    label: `${item.label} ${blockTxt}`.trim()
                  });
                }
              }
            });
          } catch (_e) {}
        } else {
          intermediateHostLinks.push(item);
        }
      }

      if (intermediateHostLinks.length > 0) {
        await cache.saveToCache(dlCacheKey, intermediateHostLinks, 'links');
      }
    }

    const streams = [];
    const settled = await Promise.allSettled(
      intermediateHostLinks.slice(0, 8).map(async (hostItem) => {
        const extracted = await loadExtractor(hostItem.url, session, {
          skip10Gbps: false
        });
        return extracted.map((ex) => {
          const quality = detectQualityLabel(hostItem.label);
          const codecs = extractCodecDetails(hostItem.label);
          const sizeMatch = hostItem.label.match(/([\d.]+\s*(?:GB|MB))/i);
          const sizeStr = sizeMatch ? sizeMatch[1] : '';

          return {
            name: `MoviesDrive ${quality}`,
            title: `${hostItem.label.slice(0, 110)} [${ex.host}]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: ex.url,
            quality,
            codecs,
            size: sizeStr,
            sizeBytes: parseSizeToBytes(sizeStr),
            host: ex.host,
            provider: 'MoviesDrive',
            behaviorHints: { notWebReady: true }
          };
        });
      })
    );

    for (const r of settled) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        streams.push(...r.value);
      }
    }

    streams.sort((a, b) => {
      const qOrder = { '2160p': 4, '1080p': 3, '720p': 2, '480p': 1 };
      const qDiff = (qOrder[b.quality] || 0) - (qOrder[a.quality] || 0);
      if (qDiff !== 0) return qDiff;
      return (HOST_PRIORITY[a.host] || 99) - (HOST_PRIORITY[b.host] || 99);
    });

    return streams;
  } catch (err) {
    debugLog('Error:', err.message);
    return [];
  }
}

module.exports = { getStreams, matchesEpisodePattern };
