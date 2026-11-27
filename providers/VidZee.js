'use strict';

const axios = require('axios');
const {
  applyProxyUrl,
  isSafePublicUrl,
  DEFAULT_USER_AGENT
} = require('../utils/httpClient');
const { detectQualityLabel, extractCodecDetails } = require('../utils/decoders');

const VIDZEE_REFERER = 'https://core.vidzee.wtf/';
const VIDZEE_SERVERS = [3, 4, 5];

function getVidzeeProxy() {
  return process.env.VIDZEE_PROXY_URL || process.env.SHOWBOX_PROXY_URL_VALUE || '';
}

async function fetchSingleVidzeeServer(ctx, sr) {
  const params = new URLSearchParams({
    id: String(ctx.tmdbId),
    sr: String(sr)
  });
  if (ctx.type === 'series' && ctx.season && ctx.episode) {
    params.set('ss', String(ctx.season));
    params.set('ep', String(ctx.episode));
  }

  const rawUrl = `https://player.vidzee.wtf/api/server?${params.toString()}`;
  const targetUrl = applyProxyUrl(rawUrl, getVidzeeProxy());

  const res = await axios.get(targetUrl, {
    timeout: 7000,
    headers: {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: VIDZEE_REFERER,
      Origin: 'https://core.vidzee.wtf'
    }
  });

  const data = res.data || {};
  const entries = Array.isArray(data.url)
    ? data.url
    : data.url
      ? [{ link: data.url, lang: data.lang || 'English' }]
      : Array.isArray(data.sources)
        ? data.sources
        : [];

  const out = [];
  for (const item of entries) {
    const streamUrl = item.link || item.url || item.file;
    if (!streamUrl || !isSafePublicUrl(streamUrl)) continue;

    const quality = detectQualityLabel(item.quality || item.name || '1080p');
    const lang = item.lang || item.language || 'English';
    const codecs = extractCodecDetails(String(item.name || ''));

    out.push({
      name: `VidZee ${quality}`,
      title: `VidZee Server #${sr} (${lang})`,
      url: streamUrl,
      quality,
      codecs,
      provider: 'VidZee',
      headers: { Referer: VIDZEE_REFERER },
      behaviorHints: {
        notWebReady: true,
        proxyHeaders: {
          request: {
            Referer: VIDZEE_REFERER,
            Origin: 'https://core.vidzee.wtf'
          }
        }
      }
    });
  }

  return out;
}

/**
 * Queries VidZee servers `sr=3`, `sr=4`, and `sr=5` in parallel (DeepWiki Page 4.4).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.tmdbId) return [];

  const settled = await Promise.allSettled(
    VIDZEE_SERVERS.map((sr) => fetchSingleVidzeeServer(ctx, sr))
  );

  const streams = [];
  for (const item of settled) {
    if (item.status === 'fulfilled' && Array.isArray(item.value)) {
      streams.push(...item.value);
    }
  }
  return streams;
}

module.exports = { getStreams };
