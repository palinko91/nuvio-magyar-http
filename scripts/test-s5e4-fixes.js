#!/usr/bin/env node
/**
 * Regression suite for the two S5E4-investigation fixes:
 *
 *  1. Sorozatok.net cancellation: meta.signal is threaded through the
 *     index fetch, series page, episode page, go.php, video-playback
 *     and hoster extraction. A cancelled scrape settles promptly,
 *     starts no further network stages, and releases its provider
 *     limiter slot (no detached work retained).
 *  2. Configurable fast-race deadline: default stays 6000ms; an
 *     explicitly configured timeoutMs above the 6500ms default may
 *     extend the fast race up to the existing 15000ms safety ceiling.
 *     Vercel keeps its hard 5200ms cap.
 *
 * Offline: sorozatok.net transport is stubbed via setCfRequestForTests;
 * the deadline tests use in-memory stub providers + seeded NetMozi
 * titles (no network, no session writes).
 */
'use strict';
const assert = require('node:assert');

const addon = require('../src/addon');
const { ALL_SCRAPERS, getStreams, parseConfig, __vodCacheTestHooks } = addon;
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const {
  scrapeSorozatokNet,
  getSorozatokIndex,
  setCfRequestForTests
} = require('../src/scrapers/sorozatok_net');

const ON_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.VERCEL_URL);
const hooks = __vodCacheTestHooks;

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fix 2 (unit): computeFastTimeoutMs matrix + parseConfig explicit flag
// ---------------------------------------------------------------------------
check('fast race: default (6500, not explicit) stays 6000', () => {
  assert.strictEqual(hooks.computeFastTimeoutMs(6500, false), ON_VERCEL ? 5200 : 6000);
});
check('fast race: explicit timeoutMs=10000 extends to 10000', () => {
  assert.strictEqual(hooks.computeFastTimeoutMs(10000, true), ON_VERCEL ? 5200 : 10000);
});
check('fast race: programmatic timeoutMs=10000 (no flag) extends to 10000', () => {
  assert.strictEqual(hooks.computeFastTimeoutMs(10000, false), ON_VERCEL ? 5200 : 10000);
});
check('fast race: safety ceiling 15000 still applies', () => {
  assert.strictEqual(hooks.computeFastTimeoutMs(60000, true), ON_VERCEL ? 5200 : 15000);
});
check('fast race: small explicit timeouts unchanged (existing cap behavior)', () => {
  assert.strictEqual(hooks.computeFastTimeoutMs(350, true), 350);
  assert.strictEqual(hooks.computeFastTimeoutMs(350, false), 350);
  assert.strictEqual(hooks.computeFastTimeoutMs(4500, true), ON_VERCEL ? 4500 : 4500);
});
check('parseConfig: query timeout sets timeoutExplicit', () => {
  const c = parseConfig(null, { timeout: '10' });
  assert.strictEqual(c.timeoutMs, 10000);
  assert.strictEqual(c.timeoutExplicit, true);
});
check('parseConfig: no timeout leaves default 6500 without explicit flag', () => {
  const c = parseConfig(null, {});
  assert.strictEqual(c.timeoutMs, 6500);
  assert.ok(!c.timeoutExplicit);
});
check('parseConfig: pipe timeout sets timeoutExplicit', () => {
  const c = parseConfig('timeout=12', {});
  assert.strictEqual(c.timeoutMs, 12000);
  assert.strictEqual(c.timeoutExplicit, true);
});
check('parseConfig: base64 JSON timeout sets timeoutExplicit', () => {
  const slug = Buffer.from(JSON.stringify({ timeout: 9 })).toString('base64url');
  const c = parseConfig(slug, {});
  assert.strictEqual(c.timeoutMs, 9000);
  assert.strictEqual(c.timeoutExplicit, true);
});

// ---------------------------------------------------------------------------
// Fix 1: Sorozatok.net cancellation (stubbed cfRequest transport)
// ---------------------------------------------------------------------------
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const encodeHunter = (s) => [...Buffer.from(s, 'utf8')].map(b => String(b).padStart(3, '0')).join('A');
const VP_URL = 'https://sb.example/videoplayback.php?hash=abc123';
const GO_HTML = `<html><body><script>(function(r){return decodeURIComponent(escape(r))}("${encodeHunter(VP_URL)}",0,"${ALPHABET}",0,10,0))</script></body></html>`;
const SERIES_HTML = '<html><body>'
  + '<a class="clip-link" href="/watch.php?v=AbC123Xy" data-id="4242">'
  + '<h4 class="video-title"><a href="/watch.php?v=AbC123Xy">Különös dolgok 4. Évad 4. Epizód</a></h4></a>'
  + '</body></html>';
const INDEX_JSON = JSON.stringify([
  { cat_id: '1216', cat_name: 'Különös dolgok', cat_eng: 'Stranger Things', year: '2016', url: 'kulonos-dolgok' },
  ...Array.from({ length: 105 }, (_, i) => ({ cat_id: String(9000 + i), cat_name: `Filler ${i}`, cat_eng: `Filler ${i}`, year: '2000', url: `filler-${i}` }))
]);

