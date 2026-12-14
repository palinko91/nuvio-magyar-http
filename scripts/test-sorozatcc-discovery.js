/**
 * Sorozat.cc discovery/metadata regression tests (fully offline).
 *
 * Covers the S29 invisibility root causes: enumeration (nav lag +
 * probing, no season ceiling, partial-failure completeness, parser
 * fallback, season 0), tt<->Sorozat.cc merge semantics, completeness-
 * aware cache TTLs, manifest prefixes, and the meta.js cache-key fix.
 * Fixtures inject fetchRaw/fetchSeriesHtml into
 * getSorozatCcSeriesEpisodes, so no network is touched.
 * Exit code 0 on success.
 */
'use strict';
const assert = require('node:assert');

const {
  getSorozatCcSeriesEpisodes,
  parseEpisodeRows,
  parseEpisodeRowsFallback,
  extractSeasonLinks,
  findSorozatCcSeriesByImdb,
} = require('../src/scrapers/sorozatcc');
const { mergeSorozatCcEpisodes, vodMetaTtlMs } = require('../src/catalog');
const { getManifest } = require('../src/addon');

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
}
function checkAsync(name, fn) { asyncChecks.push([name, fn]); }

// --- Fixture helpers -------------------------------------------------------
function navHtml(seriesId, slug, seasons) {
  return seasons.map(n =>
    `<a href="https://sorozat.cc/sorozat/${seriesId}/${slug}/evad/${n}">${n}. évad (${2})</a>`).join('\n');
}
function getLinksRows(seriesId, eps) {
  // ep: {ep, epId}; repeated 2x like the real pages (dedupe exercised)
  return eps.map(e =>
    `<tr id="episode-${e.epId}"><td><button wire:click="getLinks(${e.ep},${e.epId},${seriesId})">Megnyitás</button>` +
    `<button wire:click="getLinks(${e.ep},${e.epId},${seriesId})">Megnyitás</button></td></tr>`).join('\n');
}
function fallbackRows(eps) {
  return eps.map(e =>
    `<tr id="episode-${e.epId}"><td></td><td></td><td>${e.ep}. epizód</td><td>${e.ep}. rész</td><td>2026.01.01</td></tr>`).join('\n');
}
function seasonPage({ seriesId = 79, slug = 'south-park', title = 'South Park', season = 1, nav = [], rowsHtml = '', imdb = null } = {}) {
  return '<html><head><title>' + title + ' – ' + season + '. évad | Sorozat.cc</title>' +
    (imdb ? `<link href="https://www.imdb.com/title/${imdb}/">` : '') +
    '</head><body><h1>' + title + ' — ' + season + '. évad</h1>' +
    navHtml(seriesId, slug, nav) + '<table>' + rowsHtml + '</table></body></html>';
}
function fakeFetch(pages) {
  // pages: { [season]: {status, html} } ; missing season -> 404
  return async (seriesId, slug, season) => pages[season] || { status: 404, html: null };
}
const noSeriesPage = async () => null;
function range(a, b) { const o = []; for (let i = a; i <= b; i++) o.push(i); return o; }

console.log('Discovery enumeration (injected fetcher)');

checkAsync('nav lags at S28 but S29 exists: probing finds it, complete', async () => {
  const pages = {};
  for (const s of range(1, 28)) {
    pages[s] = { status: 200, html: seasonPage({ season: s, nav: range(1, 28), rowsHtml: getLinksRows(79, [{ ep: 1, epId: 1000 + s }]) }) };
  }
  pages[29] = { status: 200, html: seasonPage({ season: 29, nav: range(1, 28), rowsHtml: getLinksRows(79, [{ ep: 1, epId: 122730 }, { ep: 2, epId: 122731 }]) }) };
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:79:south-park', { fetchRaw: fakeFetch(pages), fetchSeriesHtml: noSeriesPage });
  assert.ok(d, 'result');
  assert.deepStrictEqual(d.seasons['29'].map(e => e.episode), [1, 2], 'S29 found via probe');
  assert.strictEqual(d.complete, true, 'probe 404 terminates definitively');
  assert.ok(d.discoverySources.includes('probe'));
  assert.strictEqual(d.failedSeasons.length, 0);
});

