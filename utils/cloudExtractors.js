'use strict';

const cheerio = require('cheerio');
const { URL } = require('url');
const { isSafePublicUrl } = require('./httpClient');
const {
  resolveSidToRedirect,
  followRedirectToFilePage,
  extractFinalDownloadFromFilePage
} = require('./linkResolver');
const {
  safeBase64Decode,
  extractObfuscatedRedirectFromHtml
} = require('./decoders');

function safeResolveUrl(href, baseUrl) {
  if (!href) return null;
  try {
    const u = new URL(href.trim(), baseUrl).toString();
    return isSafePublicUrl(u) ? u : null;
  } catch (_err) {
    return null;
  }
}

// ============================================================================
// Group 1 Safelink & Shortener Unwrappers (MoviesMod / DramaDrip / TopMovies)
// ============================================================================

async function unwrapModRefer(urlStr) {
  if (!urlStr || !isSafePublicUrl(urlStr)) return null;
  try {
    const parsed = new URL(urlStr);
    const b64 = parsed.searchParams.get('url') || parsed.searchParams.get('go');
    if (b64) {
      const decoded = safeBase64Decode(b64).trim();
      if (isSafePublicUrl(decoded)) return decoded;
    }
  } catch (_err) {
    // Fall through
  }
  return urlStr;
}

async function bypassHrefli(urlStr, session) {
  if (!urlStr || !isSafePublicUrl(urlStr)) return null;
  try {
    const parsed = new URL(urlStr);
    if (parsed.hostname.endsWith('href.li') && parsed.search.startsWith('?')) {
      const target = parsed.search.slice(1);
      if (isSafePublicUrl(target)) return target;
    }
    const res = await session.get(urlStr);
    const html = String(res.data || '');
    const decoded = extractObfuscatedRedirectFromHtml(html);
    if (decoded) return decoded;
    const $ = cheerio.load(html);
    const nextHref =
      $('a[href*="unblockedgames"], a[href*="driveseed"], a[href*="driveleech"], a.btn')
        .first()
        .attr('href');
    return safeResolveUrl(nextHref, urlStr) || urlStr;
  } catch (_err) {
    return null;
  }
}

async function cinematickitBypass(urlStr, session) {
  if (!urlStr || !isSafePublicUrl(urlStr)) return null;
  try {
    const res = await session.get(urlStr);
    const html = String(res.data || '');
    const $ = cheerio.load(html);

    const anchor = $(
      '.timed-content-client_show_0_5_0 a, .entry-content a[href*="sid="], .entry-content a[href*="driveseed"], .entry-content a[href*="driveleech"], a.maxbutton'
    )
      .first()
      .attr('href');

    if (anchor) {
      return safeResolveUrl(anchor, urlStr);
    }
    return extractObfuscatedRedirectFromHtml(html);
  } catch (_err) {
    return null;
  }
}

async function cinematickitloadBypass(urlStr, session, episodeNum = null) {
  if (!urlStr || !isSafePublicUrl(urlStr)) return [];
  try {
    const res = await session.get(urlStr);
    const $ = cheerio.load(String(res.data || ''));
    const links = [];

    $('a[href]').each((_i, el) => {
      const txt = $(el).text().trim();
      const href = $(el).attr('href');
      const full = safeResolveUrl(href, urlStr);
      if (!full) return;

      if (episodeNum) {
        const epRe = new RegExp(
          `(?:episode|ep|e)\\s*0*${Number(episodeNum)}\\b`,
          'i'
        );
        if (!epRe.test(txt) && !epRe.test($(el).parent().text())) return;
      }

      if (
        /unblockedgames|examzculture|\?sid=|driveseed|driveleech|modrefer|leechpro/i.test(
          full
        )
      ) {
        links.push(full);
      }
    });

    return links;
  } catch (_err) {
    return [];
  }
}

/**
 * End-to-end resolver for Group-1 WordPress links:
 * Unwraps modrefer / href.li / modpro / cinematickit / leechpro -> 6-step SID -> Driveseed waterfall.
 */
