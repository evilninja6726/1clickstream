'use strict';

const axios = require('axios');
const { URL } = require('url');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');

const BASE_URL = process.env.PURETOONS_BASE_URL || 'https://puretoons.in';
const HEADERS = {
  'User-Agent': DEFAULT_USER_AGENT,
  Referer: `${BASE_URL}/`
};

/**
 * PureToons Indian Hindi & English Cartoon / Anime Collection Provider.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const cleanTitle = ctx.title.replace(/[^a-zA-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const searchRes = await axios.get(
      `${BASE_URL}/?s=${encodeURIComponent(cleanTitle.toLowerCase())}`,
      { timeout: 8000, headers: HEADERS }
    );
    const html = String(searchRes.data || '');
    const postMatches = [
      ...html.matchAll(/<h[23][^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)
    ];
    if (postMatches.length === 0) return [];

    let chosenPostUrl = postMatches[0][1];
    if (ctx.type === 'series' && ctx.season && postMatches.length > 1) {
      const sNum = Number(ctx.season);
      const sMatch = postMatches.find((m) => {
        const t = m[2].toLowerCase();
        return (
          t.includes(`season ${sNum}`) ||
          t.includes(`season 0${sNum}`) ||
          t.includes(`s${sNum}`) ||
          t.includes(`s0${sNum}`)
        );
      });
      if (sMatch) chosenPostUrl = sMatch[1];
    }

    if (!isSafePublicUrl(chosenPostUrl)) return [];

    const postRes = await axios.get(chosenPostUrl, {
      timeout: 8000,
      headers: HEADERS
    });
    const postHtml = String(postRes.data || '');
    const allLinks = [...postHtml.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];

    let destUrl = '';
    for (const l of allLinks) {
      const txt = l[2].replace(/<[^>]+>/g, '').trim().toLowerCase();
      let href = l[1];
      if (!/watch|online|1080p|720p|download/i.test(txt) && !href.includes('main.php?url=')) {
        continue;
      }
      href = new URL(href, BASE_URL).toString();
      if (href.includes('solved/')) {
        const b64 = href.split('solved/')[1].split('/')[0].split('?')[0];
        const decoded = Buffer.from(b64, 'base64').toString('utf8').trim();
        if (isSafePublicUrl(decoded)) {
          destUrl = decoded;
          break;
        }
      }
      try {
        const hop = await axios.get(href.replace('main.php?url=', 'solved/'), {
          timeout: 6000,
          maxRedirects: 0,
          validateStatus: (s) => s >= 200 && s < 400,
          headers: { ...HEADERS, Referer: chosenPostUrl }
        });
        if (hop.headers && isSafePublicUrl(hop.headers.location)) {
          destUrl = hop.headers.location;
          break;
        }
      } catch (_e) {}
    }

    if (!destUrl || !isSafePublicUrl(destUrl)) return [];

    if (ctx.type === 'series' && ctx.season && ctx.episode && destUrl.includes('/series/')) {
      const seriesRes = await axios.get(destUrl, { timeout: 8000, headers: HEADERS });
      const epRegex = new RegExp(
        `href="(\\/episode\\/[^"]+-${Number(ctx.season)}x${Number(ctx.episode)}\\/?)"`,
        'i'
      );
      const epMatch = String(seriesRes.data || '').match(epRegex);
      if (epMatch) {
        destUrl = new URL(epMatch[1], destUrl).toString();
      }
    }

    const destRes = await axios.get(destUrl, { timeout: 8000, headers: HEADERS });
    const iframes = [
      ...String(destRes.data || '').matchAll(/<iframe[^>]+(?:src|data-src)="([^"]+)"/gi)
    ];

    const streams = [];
    for (const ifr of iframes) {
      const u = ifr[1].trim();
      if (!isSafePublicUrl(u) || !/\.(?:m3u8|mp4|mkv)(?:[?#]|$)/i.test(u)) {
        continue;
      }
      streams.push({
        name: 'PureToons 1080p',
        title: `${ctx.title} — Direct Stream [Hindi / English Dub]`,
        url: u,
        quality: '1080p',
        codecs: ['H.264'],
        provider: 'PureToons',
        headers: HEADERS,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: { request: HEADERS }
        }
      });
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
