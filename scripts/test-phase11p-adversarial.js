#!/usr/bin/env node
// Phase 11P Stage 3 — adversarial regressions for 11O changes.
// Offline/loopback only. Each check maps to a reproduced 11O defect
// found by independent review (see phase11p-verification.md).
'use strict';
const assert = require('node:assert');
const http = require('node:http');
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
const FTYP = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]);

(async () => {
  const { registerRubySession, _sessions, prepareStreamRuby } = require('../src/utils/streamruby');
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));

  // ---- 1. Dedup segSignature guard (verified modes) ----
  check('dedup: same refUrl+mode but different segment sequence mints new sid', () => {
    _sessions.clear();
    const ref = 'https://ruby.example.com/embed-abc.html';
    const g1 = registerRubySession({ mode: 'muxed-hu', refUrl: ref, variantUrl: 'https://cdn.example.com/v.m3u8?t=1', variantSegs: ['seg-1-a.ts?t=1', 'seg-2-a.ts?t=1'] });
    const g2 = registerRubySession({ mode: 'muxed-hu', refUrl: ref, variantUrl: 'https://cdn.example.com/v.m3u8?t=2', variantSegs: ['seg-0-a.ts?t=2', 'seg-1-a.ts?t=2', 'seg-2-a.ts?t=2'] });
    assert.notStrictEqual(g2, g1, 're-segmented content must not reuse sid under active playback indices');
  });
  check('dedup: same segment sequence, rotated tokens -> same sid, fields refreshed', () => {
    _sessions.clear();
    const ref = 'https://ruby.example.com/embed-def.html';
    const g1 = registerRubySession({ mode: 'muxed-hu', refUrl: ref, variantUrl: 'https://cdn.example.com/v.m3u8?t=1', variantSegs: ['seg-1-a.ts?t=1', 'seg-2-a.ts?t=1'] });
    const g2 = registerRubySession({ mode: 'muxed-hu', refUrl: ref, variantUrl: 'https://cdn.example.com/v.m3u8?t=2', variantSegs: ['seg-1-a.ts?t=2', 'seg-2-a.ts?t=2'] });
    assert.strictEqual(g2, g1);
    assert.strictEqual(_sessions.get(g1).variantUrl, 'https://cdn.example.com/v.m3u8?t=2');
  });

  // ---- 2. prepare second-fetch query preservation (loopback) ----
  const prepServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const base = `http://${req.headers.host}`;
    const send = (c, b, t = 'text/html') => { res.writeHead(c, { 'Content-Type': t }); res.end(b); };
    if (u.pathname === '/e/xyz') return send(200, '<html><title>x</title>no master here</html>');
    if (u.pathname === '/embed-e/xyz.html') {
      const id = u.searchParams.get('id') || 'none';
      return send(200, `<html><script>var m="${base}/master-${id}.m3u8";</script></html>`);
    }
    if (u.pathname.startsWith('/master-')) return send(200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8\n', 'application/vnd.apple.mpegurl');
    return send(404, 'nf');
  });
  await new Promise(r => prepServer.listen(0, '127.0.0.1', r));
  const pb = `http://127.0.0.1:${prepServer.address().port}`;
  await checkAsync('prepare: query-selected embeds keep distinct identities (no query drop)', async () => {
    const d1 = await prepareStreamRuby(`${pb}/e/xyz?id=1`);
    const d2 = await prepareStreamRuby(`${pb}/e/xyz?id=2`);
    assert.ok(d1 && d2, 'both decisions resolve');
    assert.notStrictEqual(d1.refUrl, d2.refUrl, `refUrls must differ by query: ${d1.refUrl} vs ${d2.refUrl}`);
    assert.ok(d1.masterUrl.includes('master-1'), d1.masterUrl);
    assert.ok(d2.masterUrl.includes('master-2'), d2.masterUrl);
  });
  prepServer.close();

  // ---- 3. Packer decoded-URL gate + filemoon .mp4 passthrough + BBB case ----
  const { resolveAnyEmbed } = require('../src/utils/hosters');
  const seen = [];
  let pageBody = '';
  const counting = createSafeFetcher({
    dnsLookup: async () => PUB,
    transport: async (args) => {
      seen.push(`${args.servername}${args.path}`);
      // Probe path: serve a valid ftyp body for .mp4 requests.
      if (/\.mp4([?#]|$)/i.test(String(args.path || ''))) return fakeResp(200, FTYP.toString('latin1'));
      // Phase 13: HLS candidates are probe-gated - serve a playlist for .m3u8 probe paths.
      if (/\.m3u8([?#]|$)/i.test(String(args.path || ''))) return fakeResp(200, '#EXTM3U\n#EXTINF:4,\nseg.ts\n');
      if (/\.ts([?#]|$)/i.test(String(args.path || ''))) return fakeResp(200, 'G' + '\x00'.repeat(187) + 'G' + '\x00'.repeat(187));
      return fakeResp(200, pageBody);
    }
  });
  setSafeFetcherForTests(counting);
  const origFetch = global.fetch;
  global.fetch = async (url) => ({
    ok: true, status: 200, url: String(url),
    headers: { get: () => null },
    body: new ReadableStream({ start(c) { c.enqueue(FTYP); c.close(); } })
  });
  try {
    await checkAsync('packer: credentialed/loopback decoded URLs are not emitted', async () => {
      pageBody = '<html>' +
        '<script>var a="https://user:pass@cdn.example.com/creds.m3u8";' +
        'var b="http://127.0.0.1:9999/loop.m3u8";' +
        'var c="https://cdn.example.com/real.m3u8";</script></html>';
      const streams = await resolveAnyEmbed('https://streamwish.example/e/abcd1234', 'Test', 'Ep 1', null, null);
      const urls = streams.map(s => String(s.url));
      assert.ok(!urls.some(u => u.includes('user:pass')), urls.join(','));
      assert.ok(!urls.some(u => u.includes('127.0.0.1')), urls.join(','));
      assert.ok(urls.some(u => u.includes('real.m3u8')), urls.join(','));
    });
    await checkAsync('packer: filemoon direct .mp4 URL reaches passthrough (extra-empty does not terminally block)', async () => {
      pageBody = '<html>no media strings</html>';
      const streams = await resolveAnyEmbed('https://filemoon.example/movie.mp4?tok=1', 'Test', 'Ep 1', null, null);
      assert.strictEqual(streams.length, 1, JSON.stringify(streams));
      assert.ok(String(streams[0].url).includes('movie.mp4'));
    });
    await checkAsync('packer: lowercase big_buck_bunny decoy filtered case-insensitively', async () => {
      pageBody = '<html><script>var a="https://cdn.example.com/big_buck_bunny.m3u8"; var b="https://cdn.example.com/real.mp4";</script></html>';
      const streams = await resolveAnyEmbed('https://streamwish.example/e/efgh5678', 'Test', 'Ep 1', null, null);
      assert.ok(!streams.some(s => String(s.url).includes('big_buck_bunny')), streams.map(s => s.url).join(','));
      assert.ok(streams.some(s => String(s.url).includes('real.mp4')), streams.map(s => s.url).join(','));
    });
  } finally {
    global.fetch = origFetch;
    setSafeFetcherForTests(null);
  }

  // ---- 4. Season-0: epTitle contradiction, mediaklikk null gate, merge null ----
  const { matchesEpisode } = require('../src/scrapers/videa');
  check('s0: explicit wrong episode number beats epTitle rescue', () => {
    assert.strictEqual(matchesEpisode('Show 99. rész Pilot', 1, 5, 'Pilot'), false);
    assert.strictEqual(matchesEpisode('Show 99. rész Pilot', 0, 5, 'Pilot'), false);
    assert.strictEqual(matchesEpisode('Show Pilot', 1, 5, 'Pilot'), true, 'epTitle-only rescue retained');
    assert.strictEqual(matchesEpisode('Show 5. rész Pilot', 1, 5, 'Pilot'), true);
  });
  check('mediaklikk: isSeries uses != null (null season is not series)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/scrapers/mediaklikk.js'), 'utf8');
    assert.ok(!/meta\.season !== undefined/.test(src), 'null-conflating isSeries remains');
  });
  check('catalog merge: null/empty season episodes are not invented as S0', () => {
    const { mergeSorozatCcEpisodes } = require('../src/catalog');
    const base = { videos: [{ id: 'tt1:1:1', season: 1, episode: 1, title: 'Ep1' }] };
    const out = mergeSorozatCcEpisodes(base, { seasons: { x: [
      { season: null, episode: 2, name: 'NullSeasonEp' },
      { season: '', episode: 3, name: 'EmptySeasonEp' },
      { season: 0, episode: 4, name: 'RealSpecial' }
    ] } });
    const flat = out.videos || [];
    assert.ok(!flat.some(e => (e.title || e.name) === 'NullSeasonEp'), 'null season must not become S0');
    assert.ok(!flat.some(e => (e.title || e.name) === 'EmptySeasonEp'), 'empty season must not become S0');
    assert.ok(flat.some(e => (e.title || e.name) === 'RealSpecial' && Number(e.season) === 0), 'real S0 preserved');
  });
  check('server /api/test firstFinite skips null/undefined/empty (source pin)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const m = src.match(/const firstFinite[^\n]*\n[^\n]*/);
    assert.ok(m && /v == null/.test(m[0]), 'firstFinite must skip null values before Number()');
  });

  // ---- 5. Diagnostics: abort-listener ALS + addonReject capture + success suppression ----
  const status = require('../src/utils/scraper_status');
  {
    const { httpRequest } = require('../src/utils/netmozi_hosters');
    const slow = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200); res.end('late'); }, 600); });
    await new Promise(r => slow.listen(0, '127.0.0.1', r));
    const slowBase = `http://127.0.0.1:${slow.address().port}`;
    await checkAsync('diagnostics: httpRequest abort during slow headers records cancelled event', async () => {
      let captured;
      const ac = new AbortController();
      const p = status.runWithScraperStatus('aborttest', async () => {
        captured = status.getStatusContext();
        return httpRequest(`${slowBase}/slow`, { signal: ac.signal, headers: {}, allowLoopbackHttp: true, dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }] });
      });
      setTimeout(() => ac.abort(), 80);
      await p;
      const codes = (captured.events || []).map(e => e.code);
      assert.ok(codes.includes('cancelled'), `events: ${JSON.stringify(captured.events)}`);
    });
    slow.close();
  }

  await checkAsync('diagnostics: addon-filtered streams produce addon_filter diag; successes stay silent', async () => {
    const addon = require('../src/addon');
    const { netmoziTitleCache } = require('../src/scrapers/netmozi');
    const mid = '94001';
    netmoziTitleCache.set(mid, 'Diag Filter Film');
    const stub = {
      id: 'diagfilter', name: 'DiagFilter', fast: true,
      fn: async () => [{ name: 'X', title: 'X', url: 'https://videa.hu/player?v=abcd1234abcd1234', quality: '720p', height: 720, source: 'diagfilter', yearVerified: true }]
    };
    addon.ALL_SCRAPERS.push(stub);
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => { logs.push(a.join(' ')); };
    try {
      const r = await addon.getStreams('movie', `netmozi:movie:${mid}`, { sources: ['diagfilter'], hostUrl: 'http://127.0.0.1:7000', clientIp: 'diag-test' });
      assert.deepStrictEqual(r.streams, [], 'html-embed stream filtered from public result');
    } finally {
      console.log = origLog;
      const i = addon.ALL_SCRAPERS.indexOf(stub);
      if (i >= 0) addon.ALL_SCRAPERS.splice(i, 1);
    }
    assert.ok(logs.some(l => l.includes('[Stream] diag') && l.includes('reason=invalid_url_or_redirect') && l.includes('stage=addon_filter')), logs.filter(l => l.includes('diag')).join(' | ') || 'no diag lines');
  });

  console.log(`\nphase11p-adversarial: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