async function resolveShortenerToDirectCdn(rawUrl, session, validateFn = null) {
  if (!rawUrl || !isSafePublicUrl(rawUrl)) return null;

  let current = await unwrapModRefer(rawUrl);
  if (!current) return null;

  if (/href\.li/i.test(current)) {
    current = await bypassHrefli(current, session);
  }
  if (
    current &&
    /modpro\.blog|cinematickit|leechpro\.blog|episodes\.modpro/i.test(current)
  ) {
    current = (await cinematickitBypass(current, session)) || current;
  }
  if (!current) return null;

  // Step through 6-step SID challenge if pointing at an SID gate
  if (/\?sid=|unblockedgames|examzculture|tech\./i.test(current)) {
    current = await resolveSidToRedirect({
      sidUrl: current,
      get: session.get,
      post: session.post,
      jar: session.jar
    });
  }
  if (!current || !isSafePublicUrl(current)) return null;

  // Follow Driveseed / Driveleech file page and run 4-button waterfall
  if (/driveseed|driveleech|workerseed/i.test(current)) {
    const pageInfo = await followRedirectToFilePage({
      redirectUrl: current,
      get: session.get
    });
    if (!pageInfo || !pageInfo.$) return null;

    return extractFinalDownloadFromFilePage(pageInfo.$, {
      filePageUrl: pageInfo.finalUrl,
      get: session.get,
      post: session.post,
      validate: validateFn
    });
  }

  if (
    /\.(?:mkv|mp4|m3u8|webm|avi)(?:\?|$)/i.test(current) ||
    /workers\.dev|\.r2\.dev|video-leech|video-seed|workerseed|pixeldrain/i.test(
      current
    )
  ) {
    return isSafePublicUrl(current) ? current : null;
  }
  return null;
}

// ============================================================================
// Group 2 Cloud Host Extractors (HubCloud / GDFlix / Pixeldrain / StreamTape)
// ============================================================================

function extractPixelDrain(urlStr) {
  if (!urlStr) return null;
  const m = urlStr.match(/pixeldrain\.(?:com|dev|net)\/(?:u|api\/file)\/([A-Za-z0-9_-]+)/i);
  if (!m || !m[1]) return null;
  return `https://pixeldrain.com/api/file/${m[1]}?download`;
}

async function extractBuzzServer(buzzUrl, session) {
  if (!isSafePublicUrl(buzzUrl)) return null;
  const dlTarget = `${buzzUrl.replace(/\/+$/, '')}/download`;
  try {
    const res = await session.get(dlTarget, {
      maxRedirects: 0,
      validateStatus: (s) => s >= 200 && s < 400,
      headers: { Referer: buzzUrl }
    });
    const hxRedirect =
      res.headers && (res.headers['hx-redirect'] || res.headers.location);
    const resolved = safeResolveUrl(hxRedirect, buzzUrl);
    return resolved || null;
  } catch (_err) {
    return null;
  }
}

async function resolveHubCloud10Gbps(tenGbpsUrl, refererUrl, session) {
  let current = tenGbpsUrl;
  for (let hop = 0; hop < 4; hop++) {
    if (!isSafePublicUrl(current)) return null;
    try {
      const parsedCur = new URL(current);
      const embeddedLink =
        parsedCur.searchParams.get('link') || parsedCur.searchParams.get('url');
      if (embeddedLink && isSafePublicUrl(embeddedLink)) {
        return embeddedLink;
      }

      const res = await session.get(current, {
        maxRedirects: 0,
        timeout: 4500,
        validateStatus: (s) => s >= 200 && s < 400,
        headers: { Referer: refererUrl }
      });
      const loc = res.headers && res.headers.location;
      if (res.status >= 300 && res.status < 400 && loc) {
        const nextUrl = safeResolveUrl(loc, current);
        if (!nextUrl) return null;
        const parsedNext = new URL(nextUrl);
        const linkParam =
          parsedNext.searchParams.get('link') || parsedNext.searchParams.get('url');
        if (linkParam && isSafePublicUrl(linkParam)) {
          return linkParam;
        }
        current = nextUrl;
        continue;
      }
      const ct = String((res.headers && res.headers['content-type']) || '').toLowerCase();
      if (ct.includes('video/') || ct.includes('octet-stream')) {
        return current;
      }
      return null;
    } catch (_err) {
      return null;
    }
  }
  return null;
}

/**
 * Unwraps FastDL (`fastdl.beer/embed?download=...`, `dl.fastdlserver.site/?id=...`, `fast-dl`)
 * either from inline `var reurl = "...link=https://..."` or by delegating redirected GDFlix pages.
 */
