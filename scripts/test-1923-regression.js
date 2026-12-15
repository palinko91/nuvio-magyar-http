/**
 * 1923 regression tests (fully offline).
 *
 * 1) Purely numeric Sorozat.cc slugs (series "1923", slug "1923"): the ID
 *    parser must not read the slug as season 1923. Covers the crawl ->
 *    minted episode id -> parse round-trip, the registry tie-break for
 *    small numeric slugs, and legacy season-first ids (no regression).
 * 2) VOE HLS labelling: height comes from the master playlist
 *    RESOLUTION, never an invented 1080p; an MP4 sibling at the same
 *    height must win ordering (covered by equal heights + direct tiebreak).
 * Exit code 0 on success.
 */
'use strict';
const assert = require('node:assert');
const {
  parseSorozatCcId,
  getSorozatCcSeriesEpisodes,
  sorozatccSlugCache,
} = require('../src/scrapers/sorozatcc');
const { parseHlsHeight, probeHlsHeight } = require('../src/utils/crypto_decoders');
const { setSafeFetcherForTests, createFetchBackedFetcher } = require('../src/utils/safeFetch');

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
}
function checkAsync(name, fn) { asyncChecks.push([name, fn]); }

// --- Numeric slug parsing --------------------------------------------------
check('numeric slug series id: 28:1923 is slug, not season 1923', () => {
  const p = parseSorozatCcId('sorozatcc:series:28:1923');
  assert.strictEqual(p.slug, '1923');
  assert.strictEqual(p.season, null);
});
check('numeric slug episode id round-trips season/episode/title', () => {
  const p = parseSorozatCcId('sorozatcc:series:28:1923:2:1:1923');
  assert.deepStrictEqual(
    { slug: p.slug, season: p.season, episode: p.episode, title: p.title },
    { slug: '1923', season: 2, episode: 1, title: '1923' });
});
check('legacy season-first id still parses (South Park shape)', () => {
  const p = parseSorozatCcId('sorozatcc:series:79:29:1:South%20Park');
  assert.strictEqual(p.season, 29);
  assert.strictEqual(p.episode, 1);
  assert.strictEqual(p.title, 'South Park');
  assert.strictEqual(p.slug, '');
});
check('small numeric slug resolves via slug registry', () => {
  sorozatccSlugCache.set('555', '24');
  const bare = parseSorozatCcId('sorozatcc:series:555:24');
  assert.strictEqual(bare.slug, '24');
  assert.strictEqual(bare.season, null);
  const ep = parseSorozatCcId('sorozatcc:series:555:24:3:2:Ep');
  assert.deepStrictEqual(
    { slug: ep.slug, season: ep.season, episode: ep.episode },
    { slug: '24', season: 3, episode: 2 });
});
check('non-numeric slug ids unaffected', () => {
  const p = parseSorozatCcId('sorozatcc:series:79:south-park:29:1:South%20Park');
  assert.deepStrictEqual(
    { slug: p.slug, season: p.season, episode: p.episode },
    { slug: 'south-park', season: 29, episode: 1 });
});

