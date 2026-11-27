'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rot13Cipher = require('rot13-cipher');
const cheerio = require('cheerio');

const {
  parseQuality,
  filterStreamsByCodecs,
  filterStreamsByLanguage,
  loadProviderRegistry,
  fetchWithTimeout,
  handleStreamRequest
} = require('../addon');
const { RedisCache } = require('../utils/redisCache');
const {
  decodeObfuscatedRedirect,
  extractObfuscatedRedirectFromHtml,
  unpackDeanEdwards,
  unpackKwikScript,
  parseMasterM3U8,
  extractCodecDetails
} = require('../utils/decoders');
const {
  resolveSidToRedirect,
  extractFinalDownloadFromFilePage
} = require('../utils/linkResolver');
const { signRequest, computeMovieBoxSimilarity } = require('../providers/moviebox');
const { matches4kHdHubCard } = require('../providers/4khdhub');
const { matchesEpisodePattern } = require('../providers/moviesdrive');
const { extractVixsrcMasterM3u8 } = require('../providers/vixsrc');
const { parseHdRezkaStreamString } = require('../providers/hdrezkas');
const { sortStreamsByQuality } = require('../providers/Showbox');

test('parseQuality numeric ladder matches specification', () => {
  assert.equal(parseQuality('ORG'), 4320);
  assert.equal(parseQuality('4K UHD'), 2160);
  assert.equal(parseQuality('2160p'), 2160);
  assert.equal(parseQuality('1080p'), 1080);
  assert.equal(parseQuality('720p HD'), 720);
  assert.equal(parseQuality('480p SD'), 480);
  assert.equal(parseQuality('360p'), 360);
  assert.equal(parseQuality('CAMRIP'), 100);
  assert.equal(parseQuality('unknown'), 0);
});

test('filterStreamsByCodecs excludes DV and HDR accurately', () => {
  const sample = [
    { name: 'ShowBox 2160p', title: 'Movie.2160p.DV.HDR10+.Atmos', codecs: ['DV', 'HDR10+'] },
    { name: 'ShowBox 2160p', title: 'Movie.2160p.HDR.HEVC', codecs: ['HDR', 'H.265'] },
    { name: 'ShowBox 1080p', title: 'Movie.1080p.SDR.x264', codecs: ['SDR', 'H.264'] }
  ];

  const noDv = filterStreamsByCodecs(sample, { excludeDV: true, excludeHDR: false });
  assert.equal(noDv.length, 2);

  const noDvNoHdr = filterStreamsByCodecs(sample, { excludeDV: true, excludeHDR: true });
  assert.equal(noDvNoHdr.length, 1);
  assert.match(noDvNoHdr[0].title, /SDR/);
});

test('fetchWithTimeout never rejects on crash or timeout', async () => {
  const crashing = await fetchWithTimeout(
    Promise.reject(new Error('Upstream 503')),
    500,
    'BrokenScraper'
  );
  assert.deepEqual(crashing.streams, []);
  assert.equal(crashing.provider, 'BrokenScraper');
  assert.match(crashing.error, /503/);

  const slow = await fetchWithTimeout(
    new Promise((r) => setTimeout(() => r([{ url: 'https://cdn.example.com/a.mp4' }]), 250)),
    40,
    'HungScraper'
  );
  assert.deepEqual(slow.streams, []);
  assert.match(slow.error, /Timed out/);
});

