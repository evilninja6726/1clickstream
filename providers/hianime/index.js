'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../../utils/httpClient');
const {
  sanitizeCacheSegment,
  resolveSafeCachePath
} = require('../../utils/redisCache');

const HIANIME_API_BASE =
  process.env.HIANIME_API_URL || 'https://aniwatch-api-net.vercel.app/api/v2/hianime';

function getHiAnimeCacheDir() {
  if (process.env.VERCEL) {
    return '/tmp/.hianime_cache';
  }
  return path.join(__dirname, '.hianime_cache');
}

async function readLocalJson(fileKey) {
  if (process.env.DISABLE_CACHE === 'true') return null;
  try {
    const filePath = resolveSafeCachePath(getHiAnimeCacheDir(), '', fileKey);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
  } catch (_err) {
    return null;
  }
}

async function writeLocalJson(fileKey, data) {
  if (process.env.DISABLE_CACHE === 'true') return;
  try {
    const filePath = resolveSafeCachePath(getHiAnimeCacheDir(), '', fileKey);
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, JSON.stringify(data), 'utf8');
  } catch (_err) {
    // Non-fatal
  }
}

/**
 * HiAnime Specialist Provider (DeepWiki Page 4.5):
 * Resolves anime arc slugs, caches in `.hianime_cache/`, and maps `useRelativeEpisodeNumber`
 * to solve Western TMDB Season/Episode vs Anime arc numbering mismatches.
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const useRelative =
      ctx.userConfig && ctx.userConfig.useRelativeEpisodeNumber === 'false'
        ? false
        : true;

    const searchQuery =
      ctx.type === 'series' && ctx.season && Number(ctx.season) > 1 && useRelative
        ? `${ctx.title} Season ${ctx.season}`
        : ctx.title;

    const slugCacheKey = sanitizeCacheSegment(`hianime_slug_${searchQuery.toLowerCase()}`);
    let animeId = await readLocalJson(slugCacheKey);

    if (!animeId) {
      const searchUrl = `${HIANIME_API_BASE.replace(/\/+$/, '')}/search?q=${encodeURIComponent(
        searchQuery
      )}`;
      if (!isSafePublicUrl(searchUrl)) return [];

      const searchRes = await axios.get(searchUrl, {
        timeout: 10000,
        headers: { 'User-Agent': DEFAULT_USER_AGENT }
      });
      const animes =
        (searchRes.data && searchRes.data.data && searchRes.data.data.animes) || [];
      if (animes.length === 0 || !animes[0].id) return [];

      animeId = animes[0].id;
      await writeLocalJson(slugCacheKey, animeId);
    }

    const epCacheKey = sanitizeCacheSegment(`hianime_episodes_${animeId}`);
    let episodes = await readLocalJson(epCacheKey);

    if (!Array.isArray(episodes)) {
      const epUrl = `${HIANIME_API_BASE.replace(/\/+$/, '')}/anime/${encodeURIComponent(
        animeId
      )}/episodes`;
      const epRes = await axios.get(epUrl, {
        timeout: 10000,
        headers: { 'User-Agent': DEFAULT_USER_AGENT }
      });
      episodes =
        (epRes.data && epRes.data.data && epRes.data.data.episodes) || [];
      if (episodes.length > 0) {
        await writeLocalJson(epCacheKey, episodes);
      }
    }

    if (!Array.isArray(episodes) || episodes.length === 0) return [];

    const targetEpNum = ctx.type === 'series' ? Number(ctx.episode || 1) : 1;
    const matchedEp = useRelative
      ? episodes[targetEpNum - 1] || episodes.find((e) => Number(e.number) === targetEpNum)
      : episodes.find((e) => Number(e.number) === targetEpNum) || episodes[0];

    if (!matchedEp || !matchedEp.episodeId) return [];

    const streams = [];
    for (const category of ['sub', 'dub']) {
      try {
        const srcUrl = `${HIANIME_API_BASE.replace(
          /\/+$/,
          ''
        )}/episode/sources?animeEpisodeId=${encodeURIComponent(
          matchedEp.episodeId
        )}&category=${category}`;
        const srcRes = await axios.get(srcUrl, {
          timeout: 10000,
          headers: { 'User-Agent': DEFAULT_USER_AGENT }
        });
        const data = (srcRes.data && srcRes.data.data) || {};
        const sources = Array.isArray(data.sources) ? data.sources : [];
        const tracks = Array.isArray(data.tracks) ? data.tracks : [];
        const subtitles = tracks
          .filter((t) => t && t.kind === 'captions' && isSafePublicUrl(t.file))
          .map((t, i) => ({
            id: `hianime-${category}-sub-${i}`,
            url: t.file,
            lang: t.label || 'eng'
          }));

        for (const s of sources) {
          if (!s || !isSafePublicUrl(s.url)) continue;
          streams.push({
            name: `HiAnime ${category.toUpperCase()}`,
            title: `${ctx.title} Ep ${targetEpNum} (${category.toUpperCase()} · HLS)`,
            url: s.url,
            quality: '1080p',
            codecs: ['H.264'],
            provider: 'HiAnime',
            subtitles,
            behaviorHints: { notWebReady: true }
          });
        }
      } catch (_err) {
        // Continue if dub or sub track is unavailable
      }
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
