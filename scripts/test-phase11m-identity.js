#!/usr/bin/env node
// Phase 11M Batch 1 — content identity hardening regressions.
// Offline, deterministic. Covers: TMDB plain-title candidate picking
// (no blind results[0]), guess completeness/cache classification,
// series IMDb page validation + Season-0 handling, NetMozi pickLoader
// fail-closed, episode cache keys, meta cache clearing, and source
// pins for the removed fabrication fallbacks (MediaKlikk episode-1
// substitution, NetMozi TVMaze deletion/synthesis).
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}

const meta = require('../src/utils/meta');
const hooks = meta.__metaTestHooks;
const { checkPageMetadata } = require('../src/scrapers/videa');
const netmozi = require('../src/scrapers/netmozi');
const { parseSorozatokEpisodeNums } = require('../src/scrapers/sorozatok_net');

// ---- TMDB plain-title candidate picking ----
check('tmdb pick: Hungarian title exact match on results[0]', () => {
  const r = [{ title: 'A vad robot', original_title: 'The Wild Robot', id: 1 }];
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'A vad robot', 'movie').id, 1);
});
check('tmdb pick: article-less raw title matches HU title with article', () => {
  const r = [{ title: 'A vad robot', original_title: 'The Wild Robot', id: 7 }];
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'Vad robot', 'movie').id, 7);
});
check('tmdb pick: English raw title matches original_title', () => {
  const r = [{ title: 'A vad robot', original_title: 'The Wild Robot', id: 7 }];
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'The Wild Robot', 'movie').id, 7);
});
check('tmdb pick: diacritic-less raw title matches accented HU title', () => {
  const r = [{ title: 'Állatfarm', original_title: 'Animal Farm', id: 3 }];
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'Allatfarm', 'movie').id, 3);
});
check('tmdb pick: second result wins when first is a different work (remake/popularity trap)', () => {
  const r = [
    { title: 'Homokvihar', original_title: 'Sandstorm', id: 100, release_date: '1984-01-01' },
    { title: 'Dűne', original_title: 'Dune', id: 200, release_date: '2021-01-01' }
  ];
  // Raw HU title only matches result[1] by its localized title;
  // popularity-first result[0] is a different work entirely.
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'Dűne', 'movie').id, 200);
});
check('tmdb pick: no title agreement -> null (never blind results[0])', () => {
  const r = [{ title: 'Avatar', original_title: 'Avatar', id: 1 }];
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'Egy teljesen mas film', 'movie'), null);
});
check('tmdb pick: media_type mismatch skipped on multi search', () => {
  const r = [{ title: 'Same Name', media_type: 'tv', id: 5 }, { title: 'Same Name', media_type: 'movie', id: 6 }];
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(r, 'Same Name', 'movie').id, 6);
});
check('tmdb pick: empty results -> null', () => {
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate([], 'X', 'movie'), null);
  assert.strictEqual(hooks.pickTmdbPlainTitleCandidate(null, 'X', 'movie'), null);
});

// ---- completeness / guessed-title caching ----
check('completeness: complete:false is never complete (10m partial TTL path)', () => {
  assert.strictEqual(hooks.isCompleteMediaMeta({ englishTitle: 'Guess', hungarianTitle: 'Guess', complete: false }), false);
});
check('completeness: unflagged real title stays complete', () => {
  assert.strictEqual(hooks.isCompleteMediaMeta({ englishTitle: 'Real', hungarianTitle: 'Real' }), true);
});
check('completeness: MediaKlikk Videó placeholder is incomplete', () => {
  assert.strictEqual(hooks.isCompleteMediaMeta({ englishTitle: 'MédiaKlikk Videó', hungarianTitle: 'MédiaKlikk Videó' }), false);
});
check('cacheMediaMetaResult: guessed result does not block a later complete one', () => {
  hooks.cache.clear();
  hooks.cacheMediaMetaResult('k1', { englishTitle: 'Valami', hungarianTitle: 'Valami', complete: false });
  hooks.cacheMediaMetaResult('k1', { englishTitle: 'Valami', hungarianTitle: 'Valami' });
  assert.ok(hooks.cache.has('k1'));
  hooks.cache.clear();
});

// ---- seriesEpisodesCacheKey (Agent F D3) ----
check('episode cache key: tmdb:<id> keys on numeric id, not shared prefix', () => {
  assert.strictEqual(hooks.seriesEpisodesCacheKey('tmdb:123'), 'tmdb:123');
  assert.strictEqual(hooks.seriesEpisodesCacheKey('tmdb:123:1:1'), 'tmdb:123');
  assert.strictEqual(hooks.seriesEpisodesCacheKey('tt999:2:3'), 'tt999');
  assert.notStrictEqual(hooks.seriesEpisodesCacheKey('tmdb:123'), hooks.seriesEpisodesCacheKey('tmdb:456'));
});

