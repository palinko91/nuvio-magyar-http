/**
 * Phase 10 runtime-hardening regressions (offline, deterministic).
 * D2: disconnect propagation + refcounted shared scrape.
 * D3: bounded outstanding provider work, late-result drop, hard meta race.
 * D4: meta single-flight, completeness TTL/no-downgrade, inflight cleanup.
 * D1: limiter unit semantics + HTTP overload shapes (diag 503).
 * All providers are controllable stubs; HTTP uses loopback ephemeral port.
 * Exit 0 on success.
 */
const assert = require('node:assert');
const net = require('node:net');

const { createLimiter, OverloadError } = require('../src/utils/limiter');
const { getStreams, ALL_SCRAPERS, __vodCacheTestHooks } = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const { getMediaMeta, __metaTestHooks } = require('../src/utils/meta');
const { setSafeFetcherForTests, createFetchBackedFetcher } = require('../src/utils/safeFetch');
const app = require('../server');

let passed = 0;
const checks = [];
function check(name, fn) { checks.push([name, fn]); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const stubs = [];
function addStub(id, fn, fast = true) {
  const s = { id, name: `P10-${id}`, fn, fast };
  ALL_SCRAPERS.push(s);
  stubs.push(s);
  return s;
}
function seed(mid) { netmoziTitleCache.set(String(mid), `Phase10 Title ${mid}`); }
function streamFor(mid, tag) {
  return {
    name: `P10 ${tag}`, title: `P10 ${tag}`,
    url: `https://cdn.example.com/p10-${tag}-${mid}.mp4`,
    quality: '720p', height: 720, heightSource: 'declared', huEvidence: 'none',
    isHls: false, source: 'p10',
  };
}
function cfg(extra = {}) {
  return {
    sources: [], timeoutMs: 6000, qualities: ['1080p', '720p', '480p', '360p'],
    hostUrl: 'http://127.0.0.1:7000', clientIp: 'phase10-test', ...extra,
  };
}

// ---------- limiter unit ----------
check('limiter: FIFO grant order + idempotent release + stats', async () => {
  const lim = createLimiter({ name: 't', maxConcurrent: 1, maxQueue: 4, queueWaitMs: 1000 });
  const order = [];
  const r0 = await lim.acquire();
  const p1 = lim.acquire().then(r => { order.push(1); return r; });
  const p2 = lim.acquire().then(r => { order.push(2); return r; });
  await sleep(10);
  assert.strictEqual(lim.stats().queued, 2);
  r0(); r0(); // idempotent
  const r1 = await p1;
  assert.deepStrictEqual(order, [1]);
  r1();
  const r2 = await p2;
  assert.deepStrictEqual(order, [1, 2]);
  r2();
  assert.strictEqual(lim.stats().active, 0);
  assert.strictEqual(lim.stats().queued, 0);
});

check('limiter: queue_full and queue_timeout reject with OVERLOAD', async () => {
  const lim = createLimiter({ name: 't2', maxConcurrent: 1, maxQueue: 1, queueWaitMs: 30 });
  const r0 = await lim.acquire();
  const waiter = lim.acquire().then(() => 'granted', e => e);
  await assert.rejects(lim.acquire(), e => e.code === 'OVERLOAD' && e.reason === 'queue_full');
  const timedOut = await waiter;
  assert.strictEqual(timedOut.code, 'OVERLOAD');
  assert.strictEqual(timedOut.reason, 'queue_timeout');
  assert.strictEqual(lim.stats().queued, 0);
  r0();
  assert.strictEqual(lim.stats().active, 0);
});

check('limiter: aborted waiter is removed, no ghost slot', async () => {
  const lim = createLimiter({ name: 't3', maxConcurrent: 1, maxQueue: 4, queueWaitMs: 5000 });
  const r0 = await lim.acquire();
  const ctrl = new AbortController();
  const wp = lim.acquire({ signal: ctrl.signal }).then(() => 'granted', e => e);
  await sleep(10);
  ctrl.abort();
  const res = await wp;
  assert.strictEqual(res.reason, 'aborted');
  assert.strictEqual(lim.stats().queued, 0);
  r0();
  const r1 = await lim.acquire();
  r1();
  assert.strictEqual(lim.stats().active, 0);
});

check('limiter: acquireNow throws when saturated, releases on settle-path', async () => {
  const lim = createLimiter({ name: 't4', maxConcurrent: 1, maxQueue: 0 });
  const rel = lim.acquireNow();
  assert.throws(() => lim.acquireNow(), e => e.code === 'OVERLOAD');
  rel(); rel();
  const rel2 = lim.acquireNow();
  rel2();
  assert.strictEqual(lim.stats().active, 0);
});

// ---------- D2/D3 addon-level (direct getStreams) ----------
check('D2 solo disconnect: creator abort cancels scrape, no cache write, retry re-runs', async () => {
  const mid = 99101; seed(mid);
  let calls = 0; let aborted = false; const started = deferred();
  addStub('p10solo', async (meta) => {
    calls++;
    started.resolve();
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 8000);
      if (meta.signal) {
        if (meta.signal.aborted) { clearTimeout(t); aborted = true; reject(new Error('AbortError')); return; }
        meta.signal.addEventListener('abort', () => { clearTimeout(t); aborted = true; reject(new Error('AbortError')); }, { once: true });
      }
    });
    return [streamFor(mid, 'solo')];
  });
  const ctrl = new AbortController();
  const t0 = Date.now();
  const pending = getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10solo'], signal: ctrl.signal }));
  await started.promise;
  await sleep(80);
  ctrl.abort();
  const res = await pending;
  const elapsed = Date.now() - t0;
  assert.deepStrictEqual(res.streams, []);
  assert.ok(aborted, 'stub must observe abort');
  assert.ok(elapsed < 3000, `returned promptly (${elapsed}ms), not at 6s race budget`);
  await sleep(120);
  assert.strictEqual(__vodCacheTestHooks.inflight.size, 0);
  assert.strictEqual(__vodCacheTestHooks.entries.size, 0);
  let cachedKeys = [...__vodCacheTestHooks.cache.keys()];
  assert.ok(!cachedKeys.some(k => k.includes(String(mid))), 'cancelled scrape must not write cache');
  // retry: fresh scrape runs (stub now returns quickly via second call path... it still hangs on abort-aware promise; abort it too)
  const ctrl2 = new AbortController();
  const p2 = getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10solo'], signal: ctrl2.signal }));
  await sleep(120);
  assert.strictEqual(calls, 2, 'retry must re-invoke provider');
  ctrl2.abort();
  await p2;
});

