'use strict';
/**
 * Phase 11K: discovery / extraction / media-honesty / playback reliability.
 * Fully offline: unit checks + a loopback fixture server (synthetic TS).
 * No external requests. Exit 0 on success.
 */
const assert = require('node:assert');
const http = require('node:http');

const { matchesEpisode } = require('../src/scrapers/videa');
const { unpackPacker, unpackPackerAll, probeHlsMaster } = require('../src/utils/crypto_decoders');
const { parseMasterPlaylists, prepareStreamRuby, handleRubyProxy, tsAudioPts, _setFetchTimeoutMsForTests } = require('../src/utils/streamruby');
const { matchesSeasonTitle } = require('../src/scrapers/videa');
const { parseSorozatokEpisodeNums } = require('../src/scrapers/sorozatok_net');
const { resolveAnyEmbed } = require('../src/utils/hosters');
const { resolveRpmStream, extractVoeDirectStreams } = require('../src/utils/crypto_decoders');
const { fetchMindjartListingPage } = require('../src/scrapers/netmozi');
const { createBoundedCache } = require('../src/cache');
const crypto = require('node:crypto');
const { resolveExtraNetMoziHoster } = require('../src/utils/netmozi_hosters');
const { getRewrittenMasterPlaylist } = require('../src/scrapers/mediaklikk');
const { createSafeFetcher, createFetchBackedFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
// StreamRuby resolution/proxy fetches use the pinned safeFetch boundary;
// inject the loopback test fetcher for the fixture-server sections.
setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
}
function checkAsync(name, fn) { asyncChecks.push([name, fn]); }

// ---------- matchesEpisode (Agent A) ----------
console.log('[matchesEpisode]');
check('bare title + episode requested -> reject (no default-accept)', () => {
  assert.strictEqual(matchesEpisode('Show some title', 1, 7, ''), false);
});
check('season-only request still accepts évad-matching title', () => {
  assert.strictEqual(matchesEpisode('Show 2. évad', 2, null, ''), true);
});
check('episode-title match is diacritic-insensitive both ways', () => {
  assert.strictEqual(matchesEpisode('Show A verdij jelenet', 1, 9, 'A vérdíj'), true);
  assert.strictEqual(matchesEpisode('Show A vérdíj jelenet', 1, 9, 'A verdij'), true);
});
check('"Episode N" (number after word) parses', () => {
  assert.strictEqual(matchesEpisode('Show Season 2 Episode 3', 2, 3, ''), true);
  assert.strictEqual(matchesEpisode('Show Season 2 Episode 4', 2, 3, ''), false);
});
check('resolution-like 1920x1080 is not parsed as S/E acceptance', () => {
  assert.strictEqual(matchesEpisode('Show 1920x1080', 1, 7, ''), false);
});

// ---------- packer bounds (Agent B) ----------
console.log('[packer bounds]');
check('valid single-quote packer still unpacks', () => {
  const src = "x}('0 1',2,2,'hello|world'.split('|'))";
  assert.strictEqual(unpackPacker(src), 'hello world');
});
check('page-controlled huge c is rejected fast (no CPU loop)', () => {
  const src = "x}('0',2,999999999,'a'.split('|'))";
  const t0 = Date.now();
  assert.strictEqual(unpackPacker(src), null);
  assert.ok(Date.now() - t0 < 1000, 'must terminate fast');
});
check('a=0 and a=1 rejected (encode recursion guard)', () => {
  assert.strictEqual(unpackPacker("x}('0',0,2,'a|b'.split('|'))"), null);
  assert.strictEqual(unpackPacker("x}('0',1,2,'a|b'.split('|'))"), null);
});
check('unpackPackerAll: double-quoted block unpacks; huge c skipped', () => {
  const ok = 'eval(function(p,a,c,k,e,d){}while(c--){}return p}("0 1",2,2,"hello|world".split("|")))';
  assert.deepStrictEqual(unpackPackerAll(ok), ['hello world']);
  const bad = 'eval(function(p,a,c,k,e,d){}while(c--){}return p}("0",2,999999999,"a".split("|")))';
  assert.deepStrictEqual(unpackPackerAll(bad), []);
});

