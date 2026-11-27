'use strict';

const crypto = require('crypto');
const axios = require('axios');
const levenshtein = require('fast-levenshtein');
const { URL } = require('url');
const { isSafePublicUrl } = require('../utils/httpClient');
const {
  detectQualityLabel,
  extractCodecDetails,
  formatBytes
} = require('../utils/decoders');

const MOVIEBOX_API_BASE = 'https://api.inmoviebox.com';

function md5Hex(input) {
  return crypto.createHash('md5').update(input).digest('hex');
}

function md5Base64(input) {
  return crypto.createHash('md5').update(input).digest('base64');
}

/**
 * Cryptographic request signer for MovieBox (`api.inmoviebox.com`) (DeepWiki Page 4.4):
 * - Computes `x-client-token` as `{timestamp},{MD5(reversed_timestamp)}`
 * - Computes `x-tr-signature` as `{timestamp}|2|{HMAC-MD5(canonicalString, decodedPrimaryKey)}`
 */
function signRequest(
  method,
  fullUrl,
  contentType = 'application/json',
  body = '',
  timestamp = Date.now(),
  primaryKeyBase64 = process.env.MOVIEBOX_PRIMARY_KEY || ''
) {
  const tsStr = String(timestamp);
  const reversedTs = tsStr.split('').reverse().join('');
  const clientToken = `${tsStr},${md5Hex(reversedTs)}`;

  if (!primaryKeyBase64) {
    return {
      'x-client-token': clientToken,
      'x-tr-signature': ''
    };
  }

  const parsed = new URL(fullUrl);
  const sortedQuery = Array.from(parsed.searchParams.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalPath = sortedQuery
    ? `${parsed.pathname}?${sortedQuery}`
    : parsed.pathname;

  const bodyBuf = Buffer.from(body || '', 'utf8');
  const bodyLength = bodyBuf.length > 0 ? String(bodyBuf.length) : '';
  const bodyMd5 = bodyBuf.length > 0 ? md5Base64(bodyBuf) : '';

  const canonical = [
    String(method || 'GET').toUpperCase(),
    contentType || '',
    contentType || '',
    bodyLength,
    tsStr,
    bodyMd5,
    canonicalPath
  ].join('\n');

  const keyBuf = Buffer.from(primaryKeyBase64, 'base64');
  const signature = crypto
    .createHmac('md5', keyBuf)
    .update(canonical, 'utf8')
    .digest('base64');

  return {
    'x-client-token': clientToken,
    'x-tr-signature': `${tsStr}|2|${signature}`
  };
}

/**
 * Weighted similarity scorer (DeepWiki Page 4.4):
 * 50% word overlap + 30% substring containment + 20% Levenshtein similarity.
 */
function computeMovieBoxSimilarity(queryTitle, candidateTitle) {
  const norm = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const q = norm(queryTitle);
  const c = norm(candidateTitle);
  if (!q || !c) return { score: 0, confidence: 'none' };

  const qWords = q.split(' ');
  const cSet = new Set(c.split(' '));
  const overlap =
    qWords.filter((w) => cSet.has(w)).length / Math.max(qWords.length, 1);

  const substringScore = c.includes(q) || q.includes(c) ? 1 : 0;

  const maxLen = Math.max(q.length, c.length, 1);
  const levSim = 1 - levenshtein.get(q, c) / maxLen;

  const score = 0.5 * overlap + 0.3 * substringScore + 0.2 * levSim;
  const confidence =
    score >= 0.9 ? 'high' : score >= 0.7 ? 'medium' : score >= 0.5 ? 'low' : 'none';

  return { score, confidence };
}

/**
 * MovieBox Mobile API Provider (DeepWiki Page 4.4).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title || !process.env.MOVIEBOX_PRIMARY_KEY) {
    return [];
  }

  try {
    const searchUrl = `${MOVIEBOX_API_BASE}/wefeed-mobile-bff/subject-api/search/v2`;
    const bodyStr = JSON.stringify({
      keyword: ctx.title,
      page: 1,
      perPage: 10,
      subjectType: ctx.type === 'series' ? 2 : 1
    });
    const sigHeaders = signRequest('POST', searchUrl, 'application/json', bodyStr);

    const searchRes = await axios.post(searchUrl, bodyStr, {
      timeout: 12000,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'okhttp/4.12.0',
        ...sigHeaders
      }
    });

    const items =
      (searchRes.data &&
        searchRes.data.data &&
        (searchRes.data.data.items || searchRes.data.data.results)) ||
      [];

    let bestItem = null;
    let bestScore = 0;
    for (const item of items) {
      const { score, confidence } = computeMovieBoxSimilarity(
        ctx.title,
        item.title
      );
      if (confidence !== 'none' && score > bestScore) {
        bestScore = score;
        bestItem = item;
      }
    }
    if (!bestItem || !bestItem.subjectId) return [];

    const se = ctx.type === 'series' ? Number(ctx.season || 1) : 0;
    const ep = ctx.type === 'series' ? Number(ctx.episode || 1) : 0;
    const playUrl = `${MOVIEBOX_API_BASE}/wefeed-mobile-bff/subject-api/play-info?subjectId=${encodeURIComponent(
      bestItem.subjectId
    )}&se=${se}&ep=${ep}`;
    const playHeaders = signRequest('GET', playUrl, '', '');

    const playRes = await axios.get(playUrl, {
      timeout: 12000,
      headers: {
        'User-Agent': 'okhttp/4.12.0',
        ...playHeaders
      }
    });

    const streamsData =
      (playRes.data &&
        playRes.data.data &&
        (playRes.data.data.streams || playRes.data.data.downloads)) ||
      [];

    const streams = [];
    for (const entry of streamsData) {
      if (!entry || !isSafePublicUrl(entry.url)) continue;
      const quality = detectQualityLabel(entry.resolutions || entry.quality || '1080p');
      const langTag = entry.audioTrack || entry.lanName ? ` [${entry.audioTrack || entry.lanName}]` : '';
      const sizeStr = formatBytes(Number(entry.size || 0));

      streams.push({
        name: `MovieBox ${quality}`,
        title: `${bestItem.title}${langTag}${sizeStr ? `\n📦 ${sizeStr}` : ''}`,
        url: entry.url,
        quality,
        codecs: extractCodecDetails(entry.format || entry.codecName || 'H.264'),
        size: sizeStr,
        provider: 'MovieBox',
        behaviorHints: { notWebReady: true }
      });
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = {
  getStreams,
  signRequest,
  computeMovieBoxSimilarity
};
