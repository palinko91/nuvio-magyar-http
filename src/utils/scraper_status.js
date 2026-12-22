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

const MAX_EVENTS = 32;

// Provider-final summary codes: scrapers note these AFTER all per-host
// embed attempts settle (e.g. Sorozat.cc extraction_failed when every
// ranked embed failed). As the chronologically last event they are the
// provider's own verdict and must outrank earlier per-host events.
const SUMMARY_CODES = new Set([
  'extraction_failed', 'provider_request_failed', 'no_links',
  'no_episode', 'unsupported_host', 'timeout', 'cancelled',
  'expired_token', 'blocked_or_auth'
]);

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
  const evStage = STAGES.has(stage) ? stage : 'embed';
  if (ctx.events.length >= MAX_EVENTS) {
    // Never drop the provider's final summary for an earlier per-host
    // event: evict the oldest non-summary event to make room.
    if (!SUMMARY_CODES.has(code)) return;
    const idx = ctx.events.findIndex(e => e && !SUMMARY_CODES.has(e.code));
    if (idx < 0) return;
    ctx.events.splice(idx, 1);
  }
  ctx.events.push({ code, stage: evStage });
}

/** Removes recorded events with the given codes from the current context.
 *  Used when a later authenticated flow supersedes an earlier gate (e.g.
 *  NetMozi loadLinks success after a token-less direct attempt), so the
 *  superseded gate cannot remain the terminal reason. */
function clearReasonEvents(codes) {
  const ctx = storage.getStore();
  if (!ctx || !Array.isArray(ctx.events) || !codes) return 0;
  const set = codes instanceof Set ? codes : new Set(codes);
  const before = ctx.events.length;
  ctx.events = ctx.events.filter(e => e && !set.has(e.code));
  return before - ctx.events.length;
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
 * Picks the terminal {code, stage} from recorded events; falls back to
 * `fallbackCode` (stage 'embed') when no events exist.
 *
 * Order of evidence (Stranger Things S1E2 investigation):
 *  1. The provider's final summary event (noted last, after every embed
 *     attempt settled) is its own verdict and wins over earlier
 *     per-host events. Without this, one hoster's 403 (blocked_or_auth)
 *     masks a provider that found the episode and tried eight dead
 *     embeds before concluding extraction_failed.
 *  2. A site-stage blocked_or_auth/expired_token is a provider-level
 *     gate (login/CAPTCHA/token) and keeps priority over embed noise.
 *  3. An embed-stage blocked_or_auth/expired_token only wins when it is
 *     at least half of all recorded failures — a lone hoster challenge
 *     among many dead embeds is not a provider auth failure.
 *  4. Otherwise the historical priority table applies (skipping the
 *     minority embed blocks excluded by rule 3).
 */
function terminalReason(events, fallbackCode) {
  const list = (Array.isArray(events) ? events : []).filter(ev => ev && REASONS.has(ev.code));
  const isBlock = (ev) => ev.code === 'blocked_or_auth' || ev.code === 'expired_token';
  if (list.length) {
    const last = list[list.length - 1];
    if (SUMMARY_CODES.has(last.code) && list.length > 1) {
      // A trailing summary only outranks earlier events when it is not
      // itself an embed-stage block minority (rule 3 still applies to a
      // summary that IS a lone embed block with no other summary after).
      const embedBlocks = list.filter(ev => isBlock(ev) && ev.stage !== 'site');
      const loneEmbedBlock = isBlock(last) && last.stage !== 'site'
        && embedBlocks.length * 2 < list.length
        && list.some(ev => SUMMARY_CODES.has(ev.code) && ev !== last && !isBlock(ev));
      if (!loneEmbedBlock) return { code: last.code, stage: last.stage || 'embed' };
    }
    const siteBlock = [...list].reverse().find(ev => isBlock(ev) && ev.stage === 'site');
    if (siteBlock) return { code: siteBlock.code, stage: siteBlock.stage };
    const embedBlocks = list.filter(ev => isBlock(ev) && ev.stage !== 'site');
    const embedBlockDominant = embedBlocks.length > 0 && embedBlocks.length * 2 >= list.length;
    for (const code of REASON_PRIORITY) {
      if ((code === 'blocked_or_auth' || code === 'expired_token') && !embedBlockDominant) continue;
      const hit = list.filter(ev => ev.code === code)
        .find(ev => code !== 'blocked_or_auth' && code !== 'expired_token' ? true : ev.stage !== 'site');
      if (hit) return { code: hit.code, stage: hit.stage || 'embed' };
    }
    if (list.length === 1) return { code: last.code, stage: last.stage || 'embed' };
    // All events were minority embed blocks: fall through to the last
    // non-block event if any, else the final event.
    const nonBlock = [...list].reverse().find(ev => !isBlock(ev));
    if (nonBlock) return { code: nonBlock.code, stage: nonBlock.stage || 'embed' };
    return { code: last.code, stage: last.stage || 'embed' };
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
  clearReasonEvents,
  diagFromErr,
  reasonForHttpStatus,
  terminalReason,
  REASONS,
  REASON_PRIORITY
};
