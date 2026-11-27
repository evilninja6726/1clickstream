'use strict';

const axios = require('axios');
const FormData = require('form-data');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

const MP4HYDRA_ENDPOINT = 'https://mp4hydra.org/info2?v=8';
const SERVERS = [
  { name: 'Beta', label: '#1', base: 'https://eyebrow.mp4hydra.org/' },
  { name: 'Beta#3', label: '#2', base: 'https://zeta.mp4hydra.org/' }
];

function toSlug(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildSlugCandidates(ctx) {
  const titleSlug = toSlug(ctx.title);
  const origSlug = toSlug(ctx.originalTitle);
  const year = ctx.year ? String(ctx.year).trim() : '';

  if (ctx.type === 'series') {
    return Array.from(new Set([titleSlug, origSlug].filter(Boolean)));
  }

  // 3-try movie slug fallback: title+year -> original_title+year -> title (no year)
  const list = [];
  if (titleSlug && year) list.push(`${titleSlug}-${year}`);
  if (origSlug && year && origSlug !== titleSlug) list.push(`${origSlug}-${year}`);
  if (titleSlug) list.push(titleSlug);
  return list;
}

async function queryMp4HydraSlug(slug, type) {
  const form = new FormData();
  form.append('v', '8');
  form.append(
    'z',
    JSON.stringify([
      {
        s: slug,
        t: type === 'series' ? 'tv' : 'movie'
      }
    ])
  );

  const res = await axios.post(MP4HYDRA_ENDPOINT, form, {
    timeout: 12000,
    headers: {
      ...form.getHeaders(),
      'User-Agent': DEFAULT_USER_AGENT,
      Origin: 'https://mp4hydra.org',
      Referer: 'https://mp4hydra.org/'
    }
  });

  return res.data;
}

/**
 * MP4Hydra Direct MP4 Provider with 3-try slug fallback & bundled subtitles (DeepWiki Page 4.4).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const candidates = buildSlugCandidates(ctx);
  let playlist = [];
  let serverMap = {};

  for (const slug of candidates) {
    try {
      const data = await queryMp4HydraSlug(slug, ctx.type);
      if (data && Array.isArray(data.playlist) && data.playlist.length > 0) {
        playlist = data.playlist;
        serverMap = data.servers || {};
        break;
      }
    } catch (_err) {
      // Try next slug candidate
    }
  }

  if (playlist.length === 0) return [];

  let matchingItems = playlist;
  if (ctx.type === 'series' && ctx.season && ctx.episode) {
    const epTag = `s${String(ctx.season).padStart(2, '0')}e${String(
      ctx.episode
    ).padStart(2, '0')}`;
    matchingItems = playlist.filter((item) => {
      const name = String(item.title || item.name || item.src || '').toLowerCase();
      return name.includes(epTag);
    });
  }

  const streams = [];
  for (const item of matchingItems) {
    const relSrc = String(item.src || '').replace(/^\/+/, '');
    if (!relSrc) continue;

    const quality = detectQualityLabel(item.quality || item.label || '1080p');
    const subtitles = Array.isArray(item.subs)
      ? item.subs
          .filter((sub) => sub && isSafePublicUrl(sub.src || sub.url))
          .map((sub, idx) => ({
            id: `mp4hydra-sub-${idx}`,
            url: sub.src || sub.url,
            lang: sub.label || sub.lang || 'eng'
          }))
      : [];

    for (const srv of SERVERS) {
      const baseOrigin = (serverMap[srv.name] || srv.base).replace(/\/+$/, '');
      const fullUrl = `${baseOrigin}/${relSrc}`;
      if (!isSafePublicUrl(fullUrl)) continue;

      streams.push({
        name: `MP4Hydra ${quality}`,
        title: `${ctx.title} — Server ${srv.label} (${srv.name})`,
        url: fullUrl,
        quality,
        codecs: ['H.264'],
        provider: 'MP4Hydra',
        subtitles,
        headers: { Referer: 'https://mp4hydra.org/' },
        behaviorHints: {
          notWebReady: false
        }
      });
    }
  }

  return streams;
}

module.exports = {
  getStreams,
  toSlug,
  buildSlugCandidates
};
