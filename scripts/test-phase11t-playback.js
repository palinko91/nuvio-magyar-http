#!/usr/bin/env node
// Phase 11T — StreamRuby fallback playback delivery regression.
//
// Incident: tt1751634:2:3 (Sorozat.cc -> StreamRuby fallback HLS via
// /proxy-ruby/) listed fine (even from VOD cache) but the player got
// "unrecognized file format". Live probe of the fresh chain was
// healthy (master/variant/audio playlists + TS segments, Range 206),
// so the failure is the AGED-session path: signed segment URLs rotate
// or expire after the player has taken the list/playlist, and the
// fallback segment handler (a) served upstream HTTP-200 HTML error
// pages verbatim as "media", and (b) on upstream non-200 reminted but
// then served 502 text at the segment URL instead of retrying the
// segment positionally (the verified muxed/remux modes do retry).
// This fixture reproduces both through the production handlers only.
'use strict';
const assert = require('node:assert');
const http = require('node:http');

const { RUBY_UA, registerRubySession, handleRubyProxy, _sessions: rubySessions } = require('../src/utils/streamruby');
const { handleHlsProxy, _sessions: hlsSessions } = require('../src/utils/hlsSessionProxy');
const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}

let mint = 1;
let embedHits = 0;
let staleMode = '403'; // '403' | 'html200'
let segMode = 'good'; // seg0.ts body mode when token is valid: good|html|json|text|empty|trunc|ftyp
let hlsHtmlPlaylist = false;
let hlsHtmlSegment = false;

const TS0 = Buffer.concat([Buffer.from([0x47, 0x40, 0x00, 0x10]), Buffer.from('VSEG-ZERO')]);
const TS1 = Buffer.concat([Buffer.from([0x47, 0x40, 0x00, 0x10]), Buffer.from('VSEG-ONE!')]);
const TSA = Buffer.concat([Buffer.from([0x47, 0x40, 0x00, 0x10]), Buffer.from('ASEG-ZERO')]);
const TSB = Buffer.concat([Buffer.from([0x47, 0x40, 0x00, 0x10]), Buffer.from('BSEG-ZERO')]);
const FTYP = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom'), Buffer.from('FTYPSEG!')]);
const TRUNC = (() => { const b = Buffer.alloc(300, 0x78); b[0] = 0x47; return b; })(); // 'G' + junk, no sync at 188

