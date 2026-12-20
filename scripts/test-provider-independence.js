#!/usr/bin/env node
// Provider independence (Sorozat.cc <-> NetMozi) — offline orchestration tests.
// Replaces the real netmozi/sorozatcc provider fns in ALL_SCRAPERS with
// scriptable stubs and drives the ACTUAL getStreams orchestration path
// (meta phase, per-provider limiter/race, aggregate cache, diagnostics).
// No network: meta resolves from the seeded NetMozi title cache, except
// the deliberate hanging-transport meta-gate case.
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const origLog = console.log;
const origWarn = console.warn;
let logs = [];
console.log = (...a) => { logs.push(a.join(' ')); };
console.warn = (...a) => { logs.push(a.join(' ')); };

const {
  getStreams, ALL_SCRAPERS, __vodCacheTestHooks, getVodCacheGeneration
} = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const { runWithScraperStatus, getStatusContext } = require('../src/utils/scraper_status');
const { setSafeFetcherForTests, createSafeFetcher } = require('../src/utils/safeFetch');
const sorozatcc = require('../src/scrapers/sorozatcc');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; origLog(`ok - ${name}`); }
  catch (e) { fail++; origLog(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; origLog(`ok - ${name}`); }
  catch (e) { fail++; origLog(`FAIL - ${name}: ${e.message}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- stub wiring -----------------------------------------------------------
const netmoziEntry = ALL_SCRAPERS.find(s => s.id === 'netmozi');
const sorozatEntry = ALL_SCRAPERS.find(s => s.id === 'sorozatcc');
const realNetmoziFn = netmoziEntry.fn;
const realSorozatFn = sorozatEntry.fn;
let netmoziCalls = [];
let sorozatCalls = [];
let netmoziImpl = async () => [];
let sorozatImpl = async () => [];
netmoziEntry.fn = (meta) => { netmoziCalls.push(meta); return netmoziImpl(meta); };
sorozatEntry.fn = (meta) => { sorozatCalls.push(meta); return sorozatImpl(meta); };
function resetStubs() { netmoziCalls = []; sorozatCalls = []; }
function seed(mid) { netmoziTitleCache.set(String(mid), `Independence Title ${mid}`); }
function streamFor(tag, src) {
  return {
    name: `IND ${src} ${tag}`, title: `IND ${src} ${tag}`,
    url: `https://cdn.example.com/ind-${src}-${tag}.mp4`,
    quality: '720p', height: 720, heightSource: 'declared', huEvidence: 'none',
    source: src, yearVerified: true,
  };
}
function cfg(extra = {}) {
  return {
    sources: ['netmozi', 'sorozatcc'], timeoutMs: 900,
    qualities: ['1080p', '720p', '480p', '360p'],
    hostUrl: 'http://127.0.0.1:7000', clientIp: 'ind-test', ...extra,
  };
}
function findEntry(idPart) {
  for (const [k, v] of __vodCacheTestHooks.cache.entries()) if (k.includes(idPart)) return { key: k, entry: v };
  return null;
}
const hang5s = () => new Promise(r => { const t = setTimeout(r, 5000); if (t.unref) t.unref(); });

(async () => {
  try {
    // ---------- NetMozi state table: Sorozat.cc must always be invoked ----
    const netmoziStates = [
      ['no session (clean empty)', async () => []],
      ['captcha required (clean empty, as real netmozi returns)', async () => []],
      ['throws', async () => { throw new Error('simulated netmozi outage'); }],
      ['hangs past race (signal-ignoring)', async () => { await hang5s(); return [streamFor('late', 'netmozi')]; }],
      ['returns links', async (meta) => [streamFor(String(meta.imdbId || meta.id || 'x').replace(/[^a-z0-9]/gi, ''), 'netmozi')]],
    ];
    let n = 0;
    for (const [label, impl] of netmoziStates) {
      n++;
      await checkAsync(`movie: sorozatcc invoked + streams present when netmozi ${label}`, async () => {
        const mid = `9710${n}`;
        seed(mid);
        resetStubs();
        netmoziImpl = impl;
        sorozatImpl = async (meta) => [streamFor(mid, 'sorozatcc')];
        logs = [];
        const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg());
        assert.strictEqual(sorozatCalls.length, 1, 'sorozatcc stub must be invoked exactly once');
        assert.ok((res.streams || []).some(s => s.source === 'sorozatcc'), `sorozatcc stream missing: ${JSON.stringify(res.streams)}`);
      });
    }

    // Reverse direction ------------------------------------------------------
    await checkAsync('reverse: netmozi invoked + streams present when sorozatcc throws', async () => {
      const mid = '97120'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => { throw new Error('simulated sorozatcc outage'); };
      const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg());
      assert.strictEqual(netmoziCalls.length, 1);
      assert.ok((res.streams || []).some(s => s.source === 'netmozi'));
    });
    await checkAsync('reverse: netmozi invoked when sorozatcc hangs past race', async () => {
      const mid = '97121'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => { await hang5s(); return [streamFor('late', 'sorozatcc')]; };
      const t0 = Date.now();
      const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg());
      assert.ok(Date.now() - t0 < 4000, 'race must bound the aggregate');
      assert.strictEqual(netmoziCalls.length, 1);
      assert.ok((res.streams || []).some(s => s.source === 'netmozi'));
    });

    // Series episode: S/E must reach sorozatcc -------------------------------
    await checkAsync('series: sorozatcc receives parsed season/episode; netmozi empty does not suppress', async () => {
      const mid = '97130'; seed(mid); resetStubs();
      netmoziImpl = async () => [];
      sorozatImpl = async () => [streamFor('s2e3', 'sorozatcc')];
      const res = await getStreams('series', `netmozi:series:${mid}:2:3`, cfg());
      assert.strictEqual(sorozatCalls.length, 1);
      assert.strictEqual(sorozatCalls[0].season, 2, `season must be 2, got ${sorozatCalls[0].season}`);
      assert.strictEqual(sorozatCalls[0].episode, 3, `episode must be 3, got ${sorozatCalls[0].episode}`);
      assert.ok((res.streams || []).some(s => s.source === 'sorozatcc'));
    });

    // Meta hard-timeout must not skip providers (shared pre-scrape gate) -----
    await checkAsync('meta gate: hanging meta fetch -> providers still invoked with id-parsed S/E', async () => {
      resetStubs();
      netmoziImpl = async () => [streamFor('metagate', 'netmozi')];
      sorozatImpl = async () => [streamFor('metagate', 'sorozatcc')];
      const PUB = [{ address: '93.184.216.34', family: 4 }];
      setSafeFetcherForTests(createSafeFetcher({
        dnsLookup: async () => PUB,
        transport: async () => { await hang5s(); return { status: 200, headers: {}, stream: null, destroy() {} }; },
      }));
      logs = [];
      try {
        const res = await getStreams('series', 'tt9714001:2:3', cfg({ timeoutMs: 900 }));
        assert.strictEqual(sorozatCalls.length, 1, 'sorozatcc must be invoked despite meta timeout');
        assert.strictEqual(netmoziCalls.length, 1, 'netmozi must be invoked despite meta timeout');
        assert.strictEqual(sorozatCalls[0].season, 2, 'S/E repaired from id on meta fallback');
        assert.strictEqual(sorozatCalls[0].episode, 3);
        assert.ok((res.streams || []).some(s => s.source === 'sorozatcc'), 'sorozatcc stream must survive meta timeout');
        // Degraded-meta aggregates must be partial (retry soon with warm meta).
        const found = findEntry('tt9714001');
        assert.ok(found && found.entry.partial === true, `meta-degraded aggregate must be partial, keys=${[...__vodCacheTestHooks.cache.keys()].join(' | ')}`);
      } finally {
        setSafeFetcherForTests(null);
      }
    });

    // Aggregate cache: non-definitive provider failure must not pin for 1h ---
    await checkAsync('cache: provider_request_failed (non-definitive) marks aggregate partial', async () => {
      const mid = '97150'; seed(mid); resetStubs();
      const { noteReason } = require('../src/utils/scraper_status');
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => { noteReason('provider_request_failed', 'site'); return []; };
      const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg());
      assert.ok((res.streams || []).some(s => s.source === 'netmozi'));
      const found = findEntry(mid);
      assert.ok(found && found.entry.partial === true, 'non-definitive sorozatcc failure must mark aggregate partial (short TTL), not pin 60min');
    });
    await checkAsync('cache: definitive no_links keeps full TTL (control)', async () => {
      const mid = '97151'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => [];
      await getStreams('movie', `netmozi:movie:${mid}`, cfg());
      const found = findEntry(mid);
      assert.ok(found && !found.entry.partial, 'clean definitive absence must keep full TTL');
    });

    // Cache keys are provider-set specific -----------------------------------
    await checkAsync('cache: sources=sorozatcc key is independent of sources=netmozi,sorozatcc', async () => {
      const mid = '97160'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
      await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['sorozatcc'] }));
      assert.strictEqual(sorozatCalls.length, 1);
      await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['sorozatcc'] }));
      assert.strictEqual(sorozatCalls.length, 1, 'warm sorozatcc-only entry must be served from cache');
      await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['netmozi', 'sorozatcc'] }));
      assert.strictEqual(sorozatCalls.length, 2, 'different provider set must rescrape (no cross-provider cache suppression)');
      assert.strictEqual(netmoziCalls.length, 1);
    });

    // Diagnostics: never-invoked must not read as no_links --------------------
    await checkAsync('diag: limiter-saturated sorozatcc reports skipped_cooldown, not no_links/provider_request_failed', async () => {
      const mid = '97170'; seed(mid); resetStubs();
      const lim = __vodCacheTestHooks.getProviderLimiter('sorozatcc');
      const held = [await lim.acquire({}), await lim.acquire({})];
      try {
        netmoziImpl = async () => [streamFor(mid, 'netmozi')];
        sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
        logs = [];
        const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg({ timeoutMs: 400 }));
        assert.strictEqual(sorozatCalls.length, 0, 'stub must not be invoked while its limiter is saturated');
        assert.ok((res.streams || []).some(s => s.source === 'netmozi'), 'netmozi unaffected by sorozatcc saturation');
        const joined = logs.join('\n');
        assert.ok(/provider=sorozatcc reason=skipped_cooldown/.test(joined), `expected skipped_cooldown diag.\n${logs.filter(l => l.includes('diag') || l.includes('providers')).join('\n')}`);
        assert.ok(/sorozatcc:skipped_cooldown\(0\)/.test(joined), 'providers line must carry skipped_cooldown');
        assert.ok(!/provider=sorozatcc reason=no_links/.test(joined), 'never-invoked provider must not be logged as no_links');
        assert.ok(/req=\d+/.test(joined), 'diag lines must carry a request id');
      } finally {
        held.forEach(r => { try { r(); } catch {} });
      }
    });
    await checkAsync('abort: pre-aborted caller signal invokes no provider and returns no streams', async () => {
      const mid = '97171'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
      const ctrl = new AbortController(); ctrl.abort();
      logs = [];
      const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg({ signal: ctrl.signal }));
      assert.deepStrictEqual(res.streams, []);
      await sleep(300);
      assert.strictEqual(sorozatCalls.length, 0, 'aborted scrape must not invoke sorozatcc');
      assert.strictEqual(netmoziCalls.length, 0, 'aborted scrape must not invoke netmozi');
      assert.ok(logs.some(l => /provider=all reason=aborted/.test(l)), `expected aborted diag.\n${logs.filter(l => l.includes('diag')).join('\n')}`);
    });
    await checkAsync('diag: provider outside config.sources is reported skipped_disabled', async () => {
      const mid = '97172'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
      logs = [];
      await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['netmozi'] }));
      assert.strictEqual(sorozatCalls.length, 0);
      assert.ok(logs.some(l => /skipped_disabled=\S*sorozatcc/.test(l) || l.includes('sorozatcc:skipped_disabled')), `expected skipped_disabled in providers line.\n${logs.filter(l => l.includes('providers')).join('\n')}`);
    });

    await checkAsync('diag: slow lane skipped on good fast results is reported, not silent', async () => {
      const mid = '97173'; seed(mid); resetStubs();
      const slowStub = { id: 'indslow', name: 'IND Slow', fn: async () => { throw new Error('slow stub must not run'); }, fast: false };
      ALL_SCRAPERS.push(slowStub);
      try {
        netmoziImpl = async () => [streamFor(mid, 'netmozi')];
        sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
        logs = [];
        await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['netmozi', 'sorozatcc', 'indslow'] }));
        assert.ok(logs.some(l => l.includes('slow_skipped=good_fast_results:indslow')),
          `expected slow_skipped in providers line.\n${logs.filter(l => l.includes('providers')).join('\n')}`);
      } finally {
        const i = ALL_SCRAPERS.indexOf(slowStub);
        if (i >= 0) ALL_SCRAPERS.splice(i, 1);
      }
    });

    // Concurrent requests: no cross-request state leakage ---------------------
    await checkAsync('concurrent: distinct titles do not leak provider state or streams', async () => {
      resetStubs();
      netmoziImpl = async (meta) => {
        const tag = String(meta.imdbId || meta.id);
        if (tag.includes('9718')) throw new Error('netmozi down for this batch');
        return [streamFor(tag.replace(/[^0-9]/g, '') || 'x', 'netmozi')];
      };
      sorozatImpl = async (meta) => {
        await sleep(30);
        const tag = String(meta.imdbId || meta.id).replace(/[^0-9]/g, '');
        return [streamFor(tag, 'sorozatcc')];
      };
      const mids = ['97181', '97182', '97183', '97184', '97185', '97186'];
      mids.forEach(seed);
      const results = await Promise.all(mids.map(mid =>
        getStreams('movie', `netmozi:movie:${mid}`, cfg({ timeoutMs: 1500 }))));
      results.forEach((res, i) => {
        const mid = mids[i];
        assert.ok((res.streams || []).some(s => s.source === 'sorozatcc' && s.url.includes(mid)),
          `request ${mid} must carry its own sorozatcc stream, got ${JSON.stringify(res.streams)}`);
        assert.ok(!(res.streams || []).some(s => s.source === 'netmozi'), `netmozi threw, must contribute nothing (${mid})`);
      });
    });

    // Real sorozatcc scraper: movie (no S/E) is a definitive no_episode, ------
    // not a silent no_links -----------------------------------------------------
    await checkAsync('sorozatcc unit: no season/episode records no_episode diag (not silent)', async () => {
      let events = null;
      await runWithScraperStatus('sorozatcc', async () => {
        const out = await sorozatcc.scrapeSorozatCc({ hungarianTitle: 'Some Movie', englishTitle: 'Some Movie', imdbId: 'tt9719001' });
        assert.deepStrictEqual(out, []);
        const ctx = getStatusContext();
        events = ctx && ctx.events;
      });
      assert.ok(Array.isArray(events) && events.some(e => e.code === 'no_episode'),
        `expected no_episode event, got ${JSON.stringify(events)}`);
    });

    // --- Final-review regressions (Agents A/B/C) -------------------------------
    check('unit: seasonEpisodeFromId never fabricates S/E for movies/malformed ids', () => {
      const f = __vodCacheTestHooks.seasonEpisodeFromId;
      assert.deepStrictEqual(f('tt1234567'), { season: null, episode: null });
      assert.deepStrictEqual(f('tt1234567:2:3'), { season: 2, episode: 3 });
      assert.deepStrictEqual(f('tt1234567:2'), { season: null, episode: null });
      assert.deepStrictEqual(f('tt1234567:a:b'), { season: null, episode: null });
      assert.deepStrictEqual(f('tmdb:12345'), { season: null, episode: null });
      assert.deepStrictEqual(f('tmdb:12345:1:9'), { season: 1, episode: 9 });
      assert.deepStrictEqual(f('netmozi:series:42579:2:11'), { season: 2, episode: 11 });
      assert.deepStrictEqual(f('netmozi:series:42579:rick-es-morty:2:11'), { season: 2, episode: 11 });
      assert.deepStrictEqual(f('netmozi:movie:42579'), { season: null, episode: null });
      assert.deepStrictEqual(f('mediaklikk:program:some-show:3:4'), { season: 3, episode: 4 });
      assert.deepStrictEqual(f(''), { season: null, episode: null });
    });
    check('unit: fallbackMetaFromId derives slug titles, keeps movies episode-free', () => {
      const fb = __vodCacheTestHooks.fallbackMetaFromId;
      const s1 = fb('series', 'netmozi:series:42579:rick-es-morty:2:11');
      assert.strictEqual(s1.season, 2); assert.strictEqual(s1.episode, 11);
      assert.ok(s1.hungarianTitle.includes('rick') && s1.hungarianTitle.includes('morty'), s1.hungarianTitle);
      const m1 = fb('movie', 'tt1234567');
      assert.strictEqual(m1.season, null); assert.strictEqual(m1.episode, null);
      const s2 = fb('series', 'tt1234567:5:6');
      assert.strictEqual(s2.season, 5); assert.strictEqual(s2.episode, 6);
    });
    await checkAsync('cache: netmozi captcha (blocked_or_auth ALS reason) marks aggregate partial, not no_links', async () => {
      const mid = '97190'; seed(mid); resetStubs();
      const { noteReason } = require('../src/utils/scraper_status');
      netmoziImpl = async () => { noteReason('blocked_or_auth', 'site'); return []; };
      sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
      logs = [];
      const res = await getStreams('movie', `netmozi:movie:${mid}`, cfg());
      assert.ok((res.streams || []).some(s => s.source === 'sorozatcc'));
      const found = findEntry(mid);
      assert.ok(found && found.entry.partial === true, 'captcha-gated netmozi must mark aggregate partial');
      const joined = logs.join('\n');
      assert.ok(/netmozi:blocked_or_auth\(0\)/.test(joined), `providers line must carry blocked_or_auth.\n${logs.filter(l => l.includes('providers')).join('\n')}`);
      assert.ok(!/provider=netmozi reason=no_links/.test(joined), 'captcha empty must not be mislogged as no_links');
    });
    await checkAsync('diag: stage=fast reports skipped_stage_fast for the slow lane', async () => {
      const mid = '97191'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
      logs = [];
      await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['netmozi', 'sorozatcc', 'dmdamedia'], stage: 'fast' }));
      assert.ok(logs.some(l => /skipped_stage_fast=\S*dmdamedia/.test(l)), `expected skipped_stage_fast.\n${logs.filter(l => l.includes('providers')).join('\n')}`);
    });
    await checkAsync('diag: remote-cloud runtime reports skipped_remote_cloud', async () => {
      const mid = '97192'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
      logs = [];
      process.env.NETMOZI_REMOTE = '1';
      try {
        await getStreams('movie', `netmozi:movie:${mid}`, cfg({ sources: ['netmozi', 'sorozatcc', 'hdmozi', 'dmdamedia'] }));
      } finally {
        delete process.env.NETMOZI_REMOTE;
      }
      assert.ok(logs.some(l => /skipped_remote_cloud=\S*hdmozi/.test(l) && /skipped_remote_cloud=\S*dmdamedia/.test(l)), `expected skipped_remote_cloud.\n${logs.filter(l => l.includes('providers')).join('\n')}`);
    });
    await checkAsync('diag: no active providers logs reason + skip tokens (not silent)', async () => {
      resetStubs();
      netmoziImpl = async () => [streamFor('x', 'netmozi')];
      sorozatImpl = async () => [streamFor('x', 'sorozatcc')];
      logs = [];
      const res = await getStreams('movie', 'netmozi:movie:97193', cfg({ sources: ['dmdamedia'], stage: 'fast' }));
      assert.deepStrictEqual(res.streams, []);
      assert.strictEqual(netmoziCalls.length + sorozatCalls.length, 0);
      const joined = logs.join('\n');
      assert.ok(/reason=no_active_providers/.test(joined) && /skipped_stage_fast=/.test(joined), `expected no_active_providers line.\n${joined}`);
    });
    await checkAsync('diag: global admission overload logs skipped_overload and throws OVERLOAD', async () => {
      const mid = '97194'; seed(mid); resetStubs();
      netmoziImpl = async () => [streamFor(mid, 'netmozi')];
      sorozatImpl = async () => [streamFor(mid, 'sorozatcc')];
      const { vodScrapeLimiter } = require('../src/utils/limiter');
      const held = [];
      logs = [];
      // Limiter queue timers are unref'd: keep the loop alive while the
      // queued acquire is the only pending work.
      const keepAlive = setInterval(() => {}, 250);
      try {
        for (let i = 0; i < 4; i++) held.push(await vodScrapeLimiter.acquire({}));
        let threw = null;
        try {
          await getStreams('movie', `netmozi:movie:${mid}`, cfg());
        } catch (e) { threw = e; }
        assert.ok(threw && threw.code === 'OVERLOAD', `expected OVERLOAD throw, got ${threw && (threw.code || threw.message)}`);
        assert.strictEqual(sorozatCalls.length, 0);
        assert.ok(logs.some(l => /provider=all reason=skipped_overload/.test(l)), `expected skipped_overload diag.\n${logs.filter(l => l.includes('diag')).join('\n')}`);
      } finally {
        clearInterval(keepAlive);
        held.forEach(r => { try { r(); } catch {} });
      }
    });

    // Web configurator registration -------------------------------------------
    check('configurator: sorozatcc is a registered VOD source (list + checkbox row)', () => {
      const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
      const listBlock = html.match(/ALL_VOD_SOURCE_IDS\s*=\s*\[([\s\S]*?)\]/);
      assert.ok(listBlock && listBlock[1].includes("'sorozatcc'"), 'ALL_VOD_SOURCE_IDS must include sorozatcc');
      assert.ok(/value="sorozatcc" checked/.test(html), 'a checked sorozatcc checkbox row must exist');
      assert.ok(/'sorozatcc': 'Sorozat\.cc'/.test(html), 'nameMap must label sorozatcc');
      assert.ok(!html.includes('(13/13)'), 'stale hardcoded 13/13 counts must be gone');
      assert.ok(html.includes('ALL_VOD_SOURCE_IDS.length'), 'counts must derive from ALL_VOD_SOURCE_IDS.length');
    });

    // Sanity: generation still rolls (contract preserved) ----------------------
    check('generation counter still observable', () => {
      assert.strictEqual(typeof getVodCacheGeneration(), 'number');
    });
  } finally {
    netmoziEntry.fn = realNetmoziFn;
    sorozatEntry.fn = realSorozatFn;
    console.log = origLog;
    console.warn = origWarn;
  }
  origLog(`\nprovider-independence: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log = origLog; console.warn = origWarn; origLog('FATAL', e); process.exit(1); });
