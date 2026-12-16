#!/usr/bin/env node
// Phase 11M Batch 2 — backend-owned hoster sessions + Referer proxy.
// Loopback only. Upstream fixture enforces the exact StreamRuby mint
// pair (UA + Accept-Language: *) and a rotating signed token; the
// HLS-proxy fixture enforces a stored Referer. Clients send NO
// special headers (and in one case hostile ones, which must not be
// forwarded).
'use strict';
const assert = require('node:assert');
const http = require('node:http');

const { RUBY_UA, RUBY_HEADERS, registerRubySession, handleRubyProxy, _sessions: rubySessions } = require('../src/utils/streamruby');
const { handleHlsProxy, registerHlsProxySession, sanitizeReferer, _sessions: hlsSessions } = require('../src/utils/hlsSessionProxy');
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
let evilHits = 0;
const seen = []; // {path, ua, al, referer, cookie, tok}

const upstream = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  seen.push({
    path: u.pathname,
    ua: req.headers['user-agent'] || '',
    al: req.headers['accept-language'] || '',
    referer: req.headers.referer || '',
    cookie: req.headers.cookie || '',
    tok: u.searchParams.get('tok')
  });
  const base = `http://${req.headers.host}`;
  const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  const tokOk = u.searchParams.get('tok') === String(mint);

  if (u.pathname === '/embed.html') {
    embedHits++;
    // Small delay widens the concurrent-remint window deterministically.
    return setTimeout(() => send(200, `<html><script>var m="${base}/master.m3u8?tok=${mint}";</script></html>`, 'text/html'), 120);
  }
  if (u.pathname === '/evil') { evilHits++; return send(200, 'evil'); }

  // HLS-proxy fixture origin: Referer-gated playlist + segments.
  if (u.pathname.startsWith('/gated/')) {
    if (req.headers.referer !== 'https://origin.example/watch') return send(403, 'forbidden');
    if (u.pathname.endsWith('.m3u8')) {
      return send(200, '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl');
    }
    return send(200, Buffer.concat([Buffer.from([0x47, 0x40, 0x00, 0x10]), Buffer.from(`SEG:${u.pathname.split('/').pop()}`)]), 'video/MP2T');
  }

  // StreamRuby fixture origin: exact mint pair + rotating token.
  if (req.headers['user-agent'] !== RUBY_UA || req.headers['accept-language'] !== '*') {
    return send(403, 'mint pair required');
  }
  if (!tokOk) return send(403, 'token expired');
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
  const TS = (s) => Buffer.concat([Buffer.from([0x47, 0x40, 0x00, 0x10]), Buffer.from(s)]);
  if (u.pathname === '/seg0.ts') return send(200, TS('VSEG-ZERO'), 'video/MP2T');
  if (u.pathname === '/seg1.ts') return send(200, TS('VSEG-ONE!'), 'video/MP2T');
  if (u.pathname === '/aseg0.ts') return send(200, TS('ASEG-ZERO'), 'video/MP2T');
  return send(404, 'nf');
});

const proxy = http.createServer(async (req, res) => {
  if (await handleRubyProxy(req, res)) return;
  if (await handleHlsProxy(req, res)) return;
  res.writeHead(404); res.end('nf');
});

async function req(base, path, opts = {}) {
  const r = await fetch(base + path, opts);
  return { status: r.status, text: await r.text(), headers: r.headers };
}

