'use strict';

/**
 * Bounded concurrency limiter (Phase 10, D1/D3).
 *
 * FIFO semaphore with a bounded waiting queue and deadline-aware
 * rejection. Semantics:
 * - Immediate grant only when a slot is free AND nobody is queued
 *   (fairness: no barging past waiting callers).
 * - Release is idempotent and hands the slot directly to the head
 *   waiter (active count unchanged) or decrements.
 * - Waiters reject with OverloadError on queue-full, queue timeout,
 *   or abort. Rejected waiters are always removed from the queue —
 *   the queue can never grow past maxQueue.
 * - acquireNow() is the reject-fast variant (queue of 0): throws
 *   OverloadError immediately when saturated. Used for per-provider
 *   limits where queueing would eat the caller's race budget and
 *   starve siblings; the caller degrades gracefully instead.
 */

class OverloadError extends Error {
  constructor(limiterName, reason, retryAfterMs) {
    super(`overload:${limiterName}:${reason}`);
    this.name = 'OverloadError';
    this.code = 'OVERLOAD';
    this.limiter = limiterName;
    this.reason = reason; // 'queue_full' | 'queue_timeout' | 'aborted'
    this.retryAfterMs = retryAfterMs;
  }
}

function parseEnvInt(name, def, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function admissionDisabled() {
  return process.env.ADMISSION_DISABLED === '1';
}

function createLimiter({ name = 'limiter', maxConcurrent = 4, maxQueue = 0, queueWaitMs = 0, retryAfterMs = 5000 } = {}) {
  let active = 0;
  const queue = [];
  const counters = { acquired: 0, rejected: 0, queueTimeouts: 0, completed: 0 };

  function grantOrQueue(entry) {
    // entry: {resolve, reject, timer, signal, onAbort, settled}
    if (active < maxConcurrent && queue.length === 0) {
      active++;
      counters.acquired++;
      entry.settled = true;
      entry.resolve(makeRelease());
      return;
    }
    if (queue.length >= maxQueue) {
      counters.rejected++;
      entry.settled = true;
      entry.reject(new OverloadError(name, 'queue_full', retryAfterMs));
      return;
    }
    queue.push(entry);
    const waitBudget = entry.waitMs !== undefined && entry.waitMs !== null ? entry.waitMs : queueWaitMs;
    if (waitBudget > 0) {
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        removeFromQueue(entry);
        cleanupEntry(entry);
        counters.rejected++;
        counters.queueTimeouts++;
        entry.reject(new OverloadError(name, 'queue_timeout', retryAfterMs));
      }, waitBudget);
      if (entry.timer.unref) entry.timer.unref();
    }
    if (entry.signal) {
      entry.onAbort = () => {
        if (entry.settled) return;
        entry.settled = true;
        removeFromQueue(entry);
        cleanupEntry(entry);
        counters.rejected++;
        entry.reject(new OverloadError(name, 'aborted', retryAfterMs));
      };
      entry.signal.addEventListener('abort', entry.onAbort, { once: true });
    }
  }
  function removeFromQueue(entry) {
    const i = queue.indexOf(entry);
    if (i >= 0) queue.splice(i, 1);
  }
  function cleanupEntry(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      try { entry.signal.removeEventListener('abort', entry.onAbort); } catch {}
    }
  }
  function makeRelease() {
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      counters.completed++;
      // Hand the slot directly to the head waiter, if any.
      while (queue.length > 0) {
        const head = queue.shift();
        if (head.settled) continue;
        head.settled = true;
        cleanupEntry(head);
        counters.acquired++;
        head.resolve(makeRelease());
        return; // active unchanged: slot transferred
      }
      active--;
      if (active < 0) active = 0;
    };
  }

  function acquire({ signal, waitMs } = {}) {
    if (admissionDisabled()) {
      counters.acquired++;
      return Promise.resolve(() => { counters.completed++; });
    }
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        counters.rejected++;
        reject(new OverloadError(name, 'aborted', retryAfterMs));
        return;
      }
      grantOrQueue({ resolve, reject, signal: signal || null, waitMs: waitMs !== undefined ? waitMs : null, timer: null, onAbort: null, settled: false });
    });
  }

  // Reject-fast acquire for try-acquire call sites (per-provider caps).
  function acquireNow() {
    if (admissionDisabled()) {
      counters.acquired++;
      return () => { counters.completed++; };
    }
    if (active >= maxConcurrent || queue.length > 0) {
      counters.rejected++;
      throw new OverloadError(name, 'queue_full', retryAfterMs);
    }
    active++;
    counters.acquired++;
    return makeRelease();
  }

  async function run(fn, opts = {}) {
    const release = await acquire(opts);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function stats() {
    return {
      name,
      active,
      queued: queue.length,
      maxConcurrent,
      maxQueue,
      queueWaitMs,
      acquired: counters.acquired,
      rejected: counters.rejected,
      queueTimeouts: counters.queueTimeouts,
      completed: counters.completed,
    };
  }

  return { name, acquire, acquireNow, run, stats };
}

