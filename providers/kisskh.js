'use strict';

const axios = require('axios');
const { getProviderDomain } = require('../utils/domainResolver');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');

/**
 * KissKH JSON REST API Provider (Dramas, Anime & Movies with Direct HLS + English Subtitles).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  try {
    const baseDomain = await getProviderDomain('kisskh');
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: `${baseDomain}/`,
      Accept: 'application/json'
    };

    const searchRes = await axios.get(
      `${baseDomain}/api/DramaList/Search?q=${encodeURIComponent(ctx.title)}&type=0`,
      { timeout: 5500, headers }
    );
    const list = Array.isArray(searchRes.data) ? searchRes.data : [];
    if (list.length === 0) return [];

    const wantLower = ctx.title.toLowerCase();
    const matched =
      list.find((item) => {
        const t = String(item.title || '').toLowerCase();
        if (ctx.type === 'series' && ctx.season && Number(ctx.season) > 1) {
          return t.includes(wantLower) && t.includes(`season ${ctx.season}`);
        }
        return t === wantLower || t.startsWith(wantLower);
      }) || list[0];

    if (!matched || !matched.id) return [];

    const detailRes = await axios.get(
      `${baseDomain}/api/DramaList/Drama/${encodeURIComponent(matched.id)}?isq=false`,
      { timeout: 5500, headers }
    );
    const episodes = (detailRes.data && detailRes.data.episodes) || [];
    if (episodes.length === 0) return [];

    const wantEp = ctx.type === 'series' && ctx.episode ? Number(ctx.episode) : 1;
    const epObj =
      episodes.find((e) => Math.round(Number(e.number)) === wantEp) ||
      (ctx.type === 'movie' ? episodes[0] : null);
    if (!epObj || !epObj.id) return [];

    const subRes = await axios
      .get(`${baseDomain}/api/Sub/${encodeURIComponent(epObj.id)}`, {
        timeout: 4500,
        headers
      })
      .catch(() => ({ data: [] }));
    const subtitles = Array.isArray(subRes.data)
      ? subRes.data
          .filter((s) => s && isSafePublicUrl(s.src))
          .slice(0, 8)
          .map((s, idx) => ({
            id: `kisskh-sub-${idx}`,
            url: s.src,
            lang: s.label || s.land || 'eng'
          }))
      : [];

    const vidRes = await axios.get(
      `${baseDomain}/api/DramaList/Episode/${encodeURIComponent(epObj.id)}.png?err=false&ts=&time=`,
      { timeout: 5500, headers }
    );
    const vData = vidRes.data || {};
    const videoUrl = vData.Video || vData.video || vData.ThirdParty;
    if (!videoUrl || !isSafePublicUrl(videoUrl)) return [];

    const pbHeaders = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: `${baseDomain}/`,
      Origin: baseDomain
    };

    return [
      {
        name: 'KissKH 1080p',
        title: `${matched.title} — Direct HLS [English Sub / Original]`,
        url: videoUrl,
        quality: '1080p',
        codecs: ['H.264'],
        provider: 'KissKH',
        subtitles,
        headers: pbHeaders,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: { request: pbHeaders }
        }
      }
    ];
  } catch (_err) {
    return [];
  }
}

module.exports = { getStreams };
