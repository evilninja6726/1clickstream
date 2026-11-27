'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { URL } = require('url');
const { getProviderDomain } = require('../utils/domainResolver');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

/**
 * HdMovie2 Direct HLS Playlist Provider (`hdm2-player` JWT `.m3u8` in Hindi & English).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const baseDomain = await getProviderDomain('hdmovie2');
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: `${baseDomain}/`
    };

    const searchRes = await axios.get(
      `${baseDomain}/?s=${encodeURIComponent(ctx.title)}`,
      { timeout: 6000, headers }
    );
    const $s = cheerio.load(String(searchRes.data || ''));
    const lowerTitle = ctx.title.toLowerCase();
    let targetUrl = null;

    $s('.result-item a[href], article a[href], a[href*="/movies/"], a[href*="/tvshows/"]').each(
      (_i, a) => {
        if (targetUrl) return;
        const href = $s(a).attr('href') || '';
        const text = `${$s(a).attr('title') || ''} ${$s(a).text()} ${href}`.toLowerCase();
        if (!text.includes(lowerTitle) && !text.includes(lowerTitle.replace(/\s+/g, '-'))) {
          return;
        }
        if (ctx.type === 'series' && !href.includes('/tvshows/') && !href.includes('/episodes/')) {
          return;
        }
        if (ctx.type === 'movie' && href.includes('/tvshows/')) {
          return;
        }
        try {
          const full = new URL(href, baseDomain).toString();
          if (isSafePublicUrl(full)) targetUrl = full;
        } catch (_e) {}
      }
    );

    if (!targetUrl) return [];

    if (ctx.type === 'series' && ctx.season && ctx.episode && targetUrl.includes('/tvshows/')) {
      const showRes = await axios.get(targetUrl, { timeout: 6000, headers });
      const epRe = new RegExp(
        `href="([^"]+-${Number(ctx.season)}x${Number(ctx.episode)}\\/?)"`,
        'i'
      );
      const epMatch = String(showRes.data || '').match(epRe);
      if (epMatch && epMatch[1]) {
        targetUrl = new URL(epMatch[1], baseDomain).toString();
      }
    }

    const detailRes = await axios.get(targetUrl, { timeout: 6000, headers });
    const $ = cheerio.load(String(detailRes.data || ''));
    const playerSources = [];

    $('.dooplay_player_option a[data-source]').each((_i, a) => {
      const src = $(a).attr('data-source') || '';
      const title = $(a).find('.title').text().trim() || 'Stream';
      if (src && !/youtube\.com/i.test(src) && /hdm2-player/i.test(src)) {
        playerSources.push({ url: new URL(src, baseDomain).toString(), label: title });
      }
    });

    const streams = [];
    for (const p of playerSources.slice(0, 3)) {
      try {
        const pRes = await axios.get(p.url, {
          timeout: 6000,
          headers: { ...headers, Referer: targetUrl }
        });
        const pHtml = String(pRes.data || '');
        const streamAttr = pHtml.match(/data-stream-url="([^"]+)"/i);
        const titleAttr = pHtml.match(/data-player-title="([^"]+)"/i);
        if (!streamAttr || !streamAttr[1]) continue;

        const rawPath = streamAttr[1].replace(/&amp;/g, '&');
        const m3u8Url = new URL(rawPath, p.url).toString();
        if (!isSafePublicUrl(m3u8Url)) continue;

        const playerOrigin = new URL(p.url).origin;
        const rawLabel = (titleAttr && titleAttr[1]) || `${ctx.title} 1080p`;
        const quality = detectQualityLabel(rawLabel);
        const playbackHeaders = {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: `${playerOrigin}/`,
          Origin: playerOrigin
        };

        streams.push({
          name: `HdMovie2 ${quality === 'Auto' ? '1080p' : quality}`,
          title: `${rawLabel} [Hindi / Dual-Audio]`,
          url: m3u8Url,
          quality: quality === 'Auto' ? '1080p' : quality,
          codecs: ['H.264'],
          provider: 'HdMovie2',
          headers: playbackHeaders,
          behaviorHints: {
            notWebReady: true,
            proxyHeaders: { request: playbackHeaders }
          }
        });
      } catch (_e) {}
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
