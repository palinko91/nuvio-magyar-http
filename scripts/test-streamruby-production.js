/**
 * Production StreamRuby tests: token-pair consistency, muxed-HU detection,
 * HU remux (TS transplant), proxy Range/HEAD, fallbacks. Fully offline:
 * synthetic TS segments served by a local fixture HTTP server that mimics
 * the StreamRuby landing/master/variant/rendition structure.
 * Exit code 0 on success.
 */
'use strict';
const assert = require('node:assert');
const http = require('node:http');

const {
  RUBY_UA,
  RUBY_HEADERS,
  prepareStreamRuby,
  remuxSegment,
  validateRemuxedSegment,
  tsAudioPts,
  tsHasAv,
  classifyAudioPts,
  segmentSequenceAligned,
  finalSegmentTailAllowance,
  handleRubyProxy
} = require('../src/utils/streamruby');
const { resolveExtraNetMoziHoster } = require('../src/utils/netmozi_hosters');
const { resolveAnyEmbed } = require('../src/utils/hosters');
// Phase 11G: StreamRuby resolution/proxy fetches use the pinned
// safeFetch boundary; this fixture server is loopback HTTP, so inject
// the test-only loopback fetcher (production default stays https-only).
const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
}
function checkAsync(name, fn) { asyncChecks.push([name, fn]); }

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
    // One PES per packet (synthetic; enough to exercise pid/sid/PTS logic).
    const p = Buffer.alloc(188, 0xab);
    p[0] = 0x47;
    p[1] = 0x40 | ((pid >> 8) & 0x1f);
    p[2] = pid & 0xff;
    const c = (this.cc.get(pid) || 0) & 15;
    this.cc.set(pid, c + 1);
    let off;
    if (pcr) {
      p[3] = 0x30 | c; // adaptation + payload
      p[4] = 7; // adaptation field length: flags + PCR
      p[5] = 0x10; // PCR flag
      p.writeUInt32BE(pts >>> 24, 6);
      p[10] = (pts >>> 16) & 0xff; p[11] = (pts >>> 8) & 0xff; p[12] = pts & 0xff;
      off = 12;
    } else {
      p[3] = 0x10 | c;
      off = 4;
    }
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
function fillerPacket(builder, pid) {
  return builder.packet(pid, false, Buffer.alloc(184, 0xef));
}
function makeVariantSeg(audioPtsList) {
  const b = new SegBuilder();
  b.packet(0, true, Buffer.alloc(184, 0));
  b.packet(0xfff, true, Buffer.alloc(184, 0));
  for (let i = 0; i < audioPtsList.length; i++) {
    b.pesPacket(0x100, 0xe0, 12090 + i * 3754, { pcr: true });
    b.pesPacket(0x101, 0xc0, audioPtsList[i]);
    fillerPacket(b, 0x100);
  }
  return b.build();
}
function makeHuSeg(ptsList = HU_PTS) {
  const b = new SegBuilder();
  b.packet(0, true, Buffer.alloc(184, 0));
  b.packet(0xfff, true, Buffer.alloc(184, 0));
  for (let i = 0; i < ptsList.length; i++) {
    b.pesPacket(0x100, 0xc0, ptsList[i], { pcr: true }); // PCR on audio: remux must strip
    fillerPacket(b, 0x100);
  }
  return b.build();
}
function makeEnSeg(ptsList = EN_PTS) {
  const b = new SegBuilder();
  b.packet(0, true, Buffer.alloc(184, 0));
  b.packet(0xfff, true, Buffer.alloc(184, 0));
  for (let i = 0; i < ptsList.length; i++) b.pesPacket(0x100, 0xc0, ptsList[i]);
  return b.build();
}
// Real S28E05 segment-0 PTS grids (ticks at 90kHz), measured live:
// variant matches English at indices 0,1,3 (index 2 deviates ~70ms),
// Hungarian only at the common index 0.
const E05_VARIANT_PTS = [9090, 69694, 132388, 197172, 264045, 328829, 395702];
const E05_EN_PTS = [9090, 69694, 138657, 197172, 261955, 326739, 393612];
const E05_HU_PTS = [9090, 71708, 138612, 203366, 268149, 332963, 397717];
function videoPtsList(buf) {
  const out = [];
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47) continue;
    const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2];
    let off = i + 4; if (buf[i + 3] & 0x20) off += 1 + buf[i + 4];
    if ((buf[i + 3] & 0x10) && (buf[i + 1] & 0x40) && buf[off] === 0 && buf[off + 1] === 0 && buf[off + 2] === 1 && buf[off + 3] >= 0xe0) {
      out.push(((buf[off + 9] & 0x0e) * 2 ** 29) + (buf[off + 10] * 2 ** 22) + (((buf[off + 11] & 0xfe) >> 1) * 2 ** 15) + (buf[off + 12] * 2 ** 7) + ((buf[off + 13] & 0xfe) >> 1));
      if (out.length >= 3) break;
    }
  }
  return out;
}

