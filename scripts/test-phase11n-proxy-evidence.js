#!/usr/bin/env node
// Phase 11N Stage 3 — adversarial proxy/evidence regressions.
// Loopback only. Each check maps to a reproduced 11M defect:
// prune hang, probe oversize, HLS mint/fetch mismatch, unbounded
// rewritten-URL lists, HTML-200 master misclassification, flag-strip
// gaps (title [HU], packer-cap demotion void).
'use strict';
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { probeMp4Signature } = require('../src/utils/crypto_decoders');
const { registerHlsProxySession } = require('../src/utils/hlsSessionProxy');
const { registerRubySession, handleRubyProxy, rewriteFallbackPlaylist, RUBY_UA } = require('../src/utils/streamruby');
const { stripUnevidencedHuFlag } = require('../src/addon');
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

(async () => {
  // --- prune must terminate when every session has a remint in flight (11N-B HIGH) ---
  check('pruneRubySessions terminates with 100 reminting sessions (child-process timeout guard)', () => {
    const script = `
      const { registerRubySession, pruneRubySessions, _sessions } = require(${JSON.stringify(path.join(__dirname, '..', 'src/utils/streamruby'))});
      for (let i = 0; i < 100; i++) {
        const sid = registerRubySession({ mode: 'fallback', refUrl: 'https://x/e' + i });
        _sessions.get(sid)._remintPromise = new Promise(() => {});
      }
      if (_sessions.size !== 100) { console.error('setup size=' + _sessions.size); process.exit(2); }
      const t0 = Date.now();
      pruneRubySessions();
      registerRubySession({ mode: 'fallback', refUrl: 'https://x/e2' });
      console.log('pruned in ' + (Date.now() - t0) + 'ms size=' + _sessions.size);
    `;
    const out = execFileSync(process.execPath, ['-e', script], { timeout: 8000, encoding: 'utf8' });
    assert.ok(/pruned in/.test(out), out);
  });

  // --- HLS mint policy must match fetch policy (11N-C HIGH) ---
  check('registerHlsProxySession rejects http and non-default-port targets (fetch would 502)', () => {
    assert.strictEqual(registerHlsProxySession({ targetUrl: 'http://cdn.example.com/x.m3u8', referer: '' }), null);
    assert.strictEqual(registerHlsProxySession({ targetUrl: 'https://cdn.example.com:8443/x.m3u8', referer: '' }), null);
    assert.ok(registerHlsProxySession({ targetUrl: 'https://cdn.example.com/x.m3u8', referer: '' }), 'https default port accepted');
  });

  // --- rewritten URL lists dedupe + stay bounded (11N-B/C MEDIUM) ---
  check('rewriteFallbackPlaylist dedupes repeated rewrites of the same body', () => {
    const sess = { fbUrls: [] };
    const body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8?t=1\n#EXT-X-MEDIA:TYPE=AUDIO,URI="a.m3u8?t=1"\n';
    const r1 = rewriteFallbackPlaylist(body, 'https://cdn.example.com/m/master.m3u8', sess, 'sid1');
    const len1 = sess.fbUrls.length;
    const r2 = rewriteFallbackPlaylist(body, 'https://cdn.example.com/m/master.m3u8', sess, 'sid1');
    assert.strictEqual(sess.fbUrls.length, len1, 'second rewrite must not grow the list');
    assert.strictEqual(r1, r2, 'indices stable across rewrites');
  });
  check('rewriteFallbackPlaylist rejects non-http(s) URIs instead of storing them', () => {
    const sess = { fbUrls: [] };
    const body = '#EXTM3U\njavascript:alert(1)\ndata:text/html;base64,SGVsbG8=\nhttps://cdn.example.com/ok.ts\n';
    const out = rewriteFallbackPlaylist(body, 'https://cdn.example.com/m.m3u8', sess, 'sid1');
    assert.ok(!out.includes('javascript:'), 'javascript URI must not pass through');
    assert.ok(!out.includes('data:text/html'), 'data URI must not pass through');
    assert.deepStrictEqual(sess.fbUrls, ['https://cdn.example.com/ok.ts']);
  });

  // --- strip gaps (11N-D) ---
  check('stripUnevidencedHuFlag removes [HU] from title as well as name', () => {
    const s = stripUnevidencedHuFlag({ name: '[HU] X', title: 'Film [HU] Magyar', huEvidence: 'none' });
    assert.ok(!s.name.includes('[HU]') && !s.title.includes('[HU]'), JSON.stringify(s));
  });
  check('addon applies flag strip on live and mediaklikk-direct returns (source pin)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/addon.js'), 'utf8');
    const calls = (src.match(/stripUnevidencedHuFlag\(/g) || []).length;
    assert.ok(calls >= 4, `expected >=4 call sites (decl+main+live+mk-direct...), got ${calls}`);
  });
  check('packer mp4 matches beyond probe cap are emitted demoted (source pin)', () => {
    // Phase 13: packer MP4 emission moved to the shared
    // playerExtract builder (same default-demoted semantics).
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/utils/playerExtract.js'), 'utf8');
    assert.ok(/unverifiedMp4/.test(src) && /mp4Verified: verified/.test(src), 'packer MP4 must default to demoted (mp4Verified=false) unless the probe verifies');
  });

  // --- probe reads a true prefix against Range-ignoring servers (11N-D HIGH) ---
  const big = (kind) => {
    if (kind === 'html') return Buffer.from('<html>' + 'x'.repeat(300 * 1024) + '</html>');
    const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
    return Buffer.concat([ftyp, Buffer.alloc(500 * 1024)]);
  };
  const upstream = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    // Deliberately ignores Range: always 200 full body.
    if (u.pathname === '/big-html.mp4') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(big('html')); }
    if (u.pathname === '/big-valid.mp4') { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(big('valid')); }
    if (u.pathname === '/redir.mp4') { res.writeHead(302, { Location: '/big-html.mp4' }); return res.end(); }
    res.writeHead(404); res.end('nf');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upBase = `http://127.0.0.1:${upstream.address().port}`;

  await checkAsync('mp4 probe: 300KB HTML error page (Range ignored) -> invalid', async () => {
    const v = await probeMp4Signature(`${upBase}/big-html.mp4`, {}, 4000);
    assert.strictEqual(v.verdict, 'invalid');
  });
  await checkAsync('mp4 probe: 500KB valid ftyp file (Range ignored) -> valid', async () => {
    const v = await probeMp4Signature(`${upBase}/big-valid.mp4`, {}, 4000);
    assert.strictEqual(v.verdict, 'valid');
  });
  await checkAsync('mp4 probe: redirect chain to HTML -> invalid (hops re-validated)', async () => {
    const v = await probeMp4Signature(`${upBase}/redir.mp4`, {}, 4000);
    assert.strictEqual(v.verdict, 'invalid');
  });

  // --- fallback master HTTP-200 error body must not pass as playlist (11N-B MEDIUM) ---
  const badUp = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html>token expired</html>');
  });
  await new Promise(r => badUp.listen(0, '127.0.0.1', r));
  const badBase = `http://127.0.0.1:${badUp.address().port}`;
  const proxy = http.createServer(async (req, res) => {
    if (await handleRubyProxy(req, res)) return;
    res.writeHead(404); res.end('nf');
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const pxBase = `http://127.0.0.1:${proxy.address().port}`;

  await checkAsync('fallback session: HTTP-200 HTML master body -> 502, not rewritten 200', async () => {
    const sid = registerRubySession({ mode: 'fallback', masterUrl: `${badBase}/master.m3u8`, fbUrls: [], refUrl: `${badBase}/embed.html` });
    const r = await fetch(`${pxBase}/proxy-ruby/${sid}.m3u8`);
    assert.strictEqual(r.status, 502);
    await r.text();
    void RUBY_UA;
  });

  upstream.close(); badUp.close(); proxy.close();
  console.log(`\nphase11n-proxy-evidence: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
