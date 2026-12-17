/**
 * Phase 12 — general episode-discovery reliability (fully offline).
 *
 * Generic synthetic fixtures only (no real series ids/titles as
 * implementation inputs): three structurally different site shapes —
 *   A. Sorozat.cc-style Livewire rows + direct-link tables
 *   B. Videa-style title-pattern candidates (shared matchesEpisode)
 *   C. Sorozatok.net-style indexed episode titles
 * plus the shared episode-evidence model, season-page cache
 * completeness gating, and batched hoster-link attempts (stop on first
 * playable batch; reach links ranked past the first 4; bounded attempts).
 * Exit code 0 on success.
 */
'use strict';
const assert = require('node:assert');

const { evaluateEpisodeMatch, parseEpisodeEvidence, normalizeEpisodeRows, findExplicitEpisodeRow } = require('../src/utils/episodeDiscovery');
const { matchesEpisode } = require('../src/scrapers/videa');
const { parseSorozatokEpisodeNums } = require('../src/scrapers/sorozatok_net');
const {
  parseEpisodeRows, parseDirectLinkTables, selectEpisodeLinks, pickEpisode,
  isCacheableSeasonHtml, resolveLinkTargetsInBatches, getSorozatCcSeriesEpisodes,
  scrapeSorozatCc, fetchSeasonPageRaw, hasSettledEpisodeEvidence,
} = require('../src/scrapers/sorozatcc');

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
}
function checkAsync(name, fn) { asyncChecks.push([name, fn]); }

// ---------------------------------------------------------------- A core
console.log('Shared episode evidence (structure B/C titles)');

const matchCases = [
  // [title, season, episode, epTitle, expectedMatch, expectedConfidence?]
  ['Generic Show S02E04', 2, 4, '', true, 'explicit'],
  ['Generic Show 2x04', 2, 4, '', true],
  ['Generic Show 2. évad 4. rész', 2, 4, '', true],
  ['Generic Show 2 evad 4 resz', 2, 4, '', true],
  ['Generic Show Season 2 Episode 4', 2, 4, '', true],
  ['Generic Show 4. epizód', 1, 4, '', true],
  ['Generic Show 4 epizod', 1, 4, '', true],
  // Bare episode number carries no season evidence for season > 1 / 0.
  ['Generic Show 4. rész', 2, 4, '', false],
  ['Generic Show 4. rész', 0, 4, '', false],
  // Wrong season / wrong episode are rejected even with a matching title.
  ['Generic Show S01E04', 2, 4, '', false],
  ['Generic Show 2. évad 5. rész', 2, 4, '', false],
  ['Generic Show 99. rész Pilot', 1, 4, 'Pilot', false],
  // Episode-title evidence (translated/original) rescues season context.
  ['Generic Show Pilot', 2, 4, 'Pilot', true, 'title'],
  ['Generic Show A csendes éj', 2, 4, 'A csendes ej', true],
  ['Generic Show S00E04', 0, 4, '', true],
  ['Generic Show S01E04', 0, 4, '', false],
  // Resolution-shaped NxM must not masquerade as episode numbering.
  ['Generic Show 1920x1080 4. rész', 1, 4, '', true],
  ['Generic Show 1920x1080', 1, 7, '', false],
  // No positive evidence: unknown stays unknown, never default-accepted.
  ['Generic Show some title', 1, 7, '', false],
  ['Generic Show', 2, 4, '', false],
  // Season-only requests accept unless contradicted.
  ['Generic Show 2. évad', 2, null, '', true],
  ['Generic Show 3. évad 1. rész', 2, null, '', false],
  ['Generic Show S03E02', null, null, '', true],
];
for (const [title, s, e, epT, exp, conf] of matchCases) {
  check(`matchesEpisode(${JSON.stringify(title)},${s},${e})=${exp}`, () => {
    assert.strictEqual(matchesEpisode(title, s, e, epT), exp);
    if (conf) assert.strictEqual(evaluateEpisodeMatch(title, { season: s, episode: e, episodeTitle: epT }).confidence, conf);
  });
}

