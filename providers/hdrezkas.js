'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('../utils/httpClient');
const { detectQualityLabel } = require('../utils/decoders');

const HDREZKA_BASE = process.env.HDREZKA_BASE_URL || 'https://hdrezka.ag';

/**
 * Parses HDRezka `[1080p]https://...mp4 or https://...m3u8, [720p]...` stream strings (DeepWiki Page 7.1).
 */
function parseHdRezkaStreamString(rawStr) {
  if (!rawStr || typeof rawStr !== 'string') return [];
  const results = [];
  const parts = rawStr.split(',');

  for (const part of parts) {
    const m = part.trim().match(/^\[([^\]]+)\]\s*(.+)$/);
    if (!m) continue;
    const qualityLabel = detectQualityLabel(m[1]);
    const urls = m[2]
      .split(/\s+or\s+/i)
      .map((u) => u.trim())
      .filter((u) => isSafePublicUrl(u));

    for (const url of urls) {
      results.push({ quality: qualityLabel, rawQuality: m[1], url });
    }
  }
  return results;
}

/**
 * HDRezka Standalone & Android-Header Provider (`X-Hdrezka-Android-App: 1`, DeepWiki Page 7.1).
 * Supports both module import and direct CLI flags (`node providers/hdrezkas.js --title "Inception" --type movie --year 2010`).
 */
async function getStreams(ctx) {
  if (!ctx || !ctx.title) return [];

  const androidHeaders = {
    'User-Agent': DEFAULT_USER_AGENT,
    'X-Hdrezka-Android-App': '1',
    'X-Hdrezka-Android-App-Version': '2.2.0'
  };

  try {
    const searchUrl = `${HDREZKA_BASE}/search/?do=search&subaction=search&q=${encodeURIComponent(
      ctx.title
    )}`;
    if (!isSafePublicUrl(searchUrl)) return [];

    const searchRes = await axios.get(searchUrl, {
      timeout: 10000,
      headers: androidHeaders
    });
    const $ = cheerio.load(String(searchRes.data || ''));
    let itemUrl = null;
    let dataId = null;

    $('.b-content__inline_item').each((_i, el) => {
      if (itemUrl) return;
      const link = $(el).find('.b-content__inline_item-link a').first();
      const titleTxt = link.text().trim();
      const infoTxt = $(el).find('.b-content__inline_item-link div').text();
      if (
        titleTxt.toLowerCase().includes(ctx.title.toLowerCase()) &&
        (!ctx.year || infoTxt.includes(String(ctx.year)))
      ) {
        itemUrl = link.attr('href');
        dataId = $(el).attr('data-id');
      }
    });

    if (!itemUrl || !isSafePublicUrl(itemUrl)) return [];

    const detailRes = await axios.get(itemUrl, {
      timeout: 10000,
      headers: androidHeaders
    });
    const html = String(detailRes.data || '');
    const $d = cheerio.load(html);

    const postId =
      dataId ||
      $d('#post_id').val() ||
      (html.match(/initCDN(?:Movies|Series)Events\(\s*(\d+)/) || [])[1];
    if (!postId) return [];

    const translators = [];
    $d('#translators-list .b-translator__item').each((_i, el) => {
      const tid = $d(el).attr('data-translator_id');
      const name = $d(el).text().trim() || 'Original';
      if (tid) translators.push({ id: tid, name });
    });
    if (translators.length === 0) {
      translators.push({ id: '238', name: 'Original / English' });
    }

    const streams = [];
    for (const tr of translators.slice(0, 3)) {
      const form = new URLSearchParams({
        id: String(postId),
        translator_id: String(tr.id),
        action: ctx.type === 'series' ? 'get_stream' : 'get_movie'
      });
      if (ctx.type === 'series' && ctx.season && ctx.episode) {
        form.set('season', String(ctx.season));
        form.set('episode', String(ctx.episode));
      }

      const ajaxRes = await axios.post(
        `${HDREZKA_BASE}/ajax/get_cdn_series/`,
        form.toString(),
        {
          timeout: 10000,
          headers: {
            ...androidHeaders,
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
            Referer: itemUrl
          }
        }
      );

      const data = ajaxRes.data || {};
      const parsed = parseHdRezkaStreamString(String(data.url || ''));
      for (const p of parsed) {
        streams.push({
          name: `HDRezka ${p.quality}`,
          title: `${ctx.title} [${tr.name} · ${p.rawQuality}]`,
          url: p.url,
          quality: p.quality,
          codecs: ['H.264'],
          provider: 'HDRezka',
          behaviorHints: { notWebReady: true }
        });
      }
    }

    return streams;
  } catch (_err) {
    return [];
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const getArg = (flag, def) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  getStreams({
    title: getArg('--title', 'Inception'),
    type: getArg('--type', 'movie'),
    year: getArg('--year', '2010'),
    season: Number(getArg('--season', '1')),
    episode: Number(getArg('--episode', '1'))
  }).then((out) => console.log(JSON.stringify(out, null, 2)));
}

module.exports = { getStreams, parseHdRezkaStreamString };
