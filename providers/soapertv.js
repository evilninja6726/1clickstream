'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const {
  applyProxyUrl,
  isSafePublicUrl,
  DEFAULT_USER_AGENT
} = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

const SOAPER_BASE = 'https://soaper.cc';
const SOAPER_TTL_MS = 30 * 60 * 1000; // 30-minute in-memory RAM cache (DeepWiki Page 4.5)

const soaperCache = {
  search: new Map(),
  episodes: new Map()
};

function getCached(bucket, key) {
  const entry = soaperCache[bucket].get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    soaperCache[bucket].delete(key);
    return null;
  }
  return entry.value;
}

function setCached(bucket, key, value) {
  soaperCache[bucket].set(key, {
    value,
    expiresAt: Date.now() + SOAPER_TTL_MS
  });
}

function getSoaperProxy() {
  return process.env.SOAPERTV_PROXY_URL || process.env.SHOWBOX_PROXY_URL_VALUE || '';
}

function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * SoaperTV 5-Step Embed/AJAX Provider (DeepWiki Page 4.5):
 * TMDB title -> `/search.html?keyword=...` -> title+year match -> episode page ->
 * `#hId` extraction -> `POST /home/index/getMInfoAjax` or `getEInfoAjax`.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];
  const proxy = getSoaperProxy();

  try {
    const searchKey = `${ctx.type}:${normalizeTitle(ctx.title)}:${ctx.year}`;
    let detailPath = getCached('search', searchKey);

    if (!detailPath) {
      const searchUrl = applyProxyUrl(
        `${SOAPER_BASE}/search.html?keyword=${encodeURIComponent(ctx.title)}`,
        proxy
      );
      const searchRes = await axios.get(searchUrl, {
        timeout: 10000,
        headers: { 'User-Agent': DEFAULT_USER_AGENT }
      });

      const $ = cheerio.load(String(searchRes.data || ''));
      const wantNorm = normalizeTitle(ctx.title);

      $('.thumbnail').each((_i, el) => {
        if (detailPath) return;
        const linkEl = $(el).find('h5 a, a').first();
        const cardTitle = normalizeTitle(linkEl.text());
        const href = linkEl.attr('href') || '';
        const yearText = $(el).text();

        const typeOk =
          ctx.type === 'series'
            ? href.includes('tv_') || /tv/i.test(href)
            : href.includes('movie_') || /movie/i.test(href);
        const yearOk = !ctx.year || yearText.includes(String(ctx.year));

        if (typeOk && cardTitle === wantNorm && yearOk) {
          detailPath = href;
        }
      });

      if (!detailPath) return [];
      setCached('search', searchKey, detailPath);
    }

    let contentUrl = detailPath.startsWith('http')
      ? detailPath
      : `${SOAPER_BASE}/${detailPath.replace(/^\/+/, '')}`;

    // Resolve season & episode URL for TV series
    if (ctx.type === 'series' && ctx.season && ctx.episode) {
      const epKey = `${contentUrl}:s${ctx.season}e${ctx.episode}`;
      let epHref = getCached('episodes', epKey);

      if (!epHref) {
        const showRes = await axios.get(applyProxyUrl(contentUrl, proxy), {
          timeout: 10000,
          headers: { 'User-Agent': DEFAULT_USER_AGENT }
        });
        const $show = cheerio.load(String(showRes.data || ''));
        $show('.alert-info-ex, .season-block, body').each((_i, block) => {
          if (epHref) return;
          const headerText = $show(block).find('h4').first().text();
          if (
            headerText &&
            !new RegExp(`season\\s*${ctx.season}\\b`, 'i').test(headerText)
          ) {
            return;
          }
          $show(block)
            .find('a[href*="episode_"]')
            .each((_j, a) => {
              const txt = $show(a).text().trim();
              if (new RegExp(`^${ctx.episode}\\s*\\.`, 'i').test(txt)) {
                epHref = $show(a).attr('href');
              }
            });
        });

        if (!epHref) return [];
        setCached('episodes', epKey, epHref);
      }

      contentUrl = epHref.startsWith('http')
        ? epHref
        : `${SOAPER_BASE}/${epHref.replace(/^\/+/, '')}`;
    }

    // Extract `#hId` and POST to getMInfoAjax / getEInfoAjax
    const pageRes = await axios.get(applyProxyUrl(contentUrl, proxy), {
      timeout: 10000,
      headers: { 'User-Agent': DEFAULT_USER_AGENT }
    });
    const $page = cheerio.load(String(pageRes.data || ''));
    const hId = $page('#hId').val();
    if (!hId) return [];

    const ajaxEndpoint =
      ctx.type === 'series'
        ? `${SOAPER_BASE}/home/index/getEInfoAjax`
        : `${SOAPER_BASE}/home/index/getMInfoAjax`;

    const body = new URLSearchParams({
      pass: String(hId),
      param: '',
      extra: ''
    }).toString();

    const ajaxRes = await axios.post(applyProxyUrl(ajaxEndpoint, proxy), body, {
      timeout: 10000,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: contentUrl
      }
    });

    const info =
      typeof ajaxRes.data === 'string'
        ? JSON.parse(ajaxRes.data)
        : ajaxRes.data || {};
    const rawVal = info.val || info.val_bak;
    if (!rawVal) return [];

    const rawStreamUrl = rawVal.startsWith('http')
      ? rawVal
      : `${SOAPER_BASE}/${rawVal.replace(/^\/+/, '')}`;
    if (!isSafePublicUrl(rawStreamUrl)) return [];

    const finalStreamUrl = proxy
      ? applyProxyUrl(rawStreamUrl, proxy)
      : rawStreamUrl;

    const subtitles = Array.isArray(info.subs)
      ? info.subs
          .map((s, idx) => {
            const subUrl = String(s.path || s.url || '').startsWith('http')
              ? s.path || s.url
              : `${SOAPER_BASE}/${String(s.path || '').replace(/^\/+/, '')}`;
            return isSafePublicUrl(subUrl)
              ? { id: `soaper-sub-${idx}`, url: subUrl, lang: s.name || 'eng' }
              : null;
          })
          .filter(Boolean)
      : [];

    const quality = detectQualityLabel(info.quality || '1080p');
    return [
      {
        name: `Soaper TV ${quality}`,
        title: `${ctx.title} — Direct HLS`,
        url: finalStreamUrl,
        quality,
        codecs: ['H.264'],
        provider: 'Soaper TV',
        subtitles,
        headers: { Referer: SOAPER_BASE },
        behaviorHints: { notWebReady: true }
      }
    ];
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams, soaperCache };
