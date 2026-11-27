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
 * BollyFlix Dual-Audio (Hindi + English), Bollywood & South Indian Direct Cloud Provider (480p–4K).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({ timeoutMs: 4500 });

  try {
    const baseDomain = await getProviderDomain('bollyflix');
    const searchRes = await session.get(
      `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`,
      { headers: { Referer: `${baseDomain}/` } }
    );
    const $s = cheerio.load(String(searchRes.data || ''));
    const lowerTitle = ctx.title.toLowerCase();
    let postUrl = null;

    $s('article a[href], h2.title a[href], .post-cards a[href], a[href]').each(
      (_i, a) => {
        if (postUrl) return;
        const href = $s(a).attr('href') || '';
        const text = `${$s(a).attr('title') || ''} ${$s(a).text()}`.trim();
        if (!href || /\?s=|\/tag\/|\/category\//i.test(href)) return;
        if (!text.toLowerCase().includes(lowerTitle)) return;
        if (ctx.type === 'movie' && ctx.year && /\b(19|20)\d{2}\b/.test(text) && !text.includes(String(ctx.year))) {
          return;
        }
        if (ctx.type === 'series' && ctx.season) {
          const wantS = new RegExp(`(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`, 'i');
          if (/season\s*\d+/i.test(text) && !wantS.test(text)) return;
        }
        try {
          const full = new URL(href, baseDomain).toString();
          if (isSafePublicUrl(full) && full.startsWith(baseDomain)) {
            postUrl = full;
          }
        } catch (_e) {}
      }
    );

    if (!postUrl) return [];

    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));
    const candidates = [];

    $('a[href]').each((_i, a) => {
      const href = $(a).attr('href') || '';
      if (!/fastdlserver|gdflix|gdlink|hubcloud/i.test(href)) return;
      const header =
        $(a).closest('p, div').prev('h3, h4, h5, p').text().replace(/\s+/g, ' ').trim() ||
        $(a).text().trim();

      if (ctx.type === 'series' && ctx.season && ctx.episode) {
        const epRe = new RegExp(
          `s0*${ctx.season}[\\s._-]*e0*${ctx.episode}\\b|(?:episode|ep)\\s*0*${ctx.episode}\\b`,
          'i'
        );
        if (/episode|s\d+e\d+/i.test(header) && !epRe.test(header)) return;
      }

      if (isSafePublicUrl(href)) {
        candidates.push({ url: href, header });
      }
    });

    const qRank = (s) =>
      /\b(?:2160p|4k)\b/i.test(s) ? 4 : /1080p/i.test(s) ? 3 : /720p/i.test(s) ? 2 : 1;
    candidates.sort((a, b) => qRank(b.header) - qRank(a.header));

    const settled = await Promise.allSettled(
      candidates.slice(0, 3).map(async (item) => {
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
            name: `BollyFlix ${quality === 'Auto' ? '1080p' : quality}`,
            title: `${item.header.slice(0, 110)} [${ex.sourceType}]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: ex.url,
            quality: quality === 'Auto' ? '1080p' : quality,
            codecs,
            size: sizeStr,
            sizeBytes: parseSizeToBytes(sizeStr),
            provider: 'BollyFlix'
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
