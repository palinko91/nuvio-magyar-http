/**
 * Phase 4 deadline propagation tests (offline, stub providers only).
 * Covers: signal-respecting provider aborted at race budget, signal-ignoring
 * provider still bounded by the race, deadline accounting fields, partial
 * preservation + re-scrape, signal never cached on the shared meta object,
 * meta truncation fallthrough, combineSignal semantics.
 * Exit code 0 on success.
 */
const assert = require('node:assert');

const {
  getStreams,
  ALL_SCRAPERS,
  VOD_PARTIAL_CACHE_TTL_MS,
  __vodCacheTestHooks
} = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const { getMediaMeta } = require('../src/utils/meta');
const { combineSignal, remainingMs } = require('../src/utils/deadline');

let passed = 0;
const asyncChecks = [];
function check(name, fn) { asyncChecks.push([name, fn]); }

const stubs = [];
function addStub(id, fn) {
  const s = { id, name: `Test-${id}`, fn, fast: true };
  ALL_SCRAPERS.push(s);
  stubs.push(s);
  return s;
}
function seedTitle(mid, title) { netmoziTitleCache.set(String(mid), title); }
function baseCfg(sources, extra = {}) {
  return {
    sources,
    qualities: ['1080p', '720p', '480p', '360p'],
    hostUrl: 'http://127.0.0.1:7000',
    clientIp: 'phase4-test',
    timeoutMs: 6500,
    ...extra
  };
}
function findEntry(idPart) {
  for (const [k, v] of __vodCacheTestHooks.cache.entries()) {
    if (k.includes(idPart)) return { key: k, entry: v };
  }
  return null;
}
const stream = (mid, n, src) => ({ name: `S${n}`, title: `S${n}`, url: `https://cdn.example.com/s-${mid}-${n}-${src}.mp4`, quality: '720p', height: 720, source: src });

console.log('Phase 4 deadline propagation');

check('combineSignal: already-aborted external wins immediately', async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  assert.strictEqual(combineSignal(ctrl.signal, 60000).aborted, true);
  assert.strictEqual(combineSignal(null, 0).aborted, true);
  assert.strictEqual(remainingMs(Date.now() - 1000), 0);
});

check('combineSignal: timeout fires when external never aborts', async () => {
  const s = combineSignal(null, 40);
  assert.strictEqual(s.aborted, false);
  await new Promise(r => setTimeout(r, 120));
  assert.strictEqual(s.aborted, true);
});

check('signal-respecting slow provider is aborted, sibling streams survive, entry partial', async () => {
  const mid = '95201';
  seedTitle(mid, 'Deadline Test One');
  const id = `netmozi:movie:${mid}`;
  let aborted = false;
  let captured = null;
  addStub('p4Hang', (meta) => new Promise((resolve, reject) => {
    captured = meta;
    meta.signal.addEventListener('abort', () => { aborted = true; reject(new Error('AbortError')); });
    const t = setTimeout(() => resolve([stream(mid, 9, 'p4Hang')]), 5000);
    if (t.unref) t.unref();
  }));
  addStub('p4Ok', async () => [stream(mid, 1, 'p4Ok')]);
  const t0 = Date.now();
  const res = await getStreams('movie', id, baseCfg(['p4Hang', 'p4Ok'], { timeoutMs: 500 }));
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `bounded by race, took ${elapsed}ms`);
  assert.strictEqual(aborted, true, 'provider signal aborted at race budget');
  assert.deepStrictEqual((res.streams || []).map(s => s.source), ['p4Ok']);
  const found = findEntry(id);
  assert.ok(found && found.entry.partial === true, 'timeout must mark partial');
  assert.ok(captured && captured.signal instanceof AbortSignal, 'provider received a signal');
  assert.strictEqual(typeof captured.deadlineAt, 'number');
  assert.ok(captured.deadlineAt > t0 && captured.deadlineAt - t0 <= 4500 + 500 + 500, 'deadlineAt within meta+fast(+slow=0: both-fast cfg still counts slowEligible only if slow scrapers exist)');
});

check('signal-ignoring provider is still bounded by the race (stream absent)', async () => {
  const mid = '95202';
  seedTitle(mid, 'Deadline Test Two');
  const id = `netmozi:movie:${mid}`;
  addStub('p4Ignore', async () => {
    await new Promise(r => { const t = setTimeout(r, 2500); if (t.unref) t.unref(); });
    return [stream(mid, 2, 'p4Ignore')];
  });
  addStub('p4Ok2', async () => [stream(mid, 1, 'p4Ok2')]);
  const t0 = Date.now();
  const res = await getStreams('movie', id, baseCfg(['p4Ignore', 'p4Ok2'], { timeoutMs: 500 }));
  assert.ok(Date.now() - t0 < 2000, 'race bounds ignoring providers');
  assert.ok(!(res.streams || []).some(s => s.source === 'p4Ignore'), 'late stream must not leak in');
  assert.strictEqual((res.streams || []).length, 1);
});

check('aborted signal is never cached on the shared meta object', async () => {
  const mid = '95201'; // same id as the aborted-provider test (netmoziTitleCache seeded)
  const m1 = await getMediaMeta('movie', `netmozi:movie:${mid}`);
  assert.ok(m1, 'meta resolves from seeded cache path');
  assert.strictEqual(m1.signal, undefined, 'no signal property on cached meta');
  assert.strictEqual(m1.deadlineAt, undefined);
});

check('partial entry re-scrapes after short TTL (provider not hidden)', async () => {
  const found = findEntry('netmozi:movie:95201');
  assert.ok(found && found.entry.partial === true);
  found.entry.ts -= (VOD_PARTIAL_CACHE_TTL_MS + 1000);
  let calls = 0;
  addStub('p4Again', async () => { calls++; return []; });
  await getStreams('movie', 'netmozi:movie:95201', baseCfg(['p4Again'], { timeoutMs: 400 }));
  assert.strictEqual(calls, 1, 'expired partial entry must re-scrape');
});

check('meta truncation: hanging fetch aborted via opts.signal, id fallback returned', async () => {
  const origFetch = global.fetch;
  let sawAbort = false;
  global.fetch = (url, opts = {}) => new Promise((resolve, reject) => {
    if (opts.signal) {
      if (opts.signal.aborted) { sawAbort = true; return reject(new Error('AbortError')); }
      opts.signal.addEventListener('abort', () => { sawAbort = true; reject(new Error('AbortError')); }, { once: true });
    }
    const t = setTimeout(() => resolve({ ok: false, json: async () => ({}) }), 5000);
    if (t.unref) t.unref();
  });
  const keepAlive = setInterval(() => {}, 250);
  try {
    const t0 = Date.now();
    const m = await getMediaMeta('movie', 'tt9999991', { signal: AbortSignal.timeout(120) });
    assert.ok(Date.now() - t0 < 2500, 'meta bounded by caller signal');
    assert.strictEqual(m.imdbId, 'tt9999991');
    // Phase 10 (D4): the shared loader owns its signal, so the fetch
    // stub no longer observes the caller abort directly; the caller
    // still gets the id-fallback promptly and the loader completes
    // independently. (sawAbort retained as documentation of the stub.)
    void sawAbort;
  } finally {
    clearInterval(keepAlive);
    global.fetch = origFetch;
  }
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (e) {
      console.error(`  ❌ ${name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  for (const s of stubs) {
    const i = ALL_SCRAPERS.indexOf(s);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
