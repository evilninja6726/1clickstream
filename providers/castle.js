'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { isSafePublicUrl } = require('../utils/httpClient');
const { detectQualityLabel, formatBytes } = require('../utils/decoders');

const CASTLE_BASE = 'https://api.hlowb.com';
const PKG = 'com.external.castle';
const CHANNEL = 'IndiaA';
const CLIENT = '1';
const LANG = 'en-US';
const CASTLE_SUFFIX = 'T!BgJB';

const API_HEADERS = {
  'User-Agent': 'okhttp/4.9.3',
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: CASTLE_BASE
};

const PLAYBACK_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  Accept: 'video/webm,video/ogg,video/*;q=0.9,*/*;q=0.5',
  'Accept-Encoding': 'identity'
};

const ALLOWED_TRACK_RE =
  /\b(?:en|eng|english|hi|hin|hindi|ta|tam|tamil|te|tel|telugu|ml|mal|malayalam|kn|kan|kannada|bn|ben|bengali|mr|mar|marathi|pa|pan|punjabi|dual|multi|original|shared)\b/i;

function decryptCastle(encryptedB64, securityKeyB64) {
  const keyPrefix = Buffer.from(securityKeyB64, 'base64');
  const suffix = Buffer.from(CASTLE_SUFFIX, 'utf8');
  const combined = Buffer.concat([keyPrefix, suffix]);

  const finalKey = Buffer.alloc(16, 0);
  combined.copy(finalKey, 0, 0, Math.min(16, combined.length));

  const cipherBuf = Buffer.from(encryptedB64.trim(), 'base64');
  const decipher = crypto.createDecipheriv('aes-128-cbc', finalKey, finalKey);
  const decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  return decrypted.toString('utf8');
}

function extractCipherString(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.data === 'string') return parsed.data.trim();
    } catch (_e) {}
    return trimmed;
  }
  if (raw && typeof raw === 'object' && typeof raw.data === 'string') {
    return raw.data.trim();
  }
  return '';
}

async function castleGetDecrypted(url, securityKey) {
  const res = await axios.get(url, {
    timeout: 9000,
    headers: API_HEADERS,
    responseType: 'text'
  });
  const cipher = extractCipherString(res.data);
  return JSON.parse(decryptCastle(cipher, securityKey));
}

async function castlePostDecrypted(url, bodyObj, securityKey) {
  const res = await axios.post(url, bodyObj, {
    timeout: 9000,
    headers: { ...API_HEADERS, 'Content-Type': 'application/json' },
    responseType: 'text'
  });
  const cipher = extractCipherString(res.data);
  return JSON.parse(decryptCastle(cipher, securityKey));
}

