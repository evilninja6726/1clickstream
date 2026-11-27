'use strict';

const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { detectQualityLabel, extractCodecDetails } = require('../utils/decoders');

const DESIFLIX_BASE = 'https://manifest.desitvhub.eu.org';

/**
 * DesiFlix Indian Web Series, Bollywood & Dual-Audio Direct Stream Provider.
 */
async function getStreams(ctx) {
  if (!ctx || (!ctx.imdbId && !ctx.tmdbId)) return [];

  const isSeries = ctx.type === 'series';
  const idsToTry = [ctx.imdbId, ctx.tmdbId].filter(Boolean);

  for (const id of idsToTry) {
    const endpoint = isSeries
      ? `${DESIFLIX_BASE}/stream/series/${encodeURIComponent(id)}:${Number(
          ctx.season || 1
        )}:${Number(ctx.episode || 1)}.json`
      : `${DESIFLIX_BASE}/stream/movie/${encodeURIComponent(id)}.json`;

    try {
      const res = await axios.get(endpoint, {
        timeout: 10000,
        headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'application/json' }
      });
      const list = (res.data && res.data.streams) || [];
      if (!Array.isArray(list) || list.length === 0) continue;

      const out = [];
      for (const item of list) {
        const rawUrl = item && (item.url || item.externalUrl);
        if (!rawUrl || !isSafePublicUrl(rawUrl)) continue;

        const combined = `${item.name || ''} ${item.title || ''} ${rawUrl}`;
        const quality = detectQualityLabel(combined);
        const codecs = extractCodecDetails(combined);
        const sizeMatch = combined.match(/([\d.]+\s*(?:GB|MB))/i);
        const sizeStr = sizeMatch ? sizeMatch[1].toUpperCase() : '';

        out.push({
          name: `DesiFlix ${quality === 'Auto' ? '1080p' : quality}`,
          title: `${ctx.title} — Hindi / Dual-Audio${
            sizeStr ? `\n📦 ${sizeStr}` : ''
          }`,
          url: rawUrl,
          quality: quality === 'Auto' ? '1080p' : quality,
          codecs,
          size: sizeStr,
          provider: 'DesiFlix',
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: `${DESIFLIX_BASE}/`
          },
          behaviorHints: { notWebReady: true }
        });
      }

      if (out.length > 0) return out;
    } catch (_e) {
      // Try fallback ID
    }
  }

  return [];
}

module.exports = { getStreams };
