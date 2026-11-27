'use strict';

const fs = require('fs');
const path = require('path');
const Redis = require('ioredis');

const PING_INTERVAL_MS = 4 * 60 * 1000; // 4-minute Upstash/serverless Redis keep-alive

/**
 * Sanitizes a cache key or subdirectory name so user/network-derived IDs
 * can never escape the cache root via path traversal (`../`, null bytes, etc.).
 * @param {string} input
 * @returns {string}
 */
function sanitizeCacheSegment(input) {
  const raw = String(input || 'default').replace(/\0/g, '');
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_');
  return cleaned.slice(0, 200) || 'default';
}

/**
 * Resolves a file inside `baseDir` and verifies containment to block path traversal.
 * @param {string} baseDir
 * @param {string} subDir
 * @param {string} fileName
 * @returns {string}
 */
function resolveSafeCachePath(baseDir, subDir, fileName) {
  const resolvedBase = path.resolve(baseDir);
  const safeSub = subDir ? sanitizeCacheSegment(subDir) : '';
  const safeFile = `${sanitizeCacheSegment(fileName)}.json`;
  const target = safeSub
    ? path.resolve(resolvedBase, safeSub, safeFile)
    : path.resolve(resolvedBase, safeFile);

  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    throw new Error('Blocked unsafe cache path outside cache root');
  }
  return target;
}

/**
 * Two-tier cache utility (Redis primary + local disk JSON fallback with self-healing Redis backfill).
 */
class RedisCache {
  /**
   * @param {string} providerName
   * @param {{ redisClient?: any, defaultCacheDir?: string }} [options]
   */
  constructor(providerName = 'global', options = {}) {
    this.providerName = sanitizeCacheSegment(providerName.toLowerCase());
    this.debug =
      process.env.REDIS_CACHE_DEBUG === 'true' || process.env.DEBUG === 'true';
    this.redisClient = null;
    this.redisConnected = false;
    this.redisKeepAliveInterval = null;

    const vercelRoot = process.env.VERCEL ? '/tmp' : process.cwd();
    this.defaultCacheDir =
      options.defaultCacheDir ||
      path.join(vercelRoot, `.${this.providerName}_cache`);

    if (options.redisClient) {
      this.redisClient = options.redisClient;
      this.redisConnected = true;
    } else if (
      process.env.DISABLE_CACHE !== 'true' &&
      process.env.USE_REDIS_CACHE === 'true' &&
      process.env.REDIS_URL
    ) {
      this._initRedis(process.env.REDIS_URL);
    }
  }

  _log(...args) {
    if (this.debug) {
      console.log(`[RedisCache:${this.providerName}]`, ...args);
    }
  }

  _initRedis(redisUrl) {
    try {
      const isTls = redisUrl.startsWith('rediss://');
      const client = new Redis(redisUrl, {
        tls: isTls ? {} : undefined,
        maxRetriesPerRequest: 3,
        enableOfflineQueue: true,
        retryStrategy: (times) => {
          if (times > 5) {
            this._log('Max Redis reconnect attempts reached, degrading to disk cache');
            return null;
          }
          return Math.min(times * 500, 5000);
        },
        reconnectOnError: (err) => {
          return Boolean(err && err.message && err.message.includes('READONLY'));
        }
      });

      client.on('ready', () => {
        this.redisConnected = true;
        this._log('Connected to Redis');
        this._startKeepAlive();
      });

      client.on('error', (err) => {
        this.redisConnected = false;
        this._log('Redis error (falling back to disk):', err.message);
      });

      client.on('end', () => {
        this.redisConnected = false;
        this._stopKeepAlive();
      });

      this.redisClient = client;
    } catch (err) {
      this._log('Failed to initialize Redis client:', err.message);
      this.redisClient = null;
      this.redisConnected = false;
    }
  }

  _startKeepAlive() {
    this._stopKeepAlive();
    this.redisKeepAliveInterval = setInterval(() => {
      if (this.redisClient && this.redisConnected) {
        this.redisClient.ping().catch((err) => {
          this._log('Keep-alive PING failed:', err.message);
        });
      }
    }, PING_INTERVAL_MS);
    if (typeof this.redisKeepAliveInterval.unref === 'function') {
      this.redisKeepAliveInterval.unref();
    }
  }

  _stopKeepAlive() {
    if (this.redisKeepAliveInterval) {
      clearInterval(this.redisKeepAliveInterval);
      this.redisKeepAliveInterval = null;
    }
  }

