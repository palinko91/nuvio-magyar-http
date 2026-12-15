/**
 * Bounded LRU/TTL in-memory cache with concurrent in-flight deduplication.
 * Prevents duplicate upstream API/scraper calls ("thundering herd") while bounding RAM usage.
 */

const { AsyncLocalStorage } = require('node:async_hooks');

function createBoundedCache({ maxEntries = 300, ttlMs = 60 * 60 * 1000 } = {}) {
  const store = new Map();
  const inflight = new Map();
  // Phase 11I (Agent D): per-cache async context tracking in-flight
  // promises in the current causal chain, to fail fast on re-entrant
  // same-key awaits instead of duplicate-loading (sync prefix) or
  // self-deadlocking (post-await). Independent concurrent callers have
  // no store containing the promise and join normally.
  const als = new AsyncLocalStorage();
  // Phase 11K: clear() epoch — loads started before a clear must not
  // repopulate the cache when they settle afterwards (stale-write race
  // across generation invalidations, e.g. NetMozi verification rolls).
  let epoch = 0;
  function clear() {
    epoch++;
    store.clear();
    // Phase 11N: also drop inflight registrations so post-clear
    // callers cannot join a pre-clear loader and be served its
    // stale result (existing holders keep their promise).
    inflight.clear();
  }

  function get(key) {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    // Refresh insertion order for true LRU retention of hot entries
    store.delete(key);
    store.set(key, entry);
    return entry.value;
  }

  function has(key) {
    return get(key) !== undefined;
  }

  function set(key, value, customTtlMs = ttlMs) {
    const ttl = Math.max(0, Number(customTtlMs) || 0);
    if (ttl === 0) return value;

    if (store.has(key)) {
      store.delete(key);
    } else if (store.size >= maxEntries) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined) store.delete(oldestKey);
    }

    store.set(key, {
      value,
      expiresAt: Date.now() + ttl
    });
    return value;
  }

  function del(key) {
    return store.delete(key);
  }

  async function getOrLoad(key, loaderFn, options = {}) {
    const cached = get(key);
    if (cached !== undefined) return cached;

    const existing = inflight.get(key);
    if (existing) {
      // Re-entrant call from within this load's own causal chain:
      // joining would self-deadlock (the loader await-chain includes
      // this very promise). Fail fast with a diagnosable error instead.
      // Note: continuations resumed via resources created OUTSIDE the
      // loader may lose ALS context (missed detection) — loaders must
      // still not await same-key getOrLoad in their causal subtree.
      const store = als.getStore();
      if (store && store.has(existing)) {
        const err = new Error(`getOrLoad(${String(key)}): re-entrant call from its own loader`);
        err.code = 'ERR_CACHE_REENTRANT';
        throw err;
      }
      return existing;
    }

    const {
      ttlMs: resolveTtl = ttlMs,
      shouldCache = (val) => val !== undefined
    } = options;

    // Phase 11I: register the in-flight promise BEFORE invoking the
    // loader (previously the IIFE's synchronous prefix ran the loader
    // before inflight.set, so sync re-entry duplicate-loaded).
    let resolvePromise, rejectPromise;
    const promise = new Promise((res, rej) => { resolvePromise = res; rejectPromise = rej; });
    inflight.set(key, promise);
    const context = new Set(als.getStore());
    context.add(promise);
    const loadEpoch = epoch;
    als.run(context, () => {
      (async () => {
        try {
          const result = await loaderFn();
          if (shouldCache(result)) {
            const computedTtl = typeof resolveTtl === 'function' ? resolveTtl(result) : resolveTtl;
            if (computedTtl > 0 && loadEpoch === epoch) {
              set(key, result, computedTtl);
            }
          }
          resolvePromise(result);
        } catch (err) {
          rejectPromise(err);
        }
      })();
    });
    try {
      return await promise;
    } finally {
      // Identity-checked delete (Phase 10, D4): never evict a newer
      // in-flight entry for the same key.
      if (inflight.get(key) === promise) inflight.delete(key);
    }
  }

  return {
    get,
    has,
    set,
    delete: del,
    clear,
    getOrLoad,
    size: () => store.size
  };
}

/**
 * Drop-in bounded Map with oldest-entry eviction to prevent unbounded heap growth.
 */
class BoundedMap extends Map {
  constructor(maxEntries = 300) {
    super();
    this.maxEntries = Math.max(1, Number(maxEntries) || 300);
  }

  set(key, value) {
    if (super.has(key)) {
      super.delete(key);
    } else if (this.size >= this.maxEntries) {
      const oldestKey = this.keys().next().value;
      if (oldestKey !== undefined) super.delete(oldestKey);
    }
    return super.set(key, value);
  }
}

function createBoundedMap(maxEntries = 300) {
  return new BoundedMap(maxEntries);
}

module.exports = {
  createBoundedCache,
  createBoundedMap
};