async function extractFastDl(urlStr, session, refererUrl = '') {
  if (!isSafePublicUrl(urlStr)) return [];
  try {
    const res = await session.get(urlStr, {
      headers: refererUrl ? { Referer: refererUrl } : {}
    });
    const html = String(res.data || '');
    const finalUrl =
      (res.request && res.request.res && res.request.res.responseUrl) || urlStr;

    const reurlMatch = html.match(/var\s+reurl\s*=\s*["']([^"']+)["']/i);
    if (reurlMatch && reurlMatch[1]) {
      let candidate = reurlMatch[1];
      try {
        const u = new URL(candidate, finalUrl);
        candidate = u.searchParams.get('link') || u.searchParams.get('url') || candidate;
      } catch (_e) {
        if (candidate.includes('link=')) {
          candidate = candidate.split('link=').pop();
        }
      }
      try {
        candidate = decodeURIComponent(candidate.trim());
      } catch (_e) {}
      if (isSafePublicUrl(candidate)) {
        return [{ url: candidate, sourceType: 'FastDL', host: 'FastDL' }];
      }
    }

    if (/gdflix|gdlink|instadl\.rest|fastdlserver/i.test(`${finalUrl} ${html}`)) {
      const $ = cheerio.load(html);
      const out = [];
      const tasks = [];
      $('a[href]').each((_i, el) => {
        const text = $(el).text().replace(/\s+/g, ' ').trim();
        const fullHref = safeResolveUrl($(el).attr('href'), finalUrl);
        if (!fullHref || fullHref.includes('/login')) return;
        if (/instant\s*dl|instadl\.rest/i.test(`${text} ${fullHref}`)) {
          tasks.push(
            resolveHubCloud10Gbps(fullHref, finalUrl, session).then((u) => {
              if (u) out.push({ url: u, sourceType: 'Instant10Gbps', host: 'GDFlix' });
            })
          );
        } else if (/pixeldrain/i.test(`${text} ${fullHref}`)) {
          const pd = extractPixelDrain(fullHref);
          if (pd) out.push({ url: pd, sourceType: 'PixelDrain', host: 'Pixeldrain' });
        } else if (/cloud\s*download|direct\s*dl/i.test(text)) {
          out.push({ url: fullHref, sourceType: 'GDFlix', host: 'GDFlix' });
        }
      });
      if (tasks.length > 0) await Promise.allSettled(tasks);
      return out;
    }
  } catch (_err) {
    // Ignore
  }
  return [];
}

async function verifyPixelDrainAlive(pdUrl, session) {
  if (!isSafePublicUrl(pdUrl)) return false;
  try {
    const res = await session.head(pdUrl, {
      timeout: 2500,
      maxRedirects: 2,
      validateStatus: (s) => s >= 200 && s < 400
    });
    return Boolean(res && res.status >= 200 && res.status < 400);
  } catch (_e) {
    return false;
  }
}

/**
 * Extracts playable CDN links (`FSL Server`, `FSLv2`, `Download File`, `BuzzServer`, `PixelServer`,
 * and `10Gbps` unwrapped to direct `googleusercontent` / R2 URL) from HubCloud / HubDrive / HubCDN pages.
 */
