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
 * Movies4u WordPress REST JSON + `m4ulinks` -> HubCloud / GDFlix Dual-Audio Provider (480p–4K).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({ timeoutMs: 4500 });

  try {
    const baseDomain = await getProviderDomain('movies4u');
    const wpRes = await session.get(
      `${baseDomain}/wp-json/wp/v2/posts?search=${encodeURIComponent(ctx.title)}&per_page=5`,
      { headers: { Referer: `${baseDomain}/` }, timeout: 5500 }
    );
    const posts =
      typeof wpRes.data === 'string' ? JSON.parse(wpRes.data) : wpRes.data;
    if (!Array.isArray(posts) || posts.length === 0) return [];

    const lowerTitle = ctx.title.toLowerCase();
    let matchedPost = null;
    for (const p of posts) {
      const renderedTitle = cheerio
        .load(String((p.title && p.title.rendered) || ''))
        .text()
        .trim();
      if (!renderedTitle.toLowerCase().includes(lowerTitle)) continue;
      if (ctx.type === 'movie' && ctx.year && /\b(19|20)\d{2}\b/.test(renderedTitle) && !renderedTitle.includes(String(ctx.year))) {
        continue;
      }
      matchedPost = { link: p.link, title: renderedTitle };
      break;
    }
    if (!matchedPost || !matchedPost.link) return [];

    const pathOnly = new URL(matchedPost.link, baseDomain).pathname;
    const postUrl = new URL(pathOnly, baseDomain).toString();
    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));

    const containers = [];
    $('a[href]').each((_i, a) => {
      const href = $(a).attr('href') || '';
      if (!/m4ulinks|hubcloud|gdflix|gdlink/i.test(href)) return;
      const prev = $(a).closest('p, h4, h5, div').prev().text().replace(/\s+/g, ' ').trim();
      containers.push({
        url: new URL(href, postUrl).toString(),
        header: prev || matchedPost.title
      });
    });

    const hostTargets = [];
    for (const c of containers.slice(0, 3)) {
      if (/m4ulinks/i.test(c.url)) {
        try {
          const mRes = await session.get(c.url, { headers: { Referer: postUrl } });
          const $m = cheerio.load(String(mRes.data || ''));
          $m('a[href]').each((_j, el) => {
            const h = $m(el).attr('href') || '';
            const txt = `${$m(el).closest('p, h4, h5, div').prev().text()} ${$m(el).text()}`.replace(
              /\s+/g,
              ' '
            );
            if (
              ctx.type === 'series' &&
              ctx.episode &&
              /episode|ep\s*\d+|s\d+e\d+/i.test(txt) &&
              !new RegExp(`(?:episode|ep|e)\\s*0*${ctx.episode}\\b`, 'i').test(txt)
            ) {
              return;
            }
            if (/hubcloud|gdflix|gdlink|pixeldrain/i.test(h) && isSafePublicUrl(h)) {
              hostTargets.push({ url: h, header: `${c.header} ${txt}`.trim() });
            }
          });
        } catch (_e) {}
      } else if (isSafePublicUrl(c.url)) {
        hostTargets.push(c);
      }
    }

    const qRank = (s) =>
      /\b(?:2160p|4k)\b/i.test(s) ? 4 : /1080p/i.test(s) ? 3 : /720p/i.test(s) ? 2 : 1;
    hostTargets.sort((a, b) => qRank(b.header) - qRank(a.header));

    const settled = await Promise.allSettled(
      hostTargets.slice(0, 3).map(async (t) => {
        const extracted = await loadExtractor(t.url, session, {
          episode: ctx.episode
        });
        return extracted.map((ex) => {
          const quality = detectQualityLabel(t.header);
          const codecs = extractCodecDetails(t.header);
          const sizeMatch = t.header.match(/([\d.]+\s*(?:GB|MB))/i);
          const sizeStr = sizeMatch ? sizeMatch[1] : '';

          return {
            name: `Movies4u ${quality === 'Auto' ? '1080p' : quality}`,
            title: `${matchedPost.title.slice(0, 95)} [${ex.sourceType}]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: ex.url,
            quality: quality === 'Auto' ? '1080p' : quality,
            codecs,
            size: sizeStr,
            sizeBytes: parseSizeToBytes(sizeStr),
            provider: 'Movies4u'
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