// ---------- probeHlsMaster drift (Agent C) ----------
console.log('[VOE drift probe]');
const mediaPl = (durs) => '#EXTM3U\n#EXT-X-TARGETDURATION:20\n' +
  durs.map((d, i) => `#EXTINF:${d.toFixed(3)},\nseg${i}.ts\n`).join('') + '#EXT-X-ENDLIST\n';
const masterWith = (audio) =>
  '#EXTM3U\n#EXT-X-VERSION:6\n' +
  (audio ? '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a0",LANGUAGE="hu",URI="a.m3u8"\n' : '') +
  `#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720${audio ? ',AUDIO="a0"' : ''}\nv.m3u8\n`;
checkAsync('mistimed video EXTINF vs audio -> driftMistimed=true, height kept', async () => {
  const stub = async (url) => {
    const u = new URL(url);
    const body = u.pathname.endsWith('master.m3u8') ? masterWith(true)
      : u.pathname.endsWith('/v.m3u8') ? mediaPl([12, 12, 12])
      : u.pathname.endsWith('/a.m3u8') ? mediaPl([8, 8, 8]) : '';
    return { ok: !!body, status: body ? 200 : 404, text: async () => body, headers: { get: () => null } };
  };
  setSafeFetcherForTests(createFetchBackedFetcher(stub));
  const r = await probeHlsMaster('https://cdn.example/master.m3u8');
  setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));
  assert.strictEqual(r.height, 720);
  assert.strictEqual(r.driftMistimed, true);
});
checkAsync('aligned EXTINF sums -> driftMistimed=false', async () => {
  const stub = async (url) => {
    const u = new URL(url);
    const body = u.pathname.endsWith('master.m3u8') ? masterWith(true)
      : u.pathname.endsWith('/v.m3u8') ? mediaPl([8, 8, 8])
      : u.pathname.endsWith('/a.m3u8') ? mediaPl([8, 8, 8]) : '';
    return { ok: !!body, status: body ? 200 : 404, text: async () => body, headers: { get: () => null } };
  };
  setSafeFetcherForTests(createFetchBackedFetcher(stub));
  const r = await probeHlsMaster('https://cdn.example/master.m3u8');
  setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));
  assert.strictEqual(r.driftMistimed, false);
});
checkAsync('no separate audio rendition -> drift unknown (null), height still parsed', async () => {
  const stub = async (url) => {
    const u = new URL(url);
    const body = u.pathname.endsWith('master.m3u8') ? masterWith(false) : '';
    return { ok: !!body, status: body ? 200 : 404, text: async () => body, headers: { get: () => null } };
  };
  setSafeFetcherForTests(createFetchBackedFetcher(stub));
  const r = await probeHlsMaster('https://cdn.example/master.m3u8');
  setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));
  assert.strictEqual(r.height, 720);
  assert.strictEqual(r.driftMistimed, null);
});

// ---------- StreamRuby candidate identity (Agents B/C) ----------
console.log('[StreamRuby candidate identity]');
check('NAME-only "magyar" rendition is NOT a HU candidate (LANGUAGE required)', () => {
  const text = '#EXTM3U\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="magyar",URI="n.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="English",URI="e.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n';
  const r = parseMasterPlaylists(text);
  assert.strictEqual(r.renditions.hu, undefined);
  assert.ok(r.renditions.en);
});
check('variant AUDIO group + rendition GROUP-ID are captured', () => {
  const text = '#EXTM3U\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g1",LANGUAGE="hun",URI="hu1.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g2",LANGUAGE="hu",URI="hu2.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="g2"\nv.m3u8\n';
  const r = parseMasterPlaylists(text);
  assert.strictEqual(r.variants[0].audioGroup, 'g2');
  assert.strictEqual(r.audioRenditions.length, 2);
  assert.strictEqual(r.audioRenditions[1].group, 'g2');
  assert.strictEqual(r.audioRenditions[1].langKey, 'hu');
});

