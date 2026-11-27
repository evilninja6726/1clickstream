'use strict';

const axios = require('axios');
const { URL } = require('url');
const { getProviderDomain } = require('../utils/domainResolver');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { unpackDeanEdwards } = require('../utils/decoders');

let cachedAccessCookie = '';
let accessCookieExpires = 0;

async function getToonAccessCookie(baseUrl) {
  if (cachedAccessCookie && Date.now() < accessCookieExpires) {
    return cachedAccessCookie;
  }
  try {
    const res = await axios.post(
      `${baseUrl}/api/access/ads/verify`,
      { returnTo: '/home' },
      {
        timeout: 6000,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          'Content-Type': 'application/json',
          Referer: `${baseUrl}/home`
        }
      }
    );
    const rawCookies = res.headers && res.headers['set-cookie'];
    if (Array.isArray(rawCookies) && rawCookies.length > 0) {
      cachedAccessCookie = rawCookies.map((c) => c.split(';')[0]).join('; ');
      accessCookieExpires = Date.now() + 4 * 60 * 60 * 1000;
      return cachedAccessCookie;
    }
  } catch (_e) {}
  return '';
}

async function extractRubyStreamM3u8(embedUrl, baseUrl) {
  const codeMatch = embedUrl.match(/(?:embed-|\/e\/)([a-zA-Z0-9]+)/);
  if (!codeMatch) return null;
  try {
    const body = new URLSearchParams({
      op: 'embed',
      file_code: codeMatch[1],
      auto: '1',
      referer: `${baseUrl}/`
    }).toString();
    const res = await axios.post('https://rubystm.com/dl', body, {
      timeout: 7000,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: embedUrl
      }
    });
    const unpacked = unpackDeanEdwards(String(res.data || ''));
    const m3u8Match =
      (unpacked && unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)) ||
      String(res.data || '').match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i);
    if (m3u8Match && isSafePublicUrl(m3u8Match[0])) {
      return m3u8Match[0];
    }
  } catch (_e) {}
  return null;
}

async function extractVidMolyM3u8(embedUrl, baseUrl) {
  try {
    const res = await axios.get(embedUrl, {
      timeout: 6500,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Referer: `${baseUrl}/`
      }
    });
    const html = String(res.data || '');
    const m3u8Match = html.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i);
    if (m3u8Match && isSafePublicUrl(m3u8Match[0])) {
      return m3u8Match[0];
    }
  } catch (_e) {}
  return null;
}

/**
 * ToonStream Direct Hindi & English Dubbed Anime / Cartoon Provider.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const baseUrl = await getProviderDomain('toonstream');
    const cookie = await getToonAccessCookie(baseUrl);
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: `${baseUrl}/`,
      ...(cookie ? { Cookie: cookie } : {})
    };

    const searchRes = await axios.get(
      `${baseUrl}/search/all?q=${encodeURIComponent(ctx.title.toLowerCase())}`,
      { timeout: 7000, headers }
    );
    const items = (searchRes.data && searchRes.data.data) || [];
    if (!Array.isArray(items) || items.length === 0) return [];

    const wantType = ctx.type === 'series' ? 'series' : 'movie';
    const wantTitle = ctx.title.toLowerCase().trim();
    const chosen =
      items.find(
        (d) =>
          d.type === wantType &&
          String(d.title || '').toLowerCase().trim() === wantTitle
      ) ||
      items.find((d) => d.type === wantType) ||
      items[0];
    if (!chosen || !chosen.url) return [];

    let targetUrl = new URL(chosen.url, baseUrl).toString();
    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      const seriesRes = await axios.get(targetUrl, { timeout: 8000, headers });
      const epRegex = new RegExp(
        `href="(\\/episode\\/[^"]+-${Number(ctx.season)}x${Number(
          ctx.episode
        )}\\/?)"`,
        'i'
      );
      const epMatch = String(seriesRes.data || '').match(epRegex);
      if (epMatch) {
        targetUrl = new URL(epMatch[1], baseUrl).toString();
      }
    }

    const pageRes = await axios.get(targetUrl, { timeout: 8000, headers });
    const pageHtml = String(pageRes.data || '');
    const iframes = [...pageHtml.matchAll(/<iframe[^>]+(?:src|data-src)="([^"]+)"/gi)];

    const streams = [];
    for (const m of iframes) {
      const rawUrl = m[1].trim();
      if (!isSafePublicUrl(rawUrl) || rawUrl.includes('youtube.com')) continue;

      if (/rubystm\.com|streamruby\.net/i.test(rawUrl)) {
        const m3u8 = await extractRubyStreamM3u8(rawUrl, baseUrl);
        if (m3u8) {
          const streamHeaders = {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: 'https://rubystm.com/'
          };
          streams.push({
            name: 'ToonStream 1080p',
            title: `${ctx.title} — Ruby Direct HLS [Hindi / English Dub]`,
            url: m3u8,
            quality: '1080p',
            codecs: ['H.264'],
            provider: 'ToonStream',
            headers: streamHeaders,
            behaviorHints: {
              notWebReady: true,
              proxyHeaders: { request: streamHeaders }
            }
          });
        }
      } else if (/vidmoly\.(?:net|to|me)/i.test(rawUrl)) {
        const m3u8 = await extractVidMolyM3u8(rawUrl, baseUrl);
        if (m3u8) {
          const origin = new URL(rawUrl).origin;
          const streamHeaders = {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: `${origin}/`
          };
          streams.push({
            name: 'ToonStream 1080p',
            title: `${ctx.title} — VidMoly Direct HLS [Hindi / English Dub]`,
            url: m3u8,
            quality: '1080p',
            codecs: ['H.264'],
            provider: 'ToonStream',
            headers: streamHeaders,
            behaviorHints: {
              notWebReady: true,
              proxyHeaders: { request: streamHeaders }
            }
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
