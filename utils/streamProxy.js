'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { URL } = require('url');
const { isSafePublicUrl, DEFAULT_USER_AGENT } = require('./httpClient');

// Keep each non-playlist binary chunk safely below Vercel's 4.5 MB serverless response limit
const MAX_VERCEL_CHUNK_BYTES = 3 * 1024 * 1024; // 3 MiB
const MAX_LOCAL_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB

const ALLOWED_FORWARD_HEADERS = new Set([
  'referer',
  'origin',
  'user-agent',
  'cookie',
  'accept',
  'accept-language',
  'x-request-x',
  'x-no-referer',
  'authorization'
]);

function getProxySecret() {
  const seed =
    process.env.STREAM_PROXY_SECRET ||
    process.env.FEBBOX_UI_COOKIE ||
    process.env.TMDB_API_KEYS ||
    process.env.TMDB_API_KEY ||
    '1clickstream-stateless-proxy-hmac-v1';
  return crypto.createHash('sha256').update(String(seed)).digest();
}

function signPayload(payloadB64Url) {
  return crypto
    .createHmac('sha256', getProxySecret())
    .update(payloadB64Url)
    .digest('hex')
    .slice(0, 24);
}

function sanitizeUpstreamHeaders(rawHeaders = {}) {
  const clean = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return clean;

  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined || v === null) continue;
    const lower = String(k).trim().toLowerCase();
    if (!ALLOWED_FORWARD_HEADERS.has(lower)) continue;
    const valStr = String(v).replace(/[\r\n\0]/g, '').trim();
    if (!valStr) continue;
    clean[k.trim()] = valStr;
  }
  return clean;
}

/**
 * Inspects a stream object and returns custom upstream headers if the CDN requires
 * non-browser headers (`Referer`, `Origin`, `Cookie`, `x-request-x`, or custom app UA).
 * Returns `null` when the stream URL can be played directly without a proxy.
 */
function extractRequiredStreamHeaders(stream) {
  if (!stream || typeof stream !== 'object') return null;

  const proxyReq =
    stream.behaviorHints &&
    stream.behaviorHints.proxyHeaders &&
    stream.behaviorHints.proxyHeaders.request;
  const merged = sanitizeUpstreamHeaders({
    ...(proxyReq || {}),
    ...(stream.headers || {})
  });

  const keys = Object.keys(merged);
  if (keys.length === 0) return null;

  const hasAuthOrReferer = keys.some((k) => {
    const l = k.toLowerCase();
    if (
      l === 'referer' ||
      l === 'origin' ||
      l === 'cookie' ||
      l === 'x-request-x' ||
      l === 'x-no-referer' ||
      l === 'authorization'
    ) {
      return true;
    }
    if (l === 'user-agent') {
      return !/mozilla\/5\.0/i.test(merged[k]);
    }
    return false;
  });

  return hasAuthOrReferer ? merged : null;
}