// ---------- MediaKlikk master rewrite (Agent D) ----------
console.log('[MediaKlikk rewrite]');
checkAsync('relative URIs resolve via URL; pre-queried URIs untouched; INDEPENDENT-SEGMENTS in header block', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => ({
    ok: true, status: 200,
    text: async () => '"file":"https://cdn.example/live/master.m3u8?tok=abc"',
    headers: { get: () => null },
  });
  const masterText = '#EXTM3U\n#EXT-X-VERSION:6\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="hu",URI="../audio/hu.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=640x360\n//cdn2.example/v/360.m3u8?x=1\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1920x1080\n/abs/1080.m3u8\n' +
    '#EXT-X-INDEPENDENT-SEGMENTS\n';
  const stub = async () => ({ ok: true, status: 200, text: async () => masterText, headers: { get: () => null } });
  setSafeFetcherForTests(createFetchBackedFetcher(stub));
  try {
    const out = await getRewrittenMasterPlaylist('phase11k-livetest1');
    assert.ok(out, 'rewrite produced output');
    assert.ok(out.includes('https://cdn.example/audio/hu.m3u8?tok=abc'), 'dotdot resolved + master query inherited: ' + out.split('\n').find(l => l.includes('EXT-X-MEDIA')));
    assert.ok(out.includes('https://cdn2.example/v/360.m3u8?x=1'), 'protocol-relative kept own query, no double-append');
    assert.ok(out.includes('https://cdn.example/abs/1080.m3u8?tok=abc'), 'absolute-path resolved + query inherited');
    const lines = out.split('\n');
    const indep = lines.indexOf('#EXT-X-INDEPENDENT-SEGMENTS');
    const firstVariant = lines.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
    assert.ok(indep >= 0 && indep < firstVariant, 'INDEPENDENT-SEGMENTS precedes first variant');
    assert.ok(lines[firstVariant + 1].includes('1080'), 'variants sorted desc first');
  } finally {
    globalThis.fetch = realFetch;
    setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));
  }
});

// ---------- Ruby proxy: rotation, URI blanking, Range, re-mint (Agent D) ----------
console.log('[Ruby proxy 11K]');
const HU_PTS = [9090, 71708, 138612];
const EN_PTS = [9090, 69694, 132388];
function encodePts(pts) {
  return Buffer.from([
    0x21 | (((pts >> 29) & 7) << 1),
    (pts >> 22) & 0xff,
    (((pts >> 15) & 0xff) << 1) | 1,
    (pts >> 7) & 0xff,
    ((pts & 0xff) << 1) | 1
  ]);
}
class SegBuilder {
  constructor() { this.packets = []; this.cc = new Map(); }
  packet(pid, payloadStart, payload) {
    const p = Buffer.alloc(188, 0xab);
    p[0] = 0x47;
    p[1] = (payloadStart ? 0x40 : 0) | ((pid >> 8) & 0x1f);
    p[2] = pid & 0xff;
    const c = (this.cc.get(pid) || 0) & 15;
    this.cc.set(pid, c + 1);
    p[3] = 0x10 | c;
    payload.copy(p, 4);
    this.packets.push(p);
    return this;
  }
  pesPacket(pid, sid, pts, { pcr = false } = {}) {
    const p = Buffer.alloc(188, 0xab);
    p[0] = 0x47;
    p[1] = 0x40 | ((pid >> 8) & 0x1f);
    p[2] = pid & 0xff;
    const c = (this.cc.get(pid) || 0) & 15;
    this.cc.set(pid, c + 1);
    let off;
    if (pcr) {
      p[3] = 0x30 | c; p[4] = 7; p[5] = 0x10;
      p.writeUInt32BE(pts >>> 24, 6);
      p[10] = (pts >>> 16) & 0xff; p[11] = (pts >>> 8) & 0xff; p[12] = pts & 0xff;
      off = 12;
    } else { p[3] = 0x10 | c; off = 4; }
    const pes = Buffer.alloc(14 + 40, 0xcd);
    pes[0] = 0; pes[1] = 0; pes[2] = 1; pes[3] = sid;
    pes[6] = 0x80; pes[7] = 0x80; pes[8] = 5;
    encodePts(pts).copy(pes, 9);
    pes.copy(p, off);
    this.packets.push(p);
    return this;
  }
  build() { return Buffer.concat(this.packets); }
}
function makeVariantSeg(ptsList) {
  const b = new SegBuilder();
  b.packet(0, true, Buffer.alloc(184, 0));
  b.packet(0xfff, true, Buffer.alloc(184, 0));
  for (let i = 0; i < ptsList.length; i++) {
    b.pesPacket(0x100, 0xe0, 12090 + i * 3754, { pcr: true });
    b.pesPacket(0x101, 0xc0, ptsList[i]);
    b.packet(0x100, false, Buffer.alloc(184, 0xef));
  }
  return b.build();
}
function makeAudioSeg(ptsList) {
  const b = new SegBuilder();
  b.packet(0, true, Buffer.alloc(184, 0));
  b.packet(0xfff, true, Buffer.alloc(184, 0));
  for (let i = 0; i < ptsList.length; i++) {
    b.pesPacket(0x100, 0xc0, ptsList[i], { pcr: true });
    b.packet(0x100, false, Buffer.alloc(184, 0xef));
  }
  return b.build();
}

