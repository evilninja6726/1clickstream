'use strict';

const cheerio = require('cheerio');
const stringSimilarity = require('string-similarity');
const { URL } = require('url');
const { RedisCache } = require('../utils/redisCache');
const { getProviderDomain } = require('../utils/domainResolver');
const {
  createProxiedSession,
  validateStreamUrl,
  isSafePublicUrl
} = require('../utils/httpClient');
const {
  extractObfuscatedRedirectFromHtml,
  detectQualityLabel,
  extractCodecDetails,
  formatBytes,
  parseSizeToBytes
} = require('../utils/decoders');
const { loadExtractor } = require('../utils/cloudExtractors');

const cache = new RedisCache('hdhub4u');

const PINGORA_SEARCH_API =
  'https://search.pingora.fyi/collections/post/documents/search';

function matchesEpisodeOrRange(text, season, episode) {
  const ep = Number(episode);
  const s = Number(season);
  if (!ep) return true;

  const directRe = new RegExp(
    `(?:episode|ep)\\s*0*${ep}\\b|\\bs0*${s}[\\s._-]*e0*${ep}\\b`,
    'i'
  );
  if (directRe.test(text)) return true;

  const rangeMatch = text.match(/episode\s*0*(\d+)\s*[-–to]+\s*0*(\d+)/i);
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    if (ep >= start && ep <= end) return true;
  }
  return false;
}
const SEARCH_CARD_SELECTORS = [
  'ul.recent-movies li.thumb a[href]',
  '.movie-grid .movie-card a[href]',
  'article.post h2 a[href]',
  'main a[href*="-full-movie"], main a[href*="-season-"]'
];

function debugLog(...args) {
  if (
    process.env.HDHUB4U_DEBUG === 'true' ||
    process.env.DEBUG === 'true'
  ) {
    console.log('[HDHub4u]', ...args);
  }
}

