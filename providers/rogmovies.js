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
 * Shared Typesense `/search.php` + `nexdrive` + `fastdl.beer` / `HubCloud` / `GDFlix` engine
 * powering both `RogMovies` (Indian / OTT / Bollywood / Regional) and `VegaMovies` (Hollywood Dual-Audio).
 */
async function scrapeNexDriveSite(providerKey, providerLabel, ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({ timeoutMs: 4500 });

  try {
    const baseDomain = await getProviderDomain(providerKey);
    const searchRes = await session.get(
      `${baseDomain}/search.php?q=${encodeURIComponent(ctx.title)}&page=1`,
      { headers: { Referer: `${baseDomain}/` }, timeout: 5000 }
    );
    const parsed =
      typeof searchRes.data === 'string'
        ? JSON.parse(searchRes.data)
        : searchRes.data;
    const hits = (parsed && parsed.hits) || [];
    if (hits.length === 0) return [];

    const lowerWant = ctx.title.toLowerCase();
    let chosenDoc = null;
    for (const h of hits) {
      const doc = (h && h.document) || {};
      const title = String(doc.post_title || '');
      if (!title.toLowerCase().includes(lowerWant)) continue;
      if (ctx.type === 'movie' && ctx.year && /\b(19|20)\d{2}\b/.test(title) && !title.includes(String(ctx.year))) {
        continue;
      }
      if (ctx.type === 'series' && ctx.season) {
        const wantS = new RegExp(`(?:season\\s*0*${ctx.season}\\b|\\bs0*${ctx.season}\\b)`, 'i');
        if (/season\s*\d+/i.test(title) && !wantS.test(title)) continue;
      }
      chosenDoc = doc;
      break;
    }
    if (!chosenDoc || !chosenDoc.permalink) return [];

    const pathOnly = new URL(chosenDoc.permalink, baseDomain).pathname;
    const postUrl = new URL(pathOnly, baseDomain).toString();
    if (!isSafePublicUrl(postUrl)) return [];

    const pageRes = await session.get(postUrl);
    const $ = cheerio.load(String(pageRes.data || ''));
    const blocks = [];

    $('a[href]').each((_i, a) => {
      const href = $(a).attr('href') || '';
      if (!/nexdrive|fastdl|fast-dl|hubcloud|gdflix|pixeldrain/i.test(href)) return;
      const header =
        $(a).closest('p, div').prev('h3, h4, h5, p').text().replace(/\s+/g, ' ').trim() ||
        chosenDoc.post_title ||
        ctx.title;
      blocks.push({ href: new URL(href, postUrl).toString(), header });
    });

    const qRank = (s) =>
      /\b(?:2160p|4k)\b/i.test(s) ? 4 : /1080p/i.test(s) ? 3 : /720p/i.test(s) ? 2 : 1;
    blocks.sort((a, b) => qRank(b.header) - qRank(a.header));

    const streams = [];
    const settled = await Promise.allSettled(
      blocks.slice(0, 4).map(async (b) => {
        let targets = [{ url: b.href, header: b.header }];
        if (/nexdrive/i.test(b.href)) {
          try {
            const nxRes = await session.get(b.href, { headers: { Referer: postUrl } });
            const $nx = cheerio.load(String(nxRes.data || ''));
            targets = [];
            $nx('a[href]').each((_j, el) => {
              const h = $nx(el).attr('href') || '';
              const txt = `${$nx(el).closest('p, h4, h5').prev().text()} ${$nx(el).text()}`.replace(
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
              if (/fastdl|fast-dl|hubcloud|gdflix|pixeldrain/i.test(h)) {
                const full = new URL(h, b.href).toString();
                if (isSafePublicUrl(full)) {
                  targets.push({ url: full, header: b.header });
                }
              }
            });
          } catch (_e) {}
        }

        const localOut = [];
        for (const t of targets.slice(0, 2)) {
          const extracted = await loadExtractor(t.url, session, {
            referer: b.href,
            episode: ctx.episode
          });
          for (const ex of extracted) {
            const quality = detectQualityLabel(t.header);
            const codecs = extractCodecDetails(t.header);
            const sizeMatch = t.header.match(/([\d.]+\s*(?:GB|MB))/i);
            const sizeStr = sizeMatch ? sizeMatch[1] : '';

            localOut.push({
              name: `${providerLabel} ${quality === 'Auto' ? '1080p' : quality}`,
              title: `${t.header.slice(0, 110)} [${ex.sourceType}]${
                sizeStr ? `\n📦 ${sizeStr}` : ''
              }`,
              url: ex.url,
              quality: quality === 'Auto' ? '1080p' : quality,
              codecs,
              size: sizeStr,
              sizeBytes: parseSizeToBytes(sizeStr),
              provider: providerLabel
            });
          }
        }
        return localOut;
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

async function getStreams(ctx) {
  return scrapeNexDriveSite('rogmovies', 'RogMovies', ctx);
}

module.exports = { getStreams, scrapeNexDriveSite };