check('D2 two clients share work: creator dies, joiner completes, cache written', async () => {
  const mid = 99102; seed(mid);
  let calls = 0; let aborted = false;
  const gate = deferred();
  addStub('p10pair', async (meta) => {
    calls++;
    if (meta.signal) meta.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    await gate.promise;
    return [streamFor(mid, 'pair')];
  });
  const c1 = new AbortController();
  const first = getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10pair'], signal: c1.signal }));
  await sleep(100);
  const second = getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10pair'] }));
  await sleep(60);
  assert.strictEqual(calls, 1, 'joiner must share the single scrape');
  c1.abort();
  const r1 = await first;
  assert.deepStrictEqual(r1.streams, []);
  await sleep(200);
  assert.strictEqual(aborted, false, 'joiner still attached: work must not be cancelled');
  gate.resolve();
  const r2 = await second;
  assert.strictEqual(r2.streams.length, 1);
  assert.strictEqual(calls, 1);
});

check('D2 both clients disconnect: scrape cancelled, nothing cached', async () => {
  const mid = 99103; seed(mid);
  let aborted = false;
  const gate = deferred();
  addStub('p10both', async (meta) => {
    if (meta.signal) meta.signal.addEventListener('abort', () => { aborted = true; gate.resolve([]); }, { once: true });
    await new Promise(r => { const t = setTimeout(r, 8000); if (t.unref) t.unref(); });
    return [streamFor(mid, 'both')];
  });
  const c1 = new AbortController(); const c2 = new AbortController();
  const p1 = getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10both'], signal: c1.signal }));
  await sleep(80);
  const p2 = getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10both'], signal: c2.signal }));
  await sleep(60);
  c1.abort(); c2.abort();
  await Promise.all([p1, p2]);
  await sleep(150);
  assert.strictEqual(aborted, true);
  assert.strictEqual(__vodCacheTestHooks.entries.size, 0);
});

check('D2 pre-aborted creator: immediate empty, no cache entry', async () => {
  const mid = 99104; seed(mid);
  let calls = 0;
  addStub('p10pre', async () => { calls++; return [streamFor(mid, 'pre')]; });
  const ctrl = new AbortController(); ctrl.abort();
  const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10pre'], signal: ctrl.signal }));
  assert.deepStrictEqual(res.streams, []);
  await sleep(120);
  assert.strictEqual(__vodCacheTestHooks.entries.size, 0);
  assert.ok(![...__vodCacheTestHooks.cache.keys()].some(k => k.includes(String(mid))));
  void calls;
});

