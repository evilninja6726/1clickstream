'use strict';

/**
 * Strix White-Box & Live Exploit Verification Suite (`tests/strix-security.test.js`)
 * Validates defenses against SSRF, Path Traversal, Prototype Pollution, CRLF Injection,
 * XSS/Security Headers, and Credential Leakage.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const axios = require('axios');

const {
  app,
  parsePathAndQueryConfig,
  maskSensitiveConfig,
  normalizeFebBoxCookie
} = require('../server');
const { isSafePublicUrl, applyProxyUrl } = require('../utils/httpClient');
const { resolveSafeCachePath } = require('../utils/redisCache');
const { applyAllStreamFilters } = require('../addon');

test('Strix PoC 1: Blocks SSRF to cloud metadata, loopback, RFC1918, and non-HTTP schemes', () => {
  const maliciousUrls = [
    'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    'http://127.0.0.1:6379/INFO',
    'http://localhost:7000/health',
    'http://[::1]:7000/manifest.json',
    'http://[::ffff:127.0.0.1]/secret',
    'http://10.0.0.5/internal',
    'http://192.168.1.1/admin',
    'http://172.16.5.4/api',
    'file:///etc/passwd',
    'javascript:alert(document.cookie)',
    'gopher://127.0.0.1:6379/_FLUSHALL'
  ];

  for (const bad of maliciousUrls) {
    assert.equal(isSafePublicUrl(bad), false, `Expected SSRF block on ${bad}`);
    assert.throws(() => applyProxyUrl(bad, 'https://proxy.example.com/?destination='));
  }

  // Stream filter drops any poisoned scraper output targeting internal hosts
  const filtered = applyAllStreamFilters(
    [
      { name: 'Poisoned', url: 'http://169.254.169.254/latest/meta-data/' },
      { name: 'Safe CDN', url: 'https://cdn.febbox.com/video/1080p.mp4' }
    ],
    'uhdmovies',
    {}
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].url, 'https://cdn.febbox.com/video/1080p.mp4');
});

test('Strix PoC 2: Blocks Path Traversal & Null-Byte Escapes in Disk Cache', () => {
  const baseCache = path.join(os.tmpdir(), '1clickstream-sec-root');
  const resolved = resolveSafeCachePath(
    baseCache,
    '../../../etc',
    '../../passwd\0.evil'
  );
  assert.equal(
    resolved.startsWith(path.resolve(baseCache) + path.sep),
    true,
    `Expected containment inside ${baseCache}, got ${resolved}`
  );
});

test('Strix PoC 3: Blocks Prototype Pollution via JSON Path Segments', () => {
  const attackPath =
    '/min_qualities=' +
    encodeURIComponent('{"__proto__":{"isAdminPolluted":true},"showbox":"1080p"}') +
    '/exclude_codecs=' +
    encodeURIComponent('{"constructor":{"prototype":{"pwned":true}},"excludeDV":true}') +
    '/manifest.json';

  const parsed = parsePathAndQueryConfig(attackPath, {});
  assert.equal(({}).isAdminPolluted, undefined);
  assert.equal(({}).pwned, undefined);
  assert.equal(parsed.min_qualities.showbox, '1080p');
  assert.equal(parsed.exclude_codecs.excludeDV, true);
});

test('Strix PoC 4: Neutralizes CRLF Header Injection & Masks Sensitive Logs', () => {
  const crlfPayload = 'ui=eyJhbGciOiJIUzI1NiJ9\r\nX-Injected-Header: evil; Path=/';
  const cleaned = normalizeFebBoxCookie(crlfPayload);
  assert.equal(/[\r\n;]/.test(cleaned), false);

  const masked = maskSensitiveConfig({
    cookie: 'eyJsecret',
    cookies: ['eyJ1', 'eyJ2'],
    scraper_api_key: 'secret_key_999',
    region: 'USA7'
  });
  assert.equal(masked.cookie, '[PRESENT: ****]');
  assert.deepEqual(masked.cookies, ['[MASKED]', '[MASKED]']);
  assert.equal(masked.scraper_api_key, '[PRESENT: ****]');
  assert.equal(masked.region, 'USA7');
});

test('Strix PoC 5: Live HTTP Endpoint Hardening (Headers, Oversized Body, Invalid Cookie)', async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const res = await axios.post(
    `${base}/api/validate-cookie`,
    { cookie: 'short' },
    { validateStatus: () => true }
  );
  assert.equal(res.status, 400);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(res.headers['x-powered-by'], undefined);

  // Oversized JSON payload (>32kb) rejected with HTTP 413
  const hugePayload = { cookie: 'A'.repeat(50 * 1024) };
  const hugeRes = await axios.post(`${base}/api/febbox-flow`, hugePayload, {
    validateStatus: () => true
  });
  assert.equal(hugeRes.status, 413);

  // Strix PoC 6: Tampered or SSRF-forged /api/proxy-stream payloads rejected with HTTP 403
  const forgedPayload = Buffer.from(
    JSON.stringify({ u: 'http://169.254.169.254/latest/meta-data/' }),
    'utf8'
  ).toString('base64url');
  const forgedRes = await axios.get(
    `${base}/api/proxy-stream/000000000000000000000000/${forgedPayload}/stream.mp4`,
    { validateStatus: () => true }
  );
  assert.equal(forgedRes.status, 403);
});