async function extractHubCloud(urlStr, session, opts = {}) {
  if (!isSafePublicUrl(urlStr)) return [];
  const skip10Gbps = Boolean(opts.skip10Gbps);
  const results = [];

  try {
    // Support HubCloud's `search-recover.php?from_ac=...&q=<base64>` JSON file resolver (used by ZinkMovies)
    let resolvedEntryUrl = urlStr;
    if (/search-recover\.php/i.test(urlStr)) {
      try {
        const parsedSr = new URL(urlStr);
        const fromAc = parsedSr.searchParams.get('from_ac') || '';
        const qB64 = parsedSr.searchParams.get('q') || '';
        const qPlain = safeBase64Decode(qB64.replace(/-/g, '+').replace(/_/g, '/')).trim();
        if (fromAc && qPlain) {
          const apiParams = new URLSearchParams({
            api: 'search',
            q: qPlain,
            page: '1',
            from_ac: fromAc
          });
          const srRes = await session.get(
            `${parsedSr.origin}${parsedSr.pathname}?${apiParams.toString()}`,
            { headers: { Accept: 'application/json', Referer: urlStr } }
          );
          const srData =
            typeof srRes.data === 'string' ? JSON.parse(srRes.data) : srRes.data;
          const firstHit = srData && Array.isArray(srData.hits) && srData.hits[0];
          if (firstHit && isSafePublicUrl(firstHit.url)) {
            resolvedEntryUrl = firstHit.url;
          }
        }
      } catch (_srErr) {
        // Fall back to direct GET
      }
    }

    const res1 = await session.get(resolvedEntryUrl);
    let html = String(res1.data || '');
    let $ = cheerio.load(html);
    let currentUrl = resolvedEntryUrl;

    // Follow intermediate "Generate Direct Download Link" button if present
    const genHref = $(
      'a#download, a:contains("Generate Direct"), a[href*="hubcloud"][href*="token="], a.btn-primary[href*="gamerxyt"]'
    )
      .first()
      .attr('href');

    if (genHref) {
      const nextHop = safeResolveUrl(genHref, currentUrl);
      if (nextHop && nextHop !== currentUrl) {
        const res2 = await session.get(nextHop, { headers: { Referer: currentUrl } });
        html = String(res2.data || '');
        $ = cheerio.load(html);
        currentUrl = nextHop;
      }
    }

    const buttonTasks = [];
    $('a[href]').each((_i, el) => {
      const label = $(el).text().replace(/\s+/g, ' ').trim();
      const rawHref = $(el).attr('href');
      const fullHref = safeResolveUrl(rawHref, currentUrl);
      if (!fullHref) return;

      if (/10\s*gbps/i.test(label)) {
        if (!skip10Gbps) {
          buttonTasks.push(
            resolveHubCloud10Gbps(fullHref, currentUrl, session).then((direct10g) => {
              if (direct10g) {
                results.push({ url: direct10g, sourceType: '10Gbps', host: 'HubCloud' });
              }
            })
          );
        }
        return;
      }

      if (/fslv2|fsl\s*server|s3\s*server|download\s*file|direct\s*download/i.test(label)) {
        results.push({ url: fullHref, sourceType: 'FSL', host: 'HubCloud' });
      } else if (/pixeldrain|pixelserver/i.test(label) || /pixeldrain/i.test(fullHref)) {
        const pd = extractPixelDrain(fullHref);
        if (pd && isSafePublicUrl(pd)) {
          buttonTasks.push(
            verifyPixelDrainAlive(pd, session).then((alive) => {
              if (alive) {
                results.push({ url: pd, sourceType: 'PixelServer', host: 'Pixeldrain' });
              }
            })
          );
        }
      } else if (/buzzserver/i.test(label)) {
        buttonTasks.push(
          extractBuzzServer(fullHref, session).then((u) => {
            if (u) results.push({ url: u, sourceType: 'BuzzServer', host: 'HubCloud' });
          })
        );
      }
    });

    if (buttonTasks.length > 0) {
      await Promise.allSettled(buttonTasks);
    }
  } catch (_err) {
    // Return partial results
  }

  return results;
}

/**
 * Extracts direct download buttons (`DIRECT DL`, `CLOUD DOWNLOAD [R2]`, `PixelDrain DL`, `Instant DL`)
 * from GDFlix pages (DeepWiki Page 4.3).
 */
async function extractGdFlix(urlStr, session) {
  if (!isSafePublicUrl(urlStr)) return [];
  const results = [];

  try {
    const res = await session.get(urlStr);
    const finalUrl =
      (res.request && res.request.res && res.request.res.responseUrl) || urlStr;
    const $ = cheerio.load(String(res.data || ''));
    const tasks = [];

    $('a[href]').each((_i, el) => {
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      const fullHref = safeResolveUrl($(el).attr('href'), finalUrl);
      if (!fullHref || fullHref.includes('/login')) return;

      if (/instant\s*dl|instadl\.rest/i.test(`${text} ${fullHref}`)) {
        tasks.push(
          resolveHubCloud10Gbps(fullHref, finalUrl, session).then((u) => {
            if (u) results.push({ url: u, sourceType: 'Instant10Gbps', host: 'GDFlix' });
          })
        );
      } else if (/pixeldrain/i.test(text) || /pixeldrain/i.test(fullHref)) {
        const pd = extractPixelDrain(fullHref);
        if (pd) {
          tasks.push(
            verifyPixelDrainAlive(pd, session).then((alive) => {
              if (alive) {
                results.push({ url: pd, sourceType: 'PixelDrain', host: 'Pixeldrain' });
              }
            })
          );
        }
      } else if (/cloud\s*download|r2|direct\s*dl/i.test(text)) {
        results.push({ url: fullHref, sourceType: 'GDFlix', host: 'GDFlix' });
      }
    });

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  } catch (_err) {
    // Ignore upstream error
  }

  return results;
}