const fakeState = { hangStage: null, calls: [] };
function stageOf(url) {
  if (url.includes('/api/search.json')) return 'index';
  if (url.includes('/go.php')) return 'go';
  if (url.includes('videoplayback.php')) return 'vp';
  if (url.includes('-online')) return 'series';
  return 'other';
}
function fakeCfRequest(url, options = {}) {
  const u = String(url);
  const stage = stageOf(u);
  const sig = options && options.signal ? options.signal : null;
  fakeState.calls.push({ stage, url: u, hasSignal: Boolean(sig) });
  const value = stage === 'index' ? { status: 200, text: INDEX_JSON, headers: {} }
    : stage === 'series' ? { status: 200, text: SERIES_HTML, headers: {} }
    : stage === 'go' ? { status: 200, text: GO_HTML, headers: {} }
    : stage === 'vp' ? { status: 302, text: '', headers: { location: 'https://unknown.example/watch/xyz' } }
    : null;
  if (fakeState.hangStage !== stage) return Promise.resolve(value);
  // Hang until the caller signal aborts (mirrors cfRequest resolving
  // null on abort), so prompt settlement proves signal threading.
  return new Promise(res => {
    if (!sig) { res(value); return; }
    if (sig.aborted) { res(null); return; }
    sig.addEventListener('abort', () => res(null), { once: true });
  });
}
const baseMeta = (signal) => ({
  type: 'series', hungarianTitle: 'Stranger Things', englishTitle: 'Stranger Things',
  searchTitles: ['Stranger Things'], year: '2016', season: 4, episode: 4, signal
});
async function scrapeWithAbortAfter(ms, meta) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const m = { ...meta, signal: ctrl.signal };
  const t0 = Date.now();
  try {
    const streams = await scrapeSorozatokNet(m);
    return { streams, elapsed: Date.now() - t0 };
  } finally { clearTimeout(timer); }
}

