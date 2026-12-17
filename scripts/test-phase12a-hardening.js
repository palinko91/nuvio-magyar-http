/**
 * Phase 12A — discovery hardening (fully offline, deterministic mocks).
 *
 * Covers: season-page completeness classification + cache policy
 * (complete/partial/empty/invalid/failed/aborted, upgrade & no-downgrade,
 * in-flight coalescing), provider-limiter lifecycle for cooperative and
 * non-cooperative resolvers (bounded actual work, late settles discarded,
 * no unhandled rejections), and hoster deadline resilience scenarios.
 * Exit code 0 on success.
 */
'use strict';
const assert = require('node:assert');

const {
  classifySeasonPageHtml, fetchSeasonPageRaw, resolveLinkTargetsInBatches,
  hasSettledEpisodeEvidence, scrapeSorozatCc, getSorozatCcSeriesEpisodes,
} = require('../src/scrapers/sorozatcc');
const { createLimiter } = require('../src/utils/limiter');

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
}
function checkAsync(name, fn) { asyncChecks.push([name, fn]); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function deferred() { let res, rej; const p = new Promise((a, b) => { res = a; rej = b; }); return { p, res, rej }; }

// ------------------------------------------------------- completeness model
console.log('Season completeness classification');

function rowsHtml(eps) {
  return eps.map(e => `<tr id="episode-${e.epId}"><td><button wire:click="getLinks(${e.ep},${e.epId},77)">x</button></td></tr>`).join('');
}
const COMPLETE_PAGE = `<html><body><h1>Generic Show — 2. évad</h1><table>${rowsHtml([{ ep: 1, epId: 1 }, { ep: 4, epId: 4 }])}</table></body></html>`;
const TRUNCATED_PAGE = `<html><body><h1>Generic Show — 2. évad</h1><table>${rowsHtml([{ ep: 1, epId: 1 }, { ep: 4, epId: 4 }])}`;
const EMPTY_PAGE = '<html><body><h1>Generic Show — 9. évad</h1><p>coming soon</p></body></html>';
const CHALLENGE_PAGE = '<html><body><title>Just a moment...</title><div class="cf-challenge">checking</div></body></html>';

check('complete: evidence + closed document + balanced tables', () => {
  assert.deepStrictEqual(classifySeasonPageHtml(COMPLETE_PAGE), { completeness: 'complete', hasEpisodeEvidence: true, closedDocument: true });
});
check('partial: requested episode present but document truncated', () => {
  const c = classifySeasonPageHtml(TRUNCATED_PAGE);
  assert.strictEqual(c.completeness, 'partial');
  assert.strictEqual(c.hasEpisodeEvidence, true);
});
check('partial: unbalanced tables despite closing html', () => {
  const c = classifySeasonPageHtml(COMPLETE_PAGE.replace('</table>', ''));
  assert.strictEqual(c.completeness, 'partial');
});
check('empty: closed document, no episode evidence', () => {
  assert.strictEqual(classifySeasonPageHtml(EMPTY_PAGE).completeness, 'empty');
});
check('invalid: anti-bot challenge page and bare fragments', () => {
  assert.strictEqual(classifySeasonPageHtml(CHALLENGE_PAGE).completeness, 'invalid');
  assert.strictEqual(classifySeasonPageHtml('random fragment').completeness, 'invalid');
  assert.strictEqual(classifySeasonPageHtml('').completeness, 'invalid');
});
check('evidence fragment without document structure is partial, not complete', () => {
  const c = classifySeasonPageHtml(`<table>${rowsHtml([{ ep: 1, epId: 1 }])}</table>`);
  assert.strictEqual(c.completeness, 'partial');
});

// ------------------------------------------------------------- cache policy
console.log('Season cache policy');

let sidCounter = 910000;
function freshSid() { return String(++sidCounter); }
function stubCf(html, counter) {
  return async () => { counter.n++; return { status: 200, text: html, headers: {} }; };
}

checkAsync('partial page cached short; complete upgrade replaces it', async () => {
  const sid = freshSid();
  const cPart = { n: 0 }, cFull = { n: 0 };
  const r1 = await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(TRUNCATED_PAGE, cPart) });
  assert.strictEqual(r1.completeness, 'partial');
  const r2 = await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(COMPLETE_PAGE, cFull) });
  assert.strictEqual(cFull.n, 0, 'second call served from short partial cache');
  assert.strictEqual(r2.completeness, 'partial');
  const r3 = await fetchSeasonPageRaw(sid, 'generic-show', 2, { force: true, cfRequestFn: stubCf(COMPLETE_PAGE, cFull) });
  assert.strictEqual(r3.completeness, 'complete');
  const r4 = await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(TRUNCATED_PAGE, cPart) });
  assert.strictEqual(r4.completeness, 'complete', 'upgraded entry served');
  assert.strictEqual(r4.html, COMPLETE_PAGE);
});