checkAsync('South Park S28/S29 realistic fixture (nav 1..29)', async () => {
  const pages = {};
  for (const s of range(1, 27)) {
    pages[s] = { status: 200, html: seasonPage({ season: s, nav: range(1, 29), rowsHtml: getLinksRows(79, [{ ep: 1, epId: 5000 + s }]) }) };
  }
  pages[28] = { status: 200, html: seasonPage({ season: 28, nav: range(1, 29), rowsHtml: getLinksRows(79, range(1, 5).map(i => ({ ep: i, epId: 122724 + i }))) }) };
  pages[29] = { status: 200, html: seasonPage({ season: 29, nav: range(1, 29), rowsHtml: getLinksRows(79, range(1, 4).map(i => ({ ep: i, epId: 122729 + i }))) }) };
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:79:south-park', { fetchRaw: fakeFetch(pages), fetchSeriesHtml: noSeriesPage });
  assert.strictEqual(Object.keys(d.seasons).length, 29);
  assert.strictEqual(d.seasons['28'].length, 5);
  assert.strictEqual(d.seasons['29'].length, 4);
  assert.strictEqual(d.complete, true);
});

checkAsync('season page timeout: partial result, failed recorded, not complete-empty', async () => {
  const pages = {};
  for (const s of [1, 2, 3]) {
    pages[s] = { status: 200, html: seasonPage({ season: s, nav: [1, 2, 3], rowsHtml: getLinksRows(79, [{ ep: 1, epId: 2000 + s }]) }) };
  }
  const fetchRaw = async (sid, slug, s) => (s === 2 ? { status: null, html: null } : (pages[s] || { status: 404, html: null }));
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:79:south-park', { fetchRaw, fetchSeriesHtml: noSeriesPage });
  assert.ok(d.seasons['1'] && d.seasons['3'], 'surrounding seasons present');
  assert.strictEqual(d.seasons['2'], undefined, 'failed season absent from map');
  assert.strictEqual(d.complete, false);
  assert.deepStrictEqual(d.failedSeasons, [{ season: 2, reason: 'fetch' }]);
});

checkAsync('no artificial season ceiling: 45 seasons enumerated', async () => {
  const pages = {};
  for (const s of range(1, 45)) {
    pages[s] = { status: 200, html: seasonPage({ seriesId: 999, slug: 'long-show', title: 'Long Show', season: s, nav: range(1, 45), rowsHtml: getLinksRows(999, [{ ep: 1, epId: 9000 + s }]) }) };
  }
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:999:long-show', { fetchRaw: fakeFetch(pages), fetchSeriesHtml: noSeriesPage });
  assert.strictEqual(Object.keys(d.seasons).length, 45, 'all 45 seasons (old cap was 40)');
  assert.strictEqual(d.complete, true);
});

checkAsync('season 0 (specials) preserved when linked', async () => {
  const pages = {
    0: { status: 200, html: seasonPage({ season: 0, nav: [0, 1, 2], rowsHtml: getLinksRows(79, [{ ep: 1, epId: 7001 }]) }) },
    1: { status: 200, html: seasonPage({ season: 1, nav: [0, 1, 2], rowsHtml: getLinksRows(79, [{ ep: 1, epId: 7002 }]) }) },
    2: { status: 200, html: seasonPage({ season: 2, nav: [0, 1, 2], rowsHtml: getLinksRows(79, [{ ep: 1, epId: 7003 }]) }) },
  };
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:79:south-park', { fetchRaw: fakeFetch(pages), fetchSeriesHtml: noSeriesPage });
  assert.ok(d.seasons['0'], 'season 0 present');
  assert.strictEqual(d.seasons['0'][0].season, 0);
});

checkAsync('malformed season page: parse failure recorded, other seasons intact', async () => {
  const malformed = '<html><body><h1>South Park — 2. évad</h1>' +
    '<tr id="episode-3002"><td>??</td></tr></body></html>';
  const pages = {
    1: { status: 200, html: seasonPage({ season: 1, nav: [1, 2], rowsHtml: getLinksRows(79, [{ ep: 1, epId: 3001 }]) }) },
    2: { status: 200, html: malformed },
  };
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:79:south-park', { fetchRaw: fakeFetch(pages), fetchSeriesHtml: noSeriesPage });
  assert.strictEqual(d.complete, false);
  assert.deepStrictEqual(d.failedSeasons, [{ season: 2, reason: 'parse' }]);
});

checkAsync('fallback parser extracts episodes when getLinks is absent', async () => {
  const pages = {
    1: { status: 200, html: seasonPage({ season: 1, nav: [1], rowsHtml: fallbackRows([{ ep: 1, epId: 4001 }, { ep: 2, epId: 4002 }]) }) },
  };
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:79:south-park', { fetchRaw: fakeFetch(pages), fetchSeriesHtml: noSeriesPage });
  assert.deepStrictEqual(d.seasons['1'].map(e => e.episode), [1, 2]);
  assert.ok(d.seasons['1'][0].id.includes(':1:1:'), 'sorozatcc id preserved');
});