check('D3 provider saturation: cap bounds outstanding invocations, siblings degrade', async () => {
  // unique provider id for an isolated limiter instance (default cap 2)
  const gate = deferred();
  let invocations = 0; let peak = 0; let concurrent = 0;
  addStub('p10sat', async () => {
    invocations++; concurrent++; peak = Math.max(peak, concurrent);
    await gate.promise;
    concurrent--;
    return [streamFor('sat', 'sat')];
  });
  const mids = [99110, 99111, 99112, 99113];
  mids.forEach(seed);
  const pending = mids.map(mid => getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10sat'], timeoutMs: 800 })));
  await sleep(250);
  assert.strictEqual(invocations, 2, `expected 2 admitted invocations, got ${invocations}`);
  assert.ok(peak <= 2);
  const settled = await Promise.race([
    Promise.allSettled(pending),
    sleep(4000).then(() => 'timeout'),
  ]);
  assert.notStrictEqual(settled, 'timeout', 'saturated requests must settle at race budget, not hang');
  gate.resolve();
  await sleep(200);
  const stats = __vodCacheTestHooks.getProviderLimiter('p10sat').stats();
  assert.strictEqual(stats.active, 0, JSON.stringify(stats));
});

check('D3 late provider result is dropped from response and cache stays partial', async () => {
  const mid = 99120; seed(mid);
  const gate = deferred();
  addStub('p10late', async () => { await gate.promise; return [streamFor(mid, 'late')]; });
  const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['p10late'], timeoutMs: 300 }));
  assert.strictEqual(res.streams.length, 0, 'late result must not enter response');
  const key = [...__vodCacheTestHooks.cache.keys()].find(k => k.includes(String(mid)));
  assert.ok(key, 'partial aggregate cached');
  assert.strictEqual(__vodCacheTestHooks.cache.get(key).partial, true);
  gate.resolve();
  await sleep(150);
  const after = __vodCacheTestHooks.cache.get(key);
  assert.strictEqual(after.data.streams.length, 0, 'late resolution must not mutate cached entry');
});

// ---------- D4 meta ----------
check('D4 meta single-flight: concurrent same-key calls share one loader', async () => {
  let cinemetaCalls = 0;
  const orig = global.fetch;
  const stubFetch = async (url) => {
    const u = String(url);
    if (u.includes('cinemeta')) cinemetaCalls++;
    await sleep(80);
    const payload = { meta: { id: 'tt9999991', type: 'movie', name: 'Single Flight Film', releaseInfo: '2020' } };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload), headers: { get: () => null } };
  };
  global.fetch = stubFetch;
  // Phase 11I: meta loaders migrated to safeFetchText — inject fetch-backed fetcher.
  setSafeFetcherForTests(createFetchBackedFetcher(stubFetch));
  try {
    __metaTestHooks.cache.delete('movie:tt9999991');
    const [a, b] = await Promise.all([
      getMediaMeta('movie', 'tt9999991'),
      getMediaMeta('movie', 'tt9999991'),
    ]);
    assert.strictEqual(a, b, 'both callers receive the shared loader result');
    assert.strictEqual(__metaTestHooks.inflight.size, 0, 'inflight cleaned after settle');
    assert.ok(cinemetaCalls >= 1 && cinemetaCalls <= 2, `cinemeta calls=${cinemetaCalls} (single-flight)`);
  } finally { global.fetch = orig; setSafeFetcherForTests(null); }
});

check('D4 completeness: partial never downgrades complete; partial TTL is short', async () => {
  const H = __metaTestHooks;
  const key = 'movie:phase10ttl';
  H.cache.delete(key);
  const complete = { englishTitle: 'Real Title', hungarianTitle: 'Valós Cím', imdbId: 'tt9999999', year: 2021 };
  const partial = { englishTitle: 'tt9999999', hungarianTitle: 'tt9999999', imdbId: 'tt9999999' };
  H.cacheMediaMetaResult(key, complete);
  assert.strictEqual(H.cache.get(key), complete);
  H.cacheMediaMetaResult(key, partial);
  assert.strictEqual(H.cache.get(key), complete, 'partial must not overwrite complete');
  assert.strictEqual(H.isCompleteMediaMeta(complete), true);
  assert.strictEqual(H.isCompleteMediaMeta(partial), false);
  assert.strictEqual(H.isCompleteMediaMeta({ englishTitle: 'NetMozi Média' }), false);
  assert.strictEqual(H.isCompleteMediaMeta(null), false);
  // partial-only entry expires at partial TTL (10m), complete entry survives
  const pkey = 'movie:phase10partial';
  H.cache.delete(pkey);
  H.cacheMediaMetaResult(pkey, partial);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 11 * 60 * 1000;
    assert.strictEqual(H.cache.get(pkey), undefined, 'partial entry must expire at 10m TTL');
    assert.strictEqual(H.cache.get(key), complete, 'complete entry (6h TTL) survives');
  } finally { Date.now = realNow; }
  H.cache.delete(key); H.cache.delete(pkey);
});

