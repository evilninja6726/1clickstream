'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { unpackKwikScript, detectQualityLabel } = require('../utils/decoders');

const ANIMEPAHE_BASE = process.env.ANIMEPAHE_BASE_URL || 'https://animepahe.ru';
const EPISODES_PER_PAGE = 30;

/**
 * AnimePahe Specialist Provider (DeepWiki Page 4.5):
 * Searches `animepahe.ru/api?m=search`, calculates which 30-episode `/api?m=release` page
 * holds the target episode, scrapes Kwik embed links (`kwik.cx/e/{id}`), and unpacks `.m3u8`
 * streams via pure deterministic base-math (`unpackKwikScript`, zero `eval`).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const searchUrl = `${ANIMEPAHE_BASE}/api?m=search&q=${encodeURIComponent(ctx.title)}`;
    if (!isSafePublicUrl(searchUrl)) return [];

    const searchRes = await axios.get(searchUrl, {
      timeout: 10000,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Cookie: '__ddg2_=1clickstream'
      }
    });

    const matches = (searchRes.data && searchRes.data.data) || [];
    if (!Array.isArray(matches) || matches.length === 0) return [];

    const animeSession = matches[0].session;
    if (!animeSession) return [];

    const targetEp = ctx.type === 'series' ? Math.max(1, Number(ctx.episode || 1)) : 1;
    const pageNum = Math.ceil(targetEp / EPISODES_PER_PAGE);

    const relRes = await axios.get(
      `${ANIMEPAHE_BASE}/api?m=release&id=${encodeURIComponent(
        animeSession
      )}&sort=episode_asc&page=${pageNum}`,
      {
        timeout: 10000,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Cookie: '__ddg2_=1clickstream'
        }
      }
    );

    const epList = (relRes.data && relRes.data.data) || [];
    const epEntry =
      epList.find((e) => Number(e.episode) === targetEp) ||
      epList[(targetEp - 1) % EPISODES_PER_PAGE];
    if (!epEntry || !epEntry.session) return [];

    const playPageUrl = `${ANIMEPAHE_BASE}/play/${encodeURIComponent(
      animeSession
    )}/${encodeURIComponent(epEntry.session)}`;
    const playRes = await axios.get(playPageUrl, {
      timeout: 10000,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Cookie: '__ddg2_=1clickstream'
      }
    });

    const $ = cheerio.load(String(playRes.data || ''));
    const kwikTargets = [];
    $('#resolutionMenu button[data-src], a[data-src]').each((_i, el) => {
      const kwikUrl = $(el).attr('data-src');
      const resLabel = $(el).attr('data-resolution') || $(el).text();
      const audio = $(el).attr('data-audio') || 'jpn';
      if (kwikUrl && isSafePublicUrl(kwikUrl)) {
        kwikTargets.push({ kwikUrl, resLabel, audio });
      }
    });

    const streams = [];
    const unpackedResults = await Promise.allSettled(
      kwikTargets.slice(0, 6).map(async (item) => {
        const kwikRes = await axios.get(item.kwikUrl, {
          timeout: 10000,
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: `${ANIMEPAHE_BASE}/`
          }
        });
        const m3u8List = unpackKwikScript(String(kwikRes.data || ''));
        return m3u8List.map((url) => {
          const quality = detectQualityLabel(`${item.resLabel}p`);
          return {
            name: `AnimePahe ${quality}`,
            title: `${ctx.title} Ep ${targetEp} (${String(
              item.audio
            ).toUpperCase()} · Kwik HLS)`,
            url,
            quality,
            codecs: ['H.264'],
            provider: 'AnimePahe',
            headers: { Referer: 'https://kwik.cx/' },
            behaviorHints: { notWebReady: true }
          };
        });
      })
    );

    for (const r of unpackedResults) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        streams.push(...r.value);
      }
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