checkAsync('another multi-season series (Rick-es-Morty shape) enumerates generally', async () => {
  const pages = {};
  for (const s of range(1, 9)) {
    pages[s] = { status: 200, html: seasonPage({ seriesId: 368, slug: 'rick-es-morty', title: 'Rick és Morty', season: s, nav: range(1, 9), rowsHtml: getLinksRows(368, [{ ep: 1, epId: 6000 + s }]) }) };
  }
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:368:rick-es-morty', { fetchRaw: fakeFetch(pages), fetchSeriesHtml: noSeriesPage });
  assert.strictEqual(Object.keys(d.seasons).length, 9);
  assert.strictEqual(d.complete, true);
});

console.log('Parsers');
check('primary parser dedupes repeated getLinks calls', () => {
  const rows = parseEpisodeRows(getLinksRows(79, [{ ep: 1, epId: 111 }, { ep: 2, epId: 112 }]));
  assert.strictEqual(rows.length, 2);
});
check('fallback parser: real ids only, duplicates collapsed, garbage ignored', () => {
  const html = '<table>' + fallbackRows([{ ep: 3, epId: 501 }, { ep: 3, epId: 501 }, { ep: 4, epId: 502 }]) + '</table>';
  const rows = parseEpisodeRowsFallback(html, 79);
  assert.deepStrictEqual(rows.map(r => [r.ep, r.epId]), [[3, '501'], [4, '502']]);
  assert.strictEqual(rows[0].seriesId, '79');
  assert.strictEqual(rows[0].url, undefined, 'no invented links');
});
check('extractSeasonLinks scopes to the series id', () => {
  const html = '<a href="https://sorozat.cc/sorozat/79/south-park/evad/29">x</a>' +
    '<a href="https://sorozat.cc/sorozat/368/rick-es-morty/evad/9">y</a>';
  assert.deepStrictEqual([...extractSeasonLinks(html, '79')], [29]);
});

console.log('tt merge + TTLs');
check('merge: Cinemeta S28 + Sorozat.cc S29 -> union, no dupes, ids preserved per source', () => {
  const cinemeta = {
    id: 'tt0121955', type: 'series', name: 'South Park',
    videos: [
      { id: 'tt0121955:28:1', season: 28, episode: 1, title: 'CM 28x1' },
      { id: 'tt0121955:28:2', season: 28, episode: 2, title: 'CM 28x2' },
      { id: 'tt0121955:1:1', season: 1, episode: 1, title: 'CM only ep' },
    ],
  };
  const epData = {
    seasons: {
      '28': [
        { id: 'sorozatcc:series:79:south-park:28:1:South%20Park', season: 28, episode: 1, name: '1. Rész' },
        { id: 'sorozatcc:series:79:south-park:28:2:South%20Park', season: 28, episode: 2, name: '2. Rész' },
      ],
      '29': [
        { id: 'sorozatcc:series:79:south-park:29:1:South%20Park', season: 29, episode: 1, name: '1. Rész' },
        { id: 'sorozatcc:series:79:south-park:29:2:South%20Park', season: 29, episode: 2, name: '2. Rész' },
      ],
    },
  };
  const merged = mergeSorozatCcEpisodes(cinemeta, epData);
  const keys = merged.videos.map(v => `${v.season}:${v.episode}`);
  assert.strictEqual(new Set(keys).size, keys.length, 'no duplicates');
  const s29 = merged.videos.filter(v => v.season === 29);
  assert.strictEqual(s29.length, 2);
  assert.ok(s29[0].id.startsWith('sorozatcc:'), 'S29 keeps sorozatcc ids');
  const cmOnly = merged.videos.find(v => v.season === 1);
  assert.strictEqual(cmOnly.id, 'tt0121955:1:1', 'Cinemeta-only episode keeps tt id (no invented sorozatcc id)');
  const s28 = merged.videos.find(v => v.season === 28 && v.episode === 1);
  assert.strictEqual(s28.id, 'tt0121955:28:1', 'Cinemeta wins ties');
  assert.strictEqual(merged._sorozatccMerged, true);
});
check('merge: no sorozatcc additions -> meta untouched, not flagged merged', () => {
  const cinemeta = { id: 'tt0000001', type: 'series', videos: [{ id: 'tt0000001:1:1', season: 1, episode: 1 }] };
  const epData = { seasons: { '1': [{ id: 'sorozatcc:x', season: 1, episode: 1, name: '1. Rész' }] } };
  const out = mergeSorozatCcEpisodes(cinemeta, epData);
  assert.strictEqual(out._sorozatccMerged, undefined);
  assert.strictEqual(out.videos.length, 1);
});
check('vodMetaTtlMs: bare series -> 2min, incomplete -> 10min, complete -> 6h, null -> 2min', () => {
  assert.strictEqual(vodMetaTtlMs(null), 120000);
  assert.strictEqual(vodMetaTtlMs({ meta: { type: 'series', name: 'Bare' } }), 120000, 'bare (no videos)');
  assert.strictEqual(vodMetaTtlMs({ meta: { type: 'series', videos: [] } }), 120000, 'empty videos');
  const inc = { type: 'series', videos: [{ id: 'a' }] };
  Object.defineProperty(inc, '_complete', { value: false, enumerable: false });
  assert.strictEqual(vodMetaTtlMs({ meta: inc }), 600000, 'incomplete crawl');
  assert.strictEqual(vodMetaTtlMs({ meta: { type: 'series', videos: [{ id: 'a' }] } }), 21600000, 'complete series');
  assert.strictEqual(vodMetaTtlMs({ meta: { type: 'movie' } }), 21600000, 'movies have no videos by design');
});