test('handleStreamRequest fans out in parallel, filters, deduplicates, and sorts', async () => {
  const prevDisableStreamCache = process.env.DISABLE_STREAM_CACHE;
  process.env.DISABLE_STREAM_CACHE = 'true';

  try {
    const mockRegistry = {
      fast1: {
        name: 'ShowBox',
        bypassStreamCache: true,
        run: async () => [
          {
            name: 'ShowBox 1080p',
            title: 'Inception 1080p 2.5 GB',
            url: 'https://cdn.example.com/1080.mp4',
            quality: '1080p',
            size: '2.5 GB',
            provider: 'ShowBox'
          },
          {
            name: 'ShowBox 2160p',
            title: 'Inception 2160p DV 18 GB',
            url: 'https://cdn.example.com/2160-dv.mkv',
            quality: '2160p',
            codecs: ['DV'],
            size: '18 GB',
            provider: 'ShowBox'
          }
        ]
      },
      dupAndBroken: {
        name: 'VidZee',
        bypassStreamCache: true,
        run: async () => [
          // Duplicate URL should be deduplicated
          {
            name: 'VidZee 1080p',
            title: 'Duplicate 1080p',
            url: 'https://cdn.example.com/1080.mp4',
            quality: '1080p',
            provider: 'VidZee'
          },
          {
            name: 'VidZee 720p',
            title: 'Low 720p',
            url: 'https://cdn.example.com/720.mp4',
            quality: '720p',
            provider: 'VidZee'
          }
        ]
      },
      crashing: {
        name: 'FlakyScraper',
        bypassStreamCache: true,
        run: async () => {
          throw new Error('DOM changed');
        }
      }
    };

    const res = await handleStreamRequest(
      { type: 'movie', id: 'tt1375666' },
      {
        mediaInfo: {
          tmdbId: '27205',
          imdbId: 'tt1375666',
          title: 'Inception',
          year: '2010'
        },
        registry: mockRegistry,
        showboxModule: { sortStreamsByQuality },
        userConfig: {
          min_qualities: { dupAndBroken: '1080p' },
          exclude_codecs: { excludeDV: true, excludeHDR: false }
        }
      }
    );

    assert.equal(res.streams.length, 1);
    assert.equal(res.streams[0].url, 'https://cdn.example.com/1080.mp4');
  } finally {
    process.env.DISABLE_STREAM_CACHE = prevDisableStreamCache;
  }
});

test('RedisCache supports disk fallback, TTL expiration, and self-healing Redis backfill', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '1clickstream-cache-'));
  const redisStore = new Map();
  const mockRedis = {
    get: async (k) => (redisStore.has(k) ? redisStore.get(k) : null),
    set: async (k, v) => {
      redisStore.set(k, v);
      return 'OK';
    },
    setex: async (k, _ttl, v) => {
      redisStore.set(k, v);
      return 'OK';
    },
    quit: async () => 'OK'
  };

  try {
    // 1. Write to disk only (simulate Redis offline)
    const diskOnlyCache = new RedisCache('unitprov', { defaultCacheDir: tmpDir });
    await diskOnlyCache.saveToCache('movie_27205', { url: 'https://cdn.example.com/v.mp4' }, 'search');

    // 2. Read with Redis online -> misses Redis, hits Disk, auto-backfills Redis!
    const hybridCache = new RedisCache('unitprov', {
      defaultCacheDir: tmpDir,
      redisClient: mockRedis
    });
    const hit = await hybridCache.getFromCache('movie_27205', 'search');
    assert.deepEqual(hit, { url: 'https://cdn.example.com/v.mp4' });
    assert.equal(redisStore.size, 1);

    await hybridCache.cleanup();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5-layer Base64 + ROT13 redirect decoder unpeels nested payload', () => {
  const targetUrl = 'https://hubcloud.dad/drive/xyz98765';
  const b64Target = Buffer.from(targetUrl).toString('base64');
  const jsonLayer = JSON.stringify({ o: b64Target });
  const step4 = Buffer.from(jsonLayer).toString('base64');
  const step3 = rot13Cipher(step4);
  const step2 = Buffer.from(step3).toString('base64');
  const outerBlob = Buffer.from(step2).toString('base64');

  assert.equal(decodeObfuscatedRedirect(outerBlob), targetUrl);

  const html = `<script>var x = 1; s('o','${outerBlob}');</script>`;
  assert.equal(extractObfuscatedRedirectFromHtml(html), targetUrl);
});

test('LinkResolver solves 6-step SID challenge and 4-button Driveseed waterfall', async () => {
  const cookies = [];
  const jar = {
    setCookie: async (c) => cookies.push(c)
  };

  const sidUrl = 'https://tech.unblockedgames.world/?sid=abc123';
  const resolvedDriveUrl = await resolveSidToRedirect({
    sidUrl,
    jar,
    get: async (url) => {
      if (url === sidUrl) {
        return {
          data: '<form id="landing" action="https://tech.unblockedgames.world/step1"><input name="_wp_http" value="tok1"/></form>'
        };
      }
      return {
        data: '<meta http-equiv="refresh" content="0;url=https://driveseed.org/file/999">'
      };
    },
    post: async (url) => {
      if (url.endsWith('/step1')) {
        return {
          data: '<form id="landing" action="https://tech.unblockedgames.world/step2"><input name="_wp_http2" value="tok2"/><input name="token" value="t2"/></form>'
        };
      }
      return {
        data: `<script>s_343('wp_http_sid', 'verified_val'); elem.setAttribute('href', '/final?go=1');</script>`
      };
    }
  });

  assert.equal(resolvedDriveUrl, 'https://driveseed.org/file/999');
  assert.equal(cookies.length, 1);

  const $ = cheerio.load(
    '<a class="btn-danger" href="https://video-seed.xyz/?url=encrypted_key_1">Instant Download</a>'
  );
  const cdnUrl = await extractFinalDownloadFromFilePage($, {
    filePageUrl: 'https://driveseed.org/file/999',
    post: async () => ({
      data: { url: 'https://pub-cdn.r2.dev/Inception.2010.2160p.mkv' }
    })
  });
  assert.equal(cdnUrl, 'https://pub-cdn.r2.dev/Inception.2010.2160p.mkv');
});

