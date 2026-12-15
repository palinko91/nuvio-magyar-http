#!/usr/bin/env node
// Phase 11M Batch 4 — integration/cache regressions (Agent F):
// creator-abort must not break inflight dedup (D7), VOD cache key
// scopes by proxy base/hostUrl (D4), expiry-parameterized and
// session-proxied aggregates use the partial TTL (D5), and a
// verification roll clears identity caches (D1, via the addon path).
// Offline: stub scraper + seeded NetMozi title cache (vodgen pattern).
'use strict';
const assert = require('node:assert');

const { getStreams, ALL_SCRAPERS, __vodCacheTestHooks, invalidateVodCacheOnVerification } = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const meta = require('../src/utils/meta');

let pass = 0, fail = 0;
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
function check(name, fn) {
  try { fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}

let stubCalls = 0;
let stubImpl = async () => [];
const stubScraper = { id: 'vodmtest', name: 'VODMTest', fn: (...a) => { stubCalls++; return stubImpl(...a); }, fast: true };
ALL_SCRAPERS.push(stubScraper);

function cfg(extra = {}) {
  return { sources: ['vodmtest'], hostUrl: 'http://127.0.0.1:7000', clientIp: 'vodm-test', ...extra };
}
function mkStream(tag, url) {
  return {
    name: `VODMTest ${tag}`, title: `T ${tag}`,
    url: url || `https://cdn.example.com/vodm-${tag}.mp4`,
    quality: '720p', height: 720, source: 'vodmtest', yearVerified: true
  };
}
const tick = () => new Promise(r => setImmediate(r));
async function waitFor(cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await tick();
  }
}
function resetCaches() {
  __vodCacheTestHooks.cache.clear();
  __vodCacheTestHooks.inflight.clear();
  __vodCacheTestHooks.entries.clear();
  meta.clearMetaCaches();
}

(async () => {
  await checkAsync('D7: creator abort mid-flight -> joiner still completes, exactly one scrape', async () => {
    resetCaches();
    const mid = '92001';
    netmoziTitleCache.set(mid, 'Creator Abort Film');
    const id = `netmozi:movie:${mid}`;
    let release;
    const gate = new Promise(r => { release = r; });
    stubCalls = 0;
    stubImpl = async () => { await gate; return [mkStream('creator')]; };
    const ctrl = new AbortController();
    const p1 = getStreams('movie', id, cfg({ signal: ctrl.signal }));
    await waitFor(() => stubCalls === 1);
    const p2 = getStreams('movie', id, cfg());
    await tick(); await tick();
    ctrl.abort();
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepStrictEqual(r1.streams || [], [], 'aborted creator gets empty');
    assert.strictEqual((r2.streams || []).length, 1, 'joiner receives the stream');
    assert.strictEqual(stubCalls, 1, 'no duplicate scrape after creator abort');
  });

  await checkAsync('D4: different hostUrl does not reuse cached proxy-base entry', async () => {
    resetCaches();
    const mid = '92002';
    netmoziTitleCache.set(mid, 'Host Scope Film');
    const id = `netmozi:movie:${mid}`;
    stubCalls = 0;
    stubImpl = async () => [mkStream('host')];
    await getStreams('movie', id, cfg({ hostUrl: 'http://127.0.0.1:7000' }));
    assert.strictEqual(stubCalls, 1);
    await getStreams('movie', id, cfg({ hostUrl: 'http://127.0.0.1:7000' }));
    assert.strictEqual(stubCalls, 1, 'same host hits cache');
    await getStreams('movie', id, cfg({ hostUrl: 'http://192.0.2.10:7131' }));
    assert.strictEqual(stubCalls, 2, 'different host must rescrape (proxy URLs differ)');
  });

  await checkAsync('D5: expiry-parameterized aggregate cached as partial (60s)', async () => {
    resetCaches();
    const mid = '92003';
    netmoziTitleCache.set(mid, 'Signed Expiry Film');
    const id = `netmozi:movie:${mid}`;
    stubImpl = async () => [mkStream('signed', 'https://cdn.example.com/signed.m3u8?expires=9999999999&sig=abc')];
    const r = await getStreams('movie', id, cfg());
    assert.strictEqual(r.streams.length, 1);
    const entries = [...__vodCacheTestHooks.cache.values()];
    assert.ok(entries.some(e => e.partial === true), 'entry must be marked partial');
  });

  check('D1: verification roll clears meta identity caches via addon path', () => {
    const hooks = meta.__metaTestHooks;
    hooks.cache.set('movie:tt0000001', { englishTitle: 'Seeded', hungarianTitle: 'Seeded' });
    hooks.seriesCache.set('tt0000001', { seasons: {} });
    invalidateVodCacheOnVerification('11m-test-roll');
    assert.ok(!hooks.cache.has('movie:tt0000001'), 'metaCache cleared on roll');
    assert.ok(!hooks.seriesCache.has('tt0000001'), 'seriesEpisodesCache cleared on roll');
  });

  stubImpl = async () => [];
  const i = ALL_SCRAPERS.indexOf(stubScraper);
  if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  resetCaches();
  console.log(`\nphase11m-integration: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