  _buildRedisKey(cacheKey, subDir = '') {
    const cleanKey = sanitizeCacheSegment(cacheKey);
    const cleanSub = subDir ? sanitizeCacheSegment(subDir) : 'root';
    return `${this.providerName}:${cleanSub}:${cleanKey}`;
  }

  /**
   * Reads cached JSON value from Redis first, falling back to disk JSON.
   * Automatically backfills Redis permanently on disk hit when Redis is online.
   * @param {string} cacheKey
   * @param {string} [subDir='']
   * @param {string|null} [cacheDir=null]
   * @returns {Promise<any|null>}
   */
  async getFromCache(cacheKey, subDir = '', cacheDir = null) {
    if (process.env.DISABLE_CACHE === 'true') {
      return null;
    }

    const redisKey = this._buildRedisKey(cacheKey, subDir);

    // 1. Try Primary Redis Layer
    if (this.redisClient && this.redisConnected) {
      try {
        const raw = await this.redisClient.get(redisKey);
        if (raw !== null && raw !== undefined) {
          this._log('Redis HIT:', redisKey);
          return JSON.parse(raw);
        }
      } catch (err) {
        this._log('Redis GET error:', err.message);
      }
    }

    // 2. Fallback to Local Disk JSON
    const baseDir = cacheDir || this.defaultCacheDir;
    try {
      const filePath = resolveSafeCachePath(baseDir, subDir, cacheKey);
      if (!fs.existsSync(filePath)) {
        return null;
      }

      const rawDisk = await fs.promises.readFile(filePath, 'utf8');
      const parsed = JSON.parse(rawDisk);

      // Respect optional disk TTL envelope if present
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.__cacheEnvelope === true
      ) {
        if (parsed.expiresAt && Date.now() > parsed.expiresAt) {
          await fs.promises.unlink(filePath).catch(() => {});
          return null;
        }
        const value = parsed.payload;
        await this._backfillRedis(redisKey, value);
        return value;
      }

      this._log('Disk HIT:', filePath);
      await this._backfillRedis(redisKey, parsed);
      return parsed;
    } catch (err) {
      this._log('Disk GET error:', err.message);
      return null;
    }
  }

  async _backfillRedis(redisKey, value) {
    if (this.redisClient && this.redisConnected) {
      try {
        await this.redisClient.set(redisKey, JSON.stringify(value));
        this._log('Backfilled Redis from disk:', redisKey);
      } catch (err) {
        this._log('Redis backfill failed:', err.message);
      }
    }
  }

  /**
   * Saves content to both Redis (with optional `ttlSeconds`) and local disk JSON.
   * @param {string} cacheKey
   * @param {any} content
   * @param {string} [subDir='']
   * @param {string|null} [cacheDir=null]
   * @param {number|null} [ttlSeconds=null]
   * @returns {Promise<boolean>}
   */
  async saveToCache(
    cacheKey,
    content,
    subDir = '',
    cacheDir = null,
    ttlSeconds = null
  ) {
    if (process.env.DISABLE_CACHE === 'true') {
      return false;
    }

    const redisKey = this._buildRedisKey(cacheKey, subDir);
    const serialized = JSON.stringify(content);

    // 1. Write to Redis
    if (this.redisClient && this.redisConnected) {
      try {
        if (Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
          await this.redisClient.setex(redisKey, Math.floor(ttlSeconds), serialized);
        } else {
          await this.redisClient.set(redisKey, serialized);
        }
      } catch (err) {
        this._log('Redis SET error:', err.message);
      }
    }

    // 2. Write to Disk Backup
    const baseDir = cacheDir || this.defaultCacheDir;
    try {
      const filePath = resolveSafeCachePath(baseDir, subDir, cacheKey);
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });

      const diskPayload =
        Number.isFinite(ttlSeconds) && ttlSeconds > 0
          ? JSON.stringify({
              __cacheEnvelope: true,
              expiresAt: Date.now() + Math.floor(ttlSeconds) * 1000,
              payload: content
            })
          : serialized;

      await fs.promises.writeFile(filePath, diskPayload, 'utf8');
      return true;
    } catch (err) {
      this._log('Disk SET error:', err.message);
      return false;
    }
  }

  /**
   * Stops keep-alive timers and closes Redis cleanly.
   */
  async cleanup() {
    this._stopKeepAlive();
    if (this.redisClient) {
      try {
        await this.redisClient.quit();
      } catch (_err) {
        if (typeof this.redisClient.disconnect === 'function') {
          this.redisClient.disconnect();
        }
      }
      this.redisClient = null;
      this.redisConnected = false;
    }
  }
}

module.exports = {
  RedisCache,
  sanitizeCacheSegment,
  resolveSafeCachePath
};