check('evidence: resolution is not numbering', () => {
  assert.deepStrictEqual(parseEpisodeEvidence('Show 1920x1080'), { season: null, episode: null, evidence: 'none' });
  assert.strictEqual(parseEpisodeEvidence('Show S02E04').evidence, 'se');
  assert.strictEqual(parseEpisodeEvidence('Show 2. évad 4. rész').evidence, 'labelled');
  assert.strictEqual(parseEpisodeEvidence('Show 4. rész').evidence, 'episode-only');
});

check('sorozatok.net anchored vs demoted fallback', () => {
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show S02E04 2020'), { season: 2, episode: 4, anchored: true });
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show 2 evad 4 resz'), { season: 2, episode: 4, anchored: true });
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show 2 4'), { season: 2, episode: 4, anchored: false });
  assert.strictEqual(parseSorozatokEpisodeNums('Show no numbers'), null);
  // A resolution must not become an anchored season/episode pair.
  const r = parseSorozatokEpisodeNums('Show 1920x1080');
  assert.ok(!r || r.anchored === false, 'resolution not anchored');
});

// ---------------------------------------------------------- row normalizer
console.log('Episode-row normalization');

check('normalize: dedupe by epId, conflicts surfaced, sorted, unknown kept last', () => {
  const { rows, conflicts } = normalizeEpisodeRows([
    { ep: 2, epId: '102' },
    { ep: 1, epId: '101' },
    { ep: 1, epId: '101' },
    { ep: 1, epId: '201' },
    { epId: '300' },
  ]);
  assert.deepStrictEqual(rows.map(r => r.episode), [1, 1, 2, null]);
  assert.deepStrictEqual(conflicts, [{ episode: 1, epIds: ['101', '201'] }]);
  assert.strictEqual(rows[3].evidence, 'unknown');
});

check('findExplicitEpisodeRow: exact only, never positional', () => {
  const rows = [{ epId: 'a' }, { ep: 3, epId: 'c' }, { ep: 2, epId: 'b' }];
  assert.strictEqual(findExplicitEpisodeRow(rows, 2).epId, 'b');
  assert.strictEqual(findExplicitEpisodeRow(rows, 1), null, 'first row is not assumed E1');
  assert.strictEqual(findExplicitEpisodeRow(rows, 'x'), null);
});

// ------------------------------------------- structure A: Sorozat.cc rows
console.log('Sorozat.cc-shaped rows + link association');

function seasonHtmlWithRows(eps) {
  return '<table>' + eps.map(e =>
    `<tr id="episode-${e.epId}"><td><button wire:click="getLinks(${e.ep},${e.epId},77)">x</button></td></tr>`).join('') + '</table>';
}

check('getLinks rows: explicit numbers, missing episode stays missing', () => {
  const rows = parseEpisodeRows(seasonHtmlWithRows([{ ep: 1, epId: 11 }, { ep: 3, epId: 13 }]));
  assert.deepStrictEqual(rows.map(r => r.ep), [1, 3]);
  assert.strictEqual(pickEpisode(rows, 3).epId, '13');
  assert.strictEqual(pickEpisode(rows, 2), null, 'gap is not filled positionally');
});

check('link tables: links under the wrong episode are never attributed', () => {
  const html =
    '<table><tr id="episode-links-3"><tbody>' +
    '<tr><td><a href="https://host3.example/v">M</a></td><td>host3</td><td>HD</td><td>Magyar szinkron</td></tr>' +
    '</tbody></table>' +
    '<table><tr id="episode-links-4"><tbody>' +
    '<tr><td><a href="https://host4.example/v">M</a></td><td>host4</td><td>HD</td><td>Magyar szinkron</td></tr>' +
    '</tbody></table>';
  const tables = parseDirectLinkTables(html);
  assert.deepStrictEqual(tables.map(t => t.ep), [3, 4]);
  const sel4 = selectEpisodeLinks([], tables, 4, 10);
  assert.deepStrictEqual(sel4.map(t => t.url), ['https://host4.example/v']);
});

