/**
 * Phase 9 endurance/soak harness (bounded, loopback-only).
 *
 * Boots the real Express app on 127.0.0.1:0 (ephemeral; NEVER 7131),
 * injects stub scrapers via ALL_SCRAPERS (config.sources isolates them
 * from real providers), and drives the actual HTTP stream lifecycle:
 * cold/warm cache, hang isolation, signal-ignoring retention (D3,
 * informational), client disconnect (D2, informational), cache churn,
 * concurrency ladder, ruby session bound.
 *
 * Gates (fail): cold requests all return streams; hang-isolated
 * responses arrive within the race budget with sibling streams; VOD
 * cache stays <=100 under churn; inflight drains to 0; heap/handles
 * return near baseline after GC + drain.
 *
 * Optional long stage: PHASE9_SOAK_MINUTES=5|15|30 runs a steady-state
 * loop for that many minutes (hard caps: heap +60MB over baseline or
 * 20000 requests stops the stage). Default: short smoke (<60s).
 *
 * Run: node --expose-gc scripts/test-phase9-soak.js
 */
'use strict';
const assert = require('node:assert');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const app = require('../server');
const { ALL_SCRAPERS, __vodCacheTestHooks } = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const { registerRubySession, _sessions: rubySessions } = require('../src/utils/streamruby');

const SOAK_MINUTES = Number(process.env.PHASE9_SOAK_MINUTES || 0);
const MAX_REQUESTS_LONG = Number(process.env.PHASE9_SOAK_MAX_REQUESTS || 20000);
const HEAP_GROWTH_CAP_BYTES = 60 * 1024 * 1024;
const results = [];
let failures = 0;

function record(phase, ok, detail) {
  results.push({ phase, ok, detail });
  console.log(`  ${ok ? '✅' : '❌'} ${phase}: ${detail}`);
  if (!ok) failures++;
}
function info(phase, detail) {
  results.push({ phase, ok: true, detail: `KNOWN-ISSUE ${detail}` });
  console.log(`  ⚠️  ${phase}: KNOWN-ISSUE ${detail}`);
}
function stats(arr) {
  if (!arr.length) return { n: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, p50: Math.round(q(0.5)), p95: Math.round(q(0.95)), p99: Math.round(q(0.99)), max: Math.round(s[s.length - 1]) };
}
function handlesCount() {
  if (typeof process.getActiveResourcesInfo === 'function') return process.getActiveResourcesInfo().length;
  return process._getActiveHandles ? process._getActiveHandles().length : -1;
}
function heap() { return process.memoryUsage().heapUsed; }
async function gcAndSettle() {
  if (global.gc) { global.gc(); }
  await new Promise(r => setTimeout(r, 60));
  if (global.gc) { global.gc(); }
}

// --- stub scrapers ---
const retention = { ignoreAliveUntil: 0, ignoreStarted: 0, ignoreConcurrent: 0, ignorePeak: 0, ignoreInvocations: 0 };
function streamFor(mid, tag) {
  return {
    name: `Soak ${tag}`, title: `Soak ${tag}`,
    url: `https://cdn.example.com/soak-${tag}-${mid}.mp4`,
    quality: '720p', height: 720, heightSource: 'declared', huEvidence: 'none',
    isHls: false, source: 'soakfast',
  };
}
const stubFast = {
  id: 'soakfast', name: 'SoakFast', fast: true,
  fn: async (meta) => {
    const mid = meta && meta.id ? String(meta.id).replace(/\D/g, '') : '0';
    await new Promise(r => setTimeout(r, 5));
    return [streamFor(mid, 'fast')];
  },
};
const stubHangSignal = {
  id: 'soakhanged', name: 'SoakHangSignal', fast: true,
  fn: async (meta) => {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 8000);
      if (t.unref) t.unref();
      const sig = meta && meta.signal;
      if (sig) {
        if (sig.aborted) { clearTimeout(t); reject(new Error('AbortError')); return; }
        sig.addEventListener('abort', () => { clearTimeout(t); reject(new Error('AbortError')); }, { once: true });
      }
    });
    return [streamFor('hang', 'hanged')];
  },
};
const stubHangIgnore = {
  id: 'soakignore', name: 'SoakHangIgnore', fast: true,
  fn: async (meta) => {
    retention.ignoreStarted = Date.now();
    retention.ignoreConcurrent++;
    retention.ignorePeak = Math.max(retention.ignorePeak, retention.ignoreConcurrent);
    retention.ignoreInvocations++;
    await new Promise(r => { const t = setTimeout(r, 2500); if (t.unref) t.unref(); });
    retention.ignoreConcurrent--;
    retention.ignoreAliveUntil = Date.now();
    const mid = meta && meta.id ? String(meta.id).replace(/\D/g, '') : '0';
    return [streamFor(mid, 'ignored-late')];
  },
};
const stubs = [stubFast, stubHangSignal, stubHangIgnore];