checkAsync('fresh complete snapshot is never downgraded by a weaker refetch', async () => {
  const sid = freshSid();
  const c = { n: 0 };
  await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(COMPLETE_PAGE, c) });
  const forced = await fetchSeasonPageRaw(sid, 'generic-show', 2, { force: true, cfRequestFn: stubCf(TRUNCATED_PAGE, c) });
  assert.strictEqual(forced.completeness, 'partial', 'caller sees the partial classification');
  const after = await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(TRUNCATED_PAGE, c) });
  assert.strictEqual(after.completeness, 'complete', 'cached complete snapshot retained');
  assert.strictEqual(after.html, COMPLETE_PAGE);
});

checkAsync('invalid and aborted fetches are never cached', async () => {
  const sid = freshSid();
  const c = { n: 0 };
  await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(CHALLENGE_PAGE, c) });
  await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(CHALLENGE_PAGE, c) });
  assert.strictEqual(c.n, 2, 'invalid page refetched, not cached');

  const sid2 = freshSid();
  const ctrl = new AbortController();
  let n = 0;
  const cfAbort = async () => { n++; ctrl.abort(); return { status: 200, text: COMPLETE_PAGE, headers: {} }; };
  const r = await fetchSeasonPageRaw(sid2, 'generic-show', 2, { signal: ctrl.signal, cfRequestFn: cfAbort });
  assert.strictEqual(r.completeness, 'aborted');
  const c2 = { n: 0 };
  const r2 = await fetchSeasonPageRaw(sid2, 'generic-show', 2, { cfRequestFn: stubCf(COMPLETE_PAGE, c2) });
  // Phase 12A coalescing: the shared fetch is decoupled from any single
  // caller's signal, so it completes and populates the cache for future
  // callers even though the aborted caller itself received 'aborted'.
  assert.strictEqual(r2.completeness, 'complete');
  assert.strictEqual(r2.html, COMPLETE_PAGE);
});

checkAsync('failed fetch (non-200) is not cached as a result', async () => {
  const sid = freshSid();
  let n = 0;
  const cf404 = async () => { n++; return { status: 404, text: '', headers: {} }; };
  const r1 = await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: cf404 });
  assert.strictEqual(r1.completeness, 'failed');
  await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: cf404 });
  assert.strictEqual(n, 2);
});

checkAsync('concurrent season fetches coalesce to one network call', async () => {
  const sid = freshSid();
  let n = 0;
  const cf = async () => { n++; await sleep(20); return { status: 200, text: COMPLETE_PAGE, headers: {} }; };
  const rs = await Promise.all([1, 2, 3].map(() => fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: cf })));
  assert.strictEqual(n, 1, 'one fetch for three concurrent callers');
  assert.ok(rs.every(r => r.html === COMPLETE_PAGE && r.completeness === 'complete'));
});

// ------------------------------------------------------------ limiter units
console.log('Limiter lifecycle (actual-work bound)');

checkAsync('limiter bounds actual running operations; release on settle', async () => {
  const lim = createLimiter({ name: 'p12a-unit', maxConcurrent: 2, maxQueue: 0 });
  const gate = deferred();
  const rel1 = await lim.acquire({ waitMs: 100 });
  const rel2 = await lim.acquire({ waitMs: 100 });
  assert.strictEqual(lim.stats().active, 2);
  assert.throws(() => lim.acquireNow(), /overload/, 'third actual operation exceeds cap');
  // Hold both slots while "work" runs; release exactly on settle.
  const work = gate.p.then(() => { rel1(); });
  assert.strictEqual(lim.stats().active, 2, 'slots held while underlying work runs');
  gate.res();
  await work;
  assert.strictEqual(lim.stats().active, 1);
  rel2(); rel2();
  assert.strictEqual(lim.stats().active, 0, 'double release is idempotent, never negative');
});