async function extractStreamTape(urlStr, session) {
  if (!isSafePublicUrl(urlStr)) return [];
  try {
    const res = await session.get(urlStr);
    const html = String(res.data || '');
    const match = html.match(
      /getElementById\(['"]robotlink['"]\)\.innerHTML\s*=\s*['"]([^'"]+)['"]\s*\+\s*\(['"]([^'"]+)['"]\)\.substring\((\d+)\)/
    );
    if (match) {
      const [, prefix, tokenPart, cutStr] = match;
      const cut = parseInt(cutStr, 10) || 0;
      const assembled = `https:${prefix}${tokenPart.substring(cut)}`;
      if (isSafePublicUrl(assembled)) {
        return [{ url: assembled, sourceType: 'StreamTape', host: 'StreamTape' }];
      }
    }
  } catch (_err) {
    // Ignore
  }
  return [];
}

/**
 * 8-way extractor dispatcher (`loadExtractor`, DeepWiki Page 4.3):
 * Routes `hubCloud`, `hubDrive`, `hubCdn`, `hbLinks`, `hubStream`, `gdFlix`,
 * `pixelDrain`, and `streamTape`, while intentionally skipping ad-heavy `linkrit`.
 */
async function loadExtractor(urlStr, session, opts = {}) {
  if (!urlStr || !isSafePublicUrl(urlStr)) return [];
  const lower = urlStr.toLowerCase();

  if (lower.includes('linkrit')) {
    return [];
  }
  if (lower.includes('pixeldrain')) {
    const pd = extractPixelDrain(urlStr);
    return pd ? [{ url: pd, sourceType: 'PixelDrain', host: 'Pixeldrain' }] : [];
  }
  if (lower.includes('gdflix') || lower.includes('gdlink') || lower.includes('fastdlserver')) {
    return extractGdFlix(urlStr, session);
  }
  if (lower.includes('fastdl') || lower.includes('fast-dl')) {
    return extractFastDl(urlStr, session, opts.referer || '');
  }
  if (lower.includes('streamtape')) {
    return extractStreamTape(urlStr, session);
  }
  if (
    /hubcloud|hubdrive|hubcdn|hblinks|hubstream|gamerxyt/i.test(lower)
  ) {
    // Unwrap intermediate hblinks/hubdrive container if needed
    if (lower.includes('hblinks') || lower.includes('hubdrive')) {
      try {
        const res = await session.get(urlStr);
        const $ = cheerio.load(String(res.data || ''));
        const candidates = [];
        $(
          'a[href*="hubcloud"], a[href*="hubcdn"], a[href*="gdflix"], a[href*="pixeldrain"]'
        ).each((_i, el) => {
          const href = $(el).attr('href');
          const resolved = safeResolveUrl(href, urlStr);
          if (!resolved || resolved === urlStr) return;
          const txt = `${$(el).closest('p, h3, h4, h5, div').prev().text()} ${$(el).parent().text()} ${$(el).text()}`.replace(
            /\s+/g,
            ' '
          );
          candidates.push({ url: resolved, text: txt });
        });

        let chosen = candidates[0] && candidates[0].url;
        if (opts.episode && candidates.length > 1) {
          const epRe = new RegExp(
            `(?:episode|ep|e)\\s*0*${Number(opts.episode)}\\b`,
            'i'
          );
          const epMatch = candidates.find((c) => epRe.test(c.text));
          if (epMatch) chosen = epMatch.url;
        }
        if (chosen) {
          return loadExtractor(chosen, session, opts);
        }
      } catch (_err) {
        return [];
      }
    }
    return extractHubCloud(urlStr, session, opts);
  }

  return [];
}

module.exports = {
  unwrapModRefer,
  bypassHrefli,
  cinematickitBypass,
  cinematickitloadBypass,
  resolveShortenerToDirectCdn,
  extractPixelDrain,
  extractBuzzServer,
  extractHubCloud,
  extractGdFlix,
  extractFastDl,
  extractStreamTape,
  loadExtractor
};
