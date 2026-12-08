'use strict';

/**
 * Shared per-request status context for scraper diagnostics.
 *
 * Problem it solves: NetMozi/HDMozi used to keep their terminal diagnostic
 * state (captcha_required, missing_token, not_found, ...) in module-level
 * mutable variables. Concurrent `/api/provider-test` requests — and ordinary
 * `/stream` traffic running in parallel — could overwrite or misread each
 * other's status because reset, writes and reads were spread across several
 * seconds of network awaits.
 *
 * Each `/api/provider-test` invocation runs its scraper inside its own
 * `AsyncLocalStorage.run()` context, so every request gets an independent
 * status object that follows its async call chain. Outside such a context
 * (e.g. normal `/stream` requests) the scrapers fall back to their previous
 * module-level behavior, unchanged.
 *
 * Only safe metadata (provider, code, mid, season, episode) is ever stored
 * here — never cookies, tokens, or response bodies — and this module is
 * never exposed in API responses.
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

function createState(provider) {
  return {
    code: 'ok',
    provider: String(provider || ''),
    mid: '',
    season: null,
    episode: null
  };
}

/**
 * Runs `fn` with a fresh, request-private status object as the current
 * async context. Returns whatever `fn` returns (supports async functions).
 */
function runWithScraperStatus(provider, fn) {
  return storage.run(createState(provider), fn);
}

/**
 * Returns the current request's status object, or null when called outside
 * a diagnostic context (normal `/stream` traffic).
 */
function getStatusContext() {
  return storage.getStore() || null;
}

module.exports = {
  runWithScraperStatus,
  getStatusContext,
  createState
};