checkAsync('limiter: queued waiter aborted while capped work ignores signals', async () => {
  const lim = createLimiter({ name: 'p12a-queue', maxConcurrent: 1, maxQueue: 4, queueWaitMs: 5000 });
  const rel = await lim.acquire({ waitMs: 100 });
  const ctrl = new AbortController();
  const waiting = lim.acquire({ signal: ctrl.signal, waitMs: 5000 }).then(() => 'granted', (e) => e.code);
  await sleep(10);
  ctrl.abort();
  assert.strictEqual(await waiting, 'OVERLOAD', 'waiter rejects on abort');
  assert.strictEqual(lim.stats().queued, 0, 'aborted waiter removed from queue');
  rel();
  assert.strictEqual(lim.stats().active, 0);
});

// ------------------------------------------- addon-level resolver lifecycle
console.log('Addon resolver lifecycle (stub providers, preloaded meta)');

const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(String(e && e.message || e)); });

checkAsync('non-cooperative resolver: caller settles at race, slot held until settle, late result discarded', async () => {
  const { getStreams, ALL_SCRAPERS, __vodCacheTestHooks } = require('../src/addon');
  const gate = deferred();
  let calls = 0;
  const stub = {
    id: 'p12astub', fast: true,
    fn: async () => { calls++; await gate.p; return [{ name: 'x', title: 'x', url: 'https://cdn.example.com/late.mp4', quality: '720p', height: 720, source: 'p12astub' }]; },
  };
  ALL_SCRAPERS.push(stub);
  try {
    const cfg = { sources: ['p12astub'], timeoutMs: 250, hostUrl: 'http://127.0.0.1:7000' };
    const t0 = Date.now();
    const r1 = await getStreams('series', 'tt8111088:1:1', cfg);
    const elapsed = Date.now() - t0;
    assert.deepStrictEqual(r1.streams, [], 'caller returned empty at race, not waiting on resolver');
    assert.ok(elapsed < 3000, `caller settled promptly (${elapsed}ms)`);
    const lim = __vodCacheTestHooks.getProviderLimiter('p12astub');
    assert.strictEqual(lim.stats().active, 1, 'slot held by still-running underlying work (bounded at cap)');
    // Late settle must not contaminate the aggregate cache (partial TTL
    // holds the timed-out aggregate; the late stream never enters it).
    gate.res();
    await sleep(120);
    assert.strictEqual(lim.stats().active, 0, 'slot released when underlying actually settled');
    const r2 = await getStreams('series', 'tt8111088:1:1', cfg);
    assert.deepStrictEqual(r2.streams, [], 'late result did not enter the cached aggregate');
    assert.strictEqual(calls, 1, 'second call served without re-running provider');
  } finally {
    const i = ALL_SCRAPERS.indexOf(stub);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  }
});

checkAsync('resolver rejecting after caller abort produces no unhandled rejection', async () => {
  const { getStreams, ALL_SCRAPERS, __vodCacheTestHooks } = require('../src/addon');
  const gate = deferred();
  const stub = {
    id: 'p12areject', fast: true,
    fn: async () => { await gate.p; throw new Error('late boom'); },
  };
  ALL_SCRAPERS.push(stub);
  const before = unhandled.length;
  try {
    const r = await getStreams('series', 'tt8111088:1:2', { sources: ['p12areject'], timeoutMs: 250, hostUrl: 'http://127.0.0.1:7000' });
    assert.deepStrictEqual(r.streams, []);
    gate.rej(new Error('late boom'));
    await sleep(150);
    assert.strictEqual(unhandled.length, before, 'no unhandled rejection from late settle');
    const lim = __vodCacheTestHooks.getProviderLimiter('p12areject');
    assert.strictEqual(lim.stats().active, 0, 'slot released on late reject settle');
  } finally {
    const i = ALL_SCRAPERS.indexOf(stub);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  }
});