// ---- clearMetaCaches (Agent F D1) ----
check('clearMetaCaches empties meta + series episode caches', () => {
  hooks.cache.set('a', { englishTitle: 'X' });
  hooks.seriesCache.set('tt1', { seasons: {} });
  assert.ok(hooks.cache.has('a') && hooks.seriesCache.has('tt1'));
  meta.clearMetaCaches();
  assert.ok(!hooks.cache.has('a') && !hooks.seriesCache.has('tt1'));
});

// ---- checkPageMetadata: series IMDb + Season 0 ----
const seriesMeta = { type: 'series', season: 2, episode: 3, imdbId: 'tt1111111', year: '2020' };
check('pageMeta: series page with matching IMDb is verified', () => {
  const html = '<a href="https://www.imdb.com/title/tt1111111/">x</a>';
  const r = checkPageMetadata(html, seriesMeta);
  assert.strictEqual(r.match, true); assert.strictEqual(r.verified, true); assert.strictEqual(r.reason, 'imdb');
});
check('pageMeta: series page with different IMDb hard-rejects (wrong series)', () => {
  const html = '<a href="https://www.imdb.com/title/tt2222222/">x</a>';
  const r = checkPageMetadata(html, seriesMeta);
  assert.strictEqual(r.match, false); assert.strictEqual(r.reason, 'imdb_mismatch');
});
check('pageMeta: series page without any IMDb link passes unverified (no false negative)', () => {
  const r = checkPageMetadata('<html>no links</html>', seriesMeta);
  assert.strictEqual(r.match, true); assert.strictEqual(r.verified, false);
});
check('pageMeta: Season 0 specials are series — year branch does not run against first-air year', () => {
  const s0 = { type: 'series', season: 0, episode: 1, imdbId: 'tt3333333', year: '2019' };
  const html = '<span class="year">2024</span>';
  const r = checkPageMetadata(html, s0);
  assert.strictEqual(r.match, true); assert.strictEqual(r.verified, false);
});
check('pageMeta: movie year mismatch still hard-rejects (regression guard)', () => {
  const m = { type: 'movie', imdbId: 'tt4444444', year: '2001' };
  const html = '<span class="year">1990</span>';
  const r = checkPageMetadata(html, m);
  assert.strictEqual(r.match, false); assert.strictEqual(r.reason, 'year_mismatch');
});

// ---- NetMozi pickLoader fail-closed ----
check('pickLoader: exact S/E match returned', () => {
  const loaders = [{ season: 1, episode: 1, token: 'a' }, { season: 1, episode: 2, token: 'b' }];
  assert.strictEqual(netmozi.pickLoader(loaders, 1, 2).token, 'b');
});
check('pickLoader: requested S/E with no exact loader -> null (no loaders[0] substitution)', () => {
  const loaders = [{ season: 1, episode: 1, token: 'a' }];
  assert.strictEqual(netmozi.pickLoader(loaders, 2, 5), null);
});
check('pickLoader: movie request (no S/E) still falls back to first loader', () => {
  const loaders = [{ season: null, episode: null, token: 'm' }];
  assert.strictEqual(netmozi.pickLoader(loaders, null, null).token, 'm');
});

// ---- sorozatok anchored flags ----
check('sorozatok parse: anchored SxE form flagged anchored', () => {
  const r = parseSorozatokEpisodeNums('Some Show S02E05');
  assert.deepStrictEqual([r.season, r.episode, r.anchored], [2, 5, true]);
});
check('sorozatok parse: bare numbers flagged unanchored', () => {
  const r = parseSorozatokEpisodeNums('Some Show 2 5');
  assert.strictEqual(r.anchored, false);
});

// ---- source pins: fabrication paths removed ----
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
check('mediaklikk: no episode-1/positional substitution remains in fast paths', () => {
  const src = read('src/scrapers/mediaklikk.js');
  assert.ok(!src.includes('sList[epNum - 1]'), 'positional fallback present');
  assert.ok(!src.includes('|| sList[0]'), 'episode-1 substitution present');
  assert.ok(!src.includes("progData.seasons['1']"), 'season-1 fallback present in fast path');
});
check('netmozi: TVMaze no longer deletes parsed structure or synthesizes ranges/S1E1', () => {
  const src = read('src/scrapers/netmozi.js');
  assert.ok(!src.includes('delete seasonsMapSets['), 'parsed-structure deletion present');
  assert.ok(!src.includes('Math.max(maxE, 10)'), 'global-max synthesis present');
  assert.ok(src.includes('tvMazeSupplemented'), 'supplement provenance flag missing');
});
check('meta: resolvePlainTitleViaTmdb no longer fabricates episodeTitle', () => {
  const src = read('src/utils/meta.js');
  assert.ok(!src.includes("`${eNum}. Rész`"), 'fabricated episodeTitle present');
  assert.ok(src.includes('pickTmdbPlainTitleCandidate(data.results'), 'candidate picker not wired');
});

console.log(`\nphase11m-identity: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