// --- Crawl with numeric slug ----------------------------------------------
function navHtml(seriesId, slug, seasons) {
  return seasons.map(n =>
    `<a href="https://sorozat.cc/sorozat/${seriesId}/${slug}/evad/${n}">${n}. évad (2)</a>`).join('\n');
}
function getLinksRows(seriesId, eps) {
  return eps.map(e =>
    `<tr id="episode-${e.epId}"><td><button wire:click="getLinks(${e.ep},${e.epId},${seriesId})">Megnyitás</button>` +
    `<button wire:click="getLinks(${e.ep},${e.epId},${seriesId})">Megnyitás</button></td></tr>`).join('\n');
}
function seasonPage({ seriesId, slug, title, season, nav, rowsHtml }) {
  return '<html><head><title>' + title + ' – ' + season + '. évad | Sorozat.cc</title></head><body><h1>' +
    title + ' — ' + season + '. évad</h1>' + navHtml(seriesId, slug, nav) +
    '<table>' + rowsHtml + '</table></body></html>';
}
checkAsync('crawl of numeric-slug series finds S1+S2 and every minted id parses back', async () => {
  const pages = {
    1: { status: 200, html: seasonPage({ seriesId: 28, slug: '1923', title: '1923', season: 1, nav: [1, 2], rowsHtml: getLinksRows(28, [{ ep: 1, epId: 344 }, { ep: 2, epId: 345 }]) }) },
    2: { status: 200, html: seasonPage({ seriesId: 28, slug: '1923', title: '1923', season: 2, nav: [1, 2], rowsHtml: getLinksRows(28, [{ ep: 1, epId: 77074 }]) }) },
  };
  const fetchRaw = async (sid, slug, season) => pages[season] || { status: 404, html: null };
  const res = await getSorozatCcSeriesEpisodes('sorozatcc:series:28:1923', { fetchRaw, fetchSeriesHtml: async () => null });
  assert.ok(res, 'crawl result');
  assert.strictEqual(res.complete, true);
  const videos = Object.values(res.seasons || {}).flat();
  const bySeason = {};
  for (const v of videos) (bySeason[v.season] = bySeason[v.season] || []).push(v);
  assert.deepStrictEqual(Object.keys(bySeason).sort(), ['1', '2']);
  assert.strictEqual(bySeason[2].length, 1);
  for (const v of videos) {
    const p = parseSorozatCcId(v.id);
    assert.strictEqual(p.slug, '1923', `slug for ${v.id}`);
    assert.strictEqual(p.season, v.season, `season for ${v.id}`);
    assert.strictEqual(p.episode, v.episode, `episode for ${v.id}`);
  }
});

// --- VOE HLS height ---------------------------------------------------------
const MASTER = [
  '#EXTM3U', '#EXT-X-VERSION:6',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",URI="index-a1.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1172410,RESOLUTION=720x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="audio0"',
  'index-v1.m3u8',
  '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=20688,RESOLUTION=720x360,URI="iframes.m3u8"',
].join('\n');
check('parseHlsHeight reads master RESOLUTION (720x360 -> 360, not invented 1080)', () => {
  assert.strictEqual(parseHlsHeight(MASTER), 360);
});
check('parseHlsHeight takes the max variant and 0 for media playlists', () => {
  assert.strictEqual(parseHlsHeight(MASTER + '\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nx.m3u8'), 720);
  assert.strictEqual(parseHlsHeight('#EXTM3U\n#EXTINF:12.0,\nseg.m4s'), 0);
  assert.strictEqual(parseHlsHeight(''), 0);
});
checkAsync('probeHlsHeight fetches and parses; failures yield 0 (unverified)', async () => {
  const realFetch = global.fetch;
  // Phase 11I: probeHlsHeight migrated to safeFetchText — inject the
  // fetch-backed test fetcher delegating to the current global stub.
  setSafeFetcherForTests(createFetchBackedFetcher((...a) => globalThis.fetch(...a)));
  try {
    global.fetch = async () => ({ ok: true, status: 200, text: async () => MASTER, headers: { get: () => null } });
    assert.strictEqual(await probeHlsHeight('https://cdn.example/master.m3u8'), 360);
    global.fetch = async () => ({ ok: false, status: 503, text: async () => '', headers: { get: () => null } });
    assert.strictEqual(await probeHlsHeight('https://cdn.example/master.m3u8'), 0);
    global.fetch = async () => { throw new Error('down'); };
    assert.strictEqual(await probeHlsHeight('https://cdn.example/master.m3u8'), 0);
  } finally { global.fetch = realFetch; setSafeFetcherForTests(null); }
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
  }
  console.log(`\n${process.exitCode ? 'FAILED' : '🎉'} ${passed} checks passed`);
})();