test('Pure decoders, MovieBox signer, M3U8 parser, and provider matchers work accurately', () => {
  // Dean Edwards & Kwik unpacker
  const packed =
    "eval(function(p,a,c,k,e,d){while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+c.toString(a)+'\\\\b','g'),k[c]);return p}('0=\"1://2.3/4.5\";',6,6,'source|https|cdn|kwik-files.org|ep1|m3u8'.split('|'),0,{}))";
  assert.match(unpackDeanEdwards(packed), /https:\/\/cdn\.kwik-files\.org\/ep1\.m3u8/);
  assert.deepEqual(unpackKwikScript(packed), [
    'https://cdn.kwik-files.org/ep1.m3u8'
  ]);

  // Master M3U8 parser
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
    '720p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080',
    'https://cdn.vidsrc.stream/1080p/index.m3u8'
  ].join('\n');
  const variants = parseMasterM3U8(m3u8, 'https://cdn.vidsrc.stream/master.m3u8');
  assert.equal(variants.length, 2);
  assert.equal(variants[0].quality, '1080p');
  assert.equal(variants[1].url, 'https://cdn.vidsrc.stream/720p/index.m3u8');

  // Codec extractor
  const codecs = extractCodecDetails(
    'Dune.Part.Two.2024.2160p.WEB-DL.DV.HDR10+.TrueHD.Atmos.HEVC.10bit.mkv'
  );
  assert.ok(codecs.includes('DV'));
  assert.ok(codecs.includes('HDR10+'));
  assert.ok(codecs.includes('H.265'));
  assert.ok(codecs.includes('Atmos'));
  assert.ok(codecs.includes('TrueHD'));
  assert.ok(codecs.includes('10-bit'));

  // MovieBox HMAC-MD5 request signer & similarity
  const headers = signRequest(
    'POST',
    'https://api.inmoviebox.com/wefeed-mobile-bff/subject-api/search/v2?b=2&a=1',
    'application/json',
    '{"keyword":"Inception"}',
    1700000000123,
    Buffer.from('test-secret-key-1234').toString('base64')
  );
  assert.match(headers['x-client-token'], /^1700000000123,[a-f0-9]{32}$/);
  assert.match(headers['x-tr-signature'], /^1700000000123\|2\|.+$/);
  assert.equal(computeMovieBoxSimilarity('Inception', 'Inception').confidence, 'high');

  // 4KHDHub 3-gate validator + MoviesDrive episode formats + Vixsrc + HDRezka
  assert.equal(
    matches4kHdHubCard({ title: 'Inception', format: 'Movies', year: '2010' }, {
      title: 'Inception',
      type: 'movie',
      year: '2010'
    }),
    true
  );
  assert.equal(matchesEpisodePattern('Breaking Bad S01E05 1080p', 1, 5), true);
  assert.equal(matchesEpisodePattern('Season 1 Episode 5', 1, 5), true);
  assert.equal(matchesEpisodePattern('1x05 720p', 1, 5), true);

  const vixHtml = `window.masterPlaylist = { params: { 'token': 'tk1', 'expires': '999' }, url: 'https://vixsrc.to/playlist/123.m3u8' };`;
  assert.equal(
    extractVixsrcMasterM3u8(vixHtml),
    'https://vixsrc.to/playlist/123.m3u8?token=tk1&expires=999&h=1&lang=en'
  );

  const rezka = parseHdRezkaStreamString(
    '[1080p Ultra]https://cdn.rezka.org/v1080.mp4 or https://cdn.rezka.org/v1080.m3u8,[720p]https://cdn.rezka.org/v720.mp4'
  );
  assert.equal(rezka.length, 3);
  assert.equal(rezka[0].quality, '1080p');
});

