'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { URL } = require('url');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const {
  detectQualityLabel,
  extractCodecDetails,
  formatBytes,
  parseSizeToBytes
} = require('../utils/decoders');

const DAHMER_API = 'https://a.111477.xyz';

async function resolveDahmerRedirect(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop < 5; hop++) {
    if (!isSafePublicUrl(current)) return null;
    try {
      const res = await axios.head(current, {
        timeout: 6000,
        maxRedirects: 0,
        validateStatus: (s) => s >= 200 && s < 400,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: `${DAHMER_API}/`
        }
      });
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        current = new URL(res.headers.location, current).toString();
        continue;
      }
      return current.includes('111477.xyz') ? null : current;
    } catch (_e) {
      return null;
    }
  }
  return current.includes('111477.xyz') ? null : current;
}

/**
 * DahmerMovies Open HTTP Directory Index Provider (Movies + TV, Direct 480p–4K Remux MKV/MP4).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const dirUrl =
    ctx.type === 'series' && ctx.season
      ? `${DAHMER_API}/tvs/${encodeURIComponent(
          ctx.title.replace(/:/g, ' -')
        )}/${encodeURIComponent(`Season ${ctx.season}`)}/`
      : `${DAHMER_API}/movies/${encodeURIComponent(
          `${ctx.title.replace(/:/g, '')}${ctx.year ? ` (${ctx.year})` : ''}`
        )}/`;

  try {
    const res = await axios.get(dirUrl, {
      timeout: 12000,
      headers: { 'User-Agent': DEFAULT_USER_AGENT }
    });
    const $ = cheerio.load(String(res.data || ''));
    const entries = [];

    $('tr').each((_i, tr) => {
      const a = $(tr).find('a[href]').first();
      const href = a.attr('href');
      const text = a.text().trim();
      if (!href || !text || href === '../' || text === '../') return;

      const sortBytes = $(tr).find('td[data-sort]').attr('data-sort');
      const rawSizeText = sortBytes
        ? formatBytes(Number(sortBytes))
        : ($(tr).text().match(/([\d.]+\s*(?:GB|MB|TB))/i) || [])[1] || '';

      entries.push({ href, text, sizeStr: rawSizeText });
    });

    if (entries.length === 0) {
      $('a[href]').each((_i, a) => {
        const href = $(a).attr('href');
        const text = $(a).text().trim();
        if (href && text && href !== '../' && /\.(?:mkv|mp4|avi)$/i.test(text)) {
          entries.push({ href, text, sizeStr: '' });
        }
      });
    }

    let matched = entries;
    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      const epRe = new RegExp(
        `S0*${Number(ctx.season)}E0*${Number(ctx.episode)}\\b`,
        'i'
      );
      matched = entries.filter((e) => epRe.test(e.text));
    }

    const settled = await Promise.allSettled(
      matched.slice(0, 6).map(async (item) => {
        const candidateUrl = new URL(item.href, dirUrl).toString();
        const finalUrl = await resolveDahmerRedirect(candidateUrl);
        if (!finalUrl || !isSafePublicUrl(finalUrl)) return null;

        const quality = detectQualityLabel(item.text);
        const codecs = extractCodecDetails(item.text);
        return {
          name: `DahmerMovies ${quality}`,
          title: `${item.text}${item.sizeStr ? `\n📦 ${item.sizeStr}` : ''}`,
          url: finalUrl,
          quality,
          codecs,
          size: item.sizeStr,
          sizeBytes: parseSizeToBytes(item.sizeStr),
          provider: 'DahmerMovies',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Android) ExoPlayer',
            Referer: `${DAHMER_API}/`
          },
          behaviorHints: { notWebReady: true }
        };
      })
    );

    return settled
      .filter((r) => r.status === 'fulfilled' && r.value)
      .map((r) => r.value);
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