checkAsync('cooperative resolver abort releases slot promptly', async () => {
  const { getStreams, ALL_SCRAPERS, __vodCacheTestHooks } = require('../src/addon');
  const stub = {
    id: 'p12acoop', fast: true,
    fn: (meta) => new Promise((resolve) => {
      if (meta.signal) meta.signal.addEventListener('abort', () => resolve([]), { once: true });
      else resolve([]);
    }),
  };
  ALL_SCRAPERS.push(stub);
  try {
    const r = await getStreams('series', 'tt8111088:1:3', { sources: ['p12acoop'], timeoutMs: 250, hostUrl: 'http://127.0.0.1:7000' });
    assert.deepStrictEqual(r.streams, []);
    await sleep(80);
    const lim = __vodCacheTestHooks.getProviderLimiter('p12acoop');
    assert.strictEqual(lim.stats().active, 0, 'cooperative abort settled underlying and freed slot');
  } finally {
    const i = ALL_SCRAPERS.indexOf(stub);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  }
});

// ------------------------------------------------------- hoster scenarios
console.log('Hoster deadline resilience (batcher + evidence predicate)');

function mkTargets(n, prefix = 'h') {
  return Array.from({ length: n }, (_, i) => ({ kind: 'direct', url: `https://${prefix}${i}.example/v`, host: `${prefix}${i}.example`, lang: 'Magyar szinkron' }));
}
const settledStop = (b) => hasSettledEpisodeEvidence(b, 'Generic Show S1E1');
const strong = (url) => [{ url, height: 1080, quality: '1080p', huEvidence: 'pts' }];
const weak = (url) => [{ url, height: 1080, quality: '1080p', huEvidence: 'none' }];