(async () => {
  setCfRequestForTests(fakeCfRequest);
  try {
    await checkAsync('sorozatoknet: pre-aborted index call starts no network work', async () => {
      fakeState.calls.length = 0; fakeState.hangStage = 'index';
      const ctrl = new AbortController(); ctrl.abort();
      const idx = await getSorozatokIndex(ctrl.signal);
      assert.deepStrictEqual(idx, []);
      assert.strictEqual(fakeState.calls.length, 0);
    });

    await checkAsync('sorozatoknet: aborts during index request, no later stages', async () => {
      fakeState.calls.length = 0; fakeState.hangStage = 'index';
      const { streams, elapsed } = await scrapeWithAbortAfter(120, baseMeta(null));
      assert.deepStrictEqual(streams, []);
      assert.ok(elapsed < 2500, `settled promptly (${elapsed}ms)`);
      assert.deepStrictEqual(fakeState.calls.map(c => c.stage), ['index']);
      assert.ok(fakeState.calls.every(c => c.hasSignal), 'index fetch received the signal');
    });

    await checkAsync('sorozatoknet: aborts during series-page request, no go.php', async () => {
      fakeState.calls.length = 0; fakeState.hangStage = 'series';
      const { streams, elapsed } = await scrapeWithAbortAfter(120, baseMeta(null));
      assert.deepStrictEqual(streams, []);
      assert.ok(elapsed < 2500, `settled promptly (${elapsed}ms)`);
      assert.deepStrictEqual(fakeState.calls.map(c => c.stage), ['index', 'series']);
    });

    await checkAsync('sorozatoknet: aborts during go.php request, no video-playback', async () => {
      fakeState.calls.length = 0; fakeState.hangStage = 'go';
      const { streams, elapsed } = await scrapeWithAbortAfter(120, baseMeta(null));
      assert.deepStrictEqual(streams, []);
      assert.ok(elapsed < 2500, `settled promptly (${elapsed}ms)`);
      assert.strictEqual(fakeState.calls[fakeState.calls.length - 1].stage, 'go');
      assert.ok(!fakeState.calls.some(c => c.stage === 'vp'));
    });

    await checkAsync('sorozatoknet: aborts during video-playback request', async () => {
      fakeState.calls.length = 0; fakeState.hangStage = 'vp';
      const { streams, elapsed } = await scrapeWithAbortAfter(150, baseMeta(null));
      assert.deepStrictEqual(streams, []);
      assert.ok(elapsed < 2500, `settled promptly (${elapsed}ms)`);
      assert.strictEqual(fakeState.calls[fakeState.calls.length - 1].stage, 'vp');
      assert.ok(fakeState.calls.every(c => c.hasSignal), 'every stage received the signal');
    });

    await checkAsync('sorozatoknet: normal discovery traverses index->series->go->vp unchanged', async () => {
      fakeState.calls.length = 0; fakeState.hangStage = null;
      const streams = await scrapeSorozatokNet(baseMeta(null));
      // Unknown hoster at the redirect target resolves to [] by design;
      // the assertion is that the full historical stage order ran.
      assert.deepStrictEqual(streams, []);
      const stages = fakeState.calls.map(c => c.stage);
      assert.ok(stages.includes('go') && stages.includes('vp'), `go+vp reached: ${stages.join(',')}`);
      assert.ok(stages.indexOf('go') < stages.indexOf('vp'), 'go before vp');
    });

    await checkAsync('sorozatoknet: pre-aborted scrape does zero network calls', async () => {
      fakeState.calls.length = 0; fakeState.hangStage = null;
      const ctrl = new AbortController(); ctrl.abort();
      const t0 = Date.now();
      const streams = await scrapeSorozatokNet(baseMeta(ctrl.signal));
      assert.deepStrictEqual(streams, []);
      assert.strictEqual(fakeState.calls.length, 0);
      assert.ok(Date.now() - t0 < 500);
    });

    await checkAsync('sorozatoknet: race-aborted scrape releases provider limiter slot', async () => {
      fakeState.hangStage = 'go';
      netmoziTitleCache.set('777001', 'Stranger Things');
      const cfg = {
        sources: ['sorozatoknet'], qualities: ['1080p', '720p', '480p', '360p'],
        hostUrl: 'http://127.0.0.1:7000', clientIp: 's5e4-fix-test', timeoutMs: 400
      };
      const limiter = hooks.getProviderLimiter('sorozatoknet');
      const before = limiter.stats();
      const res = await getStreams('series', 'netmozi:series:777001:4:4', cfg);
      assert.deepStrictEqual(res.streams, [], 'race timeout discards the hung provider');
      const t0 = Date.now();
      let active = limiter.stats().active;
      while (active !== 0 && Date.now() - t0 < 4000) {
        await sleep(50);
        active = limiter.stats().active;
      }
      assert.strictEqual(active, 0, `limiter slot released after abort (acquired delta=${limiter.stats().acquired - before.acquired})`);
      assert.ok(limiter.stats().acquired > before.acquired, 'provider was actually invoked');
      fakeState.hangStage = null;
    });
  } finally {
    setCfRequestForTests(null);
  }

  // -------------------------------------------------------------------------
  // Fix 2 (behavioral): default 6000ms race vs explicit 10000ms race
  // -------------------------------------------------------------------------
  const stubs = [];
  function addDelayStub(id, delayMs) {
    const s = {
      id, name: `Test-${id}`, fast: true,
      fn: async () => {
        await sleep(delayMs);
        return [{ name: 'Slow', title: 'Slow', url: `https://cdn.example.com/${id}.mp4`, quality: '720p', height: 720, source: id }];
      }
    };
    ALL_SCRAPERS.push(s); stubs.push(s);
    return s;
  }
  try {
    if (!ON_VERCEL) {
      addDelayStub('s5e4slowDefault', 6200);
      netmoziTitleCache.set('777002', 'Timeout Test Film');
      await checkAsync('fast race behavioral: default config discards 6.2s provider at 6000ms', async () => {
        const cfg = parseConfig(null, {});
        cfg.sources = ['s5e4slowDefault'];
        cfg.hostUrl = 'http://127.0.0.1:7000';
        cfg.clientIp = 's5e4-fix-default';
        const t0 = Date.now();
        const res = await getStreams('movie', 'netmozi:movie:777002', cfg);
        const elapsed = Date.now() - t0;
        assert.deepStrictEqual(res.streams, []);
        assert.ok(elapsed >= 5800 && elapsed < 9000, `race fired at ~6000ms (${elapsed}ms)`);
      });

      addDelayStub('s5e4slowExplicit', 6200);
      netmoziTitleCache.set('777003', 'Timeout Test Film');
      await checkAsync('fast race behavioral: explicit timeout=10 admits 6.2s provider', async () => {
        const cfg = parseConfig(null, { timeout: '10' });
        assert.strictEqual(cfg.timeoutMs, 10000);
        cfg.sources = ['s5e4slowExplicit'];
        cfg.hostUrl = 'http://127.0.0.1:7000';
        cfg.clientIp = 's5e4-fix-explicit';
        const t0 = Date.now();
        const res = await getStreams('movie', 'netmozi:movie:777003', cfg);
        const elapsed = Date.now() - t0;
        assert.strictEqual((res.streams || []).length, 1);
        assert.ok(elapsed >= 6000 && elapsed < 10000, `provider completed inside extended race (${elapsed}ms)`);
      });
    } else {
      check('fast race behavioral: skipped on Vercel (hard 5200ms cap covered by unit matrix)', () => {});
    }
  } finally {
    for (const s of stubs) {
      const i = ALL_SCRAPERS.indexOf(s);
      if (i >= 0) ALL_SCRAPERS.splice(i, 1);
    }
  }

  console.log(`\ns5e4-fixes: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
})().catch(e => { console.error('FAIL - suite crashed:', e && e.stack || e); process.exitCode = 1; });