/**
 * HDHub4u Scraper Provider (DeepWiki Page 4.3):
 * Uses `ctx.title` + `ctx.year` directly from `addon.js`, tries 4 CSS layouts,
 * matches with `string-similarity > 0.3`, decodes 5-layer ROT13+Base64 redirects,
 * dispatches via 8-way `loadExtractor`, runs 5s `HEAD` verification + `Content-Disposition`
 * filename extraction, groups by `{quality}_{sourceType}`, ranks `10Gbps` then size,
 * and caches permanently under `hdhub4u_final_v2_...`.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const finalCacheKey = `hdhub4u_final_v2_${ctx.type}_${ctx.tmdbId}${
    ctx.type === 'series' && ctx.season && ctx.episode
      ? `_s${ctx.season}_e${ctx.episode}`
      : ''
  }`;
  const cachedFinal = await cache.getFromCache(finalCacheKey, 'final');
  if (Array.isArray(cachedFinal) && cachedFinal.length > 0) {
    return cachedFinal;
  }

  const session = createProxiedSession({
    proxyUrl: process.env.HDHUB4U_PROXY_URL || ''
  });

  try {
    const baseDomain = await getProviderDomain('hdhub4u');
    let bestUrl = null;
    let bestScore = 0;

    // 1. Primary Typesense JSON Search (`search.pingora.fyi`) used by modern HDHub4u
    const pingoraQueries =
      ctx.type === 'series' && ctx.season
        ? [`${ctx.title} Season ${ctx.season}`, ctx.title]
        : [ctx.title];

    for (const q of pingoraQueries) {
      try {
        const pRes = await session.get(
          `${PINGORA_SEARCH_API}?q=${encodeURIComponent(q)}&query_by=post_title`,
          { headers: { Referer: `${baseDomain}/` }, timeout: 5000 }
        );
        const parsed =
          typeof pRes.data === 'string' ? JSON.parse(pRes.data) : pRes.data;
        const hits = (parsed && parsed.hits) || [];

        for (const h of hits) {
          const doc = (h && h.document) || {};
          const title = String(doc.post_title || '');
          const permalink = String(doc.permalink || '');
          if (!title || !permalink) continue;

          if (ctx.type === 'series' && ctx.season) {
            const wantS = new RegExp(
              `(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`,
              'i'
            );
            if (!wantS.test(title)) continue;
          } else if (ctx.type === 'movie' && /season\s*\d+|\bs\d{2}\b/i.test(title)) {
            continue;
          }

          const sim = stringSimilarity.compareTwoStrings(
            ctx.title.toLowerCase(),
            title.toLowerCase().slice(0, ctx.title.length + 12)
          );
          const containsBonus = title
            .toLowerCase()
            .includes(ctx.title.toLowerCase())
            ? 0.35
            : 0;
          const yearBonus =
            ctx.year && title.includes(String(ctx.year)) ? 0.2 : 0;
          const score = sim + containsBonus + yearBonus;

          if (score > bestScore && score >= 0.4) {
            const pathOnly = new URL(permalink, baseDomain).pathname;
            const rewritten = new URL(pathOnly, baseDomain).toString();
            if (isSafePublicUrl(rewritten)) {
              bestScore = score;
              bestUrl = rewritten;
            }
          }
        }
        if (bestUrl) break;
      } catch (_e) {
        // Fall through to HTML search fallback
      }
    }

    // 2. Legacy HTML Search Fallback
    if (!bestUrl) {
      const searchRes = await session.get(
        `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`
      );
      const $ = cheerio.load(String(searchRes.data || ''));

      for (const selector of SEARCH_CARD_SELECTORS) {
        const els = $(selector);
        if (els.length === 0) continue;

        els.each((_i, a) => {
          const text = $(a).attr('title') || $(a).text().trim();
          const href = $(a).attr('href');
          if (!href || !text) return;

          const sim = stringSimilarity.compareTwoStrings(
            ctx.title.toLowerCase(),
            text.toLowerCase()
          );
          const yearMatch =
            !ctx.year || text.includes(String(ctx.year)) ? 0.15 : 0;
          const score = sim + yearMatch;

          if (sim > 0.3 && score > bestScore) {
            try {
              const full = new URL(href, baseDomain).toString();
              if (isSafePublicUrl(full)) {
                bestScore = score;
                bestUrl = full;
              }
            } catch (_e) {}
          }
        });

        if (bestUrl) break;
      }
    }

    if (!bestUrl) return [];

    const detailRes = await session.get(bestUrl);
    const $page = cheerio.load(String(detailRes.data || ''));
    const rawLinks = [];

    $page('.entry-content a[href], main a[href]').each((_i, a) => {
      const href = $page(a).attr('href') || '';
      const anchorText = $page(a).text().replace(/\s+/g, ' ').trim();
      const parentText = $page(a).parent().text().replace(/\s+/g, ' ').trim();
      const prevText = $page(a).closest('h3, h4, p').prev().text().replace(/\s+/g, ' ').trim();
      const contextText = `${prevText} ${parentText} ${anchorText}`.trim();

      if (href.toLowerCase().includes('linkrit')) return;
      if (/genres:|avoid fake|toggle category/i.test(parentText)) return;
      if (/hdhub4u\./i.test(anchorText)) return;
      if (
        !/hubcloud|hubdrive|hubcdn|hblinks|hubstream|pixeldrain|streamtape|\?id=|tech\./i.test(
          href
        )
      ) {
        return;
      }

      if (
        ctx.type === 'series' &&
        ctx.season &&
        ctx.episode &&
        !matchesEpisodeOrRange(contextText, ctx.season, ctx.episode)
      ) {
        return;
      }

      try {
        const full = new URL(href, bestUrl).toString();
        if (isSafePublicUrl(full)) {
          rawLinks.push({ url: full, label: contextText });
        }
      } catch (_e) {}
    });

    const verifiedGroups = new Map();

    await Promise.allSettled(
      rawLinks.slice(0, 6).map(async (item) => {
        let targetHostUrl = item.url;
        if (/\?id=|tech\.|redirect/i.test(targetHostUrl)) {
          const redirRes = await session.get(targetHostUrl);
          const decoded = extractObfuscatedRedirectFromHtml(
            String(redirRes.data || '')
          );
          if (decoded) targetHostUrl = decoded;
        }

        const extracted = await loadExtractor(targetHostUrl, session, {
          skip10Gbps: false,
          episode: ctx.episode
        });

        for (const ex of extracted) {
          const alreadyTrustedCdn =
            /googleusercontent\.com|pixeldrain\.com/i.test(ex.url);
          const headCheck = alreadyTrustedCdn
            ? { valid: true, sizeBytes: 0, filename: null }
            : await validateStreamUrl(ex.url, { timeoutMs: 3500 });
          if (!headCheck.valid) continue;

          const displayTitle = headCheck.filename || item.label;
          const quality = detectQualityLabel(displayTitle);
          const codecs = extractCodecDetails(displayTitle);
          const sizeBytes =
            headCheck.sizeBytes || parseSizeToBytes(item.label);
          const sizeStr = formatBytes(sizeBytes);

          const groupKey = `${quality}_${ex.sourceType}`;
          const candidate = {
            name: `HDHub4u ${quality}`,
            title: `${displayTitle.slice(0, 120)} [${ex.sourceType}]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: ex.url,
            quality,
            codecs,
            size: sizeStr,
            sizeBytes,
            sourceType: ex.sourceType,
            provider: 'HDHub4u',
            behaviorHints: { notWebReady: true }
          };

          const existing = verifiedGroups.get(groupKey);
          if (
            !existing ||
            (candidate.sourceType === '10Gbps' &&
              existing.sourceType !== '10Gbps') ||
            candidate.sizeBytes > existing.sizeBytes
          ) {
            verifiedGroups.set(groupKey, candidate);
          }
        }
      })
    );

    const finalStreams = Array.from(verifiedGroups.values());
    if (finalStreams.length > 0) {
      await cache.saveToCache(finalCacheKey, finalStreams, 'final');
    }
    return finalStreams;
  } catch (err) {
    debugLog('Error:', err.message);
    return [];
  }
}

module.exports = { getStreams };