checkAsync('S1 valid fast first hoster settles immediately', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(4), async (t) => strong(t.url), { batchSize: 2, maxAttempts: 10, shouldStop: settledStop });
  assert.strictEqual(res.attempted, 2);
  assert.strictEqual(res.batches.length, 2);
});
checkAsync('S2 unsupported first, valid second in same batch', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(4), async (t) => (t.url.includes('h0') ? [] : strong(t.url)), { batchSize: 2, maxAttempts: 10, shouldStop: settledStop });
  assert.deepStrictEqual(res.batches.flatMap(b => b.list.map(s => s.url)), ['https://h1.example/v']);
});
checkAsync('S3 several unsupported, later valid beyond first 4', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(8), async (t) => (t.url.includes('h5') ? strong(t.url) : []), { batchSize: 2, maxAttempts: 10, shouldStop: settledStop });
  assert.strictEqual(res.attempted, 6);
  assert.deepStrictEqual(res.batches.flatMap(b => b.list.map(s => s.url)), ['https://h5.example/v']);
});
checkAsync('S4 slow early sibling does not block fast strong sibling (per-settle stop)', async () => {
  const slow = deferred();
  const p = resolveLinkTargetsInBatches(mkTargets(2), async (t) => {
    if (t.url.includes('h0')) return slow.p;
    return strong(t.url);
  }, { batchSize: 2, maxAttempts: 10, shouldStop: settledStop });
  const raced = await Promise.race([p, sleep(80).then(() => '__timeout__')]);
  assert.notStrictEqual(raced, '__timeout__', 'batcher returned without waiting for slow sibling');
  assert.deepStrictEqual(raced.batches.flatMap(b => b.list.map(s => s.url)), ['https://h1.example/v']);
  slow.res(weak('https://h0.example/v'));
  await sleep(5);
});
checkAsync('S5/S12 never-settling sibling + abort preserves finalized strong stream', async () => {
  const ctrl = new AbortController();
  const hang = new Promise(() => {});
  const timer = setTimeout(() => ctrl.abort(), 15);
  const res = await resolveLinkTargetsInBatches(mkTargets(4), async (t) => {
    if (t.url.includes('h0')) return strong(t.url);
    return hang;
  }, { batchSize: 2, maxAttempts: 10, shouldStop: settledStop, signal: ctrl.signal });
  clearTimeout(timer);
  assert.ok(res.aborted || res.stoppedEarly, 'stopped via settled-strong or abort');
  assert.deepStrictEqual(res.batches.flatMap(b => b.list.map(s => s.url)), ['https://h0.example/v'], 'finalized stream survives deadline');
});
checkAsync('S6 rejecting hoster counts as failed attempt, siblings continue', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(3), async (t) => {
    if (!t.url.includes('h2')) throw new Error('nope');
    return strong(t.url);
  }, { batchSize: 1, maxAttempts: 10, shouldStop: settledStop });
  assert.deepStrictEqual(res.batches.flatMap(b => b.list.map(s => s.url)), ['https://h2.example/v']);
});
checkAsync('S7 malformed (empty-url) media does not settle and does not stop search', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(3), async (t) => (t.url.includes('h2') ? strong(t.url) : [{ url: '' }]), { batchSize: 1, maxAttempts: 10, shouldStop: settledStop });
  assert.strictEqual(res.attempted, 3);
  // Caller contract: raw entries finalizing to null (empty url) are dropped.
  assert.deepStrictEqual(res.batches.flatMap(b => b.list.map(s => s.url).filter(Boolean)), ['https://h2.example/v'], 'empty-url entries are not playable streams');
});
checkAsync('S8 weak-evidence playable stream is returned when nothing stronger exists', async () => {
  // 'en' evidence is sticky through finalization (beats the site row
  // hint), so it never settles the search — the retained weak streams
  // are the honest fallback, never upgraded to HU.
  const res = await resolveLinkTargetsInBatches(mkTargets(3), async (t) =>
    [{ url: t.url, height: 1080, quality: '1080p', huEvidence: 'en' }], { batchSize: 1, maxAttempts: 10, shouldStop: settledStop });
  assert.strictEqual(res.attempted, 3, 'kept trying for stronger evidence to the cap');
  assert.strictEqual(res.batches.length, 3, 'weak results retained as fallback');
  for (const b of res.batches) assert.strictEqual(b.list[0].huEvidence, 'en', 'weak evidence represented honestly, never upgraded');
});
checkAsync('S9/S10 later strong duplicate supersedes weak via scrape dedupe (seams)', async () => {
  const U = 'https://cdn.example.com/shared.mp4';
  const page = '<html><head><link href="https://www.imdb.com/title/tt111/"></head><body><h1>Generic Show <span>— 2. évad</span></h1><table>' + rowsHtml([{ ep: 4, epId: 44 }]) + '</table></body></html>';
  // Distinct page URLs (the table parser dedupes identical URLs) that
  // resolve to the SAME media URL with different evidence; empty Nyelv
  // cells so the site row hint cannot promote the weak instance.
  const links = '<table><tr id="episode-links-4"><tbody>' +
    ['https://cdn.example.com/a.mp4', 'https://cdn.example.com/dead.mp4', 'https://cdn.example.com/b.mp4'].map((u) =>
      `<tr><td><a href="${u}">M</a></td><td>h</td><td>HD</td><td></td></tr>`).join('') + '</tbody></table>';
  let uCalls = 0;
  const seams = {
    searchFn: async () => [{ seriesId: '77', slug: 'generic-show', title: 'Generic Show', year: '2020', poster: '' }],
    fetchSeasonPageFn: async () => page,
    livewireFn: async () => ({ html: links, snapshot: '{}', session: null }),
    resolveEmbedFn: async (url) => {
      if (url.includes('dead')) return [];
      uCalls++;
      return uCalls === 1
        ? [{ url: U, height: 1080, quality: '1080p', huEvidence: 'en' }]
        : [{ url: U, height: 1080, quality: '1080p', huEvidence: 'pts' }];
    },
  };
  const out = await scrapeSorozatCc({
    hungarianTitle: 'Generic Show', englishTitle: 'Generic Show', year: 2020,
    season: 2, episode: 4, imdbId: 'tt111', __testSeams: seams,
  });
  assert.strictEqual(out.length, 1, 'duplicate URLs collapse to one stream');
  assert.strictEqual(out[0].huEvidence, 'pts', 'stronger later evidence wins');
});
checkAsync('S11 abort before any attempt: nothing started, aborted flagged', async () => {
  const ctrl = new AbortController(); ctrl.abort();
  let called = 0;
  const res = await resolveLinkTargetsInBatches(mkTargets(3), async () => { called++; return strong('x'); }, { signal: ctrl.signal });
  assert.strictEqual(called, 0);
  assert.strictEqual(res.aborted, true);
  assert.strictEqual(res.batches.length, 0);
});