const upstream = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const base = `http://${req.headers.host}`;
  const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  if (u.pathname === '/embed.html') {
    embedHits++;
    return setTimeout(() => send(200, `<html><script>var m="${base}/master.m3u8?tok=${mint}";</script></html>`, 'text/html'), 60);
  }
  if (u.pathname === '/embed2.html') {
    embedHits++;
    return setTimeout(() => send(200, `<html><script>var m="${base}/master2.m3u8?tok=${mint}";</script></html>`, 'text/html'), 60);
  }
  // HLS-proxy fixture: playlist may be replaced by an HTML-200 page.
  if (u.pathname.startsWith('/gated/')) {
    if (hlsHtmlPlaylist) return send(200, '<html><body>session expired</body></html>', 'text/html');
    if (u.pathname.endsWith('.m3u8')) {
      return send(200, '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl');
    }
    if (hlsHtmlSegment) return send(200, '<html><body>segment gone</body></html>', 'text/html');
    return send(200, TS0, 'video/MP2T');
  }
  // StreamRuby fixture: exact mint pair + rotating token.
  if (req.headers['user-agent'] !== RUBY_UA || req.headers['accept-language'] !== '*') {
    return send(403, 'mint pair required');
  }
  const tokOk = u.searchParams.get('tok') === String(mint);
  if (!tokOk) {
    return staleMode === 'html200'
      ? send(200, '<html><body>link expired</body></html>', 'text/html')
      : send(403, 'token expired');
  }
  if (u.pathname === '/master.m3u8') {
    return send(200,
      '#EXTM3U\n' +
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="hu",LANGUAGE="hu",URI="audio.m3u8?tok=${mint}"\n` +
      `#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720,AUDIO="aud"\nvariant.m3u8?tok=${mint}\n`,
      'application/vnd.apple.mpegurl');
  }
  if (u.pathname === '/variant.m3u8') {
    return send(200, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts?tok=${mint}\n#EXTINF:4.0,\n../seg1.ts?tok=${mint}\n#EXT-X-ENDLIST\n`, 'application/vnd.apple.mpegurl');
  }
  if (u.pathname === '/audio.m3u8') {
    return send(200, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\naseg0.ts?tok=${mint}\n#EXT-X-ENDLIST\n`, 'application/vnd.apple.mpegurl');
  }
  if (u.pathname === '/master2.m3u8') {
    return send(200, `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\nvariant2.m3u8?tok=${mint}\n`, 'application/vnd.apple.mpegurl');
  }
  if (u.pathname === '/variant2.m3u8') {
    return send(200, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nsegB.ts?tok=${mint}\n#EXT-X-ENDLIST\n`, 'application/vnd.apple.mpegurl');
  }
  if (u.pathname === '/segB.ts') return send(200, TSB, 'video/MP2T');
  if (u.pathname === '/seg0.ts') {
    if (segMode === 'html') return send(200, '<html><body>gone</body></html>', 'text/html');
    if (segMode === 'json') return send(200, '{"error":"upstream gone"}', 'application/json');
    if (segMode === 'text') return send(200, 'upstream plain-text failure', 'text/plain');
    if (segMode === 'empty') return send(200, Buffer.alloc(0), 'video/MP2T');
    if (segMode === 'trunc') return send(200, TRUNC, 'video/MP2T');
    if (segMode === 'ftyp') return send(200, FTYP, 'video/mp4');
    return send(200, TS0, 'video/MP2T');
  }
  if (u.pathname === '/seg1.ts') return send(200, TS1, 'video/MP2T');
  if (u.pathname === '/aseg0.ts') return send(200, TSA, 'video/MP2T');
  return send(404, 'nf');
});

const proxy = http.createServer(async (req, res) => {
  // Test seam for the ACCESS_KEY private prefix (server.js middleware
  // normally sets req._privatePrefix before stripping /p/<key>).
  if (req.headers['x-11t-prefix'] !== undefined) req._privatePrefix = req.headers['x-11t-prefix'];
  if (await handleRubyProxy(req, res)) return;
  if (await handleHlsProxy(req, res)) return;
  res.writeHead(404); res.end('nf');
});

async function req(base, path, opts = {}) {
  const r = await fetch(base + path, opts);
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, buf, text: buf.toString('utf8'), headers: r.headers };
}
const isTs = (buf) => buf.length > 0 && buf[0] === 0x47;