console.log('TS remux unit');
check('remux transplants HU audio, preserves video, strips PCR, renumbers CC', () => {
  const variant = makeVariantSeg(EN_PTS);
  const hu = makeHuSeg();
  const out = remuxSegment(variant, hu);
  assert.deepStrictEqual(tsAudioPts(out), HU_PTS, 'output audio PTS == HU');
  assert.deepStrictEqual(videoPtsList(out), [12090, 15844, 19598], 'video PTS unchanged');
  assert.strictEqual(validateRemuxedSegment(out, hu), true, 'sync/CC/single-PCR validation passes');
  assert.ok(out.length % 188 === 0, 'packet aligned');
  // EN audio (pid 0x101 with EN pts) must be gone: no packet should carry EN pts pattern
  assert.notDeepStrictEqual(tsAudioPts(out), EN_PTS);
});
check('remux rejects segments without audio pid', () => {
  assert.throws(() => remuxSegment(makeVariantSeg(EN_PTS), Buffer.alloc(188 * 4, 0x47)));
});
check('video-only remux (null HU) drops variant audio, keeps video/PAT, validates', () => {
  const out = remuxSegment(makeVariantSeg(EN_PTS), null);
  assert.deepStrictEqual(tsAudioPts(out), [], 'no audio retained (no EN substitution)');
  assert.strictEqual(tsHasAv(out).v, true, 'video PES present');
  assert.deepStrictEqual(videoPtsList(out), [12090, 15844, 19598], 'video PTS unchanged');
  assert.strictEqual(validateRemuxedSegment(out, null), true, 'sync/CC/single-PCR + video-only validation passes');
  let hasPat = false;
  for (let i = 0; i + 188 <= out.length; i += 188) {
    if (out[i] === 0x47 && (((out[i + 1] & 0x1f) << 8) | out[i + 2]) === 0) hasPat = true;
  }
  assert.ok(hasPat, 'PAT packet preserved');
  assert.ok(out.length % 188 === 0, 'packet aligned');
});
check('PTS scoring: S28E05-like deviation still classifies EN (margin rule)', () => {
  assert.strictEqual(classifyAudioPts(E05_VARIANT_PTS, E05_HU_PTS, E05_EN_PTS), 'en');
});
check('PTS scoring: clear HU / clear EN classification', () => {
  assert.strictEqual(classifyAudioPts(HU_PTS, HU_PTS, EN_PTS), 'hu');
  assert.strictEqual(classifyAudioPts(EN_PTS, HU_PTS, EN_PTS), 'en');
});
check('PTS scoring: tied/ambiguous and thin-margin evidence -> null (fallback)', () => {
  assert.strictEqual(classifyAudioPts([0, 1, 2, 3], [0, 1, 2, 3], [0, 1, 2, 3]), null, 'exact tie');
  assert.strictEqual(classifyAudioPts([0, 1, 2, 3], [0, 1, 8, 9], [0, 1, 2, 9]), null, 'margin 1 (EN 3 vs HU 2)');
});
check('PTS scoring: insufficient PES samples -> null (fallback)', () => {
  assert.strictEqual(classifyAudioPts([9090, 69694], [9090, 71708], [9090, 69694]), null);
  assert.strictEqual(classifyAudioPts([], [], []), null);
});
check('segment alignment + tail allowance helpers', () => {
  assert.strictEqual(segmentSequenceAligned(['a/seg-1-v.ts?t=1', 'a/seg-2-v.ts?t=1'], ['a/seg-1-a.ts?t=2']), true);
  assert.strictEqual(segmentSequenceAligned(['a/seg-1-v.ts', 'a/seg-2-v.ts', 'a/seg-3-v.ts'], ['a/seg-1-a.ts', 'a/seg-3-a.ts']), false, 'middle gap shifts numbers');
  assert.strictEqual(segmentSequenceAligned(['v0.ts', 'v1.ts'], ['h0.ts']), true, 'no seg-number shape: unverifiable, count rules govern');
  assert.strictEqual(finalSegmentTailAllowance('#EXTINF:5.000,\na.ts\n#EXTINF:1.031,\nb.ts\n'), true, 'S28E05-shape tail');
  assert.strictEqual(finalSegmentTailAllowance('#EXTINF:5.000,\na.ts\n#EXTINF:0.050,\nb.ts\n'), false, 'S27E01-shape sub-0.5s tail');
});