// ------------------------------------------- adversarial findings (12A rev)
console.log('Adversarial regression pins');

check('classifier: script/comment markup does not forge evidence or balance', () => {
  const scripted = `<html><body><script>var x="<tr id=\\"episode-9\\"> </table>";</script><table></table></body></html>`;
  assert.strictEqual(classifySeasonPageHtml(scripted).completeness, 'empty', 'script-string marker is not evidence');
  const commented = `<html><body><!-- <tr id="episode-9"> --><table><tr><td>x</td></tr></table></body></html>`;
  assert.strictEqual(classifySeasonPageHtml(commented).completeness, 'empty', 'comment marker is not evidence');
});
check('classifier: paginated page is never complete', () => {
  const paged = COMPLETE_PAGE.replace('</body>', '<nav class="pagination">page 1 of 4</nav></body>');
  assert.strictEqual(classifySeasonPageHtml(paged).completeness, 'partial');
});
check('classifier: turnstile widget on a real complete page is not invalid', () => {
  const widget = COMPLETE_PAGE.replace('</body>', '<div class="turnstile"></div></body>');
  assert.strictEqual(classifySeasonPageHtml(widget).completeness, 'complete');
});
check('classifier: trailing comment after </html> still closes the document', () => {
  assert.strictEqual(classifySeasonPageHtml(COMPLETE_PAGE + '<!-- cached -->').completeness, 'complete');
});

checkAsync('crawl: truncated page with rows is partial, never complete', async () => {
  const page = (s, html) => html;
  const fetchRaw = async (sid, slug, s) => {
    if (s === 1) return { status: 200, html: `<html><body><h1>Generic Show — 1. évad</h1><a href="/sorozat/77/generic-show/evad/1">1</a><a href="/sorozat/77/generic-show/evad/2">2</a><table>${rowsHtml([{ ep: 1, epId: 1 }, { ep: 2, epId: 2 }])}` };
    if (s === 2) return { status: 200, html: `<html><body><h1>Generic Show — 2. évad</h1><table>${rowsHtml([{ ep: 1, epId: 3 }])}</table></body></html>` };
    return { status: 404, html: null };
  };
  const d = await getSorozatCcSeriesEpisodes('sorozatcc:series:77:generic-show', { fetchRaw, fetchSeriesHtml: async () => null });
  assert.ok(d.seasons['1'], 'partial rows still emitted for this crawl');
  assert.strictEqual(d.complete, false, 'truncated S1 must not report complete');
  assert.ok(d.failedSeasons.some(f => f.season === 1 && f.reason === 'partial'), 'partial season recorded');
});

checkAsync('coalescing: one caller abort does not poison joiners; pre-aborted caller gets aborted', async () => {
  const sid = freshSid();
  let n = 0;
  const gate = deferred();
  const cf = async () => { n++; await gate.p; return { status: 200, text: COMPLETE_PAGE, headers: {} }; };
  const ctrl = new AbortController();
  const pa = fetchSeasonPageRaw(sid, 'generic-show', 2, { signal: ctrl.signal, cfRequestFn: cf });
  const pb = fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: cf });
  await sleep(10);
  ctrl.abort();
  const ra = await pa;
  assert.strictEqual(ra.completeness, 'aborted', 'aborted caller stops waiting');
  gate.res();
  const rb = await pb;
  assert.strictEqual(rb.completeness, 'complete', 'healthy joiner unaffected by creator abort');
  assert.strictEqual(n, 1, 'still one shared fetch');
  const pre = new AbortController(); pre.abort();
  const rp = await fetchSeasonPageRaw(sid, 'generic-show', 2, { signal: pre.signal, cfRequestFn: cf });
  assert.strictEqual(rp.completeness, 'aborted', 'pre-aborted caller never joins');
});

checkAsync('fetch fn throwing synchronously neither poisons inflight nor locks the season', async () => {
  const sid = freshSid();
  let n = 0;
  const cfSyncThrow = () => { n++; throw new Error('sync boom'); };
  const r1 = await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: cfSyncThrow }).catch(e => ({ err: String(e) }));
  assert.strictEqual(r1.completeness, 'failed', 'sync throw surfaces as failed, not a masking error');
  const c = { n: 0 };
  const r2 = await fetchSeasonPageRaw(sid, 'generic-show', 2, { cfRequestFn: stubCf(COMPLETE_PAGE, c) });
  assert.strictEqual(r2.completeness, 'complete', 'season recoverable after sync throw');
  assert.strictEqual(c.n, 1);
});