/**
 * Castle Multi-Language Mobile API Provider (English + Hindi, Tamil, Telugu, Malayalam, Kannada).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const keyRes = await axios.get(
      `${CASTLE_BASE}/v0.1/system/getSecurityKey/1?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}`,
      { timeout: 7000, headers: API_HEADERS }
    );
    const securityKey = keyRes.data && keyRes.data.data;
    if (!securityKey) return [];

    const keyword = ctx.year ? `${ctx.title} ${ctx.year}` : ctx.title;
    const searchParams = new URLSearchParams({
      channel: CHANNEL,
      clientType: CLIENT,
      keyword,
      lang: LANG,
      mode: '1',
      packageName: PKG,
      page: '1',
      size: '20'
    });
    const searchJson = await castleGetDecrypted(
      `${CASTLE_BASE}/film-api/v1.1.0/movie/searchByKeyword?${searchParams.toString()}`,
      securityKey
    );

    const rows =
      (searchJson && searchJson.data && searchJson.data.rows) ||
      (searchJson && searchJson.rows) ||
      [];
    if (rows.length === 0) return [];

    const wantLower = ctx.title.toLowerCase();
    const matched =
      rows.find((r) => {
        const t = String(r.title || r.name || '').toLowerCase();
        return t.includes(wantLower) || wantLower.includes(t);
      }) || rows[0];

    let movieId = String(
      matched.id || matched.redirectId || matched.redirectIdStr || ''
    );
    if (!movieId) return [];

    let details = await castleGetDecrypted(
      `${CASTLE_BASE}/film-api/v1.9.9/movie?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}&movieId=${encodeURIComponent(
        movieId
      )}&packageName=${PKG}`,
      securityKey
    );

    let detailsBlock = (details && details.data) || details || {};
    if (ctx.type === 'series' && ctx.season) {
      const seasons = detailsBlock.seasons || [];
      const targetSeason = seasons.find(
        (s) => Number(s.number) === Number(ctx.season)
      );
      if (targetSeason && targetSeason.movieId && String(targetSeason.movieId) !== movieId) {
        movieId = String(targetSeason.movieId);
        details = await castleGetDecrypted(
          `${CASTLE_BASE}/film-api/v1.9.9/movie?channel=${CHANNEL}&clientType=${CLIENT}&lang=${LANG}&movieId=${encodeURIComponent(
            movieId
          )}&packageName=${PKG}`,
          securityKey
        );
        detailsBlock = (details && details.data) || details || {};
      }
    }

    const episodes = detailsBlock.episodes || [];
    const epObj =
      ctx.type === 'series' && ctx.episode
        ? episodes.find((e) => Number(e.number) === Number(ctx.episode))
        : episodes[0];
    if (!epObj || !epObj.id) return [];

    const episodeId = String(epObj.id);
    const tracks = (epObj.tracks || []).filter((tr) =>
      ALLOWED_TRACK_RE.test(
        `${tr.languageName || ''} ${tr.abbreviate || ''}`
      )
    );

    const videoEndpoint = `${CASTLE_BASE}/film-api/v2.0.1/movie/getVideo2?clientType=${CLIENT}&packageName=${PKG}&channel=${CHANNEL}&lang=${LANG}`;
    const baseBody = {
      mode: '1',
      appMarket: 'GuanWang',
      clientType: CLIENT,
      woolUser: 'false',
      apkSignKey: 'ED0955EB04E67A1D9F3305B95454FED485261475',
      androidVersion: '13',
      movieId,
      episodeId,
      isNewUser: 'true',
      resolution: '3',
      packageName: PKG
    };

    const streams = [];
    const collectFromResponse = (vJson, langBadge) => {
      const d = (vJson && vJson.data) || vJson || {};
      const subs = Array.isArray(d.subtitles)
        ? d.subtitles
            .filter((s) => s && isSafePublicUrl(s.url))
            .map((s, idx) => ({
              id: `castle-sub-${idx}`,
              url: s.url,
              lang: s.abbreviate || s.title || 'eng'
            }))
        : [];

      const videos =
        Array.isArray(d.videos) && d.videos.length > 0
          ? d.videos
          : d.videoUrl
            ? [{ url: d.videoUrl, resolution: '1080p', size: d.size }]
            : [];

      for (const v of videos) {
        const u = v.url || d.videoUrl;
        if (!u || !isSafePublicUrl(u)) continue;
        const quality = detectQualityLabel(
          v.resolutionDescription || v.resolution || '1080p'
        );
        const sizeStr = formatBytes(Number(v.size || d.size || 0));
        streams.push({
          name: `Castle ${quality}`,
          title: `${ctx.title} [${langBadge}]${sizeStr ? `\n📦 ${sizeStr}` : ''}`,
          url: u,
          quality,
          codecs: ['H.264'],
          size: sizeStr,
          provider: 'Castle',
          subtitles: subs,
          headers: PLAYBACK_HEADERS,
          behaviorHints: { notWebReady: true }
        });
      }
    };

    const trackResults = await Promise.allSettled(
      tracks
        .filter((tr) => tr.existIndividualVideo && tr.languageId)
        .slice(0, 5)
        .map(async (tr) => {
          const vJson = await castlePostDecrypted(
            videoEndpoint,
            { ...baseBody, languageId: String(tr.languageId) },
            securityKey
          );
          return { vJson, lang: tr.languageName || tr.abbreviate || 'Audio' };
        })
    );

    for (const r of trackResults) {
      if (r.status === 'fulfilled' && r.value) {
        collectFromResponse(r.value.vJson, r.value.lang);
      }
    }

    if (streams.length === 0) {
      const fallbackJson = await castlePostDecrypted(
        videoEndpoint,
        baseBody,
        securityKey
      );
      collectFromResponse(fallbackJson, 'Multi-Audio');
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams, decryptCastle };