// --- Fixture server mimicking StreamRuby structure ---
let MODE = 'remux';
const seenHeaders = [];
function masterText(base, withHu) {
  const media = withHu
    ? '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",NAME="Magyar",LANGUAGE="hu",AUTOSELECT=YES,DEFAULT=YES,CHANNELS="2",URI="' + base + '/hu.m3u8"\n' +
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",NAME="English",LANGUAGE="en",AUTOSELECT=NO,DEFAULT=NO,CHANNELS="2",URI="' + base + '/en.m3u8"\n'
    : '';
  return '#EXTM3U\n#EXT-X-VERSION:3\n' + media +
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1600x900,FRAME-RATE=23.974,CODECS="avc1.640028,mp4a.40.2",AUDIO="audio0"\n' + base + '/variant.m3u8\n';
}
function mediaPlaylist(segNames, durs) {
  let s = '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-PLAYLIST-TYPE:VOD\n';
  segNames.forEach((n, i) => { s += `#EXTINF:${(durs && durs[i] !== undefined ? durs[i] : 5).toFixed(3)},\n` + n + '\n'; });
  return s + '#EXT-X-ENDLIST\n';
}
function fixture() {
  const base = {
    vNames: ['v0.ts', 'v1.ts'], hNames: ['h0.ts', 'h1.ts'], eNames: ['e0.ts', 'e1.ts'],
    vDurs: [5, 5], hDurs: [5, 5], eDurs: [5, 5],
    vPts: EN_PTS, hPts: HU_PTS, ePts: EN_PTS
  };
  switch (MODE) {
    case 'muxed': return { ...base, vPts: HU_PTS };
    case 'e05like': return { ...base, vPts: E05_VARIANT_PTS, hPts: E05_HU_PTS, ePts: E05_EN_PTS };
    case 'tie': return { ...base, vPts: [9090, 71708, 138612, 203366], hPts: [9090, 71708, 138612, 203366], ePts: [9090, 71708, 138612, 203366] };
    case 'fewpes': return { ...base, vPts: EN_PTS.slice(0, 2), hPts: HU_PTS.slice(0, 2), ePts: EN_PTS.slice(0, 2) };
    case 'hushort': return {
      vNames: ['seg-1-v.ts', 'seg-2-v.ts'], hNames: ['seg-1-a.ts'], eNames: ['seg-1-a2.ts', 'seg-2-a2.ts'],
      vDurs: [5, 1.031], hDurs: [5], eDurs: [5, 1.031], vPts: EN_PTS, hPts: HU_PTS, ePts: EN_PTS
    };
    case 'humid': return {
      vNames: ['seg-1-v.ts', 'seg-2-v.ts', 'seg-3-v.ts'], hNames: ['seg-1-a.ts', 'seg-3-a.ts'],
      eNames: ['seg-1-a2.ts', 'seg-2-a2.ts', 'seg-3-a2.ts'],
      vDurs: [5, 5, 1.031], hDurs: [5, 5], eDurs: [5, 5, 1.031], vPts: EN_PTS, hPts: HU_PTS, ePts: EN_PTS
    };
    case 'hushort2': return {
      vNames: ['seg-1-v.ts', 'seg-2-v.ts', 'seg-3-v.ts'], hNames: ['seg-1-a.ts'],
      eNames: ['seg-1-a2.ts', 'seg-2-a2.ts', 'seg-3-a2.ts'],
      vDurs: [5, 5, 1.031], hDurs: [5], eDurs: [5, 5, 1.031], vPts: EN_PTS, hPts: HU_PTS, ePts: EN_PTS
    };
    default: return base; // remux / nohu / invalid
  }
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  seenHeaders.push({ path: u.pathname, ua: req.headers['user-agent'] || '', al: req.headers['accept-language'] || '' });
  const base = `http://${req.headers.host}`;
  const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  if (await handleRubyProxy(req, res)) return;
  if (u.pathname === '/embed/watch.html' || u.pathname === '/streamruby./watch.html') {
    return send(200, `<html><head><title>Watch Test EP</title></head><body><script>var m="${base}/master.m3u8";</script></body></html>`, 'text/html');
  }
  if (u.pathname === '/master.m3u8') return send(200, masterText(base, MODE !== 'nohu'));
  const fx = fixture();
  if (u.pathname === '/variant.m3u8') return send(200, mediaPlaylist(fx.vNames, fx.vDurs));
  if (u.pathname === '/hu.m3u8') return send(200, mediaPlaylist(fx.hNames, fx.hDurs));
  if (u.pathname === '/en.m3u8') return send(200, mediaPlaylist(fx.eNames, fx.eDurs));
  const segName = u.pathname.split('/').pop();
  if (fx.vNames.includes(segName)) {
    if (MODE === 'invalid') return send(200, Buffer.alloc(188 * 4, 0x11));
    return send(200, makeVariantSeg(fx.vPts), 'video/MP2T');
  }
  if (fx.hNames.includes(segName)) return send(200, makeHuSeg(fx.hPts), 'video/MP2T');
  if (fx.eNames.includes(segName)) return send(200, makeEnSeg(fx.ePts), 'video/MP2T');
  return send(404, 'nf');
});