let TOKEN = 't1';
let MODE = 'remux';
let EMBED_HITS = 0;
let TRICKLE_MODE = null; // null | 'drip' | 'stall'
const rubyServer = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const base = `http://${req.headers.host}`;
  const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  if (await handleRubyProxy(req, res)) return;
  const tokOk = u.searchParams.get('t') === TOKEN;
  if (u.pathname === '/embed/watch.html' || u.pathname === '/streamruby./watch.html') {
    EMBED_HITS++;
    return send(200, `<html><head><title>Watch EP</title></head><body><script>var m="${base}/master.m3u8?t=${TOKEN}";</script></body></html>`, 'text/html');
  }
  if (u.pathname === '/master.m3u8') {
    if (!tokOk) return send(403, 'stale token');
    return send(200,
      '#EXTM3U\n#EXT-X-VERSION:6\n' +
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",LANGUAGE="hu",NAME="Magyar",URI="hu.m3u8?t=${TOKEN}"\n` +
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",LANGUAGE="en",NAME="English",URI="en.m3u8?t=${TOKEN}"\n` +
      `#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1600x900,AUDIO="audio0"\nvariant.m3u8?t=${TOKEN}\n`);
  }
  const pl = (names, extra = '') => '#EXTM3U\n#EXT-X-TARGETDURATION:5\n' + extra +
    names.map(n => `#EXTINF:5.000,\n${n}?t=${TOKEN}\n`).join('') + '#EXT-X-ENDLIST\n';
  if (u.pathname === '/variant.m3u8') {
    if (!tokOk) return send(403, 'stale token');
    return send(200, pl(['v0.ts', 'v1.ts'], '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="zz",URI="https://signed.example/secret.m3u8"\n'));
  }
  if (u.pathname === '/hu.m3u8') { if (!tokOk) return send(403, 'stale token'); return send(200, pl(['h0.ts', 'h1.ts'])); }
  if (u.pathname === '/en.m3u8') { if (!tokOk) return send(403, 'stale token'); return send(200, pl(['e0.ts', 'e1.ts'])); }
  const segName = u.pathname.split('/').pop();
  if (!tokOk) return send(403, 'stale token');
  if (TRICKLE_MODE && segName === 'v0.ts') {
    const full = makeVariantSeg(HU_PTS);
    res.writeHead(200, { 'Content-Type': 'video/MP2T' });
    const eighth = Math.ceil(full.length / 8);
    if (TRICKLE_MODE === 'stall') {
      res.write(full.subarray(0, eighth));
      setTimeout(() => { try { res.end(full.subarray(eighth)); } catch {} }, 2500);
      return;
    }
    let off = 0;
    const iv = setInterval(() => {
      res.write(full.subarray(off, off + eighth));
      off += eighth;
      if (off >= full.length) { clearInterval(iv); res.end(); }
    }, 120);
    return;
  }
  if (['v0.ts', 'v1.ts'].includes(segName)) return send(200, makeVariantSeg(MODE === 'muxed' ? HU_PTS : EN_PTS), 'video/MP2T');
  if (['h0.ts', 'h1.ts'].includes(segName)) return send(200, makeAudioSeg(HU_PTS), 'video/MP2T');
  if (['e0.ts', 'e1.ts'].includes(segName)) return send(200, makeAudioSeg(EN_PTS), 'video/MP2T');
  return send(404, 'nf');
});