// ------------------------------------------------- cache completeness gate
console.log('Season-page cache completeness');

check('marker-less 200 page is not a complete-season snapshot', () => {
  assert.strictEqual(isCacheableSeasonHtml('<html><body>partial</body></html>'), false);
  assert.strictEqual(isCacheableSeasonHtml(''), false);
  assert.strictEqual(isCacheableSeasonHtml(null), false);
  assert.strictEqual(isCacheableSeasonHtml(seasonHtmlWithRows([{ ep: 1, epId: 11 }])), true);
  assert.strictEqual(isCacheableSeasonHtml('<table><tr id="episode-11"><td>1. rész</td></tr></table>'), true);
});

// ------------------------------------------------------- batched attempts
console.log('Batched hoster-link attempts');

function mkTargets(n) {
  return Array.from({ length: n }, (_, i) => ({ kind: 'direct', url: `https://h${i}.example/v`, host: `h${i}.example`, lang: 'Magyar szinkron' }));
}

checkAsync('stop at first playable batch: later links never attempted', async () => {
  const calls = [];
  const res = await resolveLinkTargetsInBatches(mkTargets(6), async (t) => {
    calls.push(t.url);
    return t.url.includes('h0') ? [{ url: 'stream-0' }] : [];
  }, { batchSize: 2, maxAttempts: 10 });
  assert.deepStrictEqual(calls, ['https://h0.example/v', 'https://h1.example/v'], 'only first batch attempted');
  assert.strictEqual(res.attempted, 2);
  assert.strictEqual(res.batches.length, 1);
  assert.strictEqual(res.stoppedEarly, true);
});

checkAsync('links ranked past the first 4 are reached when early links fail', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(8), async (t) =>
    (t.url.includes('h5') ? [{ url: 'stream-5' }] : []), { batchSize: 2, maxAttempts: 10 });
  assert.strictEqual(res.attempted, 6, 'attempted through the 6th link (old cap was 4)');
  assert.deepStrictEqual(res.batches.map(b => b.list[0].url), ['stream-5']);
});

checkAsync('attempts are bounded when everything fails', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(20), async () => [], { batchSize: 2, maxAttempts: 10 });
  assert.strictEqual(res.attempted, 10);
  assert.strictEqual(res.batches.length, 0);
});

checkAsync('aborted signal stops before any attempt (timeout != empty)', async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  let called = 0;
  const res = await resolveLinkTargetsInBatches(mkTargets(4), async () => { called++; return [{ url: 'x' }]; }, { signal: ctrl.signal });
  assert.strictEqual(called, 0);
  assert.strictEqual(res.stoppedEarly, true);
  assert.strictEqual(res.batches.length, 0);
});

checkAsync('resolver exceptions count as failed attempts, never throw', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(4), async (t) => {
    if (t.url.includes('h0')) throw new Error('boom');
    return [{ url: 'ok' }];
  }, { batchSize: 1, maxAttempts: 10 });
  assert.deepStrictEqual(res.batches.map(b => b.list[0].url), ['ok']);
});

// --------------------------------------------- partial season crawl (A)
console.log('Partial season crawl completeness');

checkAsync('incomplete season fetch: partial result flagged, not complete-empty', async () => {
  const page = (s) => `<html><body><h1>Generic Show — ${s}. évad</h1>` +
    `<a href="/sorozat/77/generic-show/evad/${s}">nav</a>` +
    seasonHtmlWithRows([{ ep: 1, epId: 100 + s }]) + '</body></html>';
  const pages = { 1: page(1), 2: '<html><body>truncated</body></html>' };
  const fetchRaw = async (sid, slug, s) => (pages[s] ? { status: 200, html: pages[s] } : { status: 404, html: null });
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:77:generic-show', { fetchRaw, fetchSeriesHtml: async () => null });
  assert.ok(d.seasons['1'], 'good season present');
  assert.strictEqual(d.seasons['2'], undefined, 'incomplete season absent, not invented');
  assert.strictEqual(d.complete, false);
  assert.ok(d.failedSeasons.some(f => f.season === 2), 'failure recorded per season');
});


