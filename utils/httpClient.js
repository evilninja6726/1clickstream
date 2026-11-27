'use strict';

const net = require('net');
const axios = require('axios');
const { CookieJar } = require('tough-cookie');
const { URL } = require('url');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Checks whether an IPv4 or IPv6 literal belongs to loopback, link-local,
 * cloud-metadata (169.254.169.254), or RFC1918 private address space.
 * Blocks SSRF pivots from untrusted scraped pages or proxy targets.
 * @param {string} host
 * @returns {boolean}
 */
function isPrivateOrReservedHost(host) {
  if (!host) return true;
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase();

  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // AWS/GCP/Azure metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  if (ipVersion === 6) {
    if (
      normalized === '::1' ||
      normalized === '::' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb')
    ) {
      return true;
    }
    if (normalized.startsWith('::ffff:')) {
      const tail = normalized.slice(7);
      if (net.isIP(tail) === 4) {
        return isPrivateOrReservedHost(tail);
      }
      // Node URL parser normalizes IPv4-mapped IPv6 to hex pairs e.g. `::ffff:7f00:1` or `::ffff:a9fe:a9fe`
      const hexParts = tail.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateOrReservedHost(ipv4);
        }
      }
      return true;
    }
  }

  return false;
}

/**
 * Validates that a URL uses http/https and targets a safe public host.
 * @param {string} rawUrl
 * @returns {boolean}
 */
function isSafePublicUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (!parsed.hostname || isPrivateOrReservedHost(parsed.hostname)) {
      return false;
    }
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * Wraps `targetUrl` through a `?destination=` style proxy URL if configured.
 * Supports single proxy strings or comma-separated rotating proxy pools.
 * @param {string} targetUrl
 * @param {string|string[]|undefined} proxyConfig
 * @returns {string}
 */
function applyProxyUrl(targetUrl, proxyConfig) {
  if (!isSafePublicUrl(targetUrl)) {
    throw new Error(`Refusing unsafe outbound URL: ${targetUrl}`);
  }
  if (!proxyConfig) return targetUrl;

  let chosenProxy = '';
  if (Array.isArray(proxyConfig)) {
    const valid = proxyConfig.map((s) => String(s || '').trim()).filter(Boolean);
    if (valid.length > 0) {
      chosenProxy = valid[Math.floor(Math.random() * valid.length)];
    }
  } else if (typeof proxyConfig === 'string' && proxyConfig.includes(',')) {
    const parts = proxyConfig.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      chosenProxy = parts[Math.floor(Math.random() * parts.length)];
    }
  } else if (typeof proxyConfig === 'string') {
    chosenProxy = proxyConfig.trim();
  }

  if (!chosenProxy || !isSafePublicUrl(chosenProxy)) {
    return targetUrl;
  }

  if (chosenProxy.endsWith('=')) {
    return `${chosenProxy}${encodeURIComponent(targetUrl)}`;
  }
  const sep = chosenProxy.includes('?') ? '&' : '?';
  return `${chosenProxy}${sep}destination=${encodeURIComponent(targetUrl)}`;
}

/**
 * Creates a cookie-preserving HTTP session (`get`, `post`, `head`, `setCookie`)
 * that manually synchronizes `tough-cookie` headers against the *real target origin*
 * even when traffic is rewritten through `?destination=` proxy endpoints.
 *
 * @param {{ jar?: CookieJar, proxyUrl?: string, timeoutMs?: number, defaultHeaders?: Record<string, string> }} [opts]
 */
function createProxiedSession(opts = {}) {
  const jar = opts.jar || new CookieJar();
  const proxyUrl = opts.proxyUrl || '';
  const timeoutMs = opts.timeoutMs || (process.env.VERCEL ? 6000 : 10000);
  const baseHeaders = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    ...(opts.defaultHeaders || {})
  };

  async function syncResponseCookies(targetUrl, responseHeaders) {
    if (!responseHeaders) return;
    const setCookies = responseHeaders['set-cookie'];
    if (!setCookies) return;
    const list = Array.isArray(setCookies) ? setCookies : [setCookies];
    for (const rawCookie of list) {
      try {
        await jar.setCookie(rawCookie, targetUrl, { ignoreError: true });
      } catch (_err) {
        // Ignore malformed upstream cookies
      }
    }
  }

  async function request(method, targetUrl, data = undefined, config = {}) {
    if (!isSafePublicUrl(targetUrl)) {
      throw new Error(`Blocked unsafe URL in proxied session: ${targetUrl}`);
    }
    const cookieStr = await jar.getCookieString(targetUrl).catch(() => '');
    const mergedHeaders = {
      ...baseHeaders,
      ...(config.headers || {})
    };
    if (cookieStr) {
      mergedHeaders.Cookie = mergedHeaders.Cookie
        ? `${mergedHeaders.Cookie}; ${cookieStr}`
        : cookieStr;
    }

    const requestUrl = applyProxyUrl(targetUrl, proxyUrl);
    const response = await axios({
      method,
      url: requestUrl,
      data,
      timeout: config.timeout || timeoutMs,
      maxRedirects: config.maxRedirects !== undefined ? config.maxRedirects : 5,
      validateStatus: config.validateStatus || ((status) => status >= 200 && status < 400),
      responseType: config.responseType || 'text',
      headers: mergedHeaders
    });

    await syncResponseCookies(targetUrl, response.headers);
    return response;
  }

  return {
    jar,
    get: (url, config = {}) => request('GET', url, undefined, config),
    post: (url, data, config = {}) => request('POST', url, data, config),
    head: (url, config = {}) => request('HEAD', url, undefined, config),
    setCookie: (cookieStr, targetUrl) =>
      jar.setCookie(cookieStr, targetUrl, { ignoreError: true })
  };
}

/**
 * Validates whether a resolved stream URL responds cleanly to an HTTP HEAD probe
 * and extracts `Content-Length` + `Content-Disposition` filename metadata.
 * @param {string} streamUrl
 * @param {{ skipValidation?: boolean, timeoutMs?: number, headers?: Record<string,string> }} [options]
 */
async function validateStreamUrl(streamUrl, options = {}) {
  if (!isSafePublicUrl(streamUrl)) {
    return { valid: false, sizeBytes: 0, filename: null };
  }
  if (
    process.env.DISABLE_URL_VALIDATION === 'true' ||
    options.skipValidation === true
  ) {
    return { valid: true, sizeBytes: 0, filename: null };
  }

  try {
    const res = await axios.head(streamUrl, {
      timeout: options.timeoutMs || 5000,
      maxRedirects: 5,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        ...(options.headers || {})
      },
      validateStatus: (status) => status >= 200 && status < 400
    });

    const sizeBytes = parseInt(res.headers['content-length'] || '0', 10) || 0;
    let filename = null;
    const disposition = res.headers['content-disposition'];
    if (disposition) {
      const match =
        disposition.match(/filename\*=UTF-8''([^;\n]+)/i) ||
        disposition.match(/filename=["']?([^"';\n]+)["']?/i);
      if (match && match[1]) {
        try {
          filename = decodeURIComponent(match[1].trim());
        } catch (_e) {
          filename = match[1].trim();
        }
      }
    }

    return {
      valid: true,
      sizeBytes,
      filename,
      contentType: res.headers['content-type'] || ''
    };
  } catch (_err) {
    return { valid: false, sizeBytes: 0, filename: null };
  }
}

module.exports = {
  DEFAULT_USER_AGENT,
  isPrivateOrReservedHost,
  isSafePublicUrl,
  applyProxyUrl,
  createProxiedSession,
  validateStreamUrl
};
