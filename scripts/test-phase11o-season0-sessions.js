#!/usr/bin/env node
// Phase 11O Batch C+D — Season-0 correctness + StreamRuby session
// deduplication. Offline/loopback only.
'use strict';
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}

(async () => {
  const { matchesEpisode, matchesSeasonTitle } = require('../src/scrapers/videa');
  const { generateSearchQueries } = require('../src/utils/meta');

  // T1 special-to-special
  check('s0 matcher: S00E05 / 0. évad forms match S0E5', () => {
    assert.strictEqual(matchesEpisode('Show S00E05', 0, 5), true);
    assert.strictEqual(matchesEpisode('Show s0e5', 0, 5), true);
    assert.strictEqual(matchesEpisode('Show 0. évad 5. rész', 0, 5), true);
    assert.strictEqual(matchesEpisode('Show 0x5', 0, 5), true);
  });
  // T2 no substitution either direction
  check('s0 matcher: S1 forms do not match S0 request (and vice versa)', () => {
    assert.strictEqual(matchesEpisode('Show S01E05', 0, 5), false);
    assert.strictEqual(matchesEpisode('Show 1x05', 0, 5), false);
    assert.strictEqual(matchesEpisode('Show 1. évad 5. rész', 0, 5), false);
    assert.strictEqual(matchesEpisode('Show S00E05', 1, 5), false);
    assert.strictEqual(matchesEpisode('Show 0. évad 5. rész', 1, 5), false);
  });
  check('s0 matcher: bare episode number rejected for S0 (treated like S>1)', () => {
    assert.strictEqual(matchesEpisode('Show 5. rész', 0, 5), false);
    assert.strictEqual(matchesEpisode('Show Pilot', 0, 5, 'Pilot'), true, 'epTitle hit still rescues');
  });
  // T3 missing/regular unchanged
  check('matcher: missing season accepts all; S1 bare-episode acceptance preserved', () => {
    assert.strictEqual(matchesEpisode('Show S03E02', null, null), true);
    assert.strictEqual(matchesEpisode('Show 5. rész', 1, 5), true);
    assert.strictEqual(matchesEpisode('Show S01E05', 1, 5), true);
    assert.strictEqual(matchesEpisode('Show S02E05', 1, 5), false);
  });
  check('matchesSeasonTitle: S0 requires explicit S0 evidence; null accepts all', () => {
    assert.strictEqual(matchesSeasonTitle('Show', null), true);
    assert.strictEqual(matchesSeasonTitle('Show 1. évad', 0), false);
    assert.strictEqual(matchesSeasonTitle('Show S00E01', 0), true);
    assert.strictEqual(matchesSeasonTitle('Show 0. évad', 0), true);
    assert.strictEqual(matchesSeasonTitle('Show 1. évad', 1), true);
  });
  // T4 query generation
  check('generateSearchQueries: S0E5 emits series queries, not movie queries', () => {
    const qs = generateSearchQueries({ hungarianTitle: 'Teszt Show', englishTitle: 'Test Show', type: 'series', season: 0, episode: 5, year: '2020' });
    const joined = qs.join(' | ');
    assert.ok(/S00E05|S0E05|0x5|0 evad/i.test(joined), joined);
    assert.ok(!joined.includes('teljes film'), joined);
  });
  check('generateSearchQueries: missing season stays movie-shaped (unchanged)', () => {
    const qs = generateSearchQueries({ hungarianTitle: 'Teszt Film', englishTitle: 'Test Film', type: 'movie', season: null, episode: null, year: '2020' });
    assert.ok(qs.join(' | ').includes('teljes film'));
  });

  // meta.js mediaklikk-program parse pin (11N-A W3 remainder)
  check('s0: meta.js has no parseInt(... ) || 1 season coercion', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/utils/meta.js'), 'utf8');
    assert.ok(!/parseInt\(parts\[parts\.length - [12]\], 10\) \|\| 1/.test(src), 'mediaklikk program season coercion remains in meta.js');
  });

  // mediaklikk title parser (exported for tests in 11O)
  check('mediaklikk parser: "0. évad" titles parse to season 0', () => {
    const mk = require('../src/scrapers/mediaklikk');
    assert.strictEqual(typeof mk.parseSeasonEpisode, 'function', 'parseSeasonEpisode must be exported for tests');
    const r = mk.parseSeasonEpisode('Valami Show 0. évad 5. rész');
    assert.strictEqual(r.season, 0);
    assert.strictEqual(r.episode, 5);
  });

  // ---------- StreamRuby dedup (loopback fallback fixture) ----------
  const { registerRubySession, _sessions, handleRubyProxy } = require('../src/utils/streamruby');
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));

  check('dedup unit: same mode+refUrl reuses sid; different mode/refUrl mints new', () => {
    _sessions.clear();
    const a = registerRubySession({ mode: 'fallback', masterUrl: 'https://cdn.example.com/m.m3u8', refUrl: 'https://ruby.example.com/embed-abc.html' });
    const b = registerRubySession({ mode: 'fallback', masterUrl: 'https://cdn.example.com/m2.m3u8', refUrl: 'https://ruby.example.com/embed-abc.html' });
    assert.strictEqual(a, b, 'same mode+refUrl must reuse');
    const c = registerRubySession({ mode: 'remux', variantUrl: 'v', refUrl: 'https://ruby.example.com/embed-abc.html' });
    assert.notStrictEqual(c, a, 'different mode must not merge');
    const d = registerRubySession({ mode: 'fallback', masterUrl: 'https://cdn.example.com/m.m3u8', refUrl: 'https://ruby.example.com/embed-xyz.html' });
    assert.notStrictEqual(d, a, 'different refUrl must not merge');
    const e1 = registerRubySession({ mode: 'fallback', masterUrl: 'https://cdn.example.com/m.m3u8' });
    const e2 = registerRubySession({ mode: 'fallback', masterUrl: 'https://cdn.example.com/m.m3u8' });
    assert.notStrictEqual(e1, e2, 'no refUrl -> never dedup');
  });
  check('dedup unit: expired session not reused', () => {
    _sessions.clear();
    const a = registerRubySession({ mode: 'fallback', masterUrl: 'https://cdn.example.com/m.m3u8', refUrl: 'https://ruby.example.com/embed-old.html' });
    _sessions.get(a).created = Date.now() - (2 * 60 * 60 * 1000 + 1000);
    const b = registerRubySession({ mode: 'fallback', masterUrl: 'https://cdn.example.com/m.m3u8', refUrl: 'https://ruby.example.com/embed-old.html' });
    assert.notStrictEqual(b, a);
  });

  // extract-level: sequential re-lists reuse one session (fallback fixture)
  let embedHits = 0;
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const base = `http://${req.headers.host}`;
    const send = (c, b, t = 'text/plain') => { res.writeHead(c, { 'Content-Type': t }); res.end(b); };
    if (u.pathname === '/streamruby./embed.html') { embedHits++; return send(200, `<html><script>var m="${base}/master.m3u8";</script></html>`, 'text/html'); }
    if (u.pathname === '/master.m3u8') return send(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720\nvariant.m3u8\n', 'application/vnd.apple.mpegurl');
    if (u.pathname === '/variant.m3u8') return send(200, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl');
    if (u.pathname === '/seg0.ts') return send(200, Buffer.concat([Buffer.from([0x47, 0x40, 0x00, 0x10]), Buffer.from('SEG0DATA')]), 'video/MP2T');
    return send(404, 'nf');
  });
  const proxy = http.createServer(async (req, res) => {
    if (await handleRubyProxy(req, res)) return;
    res.writeHead(404); res.end('nf');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const upBase = `http://127.0.0.1:${upstream.address().port}`;
  const pxBase = `http://127.0.0.1:${proxy.address().port}`;
  const watchUrl = `${upBase}/streamruby./embed.html`;

  await checkAsync('dedup extract: sequential re-extracts reuse one session, prepare runs per call', async () => {
    const { resolveExtraNetMoziHoster } = require('../src/utils/netmozi_hosters');
    _sessions.clear();
    const before = embedHits;
    const s1 = await resolveExtraNetMoziHoster(watchUrl, 'Test', 'Ep 1', pxBase, null);
    const s2 = await resolveExtraNetMoziHoster(watchUrl, 'Test', 'Ep 1', pxBase, null);
    assert.strictEqual(s1.length, 1); assert.strictEqual(s2.length, 1);
    assert.strictEqual(s1[0].url, s2[0].url, 'same sid URL reused');
    // Phase 11T: proxied backend-session streams must not carry
    // present-but-empty proxyHeaders (triggers player local /proxy/).
    assert.ok(!(s1[0].behaviorHints && s1[0].behaviorHints.proxyHeaders), 'no empty proxyHeaders on proxied fallback stream');
    assert.strictEqual(embedHits - before, 2, 'prepare still runs per call (no verdict caching)');
    const forRef = [..._sessions.values()].filter(s => s.refUrl).length;
    assert.strictEqual(forRef, 1, 'exactly one live session for the refUrl');
  });

  await checkAsync('dedup extract: concurrent same-URL extracts converge to one session', async () => {
    const { resolveExtraNetMoziHoster } = require('../src/utils/netmozi_hosters');
    _sessions.clear();
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      resolveExtraNetMoziHoster(watchUrl, 'Test', 'Ep 1', pxBase, null)));
    for (const r of results) assert.ok(r && r.length === 1 && r[0] && r[0].url, 'every concurrent extract must yield a stream');
    const urls = new Set(results.map(r => r[0] && r[0].url));
    assert.strictEqual(urls.size, 1, `all concurrent calls share one sid: ${[...urls].join(',')}`);
  });

  await checkAsync('dedup: reused fallback session still serves playlist+segment', async () => {
    const { resolveExtraNetMoziHoster } = require('../src/utils/netmozi_hosters');
    const s = await resolveExtraNetMoziHoster(watchUrl, 'Test', 'Ep 1', pxBase, null);
    const master = await (await fetch(s[0].url)).text();
    assert.ok(master.includes('/proxy-ruby-fb/'));
    const rel = master.split(/\r?\n/).find(l => l.startsWith('/proxy-ruby-fb/'));
    const vr = await (await fetch(pxBase + rel)).text();
    assert.ok(vr.includes('/proxy-ruby-fb/'));
    const segRel = vr.split(/\r?\n/).find(l => l.startsWith('/proxy-ruby-fb/'));
    const seg = await (await fetch(pxBase + segRel)).text();
    assert.ok(seg.includes('SEG0DATA'), 'TS segment body served');
  });

  upstream.close(); proxy.close();
  console.log(`\nphase11o-season0-sessions: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
