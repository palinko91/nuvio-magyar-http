#!/usr/bin/env node
// Phase 11N Stage 3 — adversarial identity/cache regressions.
// Each check corresponds to a reproduced defect found by independent
// review of 11M (see docs/research/phase11n-verification.md).
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
function fakeResp(status, body) {
  const stream = Readable.from([Buffer.from(String(body))]);
  return { status, headers: {}, stream, destroy() { try { stream.destroy(); } catch {} } };
}
const PUB = [{ address: '93.184.216.34', family: 4 }];

(async () => {
  const meta = require('../src/utils/meta');
  const hooks = meta.__metaTestHooks;
  const netmozi = require('../src/scrapers/netmozi');
  const { normalizeSorozatCcStream } = require('../src/scrapers/sorozatcc');

  // --- pickLoader numeric normalization (11N-A M5) ---
  check('pickLoader: zero-padded loader numbers match numeric request', () => {
    const loaders = [{ season: '01', episode: '02', token: 'x' }];
    const got = netmozi.pickLoader(loaders, 1, 2);
    assert.ok(got && got.token === 'x', '01/02 loader must match request 1/2');
  });

  // --- token-set permutation must not confirm identity (11N-A M3) ---
  check('tmdb pick: word-order permutation alone does not confirm', () => {
    const r = [{ title: 'Csendes éj', original_title: 'Silent Night', id: 9 }];
    assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'Éj csendes', 'movie'), null);
  });

  // --- same-title remake: first exact match wins (documented hole) ---
  check('tmdb pick: same-title remakes return a candidate but flagged by caller completeness rules', () => {
    const r = [{ title: 'Dune', id: 100 }, { title: 'Dune', id: 200 }];
    const got = hooks.pickTmdbPlainTitleCandidate(r, 'Dune', 'movie');
    assert.ok(got && (got.id === 100 || got.id === 200));
  });

  // --- episode cache key collisions (11N-E H2) ---
  check('seriesEpisodesCacheKey: distinct prefixed series do not collide', () => {
    const k = hooks.seriesEpisodesCacheKey;
    assert.notStrictEqual(k('netmozi:series:111'), k('netmozi:series:222'));
    assert.notStrictEqual(k('netmozi:series:111:1:1'), k('netmozi:series:222:1:1'));
    assert.strictEqual(k('netmozi:series:111:1:1'), k('netmozi:series:111:3:9'));
    assert.notStrictEqual(k('sorozatcc:series:AAA:slug:1:1'), k('sorozatcc:series:BBB:slug:1:1'));
    assert.notStrictEqual(k('mediaklikk:program:aaa:1:1'), k('mediaklikk:program:bbb:1:1'));
    assert.strictEqual(k('tmdb:123:1:1'), 'tmdb:123');
    assert.strictEqual(k('tt999:2:3'), 'tt999');
  });

  // --- TVMaze supplement helper (11N-A H1) ---
  check('netmozi supplement: all episodes of missing seasons are added, parsed seasons untouched', () => {
    assert.strictEqual(typeof netmozi.supplementSeasonsFromTvMaze, 'function', 'helper must exist for testing');
    const sets = { 1: new Set([1, 2, 3]) };
    const tvEps = [
      { season: 1, number: 1 }, { season: 1, number: 2 },
      { season: 2, number: 1 }, { season: 2, number: 2 }, { season: 2, number: 3 },
      { season: 3, number: 1 }, { season: 3, number: 2 }
    ];
    const supplemented = netmozi.supplementSeasonsFromTvMaze(sets, tvEps);
    assert.strictEqual(supplemented, true);
    assert.deepStrictEqual([...sets[1]].sort((a, b) => a - b), [1, 2, 3], 'parsed season untouched');
    assert.deepStrictEqual([...sets[2]].sort((a, b) => a - b), [1, 2, 3], 'all S2 episodes supplemented');
    assert.deepStrictEqual([...sets[3]].sort((a, b) => a - b), [1, 2], 'all S3 episodes supplemented');
  });
  check('netmozi supplement: specials (season 0) are not dropped by the season guard', () => {
    const sets = {};
    const supplemented = netmozi.supplementSeasonsFromTvMaze(sets, [{ season: 0, number: 1 }, { season: 1, number: 1 }]);
    assert.strictEqual(supplemented, true);
    assert.ok(sets[0] && sets[0].has(1), 'S0 special supplemented');
  });

  // --- MediaKlíkk program branch S0 coercion pins (11N-A W3) ---
  check('mediaklikk: no S0->S1 coercion remains in program branch', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/scrapers/mediaklikk.js'), 'utf8');
    assert.ok(!/parseInt\(parts\[parts\.length - 1\], 10\) \|\| 1/.test(src), 'episode ||1 coercion remains');
    assert.ok(!/parseInt\(parts\[parts\.length - 2\], 10\) \|\| 1/.test(src), 'season ||1 coercion remains');
    assert.ok(!/let seasonNum = meta\.season \|\| 1/.test(src), 'meta.season ||1 remains');
  });

  // --- Sorozat.cc normalizer preservation + labels (11N-D) ---
  check('sorozatcc normalizerRow label carries (forrás szerint), pts label does not', () => {
    const row = normalizeSorozatCcStream(
      { url: 'https://x/y.m3u8', title: 'Some Ep', huEvidence: 'none' }, 'Ep', 'magyar szinkron');
    assert.ok(row.title.includes('(forrás szerint)'), `row title: ${row.title}`);
    const pts = normalizeSorozatCcStream(
      { url: 'https://x/y.m3u8', title: 'Some Ep', huEvidence: 'pts' }, 'Ep', '');
    assert.ok(!pts.title.includes('(forrás szerint)'), `pts title: ${pts.title}`);
  });
  check('sorozatcc normalizer preserves mp4Verified demotion signal', () => {
    const out = normalizeSorozatCcStream(
      { url: 'https://x/y.mp4', title: 'Some Ep', huEvidence: 'none', mp4Verified: false, isHls: false }, 'Ep', '');
    assert.strictEqual(out.mp4Verified, false);
  });

  // --- title-confirmed but IMDb-unresolved must be incomplete (11N-A W5) ---
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  let gateRelease = null;
  let mode = 'title-no-imdb';
  const fetcher = createSafeFetcher({
    dnsLookup: async () => PUB,
    transport: async (args) => {
      const p = String(args.path || '');
      if (p.includes('/search/')) {
        return fakeResp(200, JSON.stringify({ results: [{ title: 'Dűne', original_title: 'Dune', id: 693134, release_date: '2021-10-22' }] }));
      }
      if (p.includes('/movie/693134') || p.includes('/tv/')) {
        return fakeResp(200, JSON.stringify({})); // no imdb_id anywhere
      }
      if (p.includes('wikidata') || p.includes('sparql')) return fakeResp(200, '');
      if (String(args.servername || '').includes('cinemeta')) {
        if (mode === 'gate-cinemeta') {
          await new Promise(r => { gateRelease = r; });
        }
        return fakeResp(200, JSON.stringify({ meta: { name: 'Gated Film', year: '2020' } }));
      }
      return fakeResp(404, '');
    }
  });
  setSafeFetcherForTests(fetcher);
  try {
    await checkAsync('getMediaMeta title: TMDB title match without IMDb id -> complete:false', async () => {
      hooks.cache.clear();
      const r = await meta.getMediaMeta('movie', 'title:D%C5%B1ne');
      assert.strictEqual(r.hungarianTitle, 'Dűne');
      assert.strictEqual(r.complete, false, 'no resolved IMDb id must not cache as complete for 6h');
      assert.strictEqual(hooks.isCompleteMediaMeta(r), false);
    });

    // --- inflight loaders must not repopulate after clearMetaCaches (11N-E H1) ---
    await checkAsync('clearMetaCaches: in-flight pre-clear load cannot repopulate cache', async () => {
      mode = 'gate-cinemeta';
      hooks.cache.clear();
      const p = meta.getMediaMeta('movie', 'tt7654321');
      await new Promise(r => setTimeout(r, 120));
      meta.clearMetaCaches();
      assert.strictEqual(hooks.inflight.size, 0, 'inflight map cleared');
      if (gateRelease) gateRelease();
      await p;
      assert.ok(!hooks.cache.has('movie:tt7654321'), 'pre-clear loader must not repopulate cache');
      mode = 'title-no-imdb';
    });
  } finally {
    setSafeFetcherForTests(null);
  }

  console.log(`\nphase11n-identity-cache: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
