'use strict';

const cheerio = require('cheerio');
const levenshtein = require('fast-levenshtein');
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
  parseSizeToBytes
} = require('../utils/decoders');
const { loadExtractor } = require('../utils/cloudExtractors');

const cache = new RedisCache('4khdhub');

const TTL_SEARCH_SEC = 86400; // 1 day
const TTL_REDIRECT_SEC = 259200; // 3 days
const TTL_HUBCLOUD_SEC = 3600; // 1 hour

function normalizeForDistance(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\((19|20)\d{2}\)/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 3-Gate Search Card Validator (DeepWiki Page 4.3):
 * 1. Format (`Movies` vs `Series`)
 * 2. Release year (`±1` year tolerance)
 * 3. `fast-levenshtein` edit distance `< 5`
 */
function matches4kHdHubCard(card, ctx) {
  const wantFormat = ctx.type === 'series' ? 'series' : 'movies';
  if (card.format && !card.format.toLowerCase().includes(wantFormat)) {
    return false;
  }

  if (ctx.year && card.year) {
    const diff = Math.abs(Number(ctx.year) - Number(card.year));
    if (Number.isFinite(diff) && diff > 1) {
      return false;
    }
  }

  const normWant = normalizeForDistance(ctx.title);
  const normCard = normalizeForDistance(card.title);
  if (normWant && normCard.startsWith(`${normWant} `) && ctx.year && card.year) {
    return true;
  }
  const dist = levenshtein.get(normWant, normCard);
  return dist < 5;
}

/**
 * 4KHDHub Scraper Provider with tiered RedisCache (`1d` / `3d` / `1h`) and
 * 5-layer Base64+ROT13 redirect decoding (DeepWiki Page 4.3).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession();
  const skipHeadCheck =
    process.env.DISABLE_4KHDHUB_URL_VALIDATION !== 'false';

  try {
    const baseDomain = await getProviderDomain('4khdhub');
    const searchKey = `search_${ctx.type}_${ctx.tmdbId}`;
    const cachedSearch = await cache.getFromCache(searchKey, 'search');
    let targetPageUrl = cachedSearch && (cachedSearch.data || cachedSearch);

    if (!targetPageUrl) {
      const res = await session.get(
        `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`
      );
      const $ = cheerio.load(String(res.data || ''));

      $('.movie-card, article, .result-item').each((_i, cardEl) => {
        if (targetPageUrl) return;
        const rawHref =
          $(cardEl).attr('href') ||
          $(cardEl).find('a[href]').first().attr('href');
        const ariaTitle = ($(cardEl).attr('aria-label') || '')
          .replace(/\s*details$/i, '')
          .trim();
        const rawTitle =
          $(cardEl).find('.movie-card-title, .card-title, h3, h2').first().text().trim() ||
          ariaTitle ||
          $(cardEl).text().trim();
        const metaText = `${$(cardEl).text()} ${rawHref || ''}`;
        const format = /series|tv|season|-series-/i.test(metaText)
          ? 'Series'
          : 'Movies';
        const yearMatches = metaText.match(/\b((?:19|20)\d{2})\b/g) || [];
        const year = yearMatches.find((y) => y !== '2160' && y !== '1080') || '';

        if (rawHref && matches4kHdHubCard({ title: rawTitle, format, year }, ctx)) {
          try {
            const candidate = new URL(rawHref, baseDomain).toString();
            if (isSafePublicUrl(candidate)) targetPageUrl = candidate;
          } catch (_e) {}
        }
      });

      if (!targetPageUrl) return [];
      // Wrap in `{ data: result }` envelope per DeepWiki Page 5.2
      await cache.saveToCache(
        searchKey,
        { data: targetPageUrl },
        'search',
        null,
        TTL_SEARCH_SEC
      );
    }

    const detailRes = await session.get(targetPageUrl);
    const $ = cheerio.load(String(detailRes.data || ''));
    const rawDownloadButtons = [];

    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      const epTag = new RegExp(
        `\\bs0*${ctx.season}[\\s._-]*e0*${ctx.episode}\\b|season\\s*0*${ctx.season}[^a-z0-9]*(?:episode|ep)\\s*0*${ctx.episode}\\b`,
        'i'
      );
      const epItems = $('.episode-download-item');
      const containers = epItems.length > 0 ? epItems : $('.download-item');

      containers.each((_i, block) => {
        const fileTitle =
          $(block).find('.episode-file-title').text().replace(/\s+/g, ' ').trim() ||
          $(block).text().replace(/\s+/g, ' ').trim();
        if (!epTag.test(fileTitle)) return;

        const sizeBadge = $(block).find('.badge-size').text().trim();
        const header = sizeBadge && !fileTitle.includes(sizeBadge)
          ? `${fileTitle} ${sizeBadge}`
          : fileTitle;

        // Prefer HubCloud links first (HubDrive on the same block is a duplicate mirror of the same file)
        const linksInBlock = [];
        $(block)
          .find('a[href]')
          .each((_j, a) => {
            const href = $(a).attr('href');
            const btnTxt = $(a).text().trim();
            if (
              href &&
              /redirect|id=|hubcloud|hubdrive|tech\.|\?o=/i.test(href)
            ) {
              linksInBlock.push({
                href,
                header,
                priority: /hubcloud/i.test(btnTxt) ? 0 : 1
              });
            }
          });
        linksInBlock.sort((a, b) => a.priority - b.priority);
        if (linksInBlock.length > 0) {
          rawDownloadButtons.push(linksInBlock[0]);
        }
      });
    } else {
      const movieItems = $('.download-item');
      const containers = movieItems.length > 0 ? movieItems : $('.entry-content p');

      containers.each((_i, block) => {
        const header = $(block).text().replace(/\s+/g, ' ').trim();
        const linksInBlock = [];
        $(block)
          .find('a[href]')
          .each((_j, a) => {
            const href = $(a).attr('href');
            const btnTxt = $(a).text().trim();
            if (
              href &&
              /redirect|id=|hubcloud|hubdrive|tech\.|\?o=/i.test(href)
            ) {
              linksInBlock.push({
                href,
                header,
                priority: /hubcloud/i.test(btnTxt) ? 0 : 1
              });
            }
          });
        linksInBlock.sort((a, b) => a.priority - b.priority);
        if (linksInBlock.length > 0) {
          rawDownloadButtons.push(linksInBlock[0]);
        }
      });
    }

    const streams = [];
    const settled = await Promise.allSettled(
      rawDownloadButtons.slice(0, 8).map(async (btn) => {
        const fullRedirectUrl = new URL(btn.href, targetPageUrl).toString();
        const redirKey = `redir_${Buffer.from(fullRedirectUrl)
          .toString('base64url')
          .slice(0, 64)}`;

        let unlockedUrl = await cache.getFromCache(redirKey, 'redirect');
        if (!unlockedUrl) {
          if (/hubcloud|hubdrive/i.test(fullRedirectUrl)) {
            unlockedUrl = fullRedirectUrl;
          } else {
            const rRes = await session.get(fullRedirectUrl);
            unlockedUrl = extractObfuscatedRedirectFromHtml(String(rRes.data || ''));
          }
          if (unlockedUrl) {
            await cache.saveToCache(
              redirKey,
              unlockedUrl,
              'redirect',
              null,
              TTL_REDIRECT_SEC
            );
          }
        }
        if (!unlockedUrl) return [];

        const hcKey = `hc_v2_${Buffer.from(unlockedUrl)
          .toString('base64url')
          .slice(0, 64)}`;
        let extracted = await cache.getFromCache(hcKey, 'hubcloud');
        if (!extracted) {
          extracted = await loadExtractor(unlockedUrl, session);
          if (extracted.length > 0) {
            await cache.saveToCache(
              hcKey,
              extracted,
              'hubcloud',
              null,
              TTL_HUBCLOUD_SEC
            );
          }
        }

        const out = [];
        for (const item of extracted) {
          if (!skipHeadCheck) {
            const check = await validateStreamUrl(item.url);
            if (!check.valid) continue;
          }
          const quality = detectQualityLabel(btn.header);
          const codecs = extractCodecDetails(btn.header);
          const sizeMatch = btn.header.match(/([\d.]+\s*(?:GB|MB))/i);
          const sizeStr = sizeMatch ? sizeMatch[1] : '';

          out.push({
            name: `4KHDHub ${quality}`,
            title: `${btn.header.slice(0, 110)} [${item.sourceType}]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: item.url,
            quality,
            codecs,
            size: sizeStr,
            sizeBytes: parseSizeToBytes(sizeStr),
            provider: '4KHDHub',
            behaviorHints: { notWebReady: true }
          });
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

module.exports = { getStreams, matches4kHdHubCard };