console.log('StreamRuby classification + proxy (fixture server)');
checkAsync('remux mode: EN variant + HU rendition -> proxy remux stream', async (ctx) => {
  MODE = 'remux';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'remux');
  const streams = await resolveExtraNetMoziHoster(ctx.watchUrl, 'Test', 'Ep 1', ctx.base);
  assert.strictEqual(streams.length, 1);
  assert.ok(streams[0].url.startsWith(ctx.base + '/proxy-ruby/'), 'proxy url: ' + streams[0].url);
  assert.ok(!streams[0].url.includes('/variant.m3u8'), 'signed upstream hidden');
  const pl = await (await fetch(streams[0].url, { headers: { 'User-Agent': 'TV-SIM' } })).text();
  assert.ok(pl.includes('/proxy-ruby-seg/'), 'segments rewritten to proxy');
  const segUrl = new URL(pl.split(/\r?\n/).filter((l) => l && !l.startsWith('#'))[0], streams[0].url).href;
  const seg = Buffer.from(await (await fetch(segUrl, { headers: { 'User-Agent': 'TV-SIM' } })).arrayBuffer());
  assert.deepStrictEqual(tsAudioPts(seg), HU_PTS, 'proxied remuxed segment carries HU audio');
  const rr = await fetch(segUrl, { headers: { Range: 'bytes=1000-1999' } });
  assert.strictEqual(rr.status, 206);
  assert.strictEqual(rr.headers.get('content-range'), `bytes 1000-1999/${seg.length}`);
  await rr.arrayBuffer();
  const hr = await fetch(streams[0].url, { method: 'HEAD' });
  assert.strictEqual(hr.status, 200);
});
checkAsync('muxed-hu mode: variant audio == HU -> proxy passthrough stream', async (ctx) => {
  MODE = 'muxed';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'muxed-hu');
  const streams = await resolveExtraNetMoziHoster(ctx.watchUrl, 'Test', 'Ep 1', ctx.base);
  assert.strictEqual(streams.length, 1);
  assert.ok(streams[0].url.startsWith(ctx.base + '/proxy-ruby/'));
  const pl = await (await fetch(streams[0].url)).text();
  const segUrl = new URL(pl.split(/\r?\n/).filter((l) => l && !l.startsWith('#'))[0], streams[0].url).href;
  const seg = Buffer.from(await (await fetch(segUrl)).arrayBuffer());
  assert.deepStrictEqual(tsAudioPts(seg), HU_PTS, 'passthrough segment keeps HU audio');
});
checkAsync('missing HU rendition -> backend-session fallback proxy (no client mint headers, no HU claim)', async (ctx) => {
  MODE = 'nohu';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'fallback');
  const streams = await resolveExtraNetMoziHoster(ctx.watchUrl, 'Test', 'Ep 1', ctx.base);
  assert.strictEqual(streams.length, 1);
  // Phase 11M: fallback is proxied server-side like verified modes;
  // the (UA, Accept-Language) mint pair never reaches the client.
  assert.ok(/\/proxy-ruby\/[0-9a-f]+\.m3u8$/.test(streams[0].url), 'fallback session proxy URL');
  assert.ok(!streams[0].headers || !Object.keys(streams[0].headers).length, 'no client mint headers');
  assert.strictEqual(streams[0].huEvidence, 'none');
});
checkAsync('invalid TS segments -> fallback, never remux', async (ctx) => {
  MODE = 'invalid';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'fallback');
});
checkAsync('S28E05-like PTS deviation -> remux, proxied seg0 carries HU audio', async (ctx) => {
  MODE = 'e05like';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'remux');
  const streams = await resolveExtraNetMoziHoster(ctx.watchUrl, 'Test', 'Ep 5', ctx.base);
  assert.strictEqual(streams.length, 1);
  assert.ok(streams[0].url.startsWith(ctx.base + '/proxy-ruby/'));
  const pl = await (await fetch(streams[0].url)).text();
  const segUrl = new URL(pl.split(/\r?\n/).filter((l) => l && !l.startsWith('#'))[0], streams[0].url).href;
  const seg = Buffer.from(await (await fetch(segUrl)).arrayBuffer());
  assert.deepStrictEqual(tsAudioPts(seg), E05_HU_PTS, 'remuxed audio PTS == HU rendition');
});
checkAsync('ambiguous tied PTS evidence -> fallback', async (ctx) => {
  MODE = 'tie';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'fallback');
});
checkAsync('insufficient PES samples -> fallback', async (ctx) => {
  MODE = 'fewpes';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'fallback');
});
checkAsync('HU one segment shorter (tail) -> remux; final segment served video-only', async (ctx) => {
  MODE = 'hushort';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'remux');
  assert.strictEqual(decision.huSegs.length, decision.variantSegs.length - 1);
  const streams = await resolveExtraNetMoziHoster(ctx.watchUrl, 'Test', 'Ep 5', ctx.base);
  assert.strictEqual(streams.length, 1);
  const pl = await (await fetch(streams[0].url)).text();
  const segLines = pl.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  assert.strictEqual(segLines.length, 2, 'variant segment count preserved in proxy playlist');
  const seg0 = Buffer.from(await (await fetch(new URL(segLines[0], streams[0].url).href)).arrayBuffer());
  assert.deepStrictEqual(tsAudioPts(seg0), HU_PTS, 'seg0 remuxed with HU audio');
  const tailRes = await fetch(new URL(segLines[1], streams[0].url).href);
  assert.strictEqual(tailRes.status, 200, 'final segment served');
  const tail = Buffer.from(await tailRes.arrayBuffer());
  assert.deepStrictEqual(tsAudioPts(tail), [], 'final segment: audio dropped, no EN substitution');
  assert.strictEqual(tsHasAv(tail).v, true, 'final segment: video present');
  assert.strictEqual(validateRemuxedSegment(tail, null), true, 'final segment: sync/CC/single-PCR valid');
  assert.ok(videoPtsList(tail).length > 0, 'final segment: video PTS present');
});
checkAsync('HU missing a middle segment -> fallback', async (ctx) => {
  MODE = 'humid';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'fallback');
});
checkAsync('HU more than one segment missing -> fallback', async (ctx) => {
  MODE = 'hushort2';
  const decision = await prepareStreamRuby(ctx.watchUrl);
  assert.strictEqual(decision.mode, 'fallback');
});
checkAsync('no hostUrl -> verified modes degrade to master fallback (never proxy-less signed variant)', async (ctx) => {
  MODE = 'muxed';
  delete process.env.HOST_URL; delete process.env.EXTERNAL_PROXY_URL;
  const streams = await resolveExtraNetMoziHoster(ctx.watchUrl, 'Test', 'Ep 1', null);
  assert.strictEqual(streams.length, 1);
  assert.ok(streams[0].url.includes('/master.m3u8'), 'falls back to master without proxy base');
});
checkAsync('dispatcher routes streamruby through resolveAnyEmbed with hostUrl', async (ctx) => {
  MODE = 'remux';
  const streams = await resolveAnyEmbed(ctx.watchUrl, 'Test', 'Ep 1', null, ctx.base);
  assert.strictEqual(streams.length, 1);
  assert.ok(streams[0].url.startsWith(ctx.base + '/proxy-ruby/'));
});
checkAsync('all upstream ruby fetches use the exact mint (UA, Accept-Language) pair', async (ctx) => {
  MODE = 'remux';
  seenHeaders.length = 0;
  await prepareStreamRuby(ctx.watchUrl);
  assert.ok(seenHeaders.length >= 4, 'several upstream fetches recorded');
  for (const h of seenHeaders) {
    assert.strictEqual(h.ua, RUBY_UA, `UA mismatch on ${h.path}`);
    assert.strictEqual(h.al, '*', `AL mismatch on ${h.path}`);
  }
  assert.strictEqual(RUBY_HEADERS['Accept-Language'], '*');
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const ctx = { base: `http://127.0.0.1:${port}`, watchUrl: `http://127.0.0.1:${port}/streamruby./watch.html` };
  try {
    for (const [name, fn] of asyncChecks) {
      try { await fn(ctx); passed++; console.log(`  ✅ ${name}`); }
      catch (e) { console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1; }
    }
  } finally { server.close(); }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
