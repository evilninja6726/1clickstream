'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { URL } = require('url');
const {
  applyProxyUrl,
  isSafePublicUrl,
  DEFAULT_USER_AGENT
} = require('../utils/httpClient');
const { parseMasterM3U8 } = require('../utils/decoders');

const DEFAULT_BASEDOM = 'https://cloudnestra.com';
const VIDSRC_MIRRORS = [
  'https://vidsrc.in',
  'https://vidsrc.pm',
  'https://vidsrc.net',
  'https://vidsrc.xyz'
];

function getVidsrcProxy() {
  return process.env.VIDSRC_PROXY_URL || '';
}

/**
 * VidSrc Direct IMDb Embed Chain Extractor (DeepWiki Page 4.5):
 * `vidsrc.xyz/embed/...` -> dynamic iframe `BASEDOM` (`cloudnestra.com`) ->
 * `/rcp/{hash}` -> `/prorcp/` or `/srcrcp/` -> `parseMasterM3U8` multi-resolution streams.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.imdbId) return [];
  const proxy = getVidsrcProxy();

  try {
    let embedRes = null;
    let embedUrl = '';
    for (const mirror of VIDSRC_MIRRORS) {
      const candidateUrl =
        ctx.type === 'series' && ctx.season && ctx.episode
          ? `${mirror}/embed/tv/${encodeURIComponent(ctx.imdbId)}/${Number(
              ctx.season
            )}-${Number(ctx.episode)}`
          : `${mirror}/embed/movie/${encodeURIComponent(ctx.imdbId)}`;
      try {
        const r = await axios.get(applyProxyUrl(candidateUrl, proxy), {
          timeout: 8000,
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: `${mirror}/`
          }
        });
        if (r.status === 200 && r.data && String(r.data).includes('<iframe')) {
          embedRes = r;
          embedUrl = candidateUrl;
          break;
        }
      } catch (_e) {
        // Try next active VidSrc mirror
      }
    }
    if (!embedRes) return [];

    const $ = cheerio.load(String(embedRes.data || ''));
    const rawIframeSrc = $('iframe#player_iframe, iframe').first().attr('src');
    if (!rawIframeSrc) return [];

    const rcpUrl = rawIframeSrc.startsWith('//')
      ? `https:${rawIframeSrc}`
      : new URL(rawIframeSrc, embedUrl).toString();
    if (!isSafePublicUrl(rcpUrl)) return [];

    const baseDom = new URL(rcpUrl).origin || DEFAULT_BASEDOM;

    const rcpRes = await axios.get(applyProxyUrl(rcpUrl, proxy), {
      timeout: 12000,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Referer: embedUrl
      }
    });
    const rcpHtml = String(rcpRes.data || '');

    const prorcpMatch = rcpHtml.match(
      /src\s*:\s*['"](\/(?:prorcp|srcrcp)\/[^'"]+)['"]/i
    );
    if (!prorcpMatch || !prorcpMatch[1]) return [];

    const prorcpUrl = `${baseDom}${prorcpMatch[1]}`;
    if (!isSafePublicUrl(prorcpUrl)) return [];

    const proRes = await axios.get(applyProxyUrl(prorcpUrl, proxy), {
      timeout: 12000,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Referer: rcpUrl
      }
    });
    const proHtml = String(proRes.data || '');

    const fileMatch =
      proHtml.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i) ||
      proHtml.match(/(https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*)/i);
    if (!fileMatch || !isSafePublicUrl(fileMatch[1])) return [];

    const masterM3u8Url = fileMatch[1];

    // Fetch and parse `#EXT-X-STREAM-INF` variants into individual resolution entries
    try {
      const m3u8Res = await axios.get(applyProxyUrl(masterM3u8Url, proxy), {
        timeout: 10000,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: `${baseDom}/`
        }
      });
      const variants = parseMasterM3U8(String(m3u8Res.data || ''), masterM3u8Url);
      if (variants.length > 0) {
        return variants.map((v) => ({
          name: `VidSrc ${v.quality}`,
          title: `${ctx.title || 'Stream'} — ${v.quality} HLS`,
          url: v.url,
          quality: v.quality,
          codecs: ['H.264'],
          provider: 'VidSrc',
          headers: { Referer: `${baseDom}/` },
          behaviorHints: {
            notWebReady: true,
            proxyHeaders: { request: { Referer: `${baseDom}/` } }
          }
        }));
      }
    } catch (_err) {
      // Fallback to returning the master M3U8 directly
    }

    return [
      {
        name: 'VidSrc Auto',
        title: `${ctx.title || 'Stream'} — Adaptive HLS`,
        url: masterM3u8Url,
        quality: 'Auto',
        codecs: ['H.264'],
        provider: 'VidSrc',
        headers: { Referer: `${baseDom}/` },
        behaviorHints: { notWebReady: true }
      }
    ];
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams, parseMasterM3U8 };
