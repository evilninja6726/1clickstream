'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

const { app } = require('../server');
const { getRequestConfig, runWithRequestContext } = require('../utils/requestContext');

test('HTTP server routes, personalized manifest SHA-1 ID, and concurrent user isolation', async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // 1. Health & Configure UI routes
  const healthRes = await axios.get(`${base}/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.data.status, 'ok');

  const cfgRes = await axios.get(`${base}/region=USA7/configure`);
  assert.equal(cfgRes.status, 200);
  assert.match(cfgRes.data, /1ClickStream/);

  // 2. Base Manifest (`p2pNotSupported: true`)
  const baseManifest = await axios.get(`${base}/manifest.json`);
  assert.equal(baseManifest.data.id, 'org.1clickstream.streams');
  assert.equal(baseManifest.data.p2pNotSupported, true);

  // 3. Personalized Path-Encoded Manifest (Android Stremio compatible)
  const customUrl = `${base}/cookie=eyJ0ZXN0IjoxMjM0NTY3ODkwfQ/region=in1/providers=showbox,vidzee/scraper_api_key=MY_PRIVATE_SCRAPER_KEY/manifest.json`;
  const customManifest = await axios.get(customUrl);
  assert.match(customManifest.data.id, /^org\.1clickstream\.streams_[a-f0-9]{8}$/);
  assert.match(customManifest.data.name, /\(IN1 Region\)/);

  // Verify ScraperAPI secret is NEVER exposed in manifest JSON!
  const serializedManifest = JSON.stringify(customManifest.data);
  assert.equal(serializedManifest.includes('MY_PRIVATE_SCRAPER_KEY'), false);
  assert.equal(serializedManifest.includes('hasScraperApiKey'), true);

  // 4. Path-rewritten stream endpoint reaches Stremio SDK cleanly
  const streamRes = await axios.get(
    `${base}/region=USA7/providers=vidzee/stream/movie/tt0000000.json`
  );
  assert.equal(streamRes.status, 200);
  assert.ok(Array.isArray(streamRes.data.streams));

  // 5. Concurrent AsyncLocalStorage Multi-User Isolation (25 simultaneous users)
  const tasks = Array.from({ length: 25 }, (_, i) => {
    const expectedCookie = `jwt_token_for_user_${i}`;
    const expectedRegion = `REG_${i}`;
    return runWithRequestContext(
      { cookie: expectedCookie, region: expectedRegion },
      async () => {
        await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 25)));
        const isolated = getRequestConfig();
        assert.equal(isolated.cookie, expectedCookie);
        assert.equal(isolated.region, expectedRegion);
      }
    );
  });
  await Promise.all(tasks);
});