// ------------------------------------------- Phase 12 adversarial pins (A/E)
console.log('Adversarial pins: contradictions, season-only, inflections, reasons');

check('labelled season contradiction beats matching SxE token', () => {
  assert.strictEqual(matchesEpisode('Show 3. évad S02E04', 2, 4, ''), false);
  assert.strictEqual(matchesEpisode('Show 3. évad 2x04', 2, 4, ''), false);
  assert.strictEqual(evaluateEpisodeMatch('Show 3. évad S02E04', { season: 2, episode: 4 }).reason, 'season-contradiction');
});

check('season-only request rejects episode-specific titles (HEAD semantics)', () => {
  assert.strictEqual(matchesEpisode('Show S02E05', 2, null, ''), false);
  assert.strictEqual(matchesEpisode('Show 2. évad 5. rész', 2, null, ''), false);
  assert.strictEqual(matchesEpisode('Show 5. rész', 1, null, ''), false);
  assert.strictEqual(matchesEpisode('Show 2. évad', 2, null, ''), true);
});

check('Hungarian inflections: évadban / részek still parse', () => {
  assert.strictEqual(matchesEpisode('Show 2. évadban 4. rész', 2, 4, ''), true);
  assert.strictEqual(matchesEpisode('Show 2. évad 4. részek', 2, 4, ''), true);
});

check('normalizer never promotes null/unknown to explicit E0', () => {
  const { rows } = normalizeEpisodeRows([{ ep: null, epId: '9' }, { ep: 1, epId: '8', evidence: 'inferred' }]);
  assert.strictEqual(rows.find(r => r.epId === '9').episode, null);
  assert.strictEqual(findExplicitEpisodeRow(rows, 0), null);
  assert.strictEqual(findExplicitEpisodeRow(rows, 1), null, 'inferred evidence is not explicit');
});

check('wide SxE episode and empty-string request fields', () => {
  assert.strictEqual(matchesEpisode('Show S02E1000', 2, 1000, ''), true);
  assert.strictEqual(matchesEpisode('Show anything', '', '', ''), true, 'empty means not requested');
});

check('reason vocabulary is stable', () => {
  const R = (t, o) => evaluateEpisodeMatch(t, o).reason;
  assert.strictEqual(R('Show S01E04', { season: 2, episode: 4 }), 'season-contradiction');
  assert.strictEqual(R('Show S02E05', { season: 2, episode: 4 }), 'episode-contradiction');
  assert.strictEqual(R('Show 4. rész', { season: 2, episode: 4 }), 'missing-season-evidence');
  assert.strictEqual(R('Show bare', { season: 1, episode: 4 }), 'no-episode-evidence');
  assert.strictEqual(R('Show 2. évad', { season: 2, episode: null }), 'season-only');
  assert.strictEqual(R('Show Pilot', { season: 2, episode: 4, episodeTitle: 'Pilot' }), 'episode-title');
});

check('sorozatok resolution cases pinned exactly (demoted, never anchored)', () => {
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show 1920x1080'), { season: 1920, episode: 1080, anchored: false });
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show 1920x1080 4. rész'), { season: null, episode: 4, anchored: false });
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show 2 x 04'), { season: 2, episode: 4, anchored: true });
  assert.deepStrictEqual(parseSorozatokEpisodeNums('ShowS02E04'), { season: 2, episode: 4, anchored: true });
});