function listen(srv) { return new Promise(r => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`))); }

checkAsync('proxy playlist: position rewrite survives token rotation; signed tag URIs blanked; no upstream leak', async () => {
  const base = await listen(rubyServer);
  const watchUrl = `${base}/streamruby./watch.html`;
  TOKEN = 't1';
  const decision = await prepareStreamRuby(watchUrl);
  assert.strictEqual(decision.mode, 'remux');
  const streams = await resolveExtraNetMoziHoster(watchUrl, 'Test', 'Ep 1', base);
  assert.strictEqual(streams.length, 1);
  const proxyUrl = streams[0].url;
  assert.ok(proxyUrl.startsWith(base + '/proxy-ruby/'), 'hostUrl threaded -> proxy stream: ' + proxyUrl);
  TOKEN = 't2'; // upstream rotates: all t1 URLs now 403
  const plRes = await fetch(proxyUrl);
  assert.strictEqual(plRes.status, 200, 'playlist recovered via in-place re-mint');
  const pl = await plRes.text();
  assert.ok(pl.includes('/proxy-ruby-seg/'), 'segments rewritten by position');
  assert.ok(!pl.includes('signed.example'), 'signed tag URI must not leak');
  assert.ok(pl.includes('URI=""'), 'tag URI blanked');
  assert.ok(!pl.includes('v0.ts'), 'raw upstream segment names must not leak');
  // segment fetch after rotation (reminted lists carry t2)
  const segRel = pl.split(/\r?\n/).filter(l => l && !l.startsWith('#'))[0];
  const segUrl = new URL(segRel, proxyUrl).href;
  const segRes = await fetch(segUrl);
  assert.strictEqual(segRes.status, 200, 'segment recovered after rotation');
  const seg = Buffer.from(await segRes.arrayBuffer());
  assert.deepStrictEqual(tsAudioPts(seg), HU_PTS, 'remuxed segment still carries HU audio');
  // malformed Range must not produce NaN
  const bad = await fetch(segUrl, { headers: { Range: 'bytes=-' } });
  assert.strictEqual(bad.status, 200, 'malformed Range ignored -> full body');
  assert.ok(!String(bad.headers.get('content-range') || '').includes('NaN'));
  await bad.arrayBuffer();
  const good = await fetch(segUrl, { headers: { Range: 'bytes=0-99' } });
  assert.strictEqual(good.status, 206);
  assert.strictEqual(good.headers.get('content-range'), `bytes 0-99/${seg.length}`);
  await good.arrayBuffer();
});

// ---------- Consolidation: helpers, cache epoch, migrations ----------
console.log('[11K consolidation]');
check('matchesSeasonTitle: anchored évad/SxE only (11. does not match season 1)', () => {
  assert.strictEqual(matchesSeasonTitle('Show 11. évad 3. rész', 1), false);
  assert.strictEqual(matchesSeasonTitle('Show 1. évad 3. rész', 1), true);
  assert.strictEqual(matchesSeasonTitle('Show S02E03', 2), true);
  assert.strictEqual(matchesSeasonTitle('Show S02E03', 1), false);
  assert.strictEqual(matchesSeasonTitle('Show Season 2', 2), true);
  assert.strictEqual(matchesSeasonTitle('Show bare title', 2), false);
  assert.strictEqual(matchesSeasonTitle('Show bare title', null), true);
});
check('parseSorozatokEpisodeNums: anchored patterns beat last-two-integers', () => {
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show S02E03 2020'), { season: 2, episode: 3, anchored: true });
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show 2. évad 5. rész'), { season: 2, episode: 5, anchored: true });
  assert.deepStrictEqual(parseSorozatokEpisodeNums('Show 1 7'), { season: 1, episode: 7, anchored: false });
  assert.strictEqual(parseSorozatokEpisodeNums('Show no numbers'), null);
});
checkAsync('bounded cache clear(): in-flight pre-clear load cannot repopulate (epoch guard)', async () => {
  const c = createBoundedCache({ maxEntries: 10, ttlMs: 60000 });
  c.set('k', 'v1');
  assert.strictEqual(c.get('k'), 'v1');
  let resolveLoader;
  const p = c.getOrLoad('k2', () => new Promise(r => { resolveLoader = r; }));
  c.clear();
  assert.strictEqual(c.get('k'), undefined);
  resolveLoader('v2');
  await p;
  assert.strictEqual(c.get('k2'), undefined, 'pre-clear load must not repopulate');
  const v = await c.getOrLoad('k3', async () => 'v3');
  assert.strictEqual(v, 'v3');
  assert.strictEqual(c.get('k3'), 'v3', 'post-clear loads cache normally');
});
checkAsync('RPM migration: oversize hex body capped via safeFetch (null, no decrypt of garbage)', async () => {
  const big = 'ab'.repeat(1024 * 1024); // 2 MiB hex > 1 MiB cap
  setSafeFetcherForTests(createFetchBackedFetcher(async () => ({ ok: true, status: 200, text: async () => big, headers: { get: () => null } })));
  try {
    const out = await resolveRpmStream('https://rpmshare.rpmstream.live/e/abc12345');
    assert.strictEqual(out, null);
  } finally { setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } })); }
});
checkAsync('VOE-direct: HTTP redirect to evil host rejected (pinned transport + final-host policy)', async () => {
  // Phase 15 (F6): VOE-direct now rides the pinned safeFetch transport
  // (per-hop DNS validation; redirects revalidated) and discards any
  // body whose final host fails the strict VOE mirror policy.
  const { Readable } = require('node:stream');
  const fakeResp = (status, body, headers = {}) => {
    const stream = Readable.from([Buffer.from(String(body))]);
    return { status, headers, stream, destroy() { try { stream.destroy(); } catch {} } };
  };
  const calls = [];
  setSafeFetcherForTests(createSafeFetcher({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async (args) => {
      calls.push(`${args.servername}${args.path}`);
      if (args.servername === 'voe.sx') return fakeResp(302, '', { location: 'https://evil.example/phish' });
      return fakeResp(404, '');
    },
  }));
  try {
    const out = await extractVoeDirectStreams('https://voe.sx/e/abc12345', 'P', 'T', 'src', null);
    assert.deepStrictEqual(out, [], 'evil-redirect content must be discarded');
    assert.ok(calls.some(c => c.startsWith('voe.sx')), 'pinned transport must be used for the VOE leg');
  } finally { setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } })); }
});
checkAsync('VOE-direct: oversize body capped via pinned transport', async () => {
  const { Readable } = require('node:stream');
  const fakeResp = (status, body, headers = {}) => {
    const stream = Readable.from([Buffer.from(String(body))]);
    return { status, headers, stream, destroy() { try { stream.destroy(); } catch {} } };
  };
  setSafeFetcherForTests(createSafeFetcher({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => fakeResp(200, 'a'.repeat(3 * 1024 * 1024)),
  }));
  try {
    const out = await extractVoeDirectStreams('https://voe.sx/e/abc12345', 'P', 'T', 'src', null);
    assert.deepStrictEqual(out, [], 'oversize body must be capped/rejected, never parsed');
  } finally { setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } })); }
});
function fakeReaderRes(status, chunks, headers = {}) {
  let i = 0;
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => (headers[String(k).toLowerCase()] ?? null) },
    body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {} }), cancel: async () => {} },
    text: async () => '',
  };
}
checkAsync('Mindjart listing: same-host redirect followed, evil redirect rejected, oversize rejected', async () => {
  const orig = globalThis.fetch;
  let mode = 'samehost';
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (mode === 'samehost') {
      if (u.includes('/links/vv/')) return fakeReaderRes(302, [], { location: 'https://mindjart.megnezed.com/final' });
      return fakeReaderRes(200, [Buffer.from('listing-ok')]);
    }
    if (mode === 'evil') return fakeReaderRes(302, [], { location: 'https://evil.example/steal' });
    return fakeReaderRes(200, [Buffer.alloc(1024 * 1024, 0x61), Buffer.alloc(1024 * 1024, 0x61), Buffer.alloc(1024 * 1024, 0x61)]);
  };
  try {
    const ok = await fetchMindjartListingPage('https://mindjart.megnezed.com/links/vv/QUI=', {}, null);
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok._text, 'listing-ok');
    mode = 'evil';
    const evil = await fetchMindjartListingPage('https://mindjart.megnezed.com/links/vv/QUI=', {}, null);
    assert.strictEqual(evil.ok, false);
    assert.strictEqual(evil._rejected, true);
    mode = 'big';
    const big = await fetchMindjartListingPage('https://mindjart.megnezed.com/links/vv/QUI=', {}, null);
    assert.strictEqual(big.ok, false);
    assert.strictEqual(big._rejected, true);
  } finally { globalThis.fetch = orig; }
});
checkAsync('dispatcher: packer-empty filemoon falls through to extra dispatcher (no throw, array result)', async () => {
  setSafeFetcherForTests(createFetchBackedFetcher(async () => ({ ok: true, status: 200, text: async () => '<html>no streams here</html>', headers: { get: () => null } })));
  try {
    const out = await resolveAnyEmbed('https://filemoon.example/e/abc12345', 'T', 'Title', null, null, AbortSignal.timeout(6000));
    assert.ok(Array.isArray(out), 'fallthrough completes as array (Byse leg fails closed offline)');
  } finally { setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } })); }
});
checkAsync('muxed passthrough: trickling segment completes beyond connect budget; stalled segment is cut by watchdog', async () => {
  MODE = 'muxed';
  TRICKLE_MODE = null;
  TOKEN = 't3';
  _setFetchTimeoutMsForTests(400);
  try {
    const base = `http://127.0.0.1:${rubyServer.address().port}`;
    const watchUrl = `${base}/streamruby./watch.html`;
    const streams = await resolveExtraNetMoziHoster(watchUrl, 'Test', 'Ep 1', base);
    assert.ok(streams && streams[0] && streams[0].url.startsWith(base + '/proxy-ruby/'), 'muxed proxy stream minted');
    const pl = await (await fetch(streams[0].url)).text();
    const segRel = pl.split(/\r?\n/).filter(l => l && !l.startsWith('#'))[0];
    const segUrl = new URL(segRel, streams[0].url).href;
    // drip: 8 chunks × 120ms ≈ 960ms total > 400ms connect budget, gaps < stall budget
    TRICKLE_MODE = 'drip';
    const dripRes = await fetch(segUrl, { signal: AbortSignal.timeout(6000) });
    assert.strictEqual(dripRes.status, 200);
    const dripBuf = Buffer.from(await dripRes.arrayBuffer());
    assert.ok(dripBuf.length > 0, 'trickled segment completes');
    assert.deepStrictEqual(tsAudioPts(dripBuf), HU_PTS);
    // stall: headers + one chunk, then silence >> stall budget -> cut
    TRICKLE_MODE = 'stall';
    let stallBytes = 0; let stallErr = null;
    try {
      const stallRes = await fetch(segUrl, { signal: AbortSignal.timeout(6000) });
      const reader = stallRes.body.getReader();
      while (true) { const { done, value } = await reader.read(); if (done) break; stallBytes += value.length; }
    } catch (e) { stallErr = e; }
    const fullLen = makeVariantSeg(HU_PTS).length;
    assert.ok(stallErr || stallBytes < fullLen, `stalled segment must be cut (err=${stallErr && stallErr.name} bytes=${stallBytes}/${fullLen})`);
  } finally {
    TRICKLE_MODE = null;
    _setFetchTimeoutMsForTests(8000);
  }
});
checkAsync('concurrent expired-token segment fetches share ONE re-mint (embed hit delta = 1)', async () => {
  MODE = 'muxed';
  TOKEN = 't4';
  const base = `http://127.0.0.1:${rubyServer.address().port}`;
  const watchUrl = `${base}/streamruby./watch.html`;
  const streams = await resolveExtraNetMoziHoster(watchUrl, 'Test', 'Ep 1', base);
  assert.ok(streams && streams[0]);
  const pl = await (await fetch(streams[0].url)).text();
  const segRel = pl.split(/\r?\n/).filter(l => l && !l.startsWith('#'))[0];
  const segUrl = new URL(segRel, streams[0].url).href;
  TOKEN = 't5'; // expire all t4 URLs
  const hitsBefore = EMBED_HITS;
  const results = await Promise.all([0, 1, 2, 3, 4].map(() => fetch(segUrl, { signal: AbortSignal.timeout(8000) })));
  for (const r of results) { assert.strictEqual(r.status, 200, 'every concurrent segment recovers'); await r.arrayBuffer(); }
  const delta = EMBED_HITS - hitsBefore;
  assert.strictEqual(delta, 1, `exactly one re-mint embed fetch expected, got ${delta}`);
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try { await fn(); passed++; console.log(`  ✅ ${name}`); }
    catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
  }
  try { rubyServer.close(); } catch {}
  setSafeFetcherForTests(null);
  console.log(`\nPhase 11K reliability suite: ${passed} checks passed${process.exitCode ? ' (WITH FAILURES)' : ''}`);
  process.exit(process.exitCode || 0);
})();