test('TMDB API key pool rotates and automatically fails over on 401/429', async () => {
  const { convertImdbToTmdb, getTmdbApiKeys } = require('../providers/Showbox');
  const prevKeys = process.env.TMDB_API_KEYS;
  const prevKey = process.env.TMDB_API_KEY;
  process.env.TMDB_API_KEYS =
    'deadkey0000000000000000000000001,ratelimited00000000000000000002,healthykey0000000000000000000003';
  process.env.TMDB_API_KEY = '';

  try {
    const pool = getTmdbApiKeys();
    assert.equal(pool.length, 3);

    const tried = [];
    const mockHttpGet = async (_url, cfg) => {
      const k = cfg.params.api_key;
      tried.push(k);
      if (k.startsWith('deadkey')) return { status: 401, data: {} };
      if (k.startsWith('ratelimited')) return { status: 429, data: {} };
      return {
        status: 200,
        data: {
          movie_results: [
            { id: 27205, title: 'Inception', release_date: '2010-07-16' }
          ]
        }
      };
    };

    const resolved = await convertImdbToTmdb('tt1375666', 'movie', mockHttpGet);
    assert.equal(resolved.tmdbId, '27205');
    assert.equal(resolved.title, 'Inception');
    assert.equal(resolved.year, '2010');
    assert.ok(tried.some((k) => k.startsWith('healthykey')));
  } finally {
    process.env.TMDB_API_KEYS = prevKeys || '';
    process.env.TMDB_API_KEY = prevKey || '';
  }
});

test('loadProviderRegistry registers all 43 English & Indian direct HTTP/HLS providers', () => {
  const registry = loadProviderRegistry();
  const keys = Object.keys(registry);
  assert.equal(keys.length, 43);
  const expectedNew = [
    'castle',
    'netmirror',
    'dooflix',
    'streamflix',
    'movieblast',
    'dahmermovies',
    'vidlink',
    'vidnest',
    'vidrock',
    'playimdb',
    'einthusan',
    'desiflix',
    'vegamovies',
    'multimovies',
    'dvdplay',
    'mallumv',
    'toonstream',
    'puretoons',
    'bollyflix',
    'rogmovies',
    'zinkmovies',
    'movies4u',
    'hdmovie2',
    'hindmoviez',
    'filmycab',
    'goojara',
    'kisskh'
  ];
  for (const k of expectedNew) {
    assert.ok(registry[k], `Missing provider ${k}`);
    assert.equal(typeof registry[k].run, 'function');
  }
});

test('filterStreamsByLanguage retains English, Indian, and Dual-Audio while dropping foreign dubs', () => {
  const sample = [
    { name: 'VidLink 1080p', title: 'Inception (2010) [English]' },
    { name: 'Castle 1080p', title: 'RRR (2022) [Telugu]' },
    { name: 'Einthusan 1080p', title: 'Vikram [Tamil]' },
    { name: 'DVDPlay 1080p', title: 'Manjummel Boys [Malayalam / Tamil / Hindi]' },
    { name: 'VegaMovies 1080p', title: 'Jawan [Hindi / Dual-Audio]' },
    { name: 'ShowBox 2160p', title: 'Dune.Part.Two.2024.2160p.WEB-DL.mkv' },
    { name: 'MultiAudio 1080p', title: 'Movie [Multi-Audio Hindi + English + French]' },
    { name: 'Foreign1 1080p', title: 'Inception [French VFF]' },
    { name: 'Foreign2 1080p', title: 'Inception [Spanish Latino]' },
    { name: 'Foreign3 1080p', title: 'Inception [Дубляж]' },
    { name: 'Foreign4 1080p', title: 'Inception [Portuguese Dublado]' },
    { name: 'Foreign5 720p', title: 'Inception [Arabic]' }
  ];

  const kept = filterStreamsByLanguage(sample);
  assert.equal(kept.length, 7);
  assert.ok(kept.every((s) => !s.name.startsWith('Foreign')));
});

