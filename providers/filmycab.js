'use strict';

const cheerio = require('cheerio');
const { URL } = require('url');
const { getProviderDomain } = require('../utils/domainResolver');
const { createProxiedSession, isSafePublicUrl } = require('../utils/httpClient');
const { loadExtractor } = require('../utils/cloudExtractors');
const {
  detectQualityLabel,
  extractCodecDetails,
  parseSizeToBytes
} = require('../utils/decoders');

/**
 * FilmyCab Bollywood, South Hindi-Dubbed & Dual-Audio Direct Cloud Provider.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession();

  try {
    const baseDomain = await getProviderDomain('filmycab');
    const searchRes = await session.get(
      `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`,
      { headers: { Referer: `${baseDomain}/` } }
    );
    const $s = cheerio.load(String(searchRes.data || ''));
    const lowerTitle = ctx.title.toLowerCase();
    let postUrl = null;

    $s('article a[href], h2 a[href], h3 a[href], a[href]').each((_i, a) => {
      if (postUrl) return;
      const href = $s(a).attr('href') || '';
      const text = $s(a).text().trim();
      if (!href || /\?s=|\/category\/|\/tag\//i.test(href)) return;
      if (!text.toLowerCase().includes(lowerTitle)) return;
      if (ctx.type === 'movie' && ctx.year && /\b(19|20)\d{2}\b/.test(text) && !text.includes(String(ctx.year))) {
        return;
      }
      try {
        const full = new URL(href, baseDomain).toString();
        if (isSafePublicUrl(full) && full.startsWith(baseDomain)) {
          postUrl = full;
        }
      } catch (_e) {}
    });

    if (!postUrl) return [];

    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));
    const links = [];

    $('a[href]').each((_i, a) => {
      const href = $(a).attr('href') || '';
      if (!/hubcloud|gdflix|gdlink|pixeldrain|fastdl|hblinks/i.test(href)) return;
      const header =
        $(a).closest('p, div').prev('h3, h4, h5, p').text().replace(/\s+/g, ' ').trim() ||
        ctx.title;
      if (isSafePublicUrl(href)) {
        links.push({ url: href, header });
      }
    });

    const settled = await Promise.allSettled(
      links.slice(0, 4).map(async (item) => {
        const extracted = await loadExtractor(item.url, session, {
          referer: postUrl,
          episode: ctx.episode
        });
        return extracted.map((ex) => {
          const quality = detectQualityLabel(item.header);
          const codecs = extractCodecDetails(item.header);
          const sizeMatch = item.header.match(/([\d.]+\s*(?:GB|MB))/i);
          const sizeStr = sizeMatch ? sizeMatch[1] : '';

          return {
            name: `FilmyCab ${quality === 'Auto' ? '1080p' : quality}`,
            title: `${item.header.slice(0, 110)} [${ex.sourceType}]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: ex.url,
            quality: quality === 'Auto' ? '1080p' : quality,
            codecs,
            size: sizeStr,
            sizeBytes: parseSizeToBytes(sizeStr),
            provider: 'FilmyCab'
          };
        });
      })
    );

    const out = [];
    for (const r of settled) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        out.push(...r.value);
      }
    }
    return out;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
