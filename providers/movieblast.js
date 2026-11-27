'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { URL } = require('url');
const { isSafePublicUrl } = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

const BASE_URL = 'https://app.cloud-mb.xyz';
const TOKEN = 'jdvhhjv255vghhghdhvfch2565656jhdcghfdf';
const APP_ID = 'com.movieblast';
const SIGN_SECRET = 'GJ8reydarI7Jqat9rvbAJKNQ9gY4DoEQF2H5nfuI1gi';

const HEADERS = {
  'user-agent': 'okhttp/5.0.0-alpha.6',
  'x-request-x': APP_ID
};

const SEARCH_HEADERS = {
  ...HEADERS,
  hash256: '86dc03244adddb3cbedbf0ae36074a736ee293a64774b18e82a6244eafd0df30',
  packagename: APP_ID
};

function generateSignedUrl(urlStr) {
  const parsed = new URL(urlStr);
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto
    .createHmac('sha256', SIGN_SECRET)
    .update(parsed.pathname + ts)
    .digest('base64');
  return `${urlStr}?verify=${ts}-${encodeURIComponent(sig)}`;
}

function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\b(the|a|an)\b/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * MovieBlast Signed Mobile API Provider (English, Hindi, Telugu).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const searchUrl = `${BASE_URL}/api/search/${encodeURIComponent(ctx.title)}/${TOKEN}`;
    const searchRes = await axios.get(searchUrl, {
      timeout: 8000,
      headers: SEARCH_HEADERS
    });
    const list = (searchRes.data && searchRes.data.search) || [];
    if (list.length === 0) return [];

    const wantNorm = normalizeTitle(ctx.title);
    let best = null;
    let bestScore = 0;
    for (const item of list) {
      const cNorm = normalizeTitle(item.name);
      if (!cNorm) continue;
      let score = cNorm === wantNorm ? 1 : cNorm.includes(wantNorm) ? 0.75 : 0.3;
      if (ctx.year && item.release_date && String(item.release_date).startsWith(String(ctx.year))) {
        score += 0.25;
      }
      if (score > bestScore && score >= 0.5) {
        bestScore = score;
        best = item;
      }
    }
    if (!best || !best.id) return [];

    const isSeries =
      ctx.type === 'series' || String(best.type || '').toLowerCase().includes('serie');
    const detailPath = isSeries ? 'series/show' : 'media/detail';
    const detailRes = await axios.get(
      `${BASE_URL}/api/${detailPath}/${encodeURIComponent(best.id)}/${TOKEN}`,
      { timeout: 8000, headers: HEADERS }
    );
    const detail = detailRes.data || {};

    let videos = [];
    if (isSeries) {
      const sObj = (detail.seasons || []).find(
        (s) => Number(s.season_number) === Number(ctx.season || 1)
      );
      const epObj =
        sObj &&
        (sObj.episodes || []).find(
          (e) => Number(e.episode_number) === Number(ctx.episode || 1)
        );
      videos = (epObj && epObj.videos) || [];
    } else {
      videos = detail.videos || [];
    }

    const playbackHeaders = {
      Referer: 'MovieBlast',
      'User-Agent': 'MovieBlast',
      'x-request-x': APP_ID
    };

    const streams = [];
    for (const v of videos) {
      if (!v || !v.link) continue;
      const httpsUrl = String(v.link).startsWith('http')
        ? v.link
        : `https://${v.link}`;
      if (!isSafePublicUrl(httpsUrl)) continue;

      const signedUrl = generateSignedUrl(httpsUrl);
      const quality = detectQualityLabel(v.server || '1080p');
      const lang = v.lang || 'EN/HI';

      streams.push({
        name: `MovieBlast ${quality}`,
        title: `${best.name} — ${v.server || 'Direct'} (${lang})`,
        url: signedUrl,
        quality,
        codecs: ['H.264'],
        provider: 'MovieBlast',
        headers: playbackHeaders,
        behaviorHints: { notWebReady: true }
      });
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams, generateSignedUrl };
