'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { parseMasterM3U8, detectQualityLabel } = require('../utils/decoders');

const ENC_DEC_API = 'https://enc-dec.app/api';
const VIDLINK_API = 'https://vidlink.pro/api/b';
const VIDLINK_HEADERS = {
  'User-Agent': DEFAULT_USER_AGENT,
  Referer: 'https://vidlink.pro/',
  Origin: 'https://vidlink.pro'
};

/**
 * VidLink Encrypted TMDB Direct HLS Provider (`vidlink.pro`, English + Subtitles).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.tmdbId) return [];

  try {
    const encRes = await axios.get(
      `${ENC_DEC_API}/enc-vidlink?text=${encodeURIComponent(ctx.tmdbId)}`,
      { timeout: 6000, headers: { 'User-Agent': DEFAULT_USER_AGENT } }
    );
    const encryptedId = encRes.data && encRes.data.result;
    if (!encryptedId) return [];

    const apiUrl =
      ctx.type === 'series' && ctx.season && ctx.episode
        ? `${VIDLINK_API}/tv/${encodeURIComponent(encryptedId)}/${Number(
            ctx.season
          )}/${Number(ctx.episode)}`
        : `${VIDLINK_API}/movie/${encodeURIComponent(encryptedId)}`;

    const res = await axios.get(apiUrl, {
      timeout: 10000,
      headers: VIDLINK_HEADERS
    });
    const data = res.data || {};

    const rawSubs =
      data.subtitles ||
      (data.stream && data.stream.subtitles) ||
      data.captions ||
      (data.stream && data.stream.captions) ||
      [];
    const subtitles = Array.isArray(rawSubs)
      ? rawSubs
          .filter((s) => s && isSafePublicUrl(s.url))
          .slice(0, 10)
          .map((s, idx) => ({
            id: `vidlink-sub-${idx}`,
            url: s.url,
            lang: s.language || s.lang || s.label || 'eng'
          }))
      : [];

    const streams = [];
    if (data.stream && data.stream.qualities && typeof data.stream.qualities === 'object') {
      for (const [qKey, qVal] of Object.entries(data.stream.qualities)) {
        if (qVal && isSafePublicUrl(qVal.url)) {
          const quality = detectQualityLabel(qKey);
          // hakunaymatata (MovieBox CDN) requires a mobile/player User-Agent without browser Referer -> 206 Partial Content
          const streamHeaders = /hakunaymatata\.com/i.test(qVal.url)
            ? { 'User-Agent': 'okhttp/4.12.0' }
            : VIDLINK_HEADERS;
          streams.push({
            name: `VidLink ${quality}`,
            title: `${ctx.title} — Direct ${quality}`,
            url: qVal.url,
            quality,
            codecs: /h265|hevc/i.test(qVal.url) ? ['H.265'] : ['H.264'],
            provider: 'VidLink',
            subtitles,
            headers: streamHeaders,
            behaviorHints: {
              notWebReady: true,
              proxyHeaders: { request: streamHeaders }
            }
          });
        }
      }
    }

    const playlistUrl =
      (data.stream && data.stream.playlist) ||
      (typeof data.url === 'string' && data.url.includes('.m3u8') ? data.url : null);

    if (playlistUrl && isSafePublicUrl(playlistUrl)) {
      try {
        const m3u8Res = await axios.get(playlistUrl, {
          timeout: 7000,
          headers: VIDLINK_HEADERS
        });
        const variants = parseMasterM3U8(String(m3u8Res.data || ''), playlistUrl);
        if (variants.length > 0) {
          for (const v of variants) {
            streams.push({
              name: `VidLink ${v.quality}`,
              title: `${ctx.title} — ${v.quality} HLS`,
              url: v.url,
              quality: v.quality,
              codecs: ['H.264'],
              provider: 'VidLink',
              subtitles,
              headers: VIDLINK_HEADERS,
              behaviorHints: {
                notWebReady: true,
                proxyHeaders: { request: VIDLINK_HEADERS }
              }
            });
          }
        } else {
          streams.push({
            name: 'VidLink Auto',
            title: `${ctx.title} — Adaptive HLS`,
            url: playlistUrl,
            quality: 'Auto',
            codecs: ['H.264'],
            provider: 'VidLink',
            subtitles,
            headers: VIDLINK_HEADERS,
            behaviorHints: { notWebReady: true }
          });
        }
      } catch (_e) {
        streams.push({
          name: 'VidLink Auto',
          title: `${ctx.title} — Adaptive HLS`,
          url: playlistUrl,
          quality: 'Auto',
          codecs: ['H.264'],
          provider: 'VidLink',
          subtitles,
          headers: VIDLINK_HEADERS,
          behaviorHints: { notWebReady: true }
        });
      }
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