console.log('Identity mapping');
checkAsync('uncertain identity (imdb mismatch) -> no mapping, no unsafe merge', async () => {
  const searchFn = async () => [{ seriesId: '79', slug: 'south-park', title: 'South Park' }];
  const fetchPageFn = async () => seasonPage({ imdb: 'tt9999999' });
  const m = await findSorozatCcSeriesByImdb('tt0121955', ['South Park'], { searchFn, fetchPageFn });
  assert.strictEqual(m, null);
});
checkAsync('verified identity (imdb match on candidate page) -> mapping', async () => {
  const searchFn = async () => [{ seriesId: '79', slug: 'south-park', title: 'South Park' }];
  const fetchPageFn = async () => seasonPage({ imdb: 'tt0121956' });
  const m = await findSorozatCcSeriesByImdb('tt0121956', ['South Park'], { searchFn, fetchPageFn });
  assert.deepStrictEqual(m, { seriesId: '79', slug: 'south-park' });
});

console.log('Manifest + meta.js cache keys');
check('manifest advertises sorozatcc: for meta and stream', () => {
  const man = getManifest({});
  const metaRes = man.resources.find(r => r.name === 'meta');
  const streamRes = man.resources.find(r => r.name === 'stream');
  assert.ok(metaRes.idPrefixes.includes('sorozatcc:'), 'meta prefixes');
  assert.ok(streamRes.idPrefixes.includes('sorozatcc:'), 'stream prefixes');
});

(async () => {
  // meta.js sorozatcc branch + cache-collision test with a stubbed module.
  const sorozatccPath = require.resolve('../src/scrapers/sorozatcc');
  const realModule = require.cache[sorozatccPath];
  const calls = [];
  require.cache[sorozatccPath] = {
    exports: {
      parseSorozatCcId: (id) => null,
      getSorozatCcTitle: () => '',
      getSorozatCcSeriesEpisodes: async (id) => {
        calls.push(id);
        const sid = String(id).split(':')[2];
        return { id: `sorozatcc:series:${sid}`, name: `Show ${sid}`, seasons: {}, complete: true };
      },
    },
  };
  try {
    delete require.cache[require.resolve('../src/utils/meta')];
    const { getSeriesEpisodes } = require('../src/utils/meta');
    const a = await getSeriesEpisodes('sorozatcc:series:79:south-park');
    const b = await getSeriesEpisodes('sorozatcc:series:368:rick-es-morty');
    const a2 = await getSeriesEpisodes('sorozatcc:series:79:south-park:29:1:South%20Park');
    assert.strictEqual(a.name, 'Show 79');
    assert.strictEqual(b.name, 'Show 368', 'distinct series do not collide');
    assert.strictEqual(a2.name, 'Show 79', 'episode-form id hits the same series cache');
    assert.strictEqual(calls.length, 2, 'one crawl per distinct series');
    passed++; console.log('  ✅ meta.js: sorozatcc branch + per-series cache keys (no collision)');
  } catch (e) {
    console.error(`  ❌ meta.js cache-key test: ${e.message}`); process.exitCode = 1;
  } finally {
    if (realModule) require.cache[sorozatccPath] = realModule;
    else delete require.cache[sorozatccPath];
  }

  for (const [name, fn] of asyncChecks) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
  }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