checkAsync('row-hint stream alone does not settle while later pts exists (batcher)', async () => {
  const res = await resolveLinkTargetsInBatches(mkTargets(3), async (t) => {
    if (t.url.includes('h2')) return strong(t.url);
    return [{ url: t.url, height: 1080, quality: '1080p' }]; // finalize -> row via dub Nyelv hint
  }, { batchSize: 1, maxAttempts: 10, shouldStop: settledStop });
  assert.strictEqual(res.attempted, 3, 'kept trying past row-hint streams');
  assert.ok(res.batches.flatMap(b => b.list).some(s => s.huEvidence === 'pts'));
});

checkAsync('blank-whitespace URL media is malformed, never settled or returned', async () => {
  const page = `<html><head><link href="https://www.imdb.com/title/tt111/"></head><body><h1>Generic Show <span>— 2. évad</span></h1><table>${rowsHtml([{ ep: 4, epId: 44 }])}</table></body></html>`;
  const links = '<table><tr id="episode-links-4"><tbody>' +
    ['https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.mp4'].map(u =>
      `<tr><td><a href="${u}">M</a></td><td>h</td><td>HD</td><td>Magyar szinkron</td></tr>`).join('') + '</tbody></table>';
  const seams = {
    searchFn: async () => [{ seriesId: '77', slug: 'generic-show', title: 'Generic Show', year: '2020', poster: '' }],
    fetchSeasonPageFn: async () => page,
    livewireFn: async () => ({ html: links, snapshot: '{}', session: null }),
    resolveEmbedFn: async (url) => (url.includes('/a.') ? [{ url: '   ', height: 1080, huEvidence: 'pts' }] : [{ url, height: 1080, huEvidence: 'pts' }]),
  };
  const out = await scrapeSorozatCc({ hungarianTitle: 'Generic Show', englishTitle: 'Generic Show', year: 2020, season: 2, episode: 4, imdbId: 'tt111', __testSeams: seams });
  assert.deepStrictEqual(out.map(s => s.url), ['https://cdn.example.com/b.mp4'], 'whitespace-url stream dropped, search continued');
});

checkAsync('addon: timed-out aggregate is cached partial, expires to refetch, late stream absent pre-expiry', async () => {
  const { getStreams, ALL_SCRAPERS, __vodCacheTestHooks, VOD_PARTIAL_CACHE_TTL_MS } = require('../src/addon');
  const gate = deferred();
  let calls = 0;
  const stub = {
    id: 'p12apartial', fast: true,
    fn: async () => { calls++; await gate.p; return [{ name: 'x', title: 'x', url: 'https://cdn.example.com/late2.mp4', quality: '720p', height: 720, source: 'p12apartial' }]; },
  };
  ALL_SCRAPERS.push(stub);
  try {
    const cfg = { sources: ['p12apartial'], timeoutMs: 250, hostUrl: 'http://127.0.0.1:7000' };
    const id = 'tt8111088:1:4';
    const r1 = await getStreams('series', id, cfg);
    assert.deepStrictEqual(r1.streams, []);
    const entries = [...__vodCacheTestHooks.cache.values()];
    assert.ok(entries.some(e => e.partial === true), 'timed-out aggregate cached as partial');
    gate.res();
    await sleep(100);
    const r2 = await getStreams('series', id, cfg);
    assert.deepStrictEqual(r2.streams, [], 'late stream not in pre-expiry cache');
    assert.strictEqual(calls, 1);
    for (const e of entries) e.ts = Date.now() - VOD_PARTIAL_CACHE_TTL_MS - 1000;
    const r3 = await getStreams('series', id, cfg);
    assert.strictEqual(calls, 2, 'partial entry expired -> provider re-ran');
    assert.strictEqual(r3.streams.length, 1, 'fresh run returns the (now-settled) stream');
  } finally {
    const i = ALL_SCRAPERS.indexOf(stub);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  }
});


(async () => {
  for (const [name, fn] of asyncChecks) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
  }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
