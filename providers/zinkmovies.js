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
 * ZinkMovies Dual-Audio (Hindi + English) Direct HubCloud Provider (480p–4K).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({ timeoutMs: 4500 });

  try {
    const baseDomain = await getProviderDomain('zinkmovies');
    const searchRes = await session.get(
      `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`,
      { headers: { Referer: `${baseDomain}/` } }
    );
    const $s = cheerio.load(String(searchRes.data || ''));
    const lowerTitle = ctx.title.toLowerCase();
    let postUrl = null;

    $s('article a[href], h2 a[href], h3 a[href], .thumb a[href], a[href]').each(
      (_i, a) => {
        if (postUrl) return;
        const href = $s(a).attr('href') || '';
        const text = `${$s(a).attr('title') || ''} ${$s(a).text()}`.trim();
        if (!href || /\?s=|\/tag\/|\/category\//i.test(href)) return;
        if (!text.toLowerCase().includes(lowerTitle) && !href.toLowerCase().includes(lowerTitle.replace(/\s+/g, '-'))) {
          return;
        }
        if (ctx.type === 'movie' && ctx.year && /\b(19|20)\d{2}\b/.test(text) && !text.includes(String(ctx.year))) {
          return;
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
      const rawHref = ($(a).attr('href') || '').replace(/&amp;/g, '&');
      if (!/hubcloud|gdflix|gdlink|pixeldrain/i.test(rawHref)) return;
      const btnText = $(a).text().replace(/\s+/g, ' ').trim();
      const prevText = $(a).closest('p, h4, h5, div').prev().text().replace(/\s+/g, ' ').trim();
      const label = `${prevText} ${btnText}`.trim();

      if (ctx.type === 'series' && ctx.season && ctx.episode) {
        const epRe = new RegExp(
          `s0*${ctx.season}[\\s._-]*e0*${ctx.episode}\\b|(?:episode|ep)\\s*0*${ctx.episode}\\b`,
          'i'
        );
        if (/episode|s\d+e\d+/i.test(label) && !epRe.test(label)) return;
      }

      if (isSafePublicUrl(rawHref)) {
        candidates.push({ url: rawHref, label: btnText || label });
      }
    });

    const qRank = (s) =>
      /\b(?:2160p|4k)\b/i.test(s) ? 4 : /1080p/i.test(s) ? 3 : /720p/i.test(s) ? 2 : 1;
    candidates.sort((a, b) => qRank(b.label) - qRank(a.label));

    const settled = await Promise.allSettled(
      candidates.slice(0, 4).map(async (item) => {
        const extracted = await loadExtractor(item.url, session, {
          skip10Gbps: false,
          episode: ctx.episode
        });
        return extracted.map((ex) => {
          const quality = detectQualityLabel(item.label);
          const codecs = extractCodecDetails(item.label);
          const sizeMatch = item.label.match(/([\d.]+\s*(?:GB|MB))/i);
          const sizeStr = sizeMatch ? sizeMatch[1] : '';

          return {
            name: `ZinkMovies ${quality === 'Auto' ? '1080p' : quality}`,
            title: `${ctx.title} — ${item.label} [Hindi / Dual-Audio]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: ex.url,
            quality: quality === 'Auto' ? '1080p' : quality,
            codecs,
            size: sizeStr,
            sizeBytes: parseSizeToBytes(sizeStr),
            provider: 'ZinkMovies'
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
