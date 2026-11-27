'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

const DOMAINS_URL =
  'https://raw.githubusercontent.com/sapariyaneel/nuvio-plugin/refs/heads/main/domains.json';
const FALLBACK_BASE_URL = 'https://vidrock.net';
const STREAM_KEY_BUF = Buffer.from(
  '7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f',
  'hex'
);

const HEADERS = {
  'User-Agent': DEFAULT_USER_AGENT,
  Referer: 'https://vidrock.net/',
  Origin: 'https://vidrock.net'
};

let cachedBase = { url: '', expiresAt: 0 };

async function getVidRockBase() {
  if (cachedBase.url && Date.now() < cachedBase.expiresAt) {
    return cachedBase.url;
  }
  try {
    const res = await axios.get(DOMAINS_URL, { timeout: 5000 });
    const candidate = res.data && res.data.vidrock;
    if (candidate && isSafePublicUrl(candidate)) {
      cachedBase = {
        url: candidate.replace(/\/+$/, ''),
        expiresAt: Date.now() + 4 * 60 * 60 * 1000
      };
      return cachedBase.url;
    }
  } catch (_e) {}
  return FALLBACK_BASE_URL;
}

/**
 * Decrypts VidRock's AES-256-GCM Base64URL stream payload using Node's native OpenSSL crypto.
 */
function decryptVidRockUrl(encodedStr) {
  const b64 = String(encodedStr || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const raw = Buffer.from(b64, 'base64');
  if (raw.length <= 28) return null;

  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', STREAM_KEY_BUF, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain.toString('utf8').trim();
  } catch (_e) {
    return null;
  }
}

/**
 * VidRock Encrypted Direct HLS/MP4 Provider (`vidrock.net`, English & Original Audio).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.tmdbId) return [];

  try {
    const baseUrl = await getVidRockBase();
    const pathPart =
      ctx.type === 'series' && ctx.season && ctx.episode
        ? `tv/${encodeURIComponent(ctx.tmdbId)}/${Number(ctx.season)}/${Number(
            ctx.episode
          )}`
        : `movie/${encodeURIComponent(ctx.tmdbId)}`;

    const res = await axios.get(`${baseUrl}/api/${pathPart}`, {
      timeout: 8500,
      headers: HEADERS
    });
    const payload = res.data;
    if (!payload || typeof payload !== 'object' || payload.error) return [];

    const streams = [];
    for (const [serverName, entry] of Object.entries(payload)) {
      if (!entry || typeof entry !== 'object' || !entry.url) continue;
      const streamUrl = decryptVidRockUrl(entry.url);
      if (!streamUrl || !isSafePublicUrl(streamUrl)) continue;

      const quality = detectQualityLabel(
        `${entry.quality || ''} ${serverName || ''} ${streamUrl}`
      );
      streams.push({
        name: `VidRock ${quality === 'Auto' ? '1080p' : quality}`,
        title: `${ctx.title} — ${serverName}`,
        url: streamUrl,
        quality: quality === 'Auto' ? '1080p' : quality,
        codecs: ['H.264'],
        provider: 'VidRock',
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

module.exports = { getStreams, decryptVidRockUrl };
