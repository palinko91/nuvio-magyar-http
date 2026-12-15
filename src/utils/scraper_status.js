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
 *
 * Phase 11O Batch A: additive reason events. `noteReason(code, stage)`
 * records capped {code, stage} enum events in the same ALS context;
 * codes are a closed allowlist and never derived from err.message, URLs,
 * or bodies. Outside an ALS context noteReason is a no-op, so normal
 * production paths pay nothing until addon/provider-test enter one.
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

const REASONS = new Set([
  'no_episode',
  'no_links',
  'provider_request_failed',
  'blocked_or_auth',
  'unsupported_host',
  'extraction_failed',
  'expired_token',
  'invalid_url_or_redirect',
  'invalid_media',
  'media_validation_timeout',
  'unsupported_playlist',
  'proxy_session_failed',
  'cancelled',
  'timeout'
]);

const STAGES = new Set(['site', 'embed', 'media', 'proxy_mint', 'addon_filter', 'provider_race', 'meta', 'playback']);

// Terminal selection priority (highest first), mirroring the NetMozi
// status priority table.
const REASON_PRIORITY = [
  'blocked_or_auth',
  'expired_token',
  'timeout',
  'media_validation_timeout',
  'cancelled',
  'provider_request_failed',
  'invalid_url_or_redirect',
  'unsupported_host',
  'extraction_failed',
  'invalid_media',
  'unsupported_playlist',
  'proxy_session_failed',
  'no_episode',
  'no_links'
];

const MAX_EVENTS = 8;

function createState(provider) {
  return {
    code: 'ok',
    provider: String(provider || ''),
    mid: '',
    season: null,
    episode: null,
    events: []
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

function withStatusContext(ctx, fn) {
  return ctx ? storage.run(ctx, fn) : fn();
}

function noteReason(code, stage) {
  const ctx = storage.getStore();
  if (!ctx || !REASONS.has(code)) return;
  if (!Array.isArray(ctx.events)) ctx.events = [];
  if (ctx.events.length >= MAX_EVENTS) return;
  ctx.events.push({ code, stage: STAGES.has(stage) ? stage : 'embed' });
}

const INVALID_URL_CODES = new Set([
  'invalid-url', 'scheme', 'credentials', 'port', 'host-not-allowed',
  'prohibited-ip', 'dns-prohibited', 'redirect-limit'
]);

/**
 * Maps a thrown error to a reason code using ONLY e.code / e.cause.code /
 * abort state — never e.message (fetch errors embed signed URLs).
 */
function diagFromErr(e, signal) {
  if (signal && signal.aborted) return 'cancelled';
  const code = e && e.code;
  const causeCode = e && e.cause && e.cause.code;
  if (code === 'aborted' || code === 'ABORT_ERR' || (e && e.name === 'AbortError')) return 'cancelled';
  if (INVALID_URL_CODES.has(code)) return 'invalid_url_or_redirect';
  if (code === 'timeout' || causeCode === 'ETIMEDOUT' || code === 'ETIMEDOUT') return 'timeout';
  return 'provider_request_failed';
}

function reasonForHttpStatus(status) {
  const s = Number(status) || 0;
  if (s === 401 || s === 403) return 'blocked_or_auth';
  if (s === 404 || s === 410) return 'expired_token';
  return 'provider_request_failed';
}

/**
 * Picks the terminal {code, stage} from recorded events by priority;
 * falls back to `fallbackCode` (stage 'embed') when no events exist.
 */
function terminalReason(events, fallbackCode) {
  const list = Array.isArray(events) ? events : [];
  for (const code of REASON_PRIORITY) {
    const hit = list.find(ev => ev && ev.code === code);
    if (hit) return { code: hit.code, stage: hit.stage || 'embed' };
  }
  if (fallbackCode && REASONS.has(fallbackCode)) return { code: fallbackCode, stage: 'embed' };
  return null;
}

module.exports = {
  runWithScraperStatus,
  getStatusContext,
  withStatusContext,
  createState,
  noteReason,
  diagFromErr,
  reasonForHttpStatus,
  terminalReason,
  REASONS,
  REASON_PRIORITY
};