check('documented limitations: multi-part ranges and absolute numbering reject', () => {
  // First-numbering-wins semantics: a range title matches only its first
  // episode token today; ranges are NOT silently accepted for part 2.
  assert.strictEqual(matchesEpisode('Show S01E01-E02', 1, 2, ''), false);
  assert.strictEqual(matchesEpisode('Show S01E01-E02', 1, 1, ''), true);
  // No absolute→season/episode mapping exists; an absolute number must
  // not be accepted as a season-local episode (contradiction wins).
  assert.strictEqual(matchesEpisode('Show 150. rész Pilot', 2, 10, 'Pilot'), false);
});

check('pickEpisode pins full row shape and dedupe-before-match', () => {
  const rows = parseEpisodeRows(seasonHtmlWithRows([{ ep: 1, epId: 501 }, { ep: 3, epId: 503 }]));
  assert.deepStrictEqual(pickEpisode(rows, 3), { ep: 3, epId: '503', seriesId: '77' });
  const dupId = [{ ep: 1, epId: 'a', seriesId: '77' }, { ep: 2, epId: 'a', seriesId: '77' }];
  assert.strictEqual(pickEpisode(dupId, 2), null, 'first row consumes the shared epId');
});

checkAsync('batcher: abort mid-batch keeps settled sibling results', async () => {
  const ctrl = new AbortController();
  const hang = new Promise(() => {});
  const timer = setTimeout(() => ctrl.abort(), 15);
  const res = await resolveLinkTargetsInBatches(mkTargets(2), async (t) => {
    if (t.url.includes('h1')) return hang;
    return [{ url: 'stream-0' }];
  }, { batchSize: 2, maxAttempts: 10, signal: ctrl.signal });
  clearTimeout(timer);
  assert.strictEqual(res.aborted, true);
  assert.deepStrictEqual(res.batches.map(b => b.list[0].url), ['stream-0']);
});

checkAsync('evidence predicate: only finalized strong HU settles', async () => {
  const fin = (raw, lang) => [{ list: [raw], lang }];
  assert.strictEqual(hasSettledEpisodeEvidence(fin({ url: 'u', huEvidence: 'en', height: 1080 }, 'Magyar szinkron'), 'X S1E1'), false, 'en beats row hint');
  assert.strictEqual(hasSettledEpisodeEvidence(fin({ url: '' }, 'Magyar szinkron'), 'X S1E1'), false, 'empty url finalizes to null');
  assert.strictEqual(hasSettledEpisodeEvidence(fin({ url: 'u', huEvidence: 'pts', height: 480 }, ''), 'X S1E1'), false, 'known low height does not settle');
  assert.strictEqual(hasSettledEpisodeEvidence(fin({ url: 'u', huEvidence: 'pts', height: 1080 }, ''), 'X S1E1'), true);
  assert.strictEqual(hasSettledEpisodeEvidence(fin({ url: 'u', height: 1080 }, 'Magyar szinkron'), 'X S1E1'), false, 'site dub row alone does not settle (Phase 12A)');
});

checkAsync('season cache: marker-less page short-cached, force bypasses', async () => {
  let calls = 0;
  const cf = async () => { calls++; return { status: 200, text: '<html><body>empty season</body></html>', headers: {} }; };
  const a = await fetchSeasonPageRaw(424242, 'generic-show', 9, { cfRequestFn: cf });
  assert.strictEqual(a.status, 200);
  const b = await fetchSeasonPageRaw(424242, 'generic-show', 9, { cfRequestFn: cf });
  assert.strictEqual(calls, 1, 'second call served from short cache');
  assert.strictEqual(b.html, a.html);
  await fetchSeasonPageRaw(424242, 'generic-show', 9, { cfRequestFn: cf, force: true });
  assert.strictEqual(calls, 2, 'force refetches');
});

// ------------------------------------------- scrapeSorozatCc integration
console.log('scrapeSorozatCc integration via injected seams (no network)');