function inferProxyFilename(targetUrl) {
  let pathname = String(targetUrl || '').toLowerCase();
  try {
    pathname = new URL(targetUrl).pathname.toLowerCase();
  } catch (_e) {}

  if (pathname.endsWith('.ts')) return 'segment.ts';
  if (pathname.endsWith('.m4s')) return 'segment.m4s';
  if (pathname.endsWith('.key') || pathname.endsWith('.bin')) return 'segment.bin';
  if (pathname.endsWith('.mkv')) return 'stream.mkv';
  if (pathname.endsWith('.mp4')) return 'stream.mp4';
  if (
    pathname.endsWith('.m3u8') ||
    /\.m3u8(?:[?#]|$)/i.test(String(targetUrl || '')) ||
    /\/playlist\b/i.test(pathname)
  ) {
    return 'master.m3u8';
  }
  return 'stream.mp4';
}

/**
 * Builds an HMAC-SHA256 signed proxy URL (`/api/proxy-stream/:sig/:payload/:filename`).
 * Path-based encoding prevents web clients from stripping `?url=` query parameters and
 * preserves `.m3u8` / `.mp4` extensions for automatic HLS vs progressive detection.
 */
function buildSignedStreamProxyUrl(targetUrl, headers = {}, baseOrigin = '') {
  if (!isSafePublicUrl(targetUrl)) return null;
  if (String(targetUrl).includes('/api/proxy-stream/')) return targetUrl;

  const cleanOrigin = String(baseOrigin || 'https://1clickstream.vercel.app').replace(
    /\/+$/,
    ''
  );
  const cleanHeaders = sanitizeUpstreamHeaders(headers);
  const payloadJson = JSON.stringify({ u: targetUrl, h: cleanHeaders });
  const payloadB64Url = Buffer.from(payloadJson, 'utf8').toString('base64url');
  const sig = signPayload(payloadB64Url);
  const filename = inferProxyFilename(targetUrl);

  return `${cleanOrigin}/api/proxy-stream/${sig}/${payloadB64Url}/${filename}`;
}

/**
 * Wraps `stream.url` in a signed `/api/proxy-stream/...` URL if the stream requires
 * custom playback headers (`Referer`, `Origin`, `Cookie`, `x-request-x`, custom UA).
 */
function wrapStreamWithProxyIfNeeded(stream, baseOrigin) {
  if (!stream || typeof stream.url !== 'string') return stream;
  const requiredHeaders = extractRequiredStreamHeaders(stream);
  if (!requiredHeaders) return stream;

  const proxiedUrl = buildSignedStreamProxyUrl(stream.url, requiredHeaders, baseOrigin);
  if (!proxiedUrl) return stream;

  const cloned = { ...stream, url: proxiedUrl };
  if (cloned.behaviorHints && typeof cloned.behaviorHints === 'object') {
    const hints = { ...cloned.behaviorHints };
    delete hints.notWebReady;
    delete hints.proxyHeaders;
    cloned.behaviorHints = hints;
  }
  return cloned;
}

/**
 * Verifies the HMAC signature in constant time and decodes `{ url, headers }`.
 */
function verifyAndDecodeProxyParams(sig, payloadB64Url) {
  if (
    typeof sig !== 'string' ||
    !/^[a-f0-9]{24}$/.test(sig) ||
    typeof payloadB64Url !== 'string' ||
    payloadB64Url.length === 0 ||
    payloadB64Url.length > 8192
  ) {
    return null;
  }

  const expectedSig = signPayload(payloadB64Url);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const rawJson = Buffer.from(payloadB64Url, 'base64url').toString('utf8');
    const parsed = JSON.parse(rawJson, (key, val) =>
      key === '__proto__' || key === 'constructor' || key === 'prototype'
        ? undefined
        : val
    );
    if (!parsed || typeof parsed.u !== 'string' || !isSafePublicUrl(parsed.u)) {
      return null;
    }
    return {
      url: parsed.u,
      headers: sanitizeUpstreamHeaders(parsed.h || {})
    };
  } catch (_err) {
    return null;
  }
}

/**
 * Rewrites relative & absolute URLs and `URI="..."` tags inside an HLS `.m3u8` manifest
 * so every variant playlist, encryption key, init map, and `.ts`/`.m4s` segment routes
 * through the signed header-injecting proxy.
 */
function rewriteM3u8Playlist(m3u8Text, playlistUrl, headers, baseOrigin) {
  const lines = String(m3u8Text || '').split(/\r?\n/);
  const out = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }

    if (trimmed.startsWith('#')) {
      const rewrittenTag = line.replace(/URI="([^"]+)"/gi, (full, uriVal) => {
        try {
          const abs = new URL(uriVal, playlistUrl).toString();
          const proxied = buildSignedStreamProxyUrl(abs, headers, baseOrigin);
          return proxied ? `URI="${proxied}"` : full;
        } catch (_e) {
          return full;
        }
      });
      out.push(rewrittenTag);
      continue;
    }

    try {
      const absUrl = new URL(trimmed, playlistUrl).toString();
      const proxied = buildSignedStreamProxyUrl(absUrl, headers, baseOrigin);
      out.push(proxied || line);
    } catch (_e) {
      out.push(line);
    }
  }

  return out.join('\n');
}

function clampRangeHeader(incomingRange, maxChunkBytes) {
  if (!incomingRange || typeof incomingRange !== 'string') {
    return `bytes=0-${maxChunkBytes - 1}`;
  }
  const m = incomingRange.match(/^bytes=(\d+)-(\d*)$/i);
  if (!m) return incomingRange;

  const start = parseInt(m[1], 10);
  if (!Number.isFinite(start) || start < 0) return `bytes=0-${maxChunkBytes - 1}`;

  const rawEnd = m[2] ? parseInt(m[2], 10) : NaN;
  const maxEnd = start + maxChunkBytes - 1;
  const finalEnd =
    Number.isFinite(rawEnd) && rawEnd >= start ? Math.min(rawEnd, maxEnd) : maxEnd;

  return `bytes=${start}-${finalEnd}`;
}

function setProxyCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Accept, Origin, Content-Type');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Type'
  );
}

/**
 * Express route handler for `GET / HEAD / OPTIONS /api/proxy-stream/:sig/:payload/:filename`.
 */
