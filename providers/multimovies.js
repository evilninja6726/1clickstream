'use strict';

const cheerio = require('cheerio');
const { URL } = require('url');
const { getProviderDomain } = require('../utils/domainResolver');
const {
  createProxiedSession,
  isSafePublicUrl,
  DEFAULT_USER_AGENT
} = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

/**
 * MultiMovies Dual-Audio Direct Stream Provider (Hindi & English).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession();

  try {
    const baseDomain = await getProviderDomain('multimovies');
    const searchRes = await session.get(
      `${baseDomain}/search?q=${encodeURIComponent(ctx.title.toLowerCase())}`,
      { headers: { Referer: `${baseDomain}/` } }
    );
    const html = String(searchRes.data || '');
    const targetType = ctx.type === 'series' ? 'tv' : 'movie';

    const saveMatches = [...html.matchAll(/data-save-title="([^"]+)"/gi)];
    let selected = null;
    for (const m of saveMatches) {
      try {
        const parsed = JSON.parse(m[1].replace(/&quot;/g, '"'));
        if (parsed.type === targetType) {
          if (!selected) selected = parsed;
          if (ctx.year && String(parsed.year) === String(ctx.year)) {
            selected = parsed;
            break;
          }
        }
      } catch (_e) {}
    }

    let watchUrl = '';
    if (selected && selected.url) {
      const pathPart =
        ctx.type === 'series' && ctx.season && ctx.episode
          ? `${selected.url}/season/${Number(ctx.season)}/episode/${Number(
              ctx.episode
            )}`
          : selected.url;
      watchUrl = new URL(pathPart, baseDomain).toString();
    } else {
      const $s = cheerio.load(html);
      const firstHref = $s('article a[href], .result-item a[href]').first().attr('href');
      if (firstHref) watchUrl = new URL(firstHref, baseDomain).toString();
    }

    if (!watchUrl || !isSafePublicUrl(watchUrl)) return [];

    const pageRes = await session.get(watchUrl, {
      headers: { Referer: `${baseDomain}/` }
    });
    const pageHtml = String(pageRes.data || '');
    const $ = cheerio.load(pageHtml);
    const streams = [];

    $('button.server-chip[data-url]').each((_i, btn) => {
      let rawUrl = String($(btn).attr('data-url') || '').replace(/&amp;/g, '&').trim();
      const srcAttr = rawUrl.match(/src=["']?([^"'\s>]+)/i);
      if (srcAttr && srcAttr[1]) rawUrl = srcAttr[1];

      if (!isSafePublicUrl(rawUrl)) return;
      if (
        (/\/embed\/|\/e\//i.test(rawUrl) || /vidbolt|modiplay|iqsmartgames/i.test(rawUrl)) &&
        !/\.(?:m3u8|mp4|mkv)(?:[?#]|$)/i.test(rawUrl)
      ) {
        return;
      }

      const serverName = $(btn).find('.server-name').text().trim() || 'Direct';
      const badge = $(btn).find('.server-badge').text().trim() || '1080p';
      const quality = detectQualityLabel(badge);

      streams.push({
        name: `MultiMovies ${quality === 'Auto' ? '1080p' : quality}`,
        title: `${ctx.title} — ${serverName} [Hindi / Dual-Audio]`,
        url: rawUrl,
        quality: quality === 'Auto' ? '1080p' : quality,
        codecs: ['H.264'],
        provider: 'MultiMovies',
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: `${baseDomain}/`
        },
        behaviorHints: { notWebReady: true }
      });
    });

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