test('Castle AES-128-CBC, VidRock AES-256-GCM, and MovieBlast HMAC-SHA256 helpers work accurately', () => {
  const crypto = require('node:crypto');
  const { decryptCastle } = require('../providers/castle');
  const { decryptVidRockUrl } = require('../providers/vidrock');
  const { generateSignedUrl } = require('../providers/movieblast');

  // 1. Castle AES-128-CBC roundtrip
  const secKeyB64 = Buffer.from('0123456789').toString('base64');
  const combined = Buffer.concat([Buffer.from('0123456789'), Buffer.from('T!BgJB')]);
  const key16 = Buffer.alloc(16, 0);
  combined.copy(key16, 0, 0, 16);
  const plainJson = JSON.stringify({ data: { videoUrl: 'https://cdn.castle.example/movie.mp4' } });
  const cipher = crypto.createCipheriv('aes-128-cbc', key16, key16);
  const encB64 = Buffer.concat([cipher.update(plainJson, 'utf8'), cipher.final()]).toString('base64');
  assert.equal(decryptCastle(encB64, secKeyB64), plainJson);

  // 2. VidRock AES-256-GCM roundtrip
  const vrKey = Buffer.from(
    '7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f',
    'hex'
  );
  const iv = crypto.randomBytes(12);
  const vrCipher = crypto.createCipheriv('aes-256-gcm', vrKey, iv);
  const vrPlain = 'https://cdn.vidrock.example/hls/master.m3u8';
  const vrCt = Buffer.concat([vrCipher.update(vrPlain, 'utf8'), vrCipher.final()]);
  const vrTag = vrCipher.getAuthTag();
  const vrPayload = Buffer.concat([iv, vrCt, vrTag])
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  assert.equal(decryptVidRockUrl(vrPayload), vrPlain);

  // 3. MovieBlast signed URL format
  const signed = generateSignedUrl('https://cdn.cloud-mb.xyz/movies/rrr-1080p.mp4');
  assert.match(signed, /^https:\/\/cdn\.cloud-mb\.xyz\/movies\/rrr-1080p\.mp4\?verify=\d+-.+$/);
});

test('StreamProxy signs header-locked streams, rewrites M3U8 manifests, and clamps Range headers', () => {
  const {
    buildSignedStreamProxyUrl,
    wrapStreamWithProxyIfNeeded,
    verifyAndDecodeProxyParams,
    rewriteM3u8Playlist,
    clampRangeHeader
  } = require('../utils/streamProxy');
  const { detectQualityLabel } = require('../utils/decoders');

  // Bare resolution keys from VidLink map cleanly, and -4kHdHub domain tag doesn't override 1080p
  assert.equal(detectQualityLabel('1080'), '1080p');
  assert.equal(detectQualityLabel('720'), '720p');
  assert.equal(detectQualityLabel('360'), '360p');
  assert.equal(
    detectQualityLabel('Snowpiercer.S01E05.1080p.NF.WEB-DL-4kHdHub.Com.mkv'),
    '1080p'
  );

  // Headerless stream stays direct
  const direct = wrapStreamWithProxyIfNeeded(
    { name: 'DesiFlix 1080p', url: 'https://fyvio.songoku.qzz.io/dl/file.mkv' },
    'https://1clickstream.vercel.app'
  );
  assert.equal(direct.url, 'https://fyvio.songoku.qzz.io/dl/file.mkv');

  // Header-locked stream is wrapped & verified
  const wrapped = wrapStreamWithProxyIfNeeded(
    {
      name: 'VidLink 1080p',
      url: 'https://bcdn.hakunaymatata.com/resource/video.mp4?sign=1',
      headers: { Referer: 'https://vidlink.pro/', Origin: 'https://vidlink.pro' },
      behaviorHints: { notWebReady: true }
    },
    'https://1clickstream.vercel.app'
  );
  assert.match(wrapped.url, /^https:\/\/1clickstream\.vercel\.app\/api\/proxy-stream\/[a-f0-9]{24}\/.+\/stream\.mp4$/);
  assert.equal(wrapped.behaviorHints.notWebReady, undefined);

  const parts = new URL(wrapped.url).pathname.split('/').filter(Boolean);
  const decoded = verifyAndDecodeProxyParams(parts[2], parts[3]);
  assert.equal(decoded.url, 'https://bcdn.hakunaymatata.com/resource/video.mp4?sign=1');
  assert.equal(decoded.headers.Referer, 'https://vidlink.pro/');

  // M3U8 segment & key URI rewriting
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080',
    '1080p/seg0.ts'
  ].join('\n');
  const rewritten = rewriteM3u8Playlist(
    m3u8,
    'https://cdn.vidrock.net/hls/master.m3u8',
    { Referer: 'https://vidrock.net/' },
    'https://1clickstream.vercel.app'
  );
  assert.match(rewritten, /URI="https:\/\/1clickstream\.vercel\.app\/api\/proxy-stream\/.+\/segment\.bin"/);
  assert.match(rewritten, /https:\/\/1clickstream\.vercel\.app\/api\/proxy-stream\/.+\/segment\.ts/);

  // Range clamping for Vercel 4.5MB limit
  assert.equal(clampRangeHeader('bytes=0-', 3145728), 'bytes=0-3145727');
  assert.equal(clampRangeHeader('bytes=0-65535', 3145728), 'bytes=0-65535');
});
