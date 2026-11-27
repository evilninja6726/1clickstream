'use strict';

const { AsyncLocalStorage } = require('async_hooks');

/**
 * Per-request AsyncLocalStorage container that isolates user cookies,
 * preferred OSS regions, enabled provider lists, and codec/quality filters
 * across concurrent HTTP requests on a shared Node.js event loop.
 */
const requestContext = new AsyncLocalStorage();

/**
 * Returns the isolated configuration object for the current async execution chain,
 * falling back safely to legacy globals or an empty object when invoked outside HTTP scope.
 * @returns {Record<string, any>}
 */
function getRequestConfig() {
  const store = requestContext.getStore();
  if (store && store.config && typeof store.config === 'object') {
    return store.config;
  }
  if (global.currentRequestConfig && typeof global.currentRequestConfig === 'object') {
    return global.currentRequestConfig;
  }
  return {};
}

/**
 * Sets a single key inside the current request's isolated configuration store.
 * @param {string} key
 * @param {any} value
 * @returns {boolean}
 */
function setRequestConfigValue(key, value) {
  if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
    return false;
  }
  const store = requestContext.getStore();
  if (store) {
    if (!store.config) store.config = {};
    store.config[key] = value;
    return true;
  }
  return false;
}

/**
 * Reads a single key from the current request's isolated configuration store.
 * @param {string} key
 * @param {any} [defaultValue=undefined]
 * @returns {any}
 */
function getRequestConfigValue(key, defaultValue = undefined) {
  const cfg = getRequestConfig();
  return Object.prototype.hasOwnProperty.call(cfg, key) && cfg[key] !== undefined
    ? cfg[key]
    : defaultValue;
}

/**
 * Executes `fn` inside a fresh AsyncLocalStorage context bound to `config`.
 * @template T
 * @param {Record<string, any>} config
 * @param {() => T} fn
 * @returns {T}
 */
function runWithRequestContext(config, fn) {
  const safeConfig = config && typeof config === 'object' ? { ...config } : {};
  return requestContext.run({ config: safeConfig }, fn);
}

/**
 * Express middleware factory that binds `req.userConfig` (or `{}`) into AsyncLocalStorage.
 */
function createRequestContextMiddleware() {
  return function requestContextMiddleware(req, _res, next) {
    const config = req && req.userConfig && typeof req.userConfig === 'object' ? req.userConfig : {};
    requestContext.run({ config }, next);
  };
}

// Expose global helper for backwards compatibility with legacy provider modules
global.getRequestConfig = getRequestConfig;

module.exports = {
  requestContext,
  getRequestConfig,
  setRequestConfigValue,
  getRequestConfigValue,
  runWithRequestContext,
  createRequestContextMiddleware
};