function intPage({ imdb = 'tt111', eps = [{ ep: 4, epId: 44 }] } = {}) {
  return '<html><head>' + (imdb ? `<link href="https://www.imdb.com/title/${imdb}/">` : '') + '</head><body>' +
    '<h1>Generic Show <span>— 2. évad</span></h1>' +
    '<table>' + eps.map(e => `<tr id="episode-${e.epId}"><td><button wire:click="getLinks(${e.ep},${e.epId},77)">x</button></td></tr>`).join('') +
    '</table></body></html>';
}
function intLinksHtml(pairs) {
  // pairs: [[url, lang], ...] as one direct table for episode 4
  return '<table><tr id="episode-links-4"><tbody>' + pairs.map(([u, lang], i) =>
    `<tr><td><a href="${u}">M</a></td><td>h${i}</td><td>HD</td><td>${lang}</td></tr>`).join('') + '</tbody></table>';
}
const intMeta = (seams, extra = {}) => ({
  hungarianTitle: 'Generic Show', englishTitle: 'Generic Show', year: 2020,
  season: 2, episode: 4, imdbId: 'tt111', __testSeams: seams, ...extra,
});
const intSearch = async () => [{ seriesId: '77', slug: 'generic-show', title: 'Generic Show', year: '2020', poster: '' }];

checkAsync('integration: IMDb mismatch rejects before any hoster work', async () => {
  let livewireCalls = 0;
  const seams = {
    searchFn: intSearch,
    fetchSeasonPageFn: async () => intPage({ imdb: 'tt999' }),
    livewireFn: async () => { livewireCalls++; return { html: '', snapshot: '{}' }; },
    resolveEmbedFn: async () => [{ url: 'https://cdn.example.com/x.mp4' }],
  };
  const out = await scrapeSorozatCc(intMeta(seams));
  assert.deepStrictEqual(out, []);
  assert.strictEqual(livewireCalls, 0, 'getLinks never called on identity mismatch');
});

checkAsync('integration: matching IMDb + direct links yields finalized stream', async () => {
  const seams = {
    searchFn: intSearch,
    fetchSeasonPageFn: async () => intPage({ imdb: 'tt111' }),
    livewireFn: async () => ({ html: intLinksHtml([['https://cdn.example.com/ep4.mp4', 'Magyar szinkron']]), snapshot: '{}', session: null }),
    resolveEmbedFn: async () => [{ url: 'https://cdn.example.com/ep4.mp4', height: 1080, quality: '1080p', huEvidence: 'pts' }],
  };
  const out = await scrapeSorozatCc(intMeta(seams));
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].url, 'https://cdn.example.com/ep4.mp4');
  assert.strictEqual(out[0].huEvidence, 'pts');
});

checkAsync('integration: truncated first page retries fresh and finds episode', async () => {
  let fetches = 0;
  const seams = {
    searchFn: intSearch,
    fetchSeasonPageFn: async (sid, slug, s, opts) => {
      fetches++;
      return opts && opts.force ? intPage({ imdb: 'tt111' }) : intPage({ imdb: 'tt111', eps: [{ ep: 1, epId: 41 }] });
    },
    livewireFn: async () => ({ html: intLinksHtml([['https://cdn.example.com/ep4.mp4', 'Magyar szinkron']]), snapshot: '{}', session: null }),
    resolveEmbedFn: async () => [{ url: 'https://cdn.example.com/ep4.mp4', height: 1080, quality: '1080p', huEvidence: 'pts' }],
  };
  const out = await scrapeSorozatCc(intMeta(seams));
  assert.ok(fetches >= 2, 'force refetch happened');
  assert.strictEqual(out.length, 1);
});

