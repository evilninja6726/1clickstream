'use strict';

const cheerio = require('cheerio');
const { URL } = require('url');
const { getProviderDomain } = require('../utils/domainResolver');
const { createProxiedSession, isSafePublicUrl } = require('../utils/httpClient');
const { extractHubCloud, extractPixelDrain } = require('../utils/cloudExtractors');
const {
  detectQualityLabel,
  extractCodecDetails,
  parseSizeToBytes
} = require('../utils/decoders');

async function resolveFastDlOrDirect(linkUrl, session, referer) {
  if (!isSafePublicUrl(linkUrl)) return [];
  if (linkUrl.includes('pixeldrain')) {
    const pd = extractPixelDrain(linkUrl);
    return pd ? [pd] : [];
  }
  if (linkUrl.includes('hubcloud')) {
    const hc = await extractHubCloud(linkUrl, session);
    return hc.map((x) => x.url).filter(Boolean);
  }
  if (linkUrl.includes('fast-dl') || linkUrl.includes('fastdl')) {
    try {
      const res = await session.get(linkUrl, { headers: { Referer: referer } });
      const html = String(res.data || '');
      const dlMatch = html.match(/href=["'](dl\.php\?code=[^"']+)["']/i);
      if (dlMatch) {
        const origin = new URL(linkUrl).origin;
        const hop = await session.get(`${origin}/dl/${dlMatch[1]}`, {
          maxRedirects: 0,
          validateStatus: (s) => s >= 200 && s < 400,
          headers: { Referer: linkUrl }
        });
        if (hop.headers && isSafePublicUrl(hop.headers.location)) {
          return [hop.headers.location];
        }
      }
      const reurlMatch = html.match(/var\s+reurl\s*=\s*["']([^"']+)["']/i);
      if (reurlMatch) {
        let direct = reurlMatch[1].split('link=').pop().replace(/^[()]+|[()]+$/g, '');
        try {
          direct = decodeURIComponent(direct);
        } catch (_e) {}
        if (isSafePublicUrl(direct)) return [direct];
      }
    } catch (_e) {}
  }
  if (/\.(?:mkv|mp4|m3u8)(?:[?#]|$)/i.test(linkUrl)) {
    return [linkUrl];
  }
  return [];
}

/**
 * VegaMovies Dual-Audio (Hindi + English) Direct Cloud Provider (480p–4K).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession();

  try {
    const baseDomain = await getProviderDomain('vegamovies');
    const queries = [ctx.title, ctx.imdbId].filter(Boolean);
    let postUrl = null;
    let postTitle = ctx.title;

    for (const q of queries) {
      try {
        const tsRes = await session.get(
          `${baseDomain}/ts-search.php?q=${encodeURIComponent(q)}&page=1`,
          { headers: { Referer: `${baseDomain}/` } }
        );
        const parsed =
          typeof tsRes.data === 'string' ? JSON.parse(tsRes.data) : tsRes.data;
        if (parsed && Array.isArray(parsed.hits) && parsed.hits.length > 0) {
          const doc = parsed.hits[0].document || {};
          if (doc.permalink) {
            postUrl = new URL(doc.permalink, baseDomain).toString();
            postTitle = doc.post_title || ctx.title;
            break;
          }
        }
      } catch (_e) {}

      try {
        const body = new URLSearchParams({
          do: 'search',
          subaction: 'search',
          story: q
        }).toString();
        const formRes = await session.post(
          `${baseDomain}/index.php?do=search`,
          body,
          { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const $s = cheerio.load(String(formRes.data || ''));
        const firstA = $s('article a[href], h2 a[href], a[href$=".html"]').first();
        if (firstA.attr('href')) {
          postUrl = new URL(firstA.attr('href'), baseDomain).toString();
          postTitle = firstA.attr('title') || firstA.text().trim() || ctx.title;
          break;
        }
      } catch (_e) {}
    }

    if (!postUrl || !isSafePublicUrl(postUrl)) return [];

    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));
    const blocks = [];

    $('a[href]').each((_i, a) => {
      const href = $(a).attr('href') || '';
      if (!/nexdrive|hubcloud|fast-dl|fastdl|v-cloud|pixeldrain/i.test(href)) {
        return;
      }
      const header =
        $(a).closest('p, div').prev('h3, h4, h5, p').text().replace(/\s+/g, ' ').trim() ||
        postTitle;
      if (ctx.type === 'series' && ctx.season) {
        const sRe = new RegExp(`(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`, 'i');
        if (/season\s*\d+/i.test(header) && !sRe.test(header)) return;
      }
      blocks.push({ href, header });
    });

    const streams = [];
    for (const block of blocks.slice(0, 5)) {
      const fullLink = new URL(block.href, postUrl).toString();
      if (!isSafePublicUrl(fullLink)) continue;

      let candidateTargets = [fullLink];
      if (fullLink.includes('nexdrive')) {
        try {
          const nexRes = await session.get(fullLink, {
            headers: { Referer: postUrl }
          });
          const $nex = cheerio.load(String(nexRes.data || ''));
          candidateTargets = [];
          $nex('a[href]').each((_j, el) => {
            const h = $nex(el).attr('href') || '';
            const txt = `${$nex(el).closest('p, h4, h5').prev().text()} ${$nex(el).text()}`;
            if (
              ctx.type === 'series' &&
              ctx.episode &&
              !/episode|ep|s\d+e/i.test(txt) === false &&
              !new RegExp(`(?:ep|episode|e)\\s*0*${ctx.episode}\\b`, 'i').test(txt)
            ) {
              return;
            }
            if (/fast-?dl|v-?cloud|hubcloud|pixeldrain/i.test(h)) {
              const u = new URL(h, fullLink).toString();
              if (isSafePublicUrl(u)) candidateTargets.push(u);
            }
          });
        } catch (_e) {}
      }

      for (const target of candidateTargets.slice(0, 3)) {
        const directUrls = await resolveFastDlOrDirect(target, session, fullLink);
        for (const dUrl of directUrls) {
          if (!isSafePublicUrl(dUrl)) continue;
          const quality = detectQualityLabel(block.header);
          const codecs = extractCodecDetails(block.header);
          const sizeMatch = block.header.match(/([\d.]+\s*(?:GB|MB))/i);
          const sizeStr = sizeMatch ? sizeMatch[1] : '';

          streams.push({
            name: `VegaMovies ${quality === 'Auto' ? '1080p' : quality}`,
            title: `${block.header.slice(0, 115)} [Hindi / Dual-Audio]${
              sizeStr ? `\n📦 ${sizeStr}` : ''
            }`,
            url: dUrl,
            quality: quality === 'Auto' ? '1080p' : quality,
            codecs,
            size: sizeStr,
            sizeBytes: parseSizeToBytes(sizeStr),
            provider: 'VegaMovies',
            behaviorHints: { notWebReady: true }
          });
        }
      }
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