async function handleStreamProxyRequest(req, res) {
  setProxyCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const decoded = verifyAndDecodeProxyParams(req.params.sig, req.params.payload);
  if (!decoded) {
    return res.status(403).json({ error: 'Invalid or tampered stream proxy signature' });
  }

  const { url: targetUrl, headers: customHeaders } = decoded;
  const isLikelyHls =
    req.params.filename === 'master.m3u8' || /\.m3u8(?:[?#]|$)/i.test(targetUrl);
  const maxChunk = process.env.VERCEL ? MAX_VERCEL_CHUNK_BYTES : MAX_LOCAL_CHUNK_BYTES;

  const upstreamHeaders = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: '*/*',
    ...customHeaders
  };
  delete upstreamHeaders['x-no-referer'];
  delete upstreamHeaders['X-No-Referer'];

  if (req.method === 'GET' && !isLikelyHls) {
    upstreamHeaders.Range = clampRangeHeader(req.headers.range, maxChunk);
  } else if (req.headers.range) {
    upstreamHeaders.Range = String(req.headers.range).replace(/[\r\n\0]/g, '');
  }

  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const host = String(
    req.headers['x-forwarded-host'] || req.get('host') || '1clickstream.vercel.app'
  )
    .split(',')[0]
    .trim();
  const baseOrigin = `${proto}://${host}`;

  try {
    const upstreamRes = await axios({
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      url: targetUrl,
      headers: upstreamHeaders,
      responseType: req.method === 'HEAD' ? 'text' : 'stream',
      timeout: 12000,
      maxRedirects: 4,
      validateStatus: (status) => status >= 200 && status < 400
    });

    const finalUrl =
      (upstreamRes.request &&
        upstreamRes.request.res &&
        upstreamRes.request.res.responseUrl) ||
      targetUrl;
    if (!isSafePublicUrl(finalUrl)) {
      if (upstreamRes.data && typeof upstreamRes.data.destroy === 'function') {
        upstreamRes.data.destroy();
      }
      return res.status(403).json({ error: 'Blocked unsafe upstream redirect' });
    }

    const contentType = String(upstreamRes.headers['content-type'] || '').toLowerCase();
    const isM3u8Response =
      contentType.includes('mpegurl') ||
      /\.m3u8(?:[?#]|$)/i.test(finalUrl) ||
      (isLikelyHls && !contentType.includes('video/') && !contentType.includes('octet-stream'));

    if (req.method === 'HEAD') {
      res.status(upstreamRes.status);
      if (upstreamRes.headers['content-type']) {
        res.setHeader('Content-Type', upstreamRes.headers['content-type']);
      }
      if (upstreamRes.headers['content-length']) {
        res.setHeader('Content-Length', upstreamRes.headers['content-length']);
      }
      res.setHeader(
        'Accept-Ranges',
        upstreamRes.headers['accept-ranges'] || 'bytes'
      );
      if (upstreamRes.headers['content-range']) {
        res.setHeader('Content-Range', upstreamRes.headers['content-range']);
      }
      return res.end();
    }

    if (isM3u8Response) {
      const chunks = [];
      let total = 0;
      for await (const chunk of upstreamRes.data) {
        total += chunk.length;
        if (total > 2 * 1024 * 1024) break;
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawText = Buffer.concat(chunks).toString('utf8');
      if (rawText.trimStart().startsWith('#EXTM3U')) {
        const rewritten = rewriteM3u8Playlist(
          rawText,
          finalUrl,
          customHeaders,
          baseOrigin
        );
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=120');
        return res.send(rewritten);
      }
      res.status(upstreamRes.status);
      res.setHeader(
        'Content-Type',
        upstreamRes.headers['content-type'] || 'application/octet-stream'
      );
      return res.send(Buffer.concat(chunks));
    }

    // Binary video/segment passthrough (206 Partial Content / 200 OK)
    res.status(upstreamRes.status);
    res.setHeader(
      'Content-Type',
      upstreamRes.headers['content-type'] || 'video/mp4'
    );
    res.setHeader(
      'Accept-Ranges',
      upstreamRes.headers['accept-ranges'] || 'bytes'
    );
    if (upstreamRes.headers['content-range']) {
      res.setHeader('Content-Range', upstreamRes.headers['content-range']);
    }
    if (upstreamRes.headers['content-length']) {
      res.setHeader('Content-Length', upstreamRes.headers['content-length']);
    }

    req.on('close', () => {
      if (upstreamRes.data && typeof upstreamRes.data.destroy === 'function') {
        upstreamRes.data.destroy();
      }
    });

    return upstreamRes.data.pipe(res);
  } catch (err) {
    // Some CDNs reject HEAD requests with 403/405; retry HEAD via 1-byte GET Range probe
    if (req.method === 'HEAD') {
      try {
        const probeRes = await axios.get(targetUrl, {
          headers: { ...upstreamHeaders, Range: 'bytes=0-0' },
          responseType: 'stream',
          timeout: 8000,
          maxRedirects: 4,
          validateStatus: (s) => s >= 200 && s < 400
        });
        if (probeRes.data && typeof probeRes.data.destroy === 'function') {
          probeRes.data.destroy();
        }
        res.status(200);
        res.setHeader(
          'Content-Type',
          probeRes.headers['content-type'] || 'video/mp4'
        );
        res.setHeader('Accept-Ranges', 'bytes');
        const cr = probeRes.headers['content-range'];
        if (cr && cr.includes('/')) {
          const totalSize = cr.split('/')[1];
          if (/^\d+$/.test(totalSize)) {
            res.setHeader('Content-Length', totalSize);
          }
        }
        return res.end();
      } catch (_probeErr) {
        // Fall through to 502
      }
    }
    if (!res.headersSent) {
      return res.status(502).json({
        error: `Upstream stream unreachable: ${err && err.message ? err.message : 'failed'}`
      });
    }
    return res.end();
  }
}

module.exports = {
  extractRequiredStreamHeaders,
  buildSignedStreamProxyUrl,
  wrapStreamWithProxyIfNeeded,
  verifyAndDecodeProxyParams,
  rewriteM3u8Playlist,
  clampRangeHeader,
  handleStreamProxyRequest
};