checkAsync('integration: unfinalizable first batch does not stop the search', async () => {
  const tried = [];
  const seams = {
    searchFn: intSearch,
    fetchSeasonPageFn: async () => intPage({ imdb: 'tt111' }),
    livewireFn: async () => ({ html: intLinksHtml([
      ['https://cdn.example.com/a.mp4', 'Magyar szinkron'],
      ['https://cdn.example.com/b.mp4', 'Magyar szinkron'],
      ['https://cdn.example.com/c.mp4', 'Magyar szinkron'],
    ]), snapshot: '{}', session: null }),
    resolveEmbedFn: async (url) => {
      tried.push(url);
      if (url.includes('/c.')) return [{ url, height: 1080, quality: '1080p', huEvidence: 'pts' }];
      return [{ url: '' }];
    },
  };
  const out = await scrapeSorozatCc(intMeta(seams));
  assert.strictEqual(tried.length, 3, 'third link attempted after empty-url batch');
  assert.deepStrictEqual(out.map(s => s.url), ['https://cdn.example.com/c.mp4']);
});

checkAsync('integration: weak en stream does not suppress later pts stream; dedupe keeps best evidence', async () => {
  const U = 'https://cdn.example.com/shared.mp4';
  const seams = {
    searchFn: intSearch,
    fetchSeasonPageFn: async () => intPage({ imdb: 'tt111' }),
    livewireFn: async () => ({ html: intLinksHtml([
      [U, 'Magyar szinkron'],
      ['https://cdn.example.com/other.mp4', 'Magyar szinkron'],
    ]), snapshot: '{}', session: null }),
    resolveEmbedFn: async (url) => (url === U
      ? [{ url: U, height: 1080, quality: '1080p', huEvidence: 'en' }, { url: U, height: 1080, quality: '1080p', huEvidence: 'pts' }]
      : [{ url: 'https://cdn.example.com/other.mp4', height: 1080, quality: '1080p', huEvidence: 'en' }]),
  };
  const out = await scrapeSorozatCc(intMeta(seams));
  const shared = out.find(s => s.url === U);
  assert.ok(shared, 'shared-url stream present');
  assert.strictEqual(shared.huEvidence, 'pts', 'best-evidence instance wins dedupe');
});

checkAsync('movie guard: no season/episode returns [] with no network seam calls', async () => {
  let calls = 0;
  const seams = { searchFn: async () => { calls++; return []; } };
  const out = await scrapeSorozatCc({ hungarianTitle: 'Generic Show', season: null, episode: null, imdbId: 'tt111', __testSeams: seams });
  assert.deepStrictEqual(out, []);
  assert.strictEqual(calls, 0);
});

checkAsync('crawl probe: nav S1-S2, probe discovers S3, 404 terminates complete', async () => {
  const page = (s) => `<html><body><h1>Generic Show — ${s}. évad</h1>` +
    `<a href="/sorozat/77/generic-show/evad/1">1</a><a href="/sorozat/77/generic-show/evad/2">2</a>` +
    seasonHtmlWithRows([{ ep: 1, epId: 100 + s }]) + '</body></html>';
  const fetchRaw = async (sid, slug, s) => (s <= 3 ? { status: 200, html: page(s) } : { status: 404, html: null });
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:77:generic-show', { fetchRaw, fetchSeriesHtml: async () => null });
  assert.ok(d.seasons['1'] && d.seasons['2'] && d.seasons['3'], 'probe season present');
  assert.ok(d.discoverySources.includes('probe'));
  assert.strictEqual(d.complete, true);
});

checkAsync('crawl dedupe: duplicate episode rows emit one catalog entry', async () => {
  const dup = '<html><body><h1>Generic Show — 1. évad</h1><a href="/sorozat/77/generic-show/evad/1">1</a>' +
    seasonHtmlWithRows([{ ep: 1, epId: 901 }, { ep: 1, epId: 902 }, { ep: 2, epId: 903 }]) + '</body></html>';
  const fetchRaw = async (sid, slug, s) => (s === 1 ? { status: 200, html: dup } : { status: 404, html: null });
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:77:generic-show', { fetchRaw, fetchSeriesHtml: async () => null });
  assert.deepStrictEqual(d.seasons['1'].map(e => e.episode), [1, 2]);
});


(async () => {
  for (const [name, fn] of asyncChecks) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
  }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
