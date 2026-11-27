'use strict';

const axios = require('axios');
const { isSafePublicUrl } = require('../utils/httpClient');

const NEW_TV_DOMAINS_B64 = [
  'aHR0cHM6Ly9tb2JpbGVkZXRlY3RzLmNvbQ==',
  'aHR0cHM6Ly9tb2JpbGVkZXRlY3QuYXBw',
  'aHR0cHM6Ly9tb2JpZGV0ZWN0LmFydA==',
  'aHR0cHM6Ly9tb2JpZGV0ZWN0LmNj',
  'aHR0cHM6Ly9tb2JpZGV0ZWN0LmNsaWNr',
  'aHR0cHM6Ly9tb2JpZGV0ZWN0Lmluaw==',
  'aHR0cHM6Ly9tb2JpZGV0ZWN0LmxpdmU=',
  'aHR0cHM6Ly9tb2JpZGV0ZWN0LnBybw=='
];

const PLATFORMS = [
  { key: 'Netflix', ott: 'nf' },
  { key: 'PrimeVideo', ott: 'pv' },
  { key: 'Hotstar', ott: 'hs' }
];

const BASE_HEADERS = {
  'Cache-Control': 'no-cache',
  'X-Requested-With': 'NetmirrorNewTV v1.0',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0 /OS.GatuNewTV v1.0',
  Accept: 'application/json, text/plain, */*'
};

let cachedApiBase = '';
let cachedApiExpires = 0;

async function resolveNetMirrorApiBase() {
  if (cachedApiBase && Date.now() < cachedApiExpires) {
    return cachedApiBase;
  }

  for (const b64 of NEW_TV_DOMAINS_B64) {
    const origin = Buffer.from(b64, 'base64').toString('utf8').replace(/\/+$/, '');
    if (!isSafePublicUrl(origin)) continue;
    try {
      const res = await axios.get(`${origin}/checknewtv.php`, {
        timeout: 4500,
        headers: BASE_HEADERS
      });
      const tokenHash = res.data && res.data.token_hash;
      if (tokenHash) {
        const decoded = Buffer.from(String(tokenHash), 'base64')
          .toString('utf8')
          .replace(/\/+$/, '');
        if (isSafePublicUrl(decoded)) {
          cachedApiBase = decoded;
          cachedApiExpires = Date.now() + 30 * 60 * 1000;
          return decoded;
        }
      }
    } catch (_e) {
      // Try next mirror domain
    }
  }
  return null;
}

async function queryPlatform(apiBase, platform, ctx) {
  const headers = { ...BASE_HEADERS, Ott: platform.ott };
  const searchRes = await axios.get(
    `${apiBase}/newtv/search.php?s=${encodeURIComponent(ctx.title)}`,
    { timeout: 7000, headers }
  );
  const hits = (searchRes.data && searchRes.data.searchResult) || [];
  if (hits.length === 0 || !hits[0].id) return [];

  const contentId = hits[0].id;
  const postRes = await axios.get(`${apiBase}/newtv/post.php?id=${encodeURIComponent(contentId)}`, {
    timeout: 7000,
    headers: { ...headers, Lastep: '', Usertoken: '' }
  });
  const postData = postRes.data || {};

  let targetId = postData.main_id || contentId;
  if (ctx.type === 'series' && ctx.season && ctx.episode) {
    const wantS = Number(ctx.season);
    const wantE = Number(ctx.episode);
    let foundEp = null;

    const seasons = Array.isArray(postData.season) ? postData.season : [];
    const targetSeasonObj = seasons[wantS - 1];

    if (Array.isArray(postData.episodes)) {
      foundEp = postData.episodes
        .filter(Boolean)
        .find((ep) => {
          const epNum = Number(String(ep.ep || ep.epNum || '').replace(/\D+/g, ''));
          return epNum === wantE;
        });
    }

    if (!foundEp && targetSeasonObj && targetSeasonObj.id) {
      const epRes = await axios.get(
        `${apiBase}/newtv/episodes.php?id=${encodeURIComponent(targetSeasonObj.id)}&page=1`,
        { timeout: 7000, headers }
      );
      const list = (epRes.data && epRes.data.episodes) || [];
      foundEp = list.filter(Boolean).find((ep) => {
        const epNum = Number(String(ep.ep || ep.epNum || '').replace(/\D+/g, ''));
        return epNum === wantE;
      });
    }

    if (!foundEp || !foundEp.id) return [];
    targetId = foundEp.id;
  }

  const playerRes = await axios.get(
    `${apiBase}/newtv/player.php?id=${encodeURIComponent(targetId)}`,
    { timeout: 7000, headers: { ...headers, Usertoken: '' } }
  );
  const pData = playerRes.data || {};
  if (
    (pData.status === 'ok' || pData.status === 'otp' || pData.video_link) &&
    isSafePublicUrl(pData.video_link)
  ) {
    const rawRef = pData.referer || apiBase;
    const referer = rawRef.endsWith('/') ? rawRef : `${rawRef}/`;
    return [
      {
        name: `NetMirror 1080p`,
        title: `${ctx.title} — ${platform.key} [English / Indian Multi-Audio]`,
        url: pData.video_link,
        quality: '1080p',
        codecs: ['H.264'],
        provider: 'NetMirror',
        headers: { Referer: referer },
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: { request: { Referer: referer } }
        }
      }
    ];
  }
  return [];
}

/**
 * NetMirror Direct OTT-Mirror Provider (Netflix / PrimeVideo / Hotstar — English & Indian Multi-Audio).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const apiBase = await resolveNetMirrorApiBase();
    if (!apiBase) return [];

    const settled = await Promise.allSettled(
      PLATFORMS.map((p) => queryPlatform(apiBase, p, ctx))
    );
    const out = [];
    for (const r of settled) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        out.push(...r.value);
      }
    }
    return out;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
