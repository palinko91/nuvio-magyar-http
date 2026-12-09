/**
 * Regression tests for Sorozat.cc stream normalization and timeout-aware
 * VOD caching. Offline: stub providers + in-memory meta only, no network.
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
const { normalizeSorozatCcStream } = require('../src/scrapers/sorozatcc');

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  asyncChecks.push([name, fn]);
}

const stubs = [];
function addStub(id, fn) {
  const s = { id, name: `Test-${id}`, fn, fast: true };
  ALL_SCRAPERS.push(s);
  stubs.push(s);
  return s;
}
function seedTitle(mid, title) {
  netmoziTitleCache.set(String(mid), title);
}
function baseCfg(sources, extra = {}) {
  return {
    sources,
    qualities: ['1080p', '720p', '480p', '360p'],
    hostUrl: 'http://127.0.0.1:7000',
    clientIp: 'scc-timeout-test',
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

console.log('Sorozat.cc stream normalization');

check('videa-shaped raw output normalizes to the Nuvio-compatible shape', async () => {
  // Mirrors the real videa.hu/static/… URLs (no extension) with the numeric
  // quality / missing height shape produced by the shared hoster extractors.
  const raw = {
    name: '[HU] Sorozat.cc\n1080p',
    title: 'T S01E01',
    url: 'https://cdn.example.com/static/w1080p/abc123?md5=x',
    quality: 1080,
    headers: { Referer: 'https://videa.hu/' },
    duration: 1357,
    videoTitle: 'Ep 1'
  };
  const out = normalizeSorozatCcStream(raw, 'Ep 1');
  assert.strictEqual(out.quality, '1080p', 'quality must be a string');
  assert.strictEqual(out.height, 1080, 'height must be numeric');
  assert.ok(!('headers' in out), 'top-level headers must not leak to Nuvio');
  assert.ok(!('duration' in out) && !('videoTitle' in out), 'resolver internals must be dropped');
  assert.strictEqual(out.isHls, undefined, 'non-HLS must not claim isHls');
  assert.strictEqual(out.source, 'sorozatcc');
  assert.ok(out.behaviorHints && out.behaviorHints.notWebReady === false);
  // Null/invalid inputs fail closed.
  assert.strictEqual(normalizeSorozatCcStream(null, 'E'), null);
  assert.strictEqual(normalizeSorozatCcStream({ name: 'x' }, 'E'), null);
});

check('dtube-shaped streams keep HLS metadata and proxy headers', async () => {
  const raw = {
    name: '🇭🇺 Sorozat.cc\n720p HLS',
    title: 'T',
    url: 'https://nas2.d.tube/videos/u/720p/playlist.m3u8',
    quality: '720p',
    height: 720,
    isHls: true,
    hoster: 'DTube',
    headers: { Referer: 'https://play.d.tube/' },
    behaviorHints: { notWebReady: false, proxyHeaders: { request: { Referer: 'https://play.d.tube/' } } }
  };
  const out = normalizeSorozatCcStream(raw, 'Ep 10');
  assert.strictEqual(out.quality, '720p');
  assert.strictEqual(out.height, 720);
  assert.strictEqual(out.isHls, true);
  assert.ok(out.behaviorHints.proxyHeaders, 'sanctioned proxy headers are preserved');
  assert.ok(!('headers' in out));
});

check('unknown-resolution masters stay honest instead of inventing 720p', async () => {
  const out = normalizeSorozatCcStream({ url: 'https://cdn.example.com/x/playlist.m3u8' }, 'Ep');
  assert.strictEqual(out.isHls, true);
  assert.strictEqual(out.quality, 'HD');
  assert.ok(!('height' in out), 'no invented height');
});

console.log('Timeout behavior and cache correctness');

check('slow-but-successful provider output still reaches the final response', async () => {
  const mid = '93201';
  seedTitle(mid, 'Timeout Test Film');
  const id = `netmozi:movie:${mid}`;
  let calls = 0;
  addStub('sccT1slow', async () => {
    calls++;
    await new Promise(r => setTimeout(r, 500));
    return [normalizeSorozatCcStream({
      name: '[HU] Sorozat.cc\n720p',
      title: 'T',
      url: 'https://cdn.example.com/static/w720p/t1?md5=y',
      quality: 720
    }, 'Ep 1')];
  });
  try {
    const t0 = Date.now();
    const res = await getStreams('movie', id, baseCfg(['sccT1slow']));
    assert.ok(Date.now() - t0 < 6000, 'must finish inside the fast race');
    assert.strictEqual((res.streams || []).length, 1);
    const s = res.streams[0];
    assert.strictEqual(s.quality, '720p');
    assert.strictEqual(s.height, 720);
    assert.ok(!('headers' in s));
  } finally {
    // stub stays registered; unique ids keep tests isolated
  }
});

check('timed-out provider does not break others and is marked partial', async () => {
  const mid = '93202';
  seedTitle(mid, 'Timeout Test Two');
  const id = `netmozi:movie:${mid}`;
  let fastCalls = 0;
  let slowCalls = 0;
  let releaseSlow;
  const gate = new Promise(resolve => { releaseSlow = resolve; });
  addStub('sccT2fast', async () => {
    fastCalls++;
    await new Promise(r => setTimeout(r, 30));
    return [1, 2].map(n => ({ name: `F${n}`, title: `F${n}`, url: `https://cdn.example.com/f${n}-${mid}.mp4`, quality: '720p', height: 720, source: 'sccT2fast' }));
  });
  addStub('sccT2slow', async () => { slowCalls++; await gate; return [{ name: 'S1', title: 'S1', url: `https://cdn.example.com/s1-${mid}.mp4`, quality: '480p', height: 480, source: 'sccT2slow' }]; });
  try {
    const res = await getStreams('movie', id, baseCfg(['sccT2fast', 'sccT2slow'], { timeoutMs: 350 }));
    assert.strictEqual((res.streams || []).length, 2, 'fast provider streams survive');
    assert.ok((res.streams || []).every(s => s.source === 'sccT2fast'));
    const found = findEntry(id);
    assert.ok(found, 'aggregate is cached');
    assert.strictEqual(found.entry.partial, true, 'timeout must mark the entry partial');
    assert.strictEqual(slowCalls, 1);
    releaseSlow();
    // Late resolution must not poison the cache: a fresh request inside the
    // short TTL window still serves the cached aggregate without slow data.
    await new Promise(r => setTimeout(r, 50));
    const res2 = await getStreams('movie', id, baseCfg(['sccT2fast', 'sccT2slow'], { timeoutMs: 350 }));
    assert.ok((res2.streams || []).every(s => s.source === 'sccT2fast'), 'late result must not leak in');
  } finally {
    try { releaseSlow(); } catch {}
  }
});

check('partial entries expire early while clean entries keep full TTL', async () => {
  const found = findEntry('netmozi:movie:93202');
  assert.ok(found && found.entry.partial === true);
  found.entry.ts -= (VOD_PARTIAL_CACHE_TTL_MS + 1000);
  let fastCalls = 0;
  // Reuse the T2 stubs via a fresh id would re-scrape everything; instead
  // verify a *clean* entry of the same age still hits.
  const mid = '93203';
  seedTitle(mid, 'Timeout Test Three');
  const id = `netmozi:movie:${mid}`;
  addStub('sccT3solo', async () => { fastCalls++; return [{ name: 'S', title: 'S', url: `https://cdn.example.com/s-${mid}.mp4`, quality: '720p', height: 720, source: 'sccT3solo' }]; });
  const r1 = await getStreams('movie', id, baseCfg(['sccT3solo']));
  assert.strictEqual((r1.streams || []).length, 1);
  const clean = findEntry(id);
  assert.ok(clean && !clean.entry.partial, 'clean scrape must not be flagged partial');
  clean.entry.ts -= (VOD_PARTIAL_CACHE_TTL_MS + 1000);
  const before = fastCalls;
  const r2 = await getStreams('movie', id, baseCfg(['sccT3solo']));
  assert.strictEqual(fastCalls, before, 'clean entry must still hit after short-TTL age');
  assert.strictEqual((r2.streams || []).length, 1);
});

check('empty result after timeout gets short TTL instead of five minutes', async () => {
  const mid = '93204';
  seedTitle(mid, 'Timeout Test Four');
  const id = `netmozi:movie:${mid}`;
  let calls = 0;
  let release;
  const gate = new Promise(r => { release = r; });
  addStub('sccT4slow', async () => { calls++; await gate; return []; });
  try {
    const r1 = await getStreams('movie', id, baseCfg(['sccT4slow'], { timeoutMs: 350 }));
    assert.deepStrictEqual(r1.streams, []);
    const found = findEntry(id);
    assert.ok(found && found.entry.partial === true, 'timed-out empty result must be partial');
    release();
    found.entry.ts -= (VOD_PARTIAL_CACHE_TTL_MS + 1000);
    await getStreams('movie', id, baseCfg(['sccT4slow'], { timeoutMs: 350 }));
    assert.strictEqual(calls, 2, 'expired partial-empty entry must re-scrape');
  } finally {
    try { release(); } catch {}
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