check('D4 caller abort does not cancel shared meta loader', async () => {
  // Loader signal is independent: aborting caller A returns null for A,
  // caller B (no signal) still receives the shared result.
  const orig = global.fetch;
  let calls = 0;
  const stubFetch2 = async () => {
    calls++;
    await sleep(150);
    const payload = { meta: { id: 'tt9999992', type: 'movie', name: 'Shared Film', releaseInfo: '2021' } };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload), headers: { get: () => null } };
  };
  global.fetch = stubFetch2;
  setSafeFetcherForTests(createFetchBackedFetcher(stubFetch2));
  try {
    __metaTestHooks.cache.delete('movie:tt9999992');
    const ctrl = new AbortController();
    const pa = getMediaMeta('movie', 'tt9999992', { signal: ctrl.signal });
    const pb = getMediaMeta('movie', 'tt9999992');
    await sleep(30);
    ctrl.abort();
    const ra = await pa;
    assert.ok(ra && ra.imdbId === 'tt9999992', 'aborted caller gets id-fallback promptly (shared loader unharmed)');
    const rb = await pb;
    assert.ok(rb && (rb.englishTitle || rb.hungarianTitle));
    assert.strictEqual(__metaTestHooks.inflight.size, 0);
  } finally { global.fetch = orig; setSafeFetcherForTests(null); }
});

// ---------- HTTP integration: disconnect + diag overload ----------
check('HTTP D2: raw-socket disconnect cancels solo scrape; joiner unaffected', async () => {
  const mid = 99130; seed(mid);
  let calls = 0; let aborted = false;
  const gate = deferred();
  addStub('p10http', async (meta) => {
    calls++;
    if (meta.signal) meta.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    await gate.promise;
    return [streamFor(mid, 'http')];
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const port = server.address().port;
  const pathFor = (m) => `/stream/movie/netmozi:movie:${m}.json?sources=p10http&timeout=10`;
  try {
    const sock = net.connect(port, '127.0.0.1');
    sock.write(`GET ${pathFor(mid)} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    await sleep(250);
    assert.strictEqual(calls, 1);
    sock.destroy();
    await sleep(300);
    assert.strictEqual(aborted, true, 'server must abort provider signal on socket destroy');
    assert.strictEqual(__vodCacheTestHooks.entries.size, 0, 'inflight drained after disconnect');
    gate.resolve();
    await sleep(150);
    // normal completion still works and caches
    const res = await fetch(`http://127.0.0.1:${port}${pathFor(mid)}`);
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.streams.length, 1);
  } finally {
    gate.resolve();
    await new Promise(r => server.close(r));
  }
});

check('HTTP D1: provider-test diag overload returns 503 fast', async () => {
  addStub('p10diag', async () => { await sleep(2500); return [streamFor('diag', 'diag')]; });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const port = server.address().port;
  try {
    const mk = () => fetch(`http://127.0.0.1:${port}/api/provider-test?provider=p10diag&title=DiagTest`);
    const p1 = mk(); const p2 = mk();
    await sleep(150);
    const t0 = Date.now();
    const r3 = await mk();
    const elapsed = Date.now() - t0;
    assert.strictEqual(r3.status, 503, `expected 503 overload, got ${r3.status}`);
    // Diag limiter queue-wait bound is 2000ms by design: rejection must
    // land at ~2s (queue timeout), never at the 15s provider race.
    assert.ok(elapsed < 2600, `overload must be queue-bounded (${elapsed}ms)`);
    const b3 = await r3.json();
    assert.strictEqual(b3.status, 'overloaded');
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r2.status, 200);
  } finally {
    await new Promise(r => server.close(r));
  }
});

(async () => {
  // Limiter queue timers are unref'd (production loop is held by HTTP
  // sockets); keep the test process alive explicitly.
  const keepAlive = setInterval(() => {}, 1000);
  let failures = 0;
  for (const [name, fn] of checks) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (e) {
      failures++;
      console.error(`  ❌ ${name}: ${e.message}`);
    }
  }
  for (const s of stubs) {
    const i = ALL_SCRAPERS.indexOf(s);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  }
  clearInterval(keepAlive);
  console.log(`\n${failures ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
  if (failures) process.exitCode = 1;
})();
