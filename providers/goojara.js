'use strict';

const cheerio = require('cheerio');
const { URL } = require('url');
const { getProviderDomain } = require('../utils/domainResolver');
const { createProxiedSession, isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');

/**
 * Goojara Direct Progressive MP4 English Movie & TV Series Provider (Wootly CDN).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const session = createProxiedSession({ timeoutMs: 5500 });

  try {
    const baseDomain = await getProviderDomain('goojara');
    const homeRes = await session.get(baseDomain);
    const homeHtml = String(homeRes.data || '');

    // Extract Goojara's dynamic `xhrr.php` token (`_3chk` cookie + `z` param) if present
    const zMatch = homeHtml.match(/xhrr\.php[^"']*z=([a-zA-Z0-9]+)/i);
    if (!zMatch) return [];

    const body = new URLSearchParams({ q: ctx.title, z: zMatch[1] }).toString();
    const searchRes = await session.post(`${baseDomain}/xhrr.php`, body, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: `${baseDomain}/`
      }
    });
    const $s = cheerio.load(String(searchRes.data || ''));
    const lowerTitle = ctx.title.toLowerCase();
    let itemPath = null;

    $s('a[href]').each((_i, a) => {
      if (itemPath) return;
      const href = $s(a).attr('href') || '';
      const txt = $s(a).text().trim();
      if (!txt.toLowerCase().includes(lowerTitle)) return;
      if (ctx.type === 'movie' && !href.startsWith('/m')) return;
      if (ctx.type === 'series' && !href.startsWith('/s') && !href.startsWith('/e')) return;
      if (ctx.year && /\((19|20)\d{2}\)/.test(txt) && !txt.includes(String(ctx.year))) return;
      itemPath = href;
    });

    if (!itemPath) return [];
    let watchUrl = new URL(itemPath, baseDomain).toString();

    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      const sRes = await session.get(`${watchUrl}?s=${Number(ctx.season)}`, {
        headers: { Referer: `${baseDomain}/` }
      });
      const $ep = cheerio.load(String(sRes.data || ''));
      $ep('.seho a[href], a[href^="/e"]').each((_i, a) => {
        const epNum = $ep(a).closest('.seho').find('.sea').text().trim();
        if (Number(epNum) === Number(ctx.episode)) {
          watchUrl = new URL($ep(a).attr('href'), baseDomain).toString();
        }
      });
    }

    const pageRes = await session.get(watchUrl, {
      headers: { Referer: `${baseDomain}/` }
    });
    const pageHtml = String(pageRes.data || '');
    const goLinks = [...pageHtml.matchAll(/href="([^"]*\/go\.php\?[^"]+)"/gi)].map((m) =>
      new URL(m[1], baseDomain).toString()
    );

    const streams = [];
    for (const goUrl of goLinks.slice(0, 2)) {
      try {
        const hop1 = await session.get(goUrl, {
          maxRedirects: 0,
          validateStatus: (s) => s >= 200 && s < 400,
          headers: { Referer: watchUrl }
        });
        const wootlyUrl = hop1.headers && hop1.headers.location;
        if (!wootlyUrl || !/wootly/i.test(wootlyUrl) || !isSafePublicUrl(wootlyUrl)) {
          continue;
        }

        const wRes = await session.get(wootlyUrl, { headers: { Referer: baseDomain } });
        const wHtml = String(wRes.data || '');
        const ifrMatch = wHtml.match(/<iframe[^>]+src="([^"]+)"/i);
        if (!ifrMatch) continue;

        const sourceUrl = new URL(ifrMatch[1], wootlyUrl).toString();
        const srcPost = await session.post(sourceUrl, 'qdf=1', {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: wootlyUrl
          }
        });
        const sHtml = String(srcPost.data || '');
        const tk = (sHtml.match(/tk="([^"]+)"/) || [])[1];
        const vd = (sHtml.match(/vd="([^"]+)"/) || [])[1];
        if (!tk || !vd) continue;

        const dUrlRes = await session.get(
          `${new URL(sourceUrl).origin}/dld?tk=${encodeURIComponent(tk)}&vd=${encodeURIComponent(vd)}`,
          { headers: { Referer: sourceUrl } }
        );
        const mp4Url = String(dUrlRes.data || '').trim();
        if (isSafePublicUrl(mp4Url)) {
          const pbHeaders = {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: `${new URL(sourceUrl).origin}/`
          };
          streams.push({
            name: 'Goojara 720p',
            title: `${ctx.title} — Wootly Direct MP4 [English]`,
            url: mp4Url,
            quality: '720p',
            codecs: ['H.264'],
            provider: 'Goojara',
            headers: pbHeaders,
            behaviorHints: {
              notWebReady: true,
              proxyHeaders: { request: pbHeaders }
            }
          });
        }
      } catch (_e) {}
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