// ---- module singletons (shared by server.js and addon.js via require) ----
const isVercel = () => Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

const vodScrapeLimiter = createLimiter({
  name: 'vod-scrape',
  maxConcurrent: parseEnvInt('ADMISSION_SCRAPE_MAX_CONCURRENT', isVercel() ? 2 : 4, 1, 64),
  maxQueue: parseEnvInt('ADMISSION_SCRAPE_MAX_QUEUE', 16, 0, 512),
  queueWaitMs: parseEnvInt('ADMISSION_SCRAPE_QUEUE_WAIT_MS', 5000, 0, 60000),
  retryAfterMs: 5000,
});

const catalogLimiter = createLimiter({
  name: 'catalog',
  maxConcurrent: parseEnvInt('ADMISSION_CATALOG_MAX_CONCURRENT', 4, 1, 64),
  maxQueue: parseEnvInt('ADMISSION_CATALOG_MAX_QUEUE', 12, 0, 512),
  queueWaitMs: parseEnvInt('ADMISSION_CATALOG_QUEUE_WAIT_MS', 3000, 0, 60000),
  retryAfterMs: 3000,
});

const metaLimiter = createLimiter({
  name: 'meta',
  maxConcurrent: parseEnvInt('ADMISSION_META_MAX_CONCURRENT', 4, 1, 64),
  maxQueue: parseEnvInt('ADMISSION_META_MAX_QUEUE', 12, 0, 512),
  queueWaitMs: parseEnvInt('ADMISSION_META_QUEUE_WAIT_MS', 3000, 0, 60000),
  retryAfterMs: 3000,
});

const subtitlesLimiter = createLimiter({
  name: 'subtitles',
  maxConcurrent: parseEnvInt('ADMISSION_SUBTITLES_MAX_CONCURRENT', 6, 1, 64),
  maxQueue: parseEnvInt('ADMISSION_SUBTITLES_MAX_QUEUE', 12, 0, 512),
  queueWaitMs: parseEnvInt('ADMISSION_SUBTITLES_QUEUE_WAIT_MS', 2000, 0, 60000),
  retryAfterMs: 2000,
});

const diagLimiter = createLimiter({
  name: 'diag',
  maxConcurrent: parseEnvInt('ADMISSION_DIAG_MAX_CONCURRENT', 2, 1, 16),
  maxQueue: parseEnvInt('ADMISSION_DIAG_MAX_QUEUE', 4, 0, 128),
  queueWaitMs: parseEnvInt('ADMISSION_DIAG_QUEUE_WAIT_MS', 2000, 0, 60000),
  retryAfterMs: 2000,
});

const liveLimiter = createLimiter({
  name: 'live',
  maxConcurrent: parseEnvInt('ADMISSION_LIVE_MAX_CONCURRENT', 8, 1, 64),
  maxQueue: parseEnvInt('ADMISSION_LIVE_MAX_QUEUE', 16, 0, 512),
  queueWaitMs: parseEnvInt('ADMISSION_LIVE_QUEUE_WAIT_MS', 2000, 0, 60000),
  retryAfterMs: 2000,
});

const providerLimiters = new Map();
function getProviderLimiter(providerId) {
  const id = String(providerId || 'unknown');
  let lim = providerLimiters.get(id);
  if (!lim) {
    lim = createLimiter({
      name: `provider:${id}`,
      maxConcurrent: parseEnvInt('ADMISSION_PER_PROVIDER_MAX_CONCURRENT', 2, 1, 64),
      // Queueing (wait bounded by caller's remaining race budget) is
      // essential: with global scrape concurrency above the provider
      // cap, reject-fast would starve whole scrapes of that provider.
      maxQueue: parseEnvInt('ADMISSION_PER_PROVIDER_MAX_QUEUE', 8, 0, 512),
      queueWaitMs: 0,
      retryAfterMs: 3000,
    });
    providerLimiters.set(id, lim);
  }
  return lim;
}

function allLimiterStats() {
  return {
    vodScrape: vodScrapeLimiter.stats(),
    catalog: catalogLimiter.stats(),
    meta: metaLimiter.stats(),
    subtitles: subtitlesLimiter.stats(),
    diag: diagLimiter.stats(),
    live: liveLimiter.stats(),
    providers: [...providerLimiters.values()].map(l => l.stats()),
  };
}

module.exports = {
  OverloadError,
  createLimiter,
  parseEnvInt,
  admissionDisabled,
  vodScrapeLimiter,
  catalogLimiter,
  metaLimiter,
  subtitlesLimiter,
  diagLimiter,
  liveLimiter,
  getProviderLimiter,
  allLimiterStats,
};