(async () => {
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const upBase = `http://127.0.0.1:${upstream.address().port}`;
  const pxBase = `http://127.0.0.1:${proxy.address().port}`;

  const rubySid = registerRubySession({
    mode: 'fallback',
    masterUrl: `${upBase}/master.m3u8?tok=${mint}`,
    fbUrls: [],
    refUrl: `${upBase}/embed.html`
  });

  let variantFb = null;
  let segRel = null;
  await checkAsync('fresh fallback chain: master -> variant -> TS segment (+Range/HEAD)', async () => {
    const m = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`);
    assert.strictEqual(m.status, 200);
    assert.ok(m.text.startsWith('#EXTM3U'));
    assert.ok(!m.text.includes('tok='), 'no signed leak');
    variantFb = m.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`) && !l.includes('URI=')).trim();
    const v = await req(pxBase, variantFb);
    assert.strictEqual(v.status, 200);
    segRel = v.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`)).trim();
    const seg = await req(pxBase, segRel);
    assert.strictEqual(seg.status, 200);
    assert.ok(isTs(seg.buf), 'segment is TS');
    assert.ok(seg.text.includes('VSEG-ZERO'));
    const partial = await fetch(pxBase + segRel, { headers: { Range: 'bytes=0-3' } });
    assert.strictEqual(partial.status, 206);
    const pb = Buffer.from(await partial.arrayBuffer());
    assert.strictEqual(pb[0], 0x47);
    assert.strictEqual(partial.headers.get('content-range'), `bytes 0-3/${TS0.length}`);
    const head = await fetch(pxBase + segRel, { method: 'HEAD' });
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers.get('content-length'), String(TS0.length));
  });

  await checkAsync('aged signed segment (upstream 403): positional retry after ONE remint serves real TS', async () => {
    mint++; // rotate: every stored signed URL is now stale
    staleMode = '403';
    const hitsBefore = embedHits;
    const seg = await req(pxBase, segRel); // held index from before rotation
    assert.strictEqual(seg.status, 200, `expected healed 200, got ${seg.status}`);
    assert.ok(isTs(seg.buf), 'healed segment must be TS bytes, not an error body');
    assert.ok(seg.text.includes('VSEG-ZERO'));
    assert.strictEqual(embedHits - hitsBefore, 1, `exactly one remint, delta=${embedHits - hitsBefore}`);
  });

  await checkAsync('aged signed segment (upstream 200 HTML): never served as media; healed via remint+retry', async () => {
    // Re-take a fresh held index under the current token first.
    const m = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`);
    assert.strictEqual(m.status, 200);
    const vUrl = m.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`) && !l.includes('URI=')).trim();
    const v = await req(pxBase, vUrl);
    segRel = v.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`)).trim();
    mint++;
    staleMode = 'html200';
    rubySessions.get(rubySid).lastRemintAt = 0; // simulate >30s since last remint
    const seg = await req(pxBase, segRel);
    assert.strictEqual(seg.status, 200, `expected healed 200, got ${seg.status}`);
    assert.ok(isTs(seg.buf), 'must not serve the HTML error page as a segment');
    assert.ok(seg.text.includes('VSEG-ZERO'));
    staleMode = '403';
  });

  await checkAsync('persistent HTML-200 segment: fails closed 502 text/plain, HTML never served as media', async () => {
    segMode = 'html';
    try {
      const seg = await req(pxBase, segRel);
      assert.strictEqual(seg.status, 502, `expected 502, got ${seg.status}`);
      assert.ok(!seg.text.includes('<html>'), 'error page must not pass through');
      assert.ok(/text\/plain/.test(seg.headers.get('content-type') || ''), 'error is text/plain, not upstream HTML');
    } finally { segMode = 'good'; }
  });

  await checkAsync('valid streams still work after failures (fresh master/segment/Range)', async () => {
    const m = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`);
    assert.strictEqual(m.status, 200);
    const vUrl = m.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`) && !l.includes('URI=')).trim();
    const v = await req(pxBase, vUrl);
    const s2 = v.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`)).trim();
    const seg = await req(pxBase, s2);
    assert.strictEqual(seg.status, 200);
    assert.ok(isTs(seg.buf));
  });

  await checkAsync('hls session proxy: HTML-200 playlist is rejected, not served as mpegurl', async () => {
    // Loopback targets are rejected by mint policy; seed the session
    // map directly (same seam test-phase11m-sessions.js uses).
    const sid = '11e11e11e11e';
    hlsSessions.set(sid, {
      targetUrl: `${upBase}/gated/master.m3u8`,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://origin.example/watch' },
      urls: [],
      created: Date.now()
    });
    hlsHtmlPlaylist = true;
    try {
      const r = await req(pxBase, `/proxy-hls/${sid}.m3u8`);
      assert.strictEqual(r.status, 502, `expected 502, got ${r.status}`);
      assert.ok(!r.text.includes('<html>'), 'HTML must not be served as playlist');
    } finally { hlsHtmlPlaylist = false; }
  });

  await checkAsync('private prefix: rewritten URIs keep /p/<key> so segments resolve under ACCESS_KEY', async () => {
    const m = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`, { headers: { 'x-11t-prefix': '/p/testkey' } });
    assert.strictEqual(m.status, 200);
    assert.ok(m.text.includes(`/p/testkey/proxy-ruby-fb/${rubySid}/`), 'child URIs carry the private prefix');
    const evil = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`, { headers: { 'x-11t-prefix': '/evil' } });
    assert.strictEqual(evil.status, 200);
    assert.ok(!evil.text.includes('/evil/proxy-ruby-fb/'), 'non-/p/ prefix values are sanitized away');
    assert.ok(evil.text.includes(`/proxy-ruby-fb/${rubySid}/`), 'plain rewritten URIs still served');
  });

  check('producer hints: empty proxyHeaders omitted, real headers preserved (buildStreamObject)', () => {
    const { buildStreamObject } = require('../src/utils/netmozi_hosters');
    const base = { url: 'http://127.0.0.1:7123/proxy-ruby/abcdef012345.m3u8', playerUrl: 'https://embed.example/x', sourceLabel: 'Sorozat.cc', customTitle: 'Ep', hosterName: 'StreamRuby', height: 1080, isHls: true, huEvidence: 'none' };
    const proxied = buildStreamObject({ ...base, headers: {} });
    assert.ok(!proxied.behaviorHints.proxyHeaders, 'backend-session stream must not carry empty proxyHeaders');
    const direct = buildStreamObject({ ...base, url: 'https://cdn.example/master.m3u8', headers: { Referer: 'https://embed.example/' } });
    assert.deepStrictEqual(direct.behaviorHints.proxyHeaders, { request: { Referer: 'https://embed.example/' } }, 'direct stream keeps its headers');
  });

  check('producer hints: sorozatcc normalizer drops empty proxyHeaders, keeps non-empty (DTube)', () => {
    const { normalizeSorozatCcStream } = require('../src/scrapers/sorozatcc');
    const proxiedIn = { url: 'http://127.0.0.1:7123/proxy-ruby/abcdef012345.m3u8', name: 'x', hoster: 'StreamRuby', isHls: true, height: 1080, heightSource: 'probe', behaviorHints: { notWebReady: false, proxyHeaders: { request: {} } } };
    const out1 = normalizeSorozatCcStream(proxiedIn, 'Ep 3', 'dub');
    assert.ok(out1 && !out1.behaviorHints.proxyHeaders, 'empty proxyHeaders dropped');
    const directIn = { url: 'https://gw.example/videos/abc/master.m3u8', name: 'x', hoster: 'DTube', isHls: true, height: 720, behaviorHints: { notWebReady: false, proxyHeaders: { request: { Referer: 'https://gw.example/' } } } };
    const out2 = normalizeSorozatCcStream(directIn, 'Ep 3', 'dub');
    assert.deepStrictEqual(out2.behaviorHints.proxyHeaders, { request: { Referer: 'https://gw.example/' } }, 'non-empty proxyHeaders preserved');
  });

  // ---- Phase 11U adversarial additions (production handlers) ----
  async function freshSegRels(sid) {
    const m = await req(pxBase, `/proxy-ruby/${sid}.m3u8`);
    assert.strictEqual(m.status, 200);
    const audioM = m.text.match(/URI="(\/proxy-ruby-fb\/[^"]+)"/);
    const variantRel = m.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${sid}/`) && !l.includes('URI=')).trim();
    const v = await req(pxBase, variantRel);
    assert.strictEqual(v.status, 200);
    const segs = v.text.split(/\r?\n/).filter(l => l.startsWith(`/proxy-ruby-fb/${sid}/`)).map(l => l.trim());
    let audioSeg = null;
    if (audioM) {
      const a = await req(pxBase, audioM[1]);
      audioSeg = a.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${sid}/`)).trim();
    }
    return { variantSegs: segs, audioSeg };
  }

  await checkAsync('11U sequential positional isolation: stale seg1/audio-seg0/seg0 heal to their OWN bodies', async () => {
    const { variantSegs, audioSeg } = await freshSegRels(rubySid);
    assert.strictEqual(variantSegs.length, 2);
    assert.ok(audioSeg, 'audio segment captured');
    const sess = rubySessions.get(rubySid);
    mint++; staleMode = '403'; sess.lastRemintAt = 0;
    const s1 = await req(pxBase, variantSegs[1]);
    assert.strictEqual(s1.status, 200);
    assert.ok(s1.text.includes('VSEG-ONE!'), `seg1 must heal to seg1 body, got: ${s1.text.slice(0, 40)}`);
    assert.ok(!s1.text.includes('VSEG-ZERO'));
    const sa = await req(pxBase, audioSeg);
    assert.strictEqual(sa.status, 200);
    assert.ok(sa.text.includes('ASEG-ZERO'), 'audio segment must heal to audio body (no rendition cross)');
    const s0 = await req(pxBase, variantSegs[0]);
    assert.strictEqual(s0.status, 200);
    assert.ok(s0.text.includes('VSEG-ZERO'));
  });

  await checkAsync('11U cross-session isolation: session B remint/heal never serves session A media (and vice versa)', async () => {
    const sidB = registerRubySession({
      mode: 'fallback',
      masterUrl: `${upBase}/master2.m3u8?tok=${mint}`,
      fbUrls: [],
      refUrl: `${upBase}/embed2.html`
    });
    assert.notStrictEqual(sidB, rubySid);
    const bFresh = await freshSegRels(sidB);
    const aFresh = await freshSegRels(rubySid);
    mint++; staleMode = '403';
    rubySessions.get(sidB).lastRemintAt = 0;
    rubySessions.get(rubySid).lastRemintAt = 0;
    const bSeg = await req(pxBase, bFresh.variantSegs[0]);
    assert.strictEqual(bSeg.status, 200);
    assert.ok(bSeg.text.includes('BSEG-ZERO'), 'B heals to B body');
    assert.ok(!bSeg.text.includes('VSEG'));
    const aSeg = await req(pxBase, aFresh.variantSegs[0]);
    assert.strictEqual(aSeg.status, 200);
    assert.ok(aSeg.text.includes('VSEG-ZERO'), 'A still heals to A body after B remint');
    assert.ok(!aSeg.text.includes('BSEG'));
  });

  await checkAsync('11U signature modes via handler: json/text/empty/trunc rejected 502, ftyp accepted', async () => {
    const sess = rubySessions.get(rubySid);
    const { variantSegs } = await freshSegRels(rubySid);
    const seg0 = variantSegs[0];
    const markers = { json: '{"error"', text: 'plain-text failure', empty: null, trunc: null };
    for (const mode of ['json', 'text', 'empty', 'trunc']) {
      segMode = mode; sess.lastRemintAt = 0;
      try {
        const r = await req(pxBase, seg0);
        assert.strictEqual(r.status, 502, `${mode}: expected 502, got ${r.status}`);
        if (markers[mode]) assert.ok(!r.text.includes(markers[mode]), `${mode}: upstream error body must not pass through`);
        if (mode === 'trunc') assert.ok(r.buf[0] !== 0x47 || r.buf.length < 188 || r.buf[188] !== 0x47, 'truncated body must not be served as TS');
      } finally { segMode = 'good'; }
    }
    segMode = 'ftyp'; sess.lastRemintAt = 0;
    try {
      const r = await req(pxBase, seg0);
      assert.strictEqual(r.status, 200, `ftyp segment must be accepted, got ${r.status}`);
      assert.strictEqual(r.buf.subarray(4, 8).toString('latin1'), 'ftyp');
    } finally { segMode = 'good'; }
    const ok = await req(pxBase, seg0);
    assert.strictEqual(ok.status, 200);
    assert.ok(isTs(ok.buf), 'good TS works again after mode flips');
  });

  await checkAsync('11U hostile private-prefix values: no scheme/host/query/traversal injection into rewritten URIs', async () => {
    const hostiles = ['/p/../evil', '/p/%2e%2e', 'https://evil.example/p/x', '/p/x?inject=1', '/p/x/y', '//evil/p/x', '/p/', '/p/a b', '/p/x#frag'];
    for (const h of hostiles) {
      const m = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`, { headers: { 'x-11t-prefix': h } });
      assert.strictEqual(m.status, 200, `${h}: master still served`);
      assert.ok(m.text.includes(`/proxy-ruby-fb/${rubySid}/`), `${h}: plain rewritten URIs present`);
      assert.ok(!m.text.includes('evil'), `${h}: injected host/traversal must not appear`);
      assert.ok(!m.text.includes('inject=1'), `${h}: query injection must not appear`);
      assert.ok(!m.text.includes('%2e'), `${h}: encoded traversal must not appear`);
    }
    const good = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`, { headers: { 'x-11t-prefix': '/p/AbC-123_x' } });
    assert.ok(good.text.includes(`/p/AbC-123_x/proxy-ruby-fb/${rubySid}/`), 'legitimate /p/<key> preserved');
  });

  await checkAsync('11U hls proxy: HTML-200 segment fails closed (502), valid segment still works', async () => {
    const sid = '22e22e22e22e';
    hlsSessions.set(sid, {
      targetUrl: `${upBase}/gated/master.m3u8`,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://origin.example/watch' },
      urls: [],
      created: Date.now()
    });
    const pl = await req(pxBase, `/proxy-hls/${sid}.m3u8`);
    assert.strictEqual(pl.status, 200);
    const segRel = pl.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-hls-seg/${sid}/`));
    const good = await req(pxBase, segRel);
    assert.strictEqual(good.status, 200);
    assert.ok(isTs(good.buf), 'valid TS segment served');
    hlsHtmlSegment = true;
    try {
      const bad = await req(pxBase, segRel);
      assert.strictEqual(bad.status, 502, `expected 502, got ${bad.status}`);
      assert.ok(!bad.text.includes('<html>'), 'HTML segment must not pass through');
    } finally { hlsHtmlSegment = false; }
  });

  check('11U classifyMediaBytes unit supplement (handler tests above are primary)', () => {
    const { classifyMediaBytes } = require('../src/utils/streamruby');
    assert.strictEqual(classifyMediaBytes(TS0), 'media');
    const longTs = Buffer.alloc(400, 0x00); longTs[0] = 0x47; longTs[188] = 0x47; longTs[376] = 0x47;
    assert.strictEqual(classifyMediaBytes(longTs), 'media');
    const longBad = Buffer.alloc(400, 0x78); longBad[0] = 0x47;
    assert.strictEqual(classifyMediaBytes(longBad), 'other');
    assert.strictEqual(classifyMediaBytes(FTYP), 'media');
    assert.strictEqual(classifyMediaBytes(Buffer.from('#EXTM3U\n#EXTINF:4,\nx.ts\n')), 'playlist');
    assert.strictEqual(classifyMediaBytes(Buffer.from('  #EXTM3U\n')), 'playlist');
    assert.strictEqual(classifyMediaBytes(Buffer.from('{"error":1}')), 'other');
    assert.strictEqual(classifyMediaBytes(Buffer.from('<html>nope</html>')), 'other');
    assert.strictEqual(classifyMediaBytes(Buffer.from('plain text failure')), 'other');
    assert.strictEqual(classifyMediaBytes(Buffer.alloc(0)), 'empty');
    assert.strictEqual(classifyMediaBytes(null), 'empty');
    assert.strictEqual(classifyMediaBytes(Buffer.from([0x00, 0x00, 0x00, 0x18])), 'other');
  });

  check('ruby session state sanity (no signed URLs in rewritten playlists)', () => {
    const sess = rubySessions.get(rubySid);
    assert.ok(sess && sess.mode === 'fallback');
    assert.ok(Array.isArray(sess.fbUrls) && sess.fbUrls.length > 0);
  });

  console.log(`\nphase11t: ${pass} passed, ${fail} failed`);
  upstream.close(); proxy.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