let base;
function seedTitles(from, to) {
  for (let mid = from; mid <= to; mid++) netmoziTitleCache.set(String(mid), `Soak Title ${mid}`);
}
async function getStream(port, mid, query, timeoutMs = 15000) {
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/stream/movie/netmozi:movie:${mid}.json?${query}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ms: Date.now() - t0, streams: (body && body.streams) || [] };
}
async function runBatch(port, mids, query, concurrency, timeoutMs) {
  const lat = []; const statuses = []; let withStreams = 0;
  let idx = 0;
  async function worker() {
    while (idx < mids.length) {
      const mid = mids[idx++];
      try {
        const r = await getStream(port, mid, query, timeoutMs);
        lat.push(r.ms); statuses.push(r.status);
        if (r.streams.length) withStreams++;
      } catch (e) { lat.push(Date.now()); statuses.push(0); }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { lat, statuses, withStreams };
}

(async () => {
  const startedAt = Date.now();
  const elo = monitorEventLoopDelay({ resolution: 20 });
  elo.enable();

  // fetch guard: loopback only
  const origFetch = global.fetch;
  let unexpectedFetches = 0;
  global.fetch = (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return origFetch(url, opts);
    unexpectedFetches++;
    return Promise.reject(new Error(`soak: unexpected external fetch ${u.slice(0, 80)}`));
  };

  for (const s of stubs) ALL_SCRAPERS.push(s);
  ALL_SCRAPERS.push({ id: 'soakhanged2', name: 'unused', fn: stubHangSignal.fn, fast: true });
  ALL_SCRAPERS.pop();

  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const port = server.address().port;
  console.log(`Phase 9 soak on 127.0.0.1:${port} (ephemeral) soakMinutes=${SOAK_MINUTES}`);

  try {
    base = { heap: heap(), handles: handlesCount() };
    console.log('baseline', { heapMB: Math.round(base.heap / 1048576), handles: base.handles });

    // Phase 0: health smoke
    {
      const lat = [];
      for (let i = 0; i < 5; i++) {
        const t0 = Date.now();
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        lat.push(Date.now() - t0);
        assert.strictEqual(r.status, 200);
      }
      record('health', true, `5x200 p50=${stats(lat).p50}ms`);
    }

    // Phase 1: cold distinct ids
    seedTitles(96000, 96999);
    const coldMids = Array.from({ length: 120 }, (_, i) => 96000 + i);
    const cold = await runBatch(port, coldMids, 'sources=soakfast&timeout=1', 8);
    record('cold-distinct', cold.withStreams === 120, `120 req, streams=${cold.withStreams}, ${JSON.stringify(stats(cold.lat))}`);

    // Phase 2: warm repeats (cache hits)
    const warm = await runBatch(port, coldMids, 'sources=soakfast&timeout=1', 8);
    record('warm-repeats', warm.withStreams === 120, `streams=${warm.withStreams}, ${JSON.stringify(stats(warm.lat))} (cold p50=${stats(cold.lat).p50}ms)`);

    // Phase 3: hang isolation (signal-respecting hang)
    const hangMids = Array.from({ length: 20 }, (_, i) => 96120 + i);
    const hang = await runBatch(port, hangMids, 'sources=soakfast,soakhanged&timeout=1', 4, 20000);
    const hs = stats(hang.lat);
    record('hang-isolation', hang.withStreams === 20 && hs.p95 < 8000, `streams=${hang.withStreams}, p95=${hs.p95}ms max=${hs.max}ms (race budget ~1s + meta)`);

    // Phase 4 (D3 gate, Phase 10): signal-ignoring provider work is
    // bounded by the per-provider outstanding cap (default 2). The
    // provider still ignores abort, but at most 2 invocations may be
    // outstanding; excess scrapes degrade (overload/partial) instead
    // of accumulating sockets.
    {
      const mids = Array.from({ length: 6 }, (_, i) => 96200 + i);
      const t0 = Date.now();
      const r = await runBatch(port, mids, 'sources=soakignore&timeout=1', 6, 20000);
      const respondedIn = Date.now() - t0;
      await new Promise(res => setTimeout(res, 3200));
      const retained = retention.ignoreAliveUntil ? Math.max(0, retention.ignoreAliveUntil - retention.ignoreStarted) : 0;
      const provStats = __vodCacheTestHooks.getProviderLimiter('soakignore').stats();
      // The bound is on OUTSTANDING concurrency (peak), not total
      // invocations: queued scrapes legitimately invoke after slots
      // recycle as earlier signal-ignoring invocations settle.
      const ok = retention.ignorePeak <= 2 && provStats.active === 0 && respondedIn < 8000;
      record('signal-ignoring-bounded', ok, `peak=${retention.ignorePeak} invocations=${retention.ignoreInvocations} providerActive=${provStats.active} respondedIn=${respondedIn}ms providerLived=${retained}ms`);
      void r;
    }

    // Phase 5 (D2 gate, Phase 10): client disconnect cancels solo
    // scrapes via the refcounted entry; in-flight drains promptly
    // instead of running to the full race budget.
    {
      const mids = Array.from({ length: 8 }, (_, i) => 96300 + i);
      const reqs = mids.map(mid => {
        const ctrl = new AbortController();
        const p = fetch(`http://127.0.0.1:${port}/stream/movie/netmozi:movie:${mid}.json?sources=soakhanged&timeout=1`, { signal: ctrl.signal }).catch(() => null);
        return { ctrl, p };
      });
      await new Promise(r => setTimeout(r, 120));
      const during = __vodCacheTestHooks.entries ? __vodCacheTestHooks.entries.size : __vodCacheTestHooks.inflight.size;
      const tAbort = Date.now();
      for (const q of reqs) q.ctrl.abort();
      await Promise.all(reqs.map(q => q.p));
      let drainedMs = -1;
      for (let i = 0; i < 40; i++) {
        const n = __vodCacheTestHooks.entries ? __vodCacheTestHooks.entries.size : __vodCacheTestHooks.inflight.size;
        if (n === 0) { drainedMs = Date.now() - tAbort; break; }
        await new Promise(r => setTimeout(r, 50));
      }
      record('client-disconnect-drains', drainedMs >= 0 && drainedMs < 3000, `during=${during} drainedIn=${drainedMs}ms after abort`);
    }

    // Phase 6: cache churn bound
    {
      const mids = Array.from({ length: 300 }, (_, i) => 96400 + i);
      await runBatch(port, mids, 'sources=soakfast&timeout=1', 16);
      const size = __vodCacheTestHooks.cache.size;
      record('cache-bound', size <= 100, `VOD cache size=${size} after 300 distinct ids (cap 100)`);
    }

    // Phase 7: ruby session bound
    {
      for (let i = 0; i < 150; i++) registerRubySession({ marker: i });
      record('ruby-sessions', rubySessions.size <= 100, `rubySessions=${rubySessions.size} after 150 registrations (cap 100)`);
      rubySessions.clear();
    }

    // Phase 8: concurrency ladder + drain
    for (const conc of [1, 4, 16]) {
      const startMid = 97000 + conc * 100;
      const mids = Array.from({ length: 24 }, (_, i) => startMid + i);
      const r = await runBatch(port, mids, 'sources=soakfast&timeout=1', conc, 20000);
      record(`ladder-c${conc}`, r.withStreams === 24, JSON.stringify(stats(r.lat)));
    }
    // drain wait
    for (let i = 0; i < 50 && __vodCacheTestHooks.inflight.size > 0; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    record('inflight-drain', __vodCacheTestHooks.inflight.size === 0, `inflight=${__vodCacheTestHooks.inflight.size}`);

    // Optional long stage
    if (SOAK_MINUTES > 0) {
      const until = Date.now() + SOAK_MINUTES * 60000;
      let n = 0; let mid = 98000; const lat = [];
      console.log(`long stage: ${SOAK_MINUTES} min steady loop (cap ${MAX_REQUESTS_LONG} req, heap cap +60MB)`);
      while (Date.now() < until && n < MAX_REQUESTS_LONG) {
        // GC before the cap check: live heap includes not-yet-collected
        // garbage from the last batch and would false-trigger the cap.
        if (global.gc) global.gc();
        if (heap() - base.heap > HEAP_GROWTH_CAP_BYTES) { console.log(`long stage: heap cap reached after ${n} requests, stopping`); break; }
        seedTitles(mid, mid + 99);
        const batch = Array.from({ length: 100 }, () => mid++);
        const r = await runBatch(port, batch, 'sources=soakfast&timeout=1', 8);
        lat.push(...r.lat); n += batch.length;
      }
      record('long-stage', true, `${n} requests in ${SOAK_MINUTES}min budget, ${JSON.stringify(stats(lat))}`);
    }

    // Final resource gates
    await gcAndSettle();
    const afterHeap = heap();
    const afterHandles = handlesCount();
    const growthMB = Math.round((afterHeap - base.heap) / 1048576);
    record('heap-after-gc', growthMB <= 25, `heap growth=${growthMB}MB after GC (baseline ${Math.round(base.heap / 1048576)}MB)`);
    record('handles-after-drain', afterHandles - base.handles <= 25, `handles ${base.handles} -> ${afterHandles}`);
    record('no-external-fetch', unexpectedFetches === 0, `unexpected external fetches=${unexpectedFetches}`);
    // Phase 11H: gate the already-collected event-loop histogram
    // (20ms resolution monitor; p95 must stay below 50ms at the soak's
    // ladder load — baseline observed ~21ms).
    record('event-loop-p95', elo.percentile(95) < 50e6, `event-loop p95=${Math.round(elo.percentile(95) / 1e6)}ms (gate <50ms)`);
    console.log(`event-loop delay (ns): p50=${Math.round(elo.percentile(50))} p95=${Math.round(elo.percentile(95))} p99=${Math.round(elo.percentile(99))} max=${Math.round(elo.max)}`);
    console.log(`total wall ${Math.round((Date.now() - startedAt) / 1000)}s, phases=${results.length}, failures=${failures}`);
  } finally {
    elo.disable();
    for (const s of stubs) {
      const i = ALL_SCRAPERS.indexOf(s);
      if (i >= 0) ALL_SCRAPERS.splice(i, 1);
    }
    global.fetch = origFetch;
    await new Promise(r => server.close(r));
    console.log('soak server closed, stubs removed');
  }

  if (failures > 0) { console.error('❌ soak FAILURES'); process.exitCode = 1; }
  else console.log('🎉 soak passed');
})();