(async () => {
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const upBase = `http://127.0.0.1:${upstream.address().port}`;
  const pxBase = `http://127.0.0.1:${proxy.address().port}`;

  // ---- unit: referer sanitization + mint validation ----
  check('sanitizeReferer strips CRLF/control and fragment', () => {
    assert.strictEqual(sanitizeReferer('https://a.example/x\r\nInjected: 1'), 'https://a.example/xInjected:%201');
    assert.strictEqual(sanitizeReferer('https://a.example/x#frag'), 'https://a.example/x');
    assert.strictEqual(sanitizeReferer('javascript:alert(1)'), '');
    assert.strictEqual(sanitizeReferer('https://user:pass@a.example/'), '');
    assert.strictEqual(sanitizeReferer(''), '');
  });
  check('registerHlsProxySession rejects loopback/private/credentialed targets', () => {
    assert.strictEqual(registerHlsProxySession({ targetUrl: 'http://127.0.0.1:9/x.m3u8', referer: '' }), null);
    assert.strictEqual(registerHlsProxySession({ targetUrl: 'http://192.168.1.5/x.m3u8', referer: '' }), null);
    assert.strictEqual(registerHlsProxySession({ targetUrl: 'https://user:pass@cdn.example/x.m3u8', referer: '' }), null);
    assert.strictEqual(registerHlsProxySession({ targetUrl: 'ftp://cdn.example/x.m3u8', referer: '' }), null);
    const sid = registerHlsProxySession({ targetUrl: 'https://cdn.example/x.m3u8', referer: 'https://origin.example/watch' });
    assert.ok(/^[0-9a-f]{12}$/.test(sid));
    assert.strictEqual(hlsSessions.get(sid).headers.Referer, 'https://origin.example/watch');
  });

  // ---- StreamRuby fallback session ----
  const rubySid = registerRubySession({
    mode: 'fallback',
    masterUrl: `${upBase}/master.m3u8?tok=${mint}`,
    fbUrls: [],
    refUrl: `${upBase}/embed.html`
  });
  let masterBody = '';
  await checkAsync('fallback master: proxied with server mint pair, no signed URI leaked', async () => {
    const before = seen.length;
    const r = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`, {
      headers: { Referer: 'https://evil.example/', Cookie: 'session=evil' }
    });
    assert.strictEqual(r.status, 200);
    masterBody = r.text;
    assert.ok(!masterBody.includes('tok='), 'signed token must not leak');
    assert.ok(masterBody.includes(`/proxy-ruby-fb/${rubySid}/`), 'child URIs rewritten');
    const up = seen.slice(before).find(s => s.path === '/master.m3u8');
    assert.ok(up, 'upstream master hit');
    assert.strictEqual(up.ua, RUBY_UA);
    assert.strictEqual(up.al, '*');
    assert.notStrictEqual(up.referer, 'https://evil.example/', 'client Referer not forwarded');
    assert.strictEqual(up.cookie, '', 'client Cookie not forwarded');
  });

  let variantFb = null;
  await checkAsync('fallback nested variant playlist rewritten recursively', async () => {
    const rel = masterBody.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`) && !l.includes('URI='));
    assert.ok(rel, 'variant line rewritten');
    variantFb = rel.trim();
    const r = await req(pxBase, variantFb);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes(`/proxy-ruby-fb/${rubySid}/`), 'segment lines rewritten');
    assert.ok(!r.text.includes('tok='), 'no signed leak in variant');
  });

  await checkAsync('fallback audio rendition URI= rewritten and servable', async () => {
    const m = masterBody.match(/URI="(\/proxy-ruby-fb\/[^"]+)"/);
    assert.ok(m, 'EXT-X-MEDIA URI rewritten');
    const r = await req(pxBase, m[1]);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('/proxy-ruby-fb/'), 'audio segments rewritten');
  });

  await checkAsync('fallback segment bytes + Range + HEAD', async () => {
    const sess = rubySessions.get(rubySid);
    // find variant playlist fetch indices: request variant again to populate, then use sess.fbUrls order
    const r0 = await req(pxBase, variantFb);
    const segRel = r0.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`));
    const seg = await req(pxBase, segRel);
    assert.strictEqual(seg.status, 200);
    assert.ok(seg.text.includes('VSEG-ZERO'));
    const partial = await fetch(pxBase + segRel, { headers: { Range: 'bytes=0-3' } });
    assert.strictEqual(partial.status, 206);
    assert.deepStrictEqual([...Buffer.from(await partial.arrayBuffer())], [0x47, 0x40, 0x00, 0x10]);
    assert.strictEqual(partial.headers.get('content-range'), 'bytes 0-3/13');
    const head = await fetch(pxBase + segRel, { method: 'HEAD' });
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers.get('content-length'), '13');
    const badRange = await fetch(pxBase + segRel, { headers: { Range: 'bytes=99-' } });
    assert.strictEqual(badRange.status, 416);
    void sess;
  });

  await checkAsync('expired token: 5 concurrent segment requests -> exactly one re-mint, all healed positionally (embed delta = 1)', async () => {
    const r0 = await req(pxBase, variantFb);
    const segRel = r0.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`));
    mint++; // rotate token: all stored signed URLs now stale
    const hitsBefore = embedHits;
    const results = await Promise.all(Array.from({ length: 5 }, () => req(pxBase, segRel)));
    // Phase 11T: stale held indices self-heal — one single-flight
    // remint, then each segment is re-resolved positionally and
    // served real TS bytes (previously 502/410 text at a media URL).
    assert.ok(results.every(r => r.status === 200 && r.text.includes('VSEG-ZERO')), 'stale segments healed with real media');
    assert.strictEqual(embedHits - hitsBefore, 1, `embed hits delta ${embedHits - hitsBefore}`);
    // After re-mint, master + segments work again under the same sid.
    void r0;
  });

  await checkAsync('after re-mint: same sid serves fresh master and segments', async () => {
    const r = await req(pxBase, `/proxy-ruby/${rubySid}.m3u8`);
    assert.strictEqual(r.status, 200);
    const rel = r.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`));
    const vr = await req(pxBase, rel);
    assert.strictEqual(vr.status, 200);
    const segRel = vr.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-ruby-fb/${rubySid}/`));
    const seg = await req(pxBase, segRel);
    assert.strictEqual(seg.status, 200);
    assert.ok(seg.text.includes('VSEG-ZERO'));
  });

  await checkAsync('unknown ruby sid -> 410', async () => {
    const r = await req(pxBase, '/proxy-ruby/deadbeefcafe.m3u8');
    assert.strictEqual(r.status, 410);
  });

  // ---- HLS session proxy (Referer-gated upstream) ----
  // Register directly (mint validation correctly rejects loopback in prod).
  const hlsSid = 'abc123abc123';
  hlsSessions.set(hlsSid, {
    targetUrl: `${upBase}/gated/master.m3u8`,
    headers: { 'User-Agent': 'test-ua', Referer: 'https://origin.example/watch' },
    urls: [],
    created: Date.now()
  });
  await checkAsync('hls proxy: stored Referer sent, hostile client headers ignored, tampered params inert', async () => {
    const evilBefore = evilHits;
    const r = await req(pxBase, `/proxy-hls/${hlsSid}.m3u8?url=${encodeURIComponent(`${upBase}/evil`)}&ref=${encodeURIComponent('https://evil.example/')}`, {
      headers: { Referer: 'https://evil.example/', Cookie: 'x=y' }
    });
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes(`/proxy-hls-seg/${hlsSid}/`), 'segments rewritten');
    assert.strictEqual(evilHits, evilBefore, 'tampered url param must not be fetched');
    const up = [...seen].reverse().find(s => s.path === '/gated/master.m3u8');
    assert.strictEqual(up.referer, 'https://origin.example/watch');
    assert.strictEqual(up.cookie, '');
  });

  await checkAsync('hls proxy: segment + Range + HEAD through session', async () => {
    const r = await req(pxBase, `/proxy-hls/${hlsSid}.m3u8`);
    assert.strictEqual(r.status, 200);
    const segRel = r.text.split(/\r?\n/).find(l => l.startsWith(`/proxy-hls-seg/${hlsSid}/`));
    const seg = await req(pxBase, segRel);
    assert.strictEqual(seg.status, 200);
    assert.ok(seg.text.includes('SEG:seg0.ts'));
    const partial = await fetch(pxBase + segRel, { headers: { Range: 'bytes=4-7' } });
    assert.strictEqual(partial.status, 206);
    assert.strictEqual(await partial.text(), 'SEG:');
    const head = await fetch(pxBase + segRel, { method: 'HEAD' });
    assert.strictEqual(head.status, 200);
  });

  await checkAsync('hls proxy: unknown sid -> 410', async () => {
    const r = await req(pxBase, '/proxy-hls/000000000000.m3u8');
    assert.strictEqual(r.status, 410);
  });

  upstream.close(); proxy.close();
  console.log(`\nphase11m-sessions: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
