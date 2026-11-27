'use strict';

const cheerio = require('cheerio');
const FormData = require('form-data');
const { URL } = require('url');
const { isSafePublicUrl } = require('./httpClient');

function defaultLog(...args) {
  if (
    process.env.LINKRESOLVER_DEBUG === 'true' ||
    process.env.DEBUG === 'true'
  ) {
    console.log('[LinkResolver]', ...args);
  }
}

function resolveRelativeUrl(href, baseUrl) {
  if (!href) return null;
  try {
    const resolved = new URL(href.trim(), baseUrl).toString();
    return isSafePublicUrl(resolved) ? resolved : null;
  } catch (_err) {
    return null;
  }
}

function extractMetaRefreshUrl(html, baseUrl) {
  if (!html) return null;
  const m = html.match(
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'\s>]+)["']/i
  );
  if (m && m[1]) {
    return resolveRelativeUrl(m[1].replace(/['"]/g, ''), baseUrl);
  }
  return null;
}

function extractJsLocationUrl(html, baseUrl) {
  if (!html) return null;
  const m =
    html.match(/window\.location\.(?:replace|assign)\(\s*["']([^"']+)["']\s*\)/i) ||
    html.match(/window\.location(?:\.href)?\s*=\s*["']([^"']+)["']/i);
  if (m && m[1]) {
    return resolveRelativeUrl(m[1], baseUrl);
  }
  return null;
}

/**
 * Walks the 6-step SID form + dynamic JS cookie challenge (`tech.unblockedgames.world`,
 * `tech.examzculture.in`, etc.) to uncover the hidden Driveseed / Driveleech redirect URL.
 * Network-agnostic: uses injected `createSession` / `get` / `post` / `jar`.
 *
 * @param {{ sidUrl: string, createSession?: Function, get?: Function, post?: Function, jar?: any, log?: Function }} deps
 * @returns {Promise<string|null>}
 */
async function resolveSidToRedirect(deps = {}) {
  const { sidUrl, createSession, jar } = deps;
  const log = deps.log || defaultLog;

  if (!isSafePublicUrl(sidUrl)) return null;

  const session =
    typeof createSession === 'function'
      ? createSession(jar)
      : { get: deps.get, post: deps.post, jar };

  if (!session || typeof session.get !== 'function' || typeof session.post !== 'function') {
    throw new Error('resolveSidToRedirect requires session { get, post } functions');
  }

  try {
    // Step 0: GET landing page
    log('Step 0 GET:', sidUrl);
    const step0 = await session.get(sidUrl);
    const html0 = String(step0.data || '');
    const directRefresh0 = extractMetaRefreshUrl(html0, sidUrl);
    if (directRefresh0 && /driveseed|driveleech|workerseed/i.test(directRefresh0)) {
      return directRefresh0;
    }

    const $0 = cheerio.load(html0);
    const form1 = $0('form#landing, form').first();
    const action1 = resolveRelativeUrl(form1.attr('action') || sidUrl, sidUrl);
    const wpHttp1 =
      form1.find('input[name="_wp_http"]').val() ||
      form1.find('input[name="_wp_http_c"]').val() ||
      '';

    if (!action1 || !wpHttp1) {
      return directRefresh0 || extractJsLocationUrl(html0, sidUrl);
    }

    // Step 1: POST _wp_http
    log('Step 1 POST _wp_http ->', action1);
    const body1 = new URLSearchParams({ _wp_http: String(wpHttp1) }).toString();
    const step1 = await session.post(action1, body1, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: sidUrl
      }
    });
    const html1 = String(step1.data || '');
    const $1 = cheerio.load(html1);
    const form2 = $1('form#landing, form').first();
    const action2 = resolveRelativeUrl(form2.attr('action') || action1, action1);
    const wpHttp2 = form2.find('input[name="_wp_http2"]').val() || '';
    const token2 = form2.find('input[name="token"]').val() || '';

    if (!action2 || (!wpHttp2 && !token2)) {
      return extractMetaRefreshUrl(html1, action1) || extractJsLocationUrl(html1, action1);
    }

    // Step 2: POST _wp_http2 + token
    log('Step 2 POST _wp_http2 ->', action2);
    const params2 = new URLSearchParams();
    if (wpHttp2) params2.set('_wp_http2', String(wpHttp2));
    if (token2) params2.set('token', String(token2));

    const step2 = await session.post(action2, params2.toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: action1
      }
    });
    const html2 = String(step2.data || '');

    // Step 3: Parse dynamic JS cookie s_343(cookieName, cookieValue, ...) and redirect path
    const cookieCallMatch = html2.match(
      /s_343\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/
    );
    const nextPathMatch =
      html2.match(/setAttribute\(\s*['"]href['"]\s*,\s*['"]([^'"]+)['"]\s*\)/) ||
      html2.match(/window\.location(?:\.href|\.replace)?\s*\(?\s*['"]([^'"]+\?go=[^'"]+)['"]/i);

    if (cookieCallMatch && session.jar && typeof session.jar.setCookie === 'function') {
      const [, cName, cVal] = cookieCallMatch;
      const cleanName = cName.replace(/[\r\n;=]/g, '');
      const cleanVal = cVal.replace(/[\r\n;]/g, '');
      await session.jar.setCookie(`${cleanName}=${cleanVal}; Path=/`, action2, {
        ignoreError: true
      });
    }

    const step4Url = nextPathMatch
      ? resolveRelativeUrl(nextPathMatch[1], action2)
      : extractMetaRefreshUrl(html2, action2) || extractJsLocationUrl(html2, action2);

    if (!step4Url) return null;

    // Step 4 & 5: GET target path with dynamic cookie -> read <meta http-equiv="refresh">
    log('Step 4 GET verified path ->', step4Url);
    const step4 = await session.get(step4Url, {
      headers: { Referer: action2 }
    });
    const html4 = String(step4.data || '');
    const finalRedirect =
      extractMetaRefreshUrl(html4, step4Url) ||
      extractJsLocationUrl(html4, step4Url) ||
      step4Url;

    log('Step 5 Resolved Driveseed/Driveleech URL:', finalRedirect);
    return isSafePublicUrl(finalRedirect) ? finalRedirect : null;
  } catch (err) {
    log('resolveSidToRedirect failed:', err.message);
    return null;
  }
}

/**
 * Loads a Driveseed/Driveleech redirect URL, follows client-side `window.location.replace(...)`
 * or meta-refresh hops, and returns `{ $, finalUrl, html }` of the real file page.
 *
 * @param {{ redirectUrl: string, get: Function, log?: Function }} deps
 */
async function followRedirectToFilePage(deps = {}) {
  const { redirectUrl, get } = deps;
  const log = deps.log || defaultLog;

  if (!isSafePublicUrl(redirectUrl) || typeof get !== 'function') {
    return null;
  }

  let currentUrl = redirectUrl;
  for (let hop = 0; hop < 4; hop++) {
    const res = await get(currentUrl);
    const html = String(res.data || '');
    const nextUrl =
      extractJsLocationUrl(html, currentUrl) ||
      extractMetaRefreshUrl(html, currentUrl);

    if (nextUrl && nextUrl !== currentUrl) {
      log(`Following client hop ${hop + 1}:`, nextUrl);
      currentUrl = nextUrl;
      continue;
    }

    return {
      $: cheerio.load(html),
      finalUrl: currentUrl,
      html
    };
  }

  return null;
}

/**
 * Handles Driveseed/Driveleech "Instant Download" buttons:
 * - Direct CDN buttons (`workers.dev`, `.r2.dev`, `cdn.video-leech.pro`)
 * - API-backed `?url=` buttons (`POST <origin>/api` with `FormData { keys }` and `x-token: <hostname>`)
 */
async function defaultTryInstantDownload($, deps = {}) {
  const { filePageUrl, post } = deps;
  const log = deps.log || defaultLog;
  if (!$) return null;

  const candidates = [];
  $('a').each((_idx, el) => {
    const text = $(el).text().trim();
    const href = $(el).attr('href');
    if (
      href &&
      (/instant\s*download/i.test(text) ||
        $(el).hasClass('btn-danger') ||
        /video-seed|video-leech/i.test(href))
    ) {
      candidates.push(href);
    }
  });

  for (const rawHref of candidates) {
    const fullHref = resolveRelativeUrl(rawHref, filePageUrl);
    if (!fullHref) continue;

    try {
      const parsed = new URL(fullHref);
      const urlParam = parsed.searchParams.get('url');

      // Direct CDN file link without ?url= token exchange
      if (
        !urlParam &&
        /workers\.dev|\.r2\.dev|cdn\.video-leech|workerseed/i.test(fullHref)
      ) {
        return fullHref;
      }

      // Token-exchange Instant Download endpoint: POST <origin>/api
      if (urlParam && typeof post === 'function') {
        const apiEndpoint = `${parsed.origin}/api`;
        if (!isSafePublicUrl(apiEndpoint)) continue;

        const form = new FormData();
        form.append('keys', urlParam);

        log('Instant Download API POST ->', apiEndpoint);
        const res = await post(apiEndpoint, form, {
          headers: {
            ...(typeof form.getHeaders === 'function' ? form.getHeaders() : {}),
            'x-token': parsed.hostname,
            Referer: fullHref
          }
        });
        const payload =
          typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
        if (payload && payload.url && isSafePublicUrl(payload.url)) {
          return payload.url;
        }
      }
    } catch (err) {
      log('Instant download attempt failed:', err.message);
    }
  }

  return null;
}

/**
 * Handles Resume Worker Bot (`POST /download?id=...` with JS token + `XMLHttpRequest`),
 * Direct Links (`GET ?type=1` -> `.btn-success`), and Resume Cloud (`.btn-success`).
 */
async function defaultTryResumeCloud($, deps = {}) {
  const { filePageUrl, get, post } = deps;
  const log = deps.log || defaultLog;
  if (!$ || typeof get !== 'function') return null;

  const actionLinks = [];
  $('a').each((_idx, el) => {
    const text = $(el).text().trim();
    const href = $(el).attr('href');
    if (!href) return;
    if (/resume\s*worker/i.test(text)) {
      actionLinks.push({ kind: 'worker', href });
    } else if (/direct\s*links/i.test(text) || /\?type=1\b/i.test(href)) {
      actionLinks.push({ kind: 'direct', href });
    } else if (/resume\s*cloud|cloud\s*download/i.test(text)) {
      actionLinks.push({ kind: 'cloud', href });
    }
  });

  // Sort strictly: worker -> direct -> cloud
  const order = { worker: 1, direct: 2, cloud: 3 };
  actionLinks.sort((a, b) => order[a.kind] - order[b.kind]);

  for (const item of actionLinks) {
    const target = resolveRelativeUrl(item.href, filePageUrl);
    if (!target) continue;

    try {
      const pageRes = await get(target, { headers: { Referer: filePageUrl } });
      const subHtml = String(pageRes.data || '');
      const $sub = cheerio.load(subHtml);

      if (item.kind === 'worker' && typeof post === 'function') {
        const tokenMatch =
          subHtml.match(/formData\.append\(\s*['"]token['"]\s*,\s*['"]([^'"]+)['"]\s*\)/) ||
          subHtml.match(/token['"]?\s*:\s*['"]([^'"]+)['"]/);
        const idMatch = subHtml.match(/\/download\?id=([^'"&\s]+)/);
        if (tokenMatch) {
          const postUrl = idMatch
            ? resolveRelativeUrl(`/download?id=${idMatch[1]}`, target)
            : target;
          if (postUrl) {
            const form = new FormData();
            form.append('token', tokenMatch[1]);
            const workerRes = await post(postUrl, form, {
              headers: {
                ...(typeof form.getHeaders === 'function' ? form.getHeaders() : {}),
                'X-Requested-With': 'XMLHttpRequest',
                Referer: target
              }
            });
            const data =
              typeof workerRes.data === 'string'
                ? JSON.parse(workerRes.data)
                : workerRes.data;
            if (data && data.url && isSafePublicUrl(data.url)) {
              return data.url;
            }
          }
        }
      }

      const greenBtnHref =
        $sub('a.btn-success, a[href*="workers.dev"], a[href*=".r2.dev"]')
          .first()
          .attr('href');
      const resolvedGreen = resolveRelativeUrl(greenBtnHref, target);
      if (resolvedGreen) {
        return resolvedGreen;
      }
    } catch (err) {
      log(`Resume (${item.kind}) failed:`, err.message);
    }
  }

  return null;
}

/**
 * Master 4-button Driveseed/Driveleech waterfall (DeepWiki Page 4.2 & 5.1):
 * 1. Instant Download -> 2. Resume Worker Bot -> 3. Direct Links (?type=1) ->
 * 4. Resume Cloud -> 5. Raw CDN fallback scan, validating each candidate if `deps.validate` is supplied.
 */
async function extractFinalDownloadFromFilePage($, deps = {}) {
  const log = deps.log || defaultLog;
  const validate =
    typeof deps.validate === 'function'
      ? deps.validate
      : async (url) => isSafePublicUrl(url);

  // 1. Instant Download
  const instantUrl = await defaultTryInstantDownload($, deps);
  if (instantUrl && (await validate(instantUrl))) {
    log('Waterfall matched Instant Download:', instantUrl);
    return instantUrl;
  }

  // 2-4. Worker Bot / Direct Links / Resume Cloud
  const resumeUrl = await defaultTryResumeCloud($, deps);
  if (resumeUrl && (await validate(resumeUrl))) {
    log('Waterfall matched Resume/Cloud:', resumeUrl);
    return resumeUrl;
  }

  // 5. Raw anchor fallback scan
  if ($) {
    const rawCandidates = [];
    $('a[href]').each((_idx, el) => {
      const href = $(el).attr('href');
      if (
        href &&
        /workers\.dev|workerseed|\.r2\.dev|driveleech\.net\/d\/|driveseed\.org\/d\//i.test(
          href
        )
      ) {
        const resolved = resolveRelativeUrl(href, deps.filePageUrl);
        if (resolved) rawCandidates.push(resolved);
      }
    });

    for (const candidate of rawCandidates) {
      if (await validate(candidate)) {
        log('Waterfall matched raw CDN anchor:', candidate);
        return candidate;
      }
    }
  }

  return null;
}

module.exports = {
  resolveSidToRedirect,
  followRedirectToFilePage,
  extractFinalDownloadFromFilePage,
  defaultTryInstantDownload,
  defaultTryResumeCloud
};
