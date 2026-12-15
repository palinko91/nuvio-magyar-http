/**
 * Phase 7 cache/decoder tests (offline; loopback HTTP server on port 0 only).
 * Covers: httpRequest 4MiB cap + abort signal, concurrent meta isolation,
 * StreamRuby session touch-refresh eviction, edge-generation timestamp,
 * UA-undefined pinning (deliberate: real fix needs live re-verification),
 * dead decoder copy removal. Exit 0 on success.
 */
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { httpRequest, HTTP_REQUEST_MAX_BODY_BYTES } = require('../src/utils/netmozi_hosters');
const { getStreams, ALL_SCRAPERS, getVodCacheLastInvalidatedAt, invalidateVodCacheOnVerification } = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const { _sessions, registerRubySession, handleRubyProxy } = require('../src/utils/streamruby');
const cryptoDecoders = require('../src/utils/crypto_decoders');

let passed = 0;
const asyncChecks = [];
function check(name, fn) { asyncChecks.push([name, fn]); }
const stubs = [];
function addStub(id, fn) {
  const s = { id, name: `Test-${id}`, fn, fast: true };
  ALL_SCRAPERS.push(s);
  stubs.push(s);
  return s;
}

console.log('Phase 7 cache/decoder');

check('dead NetMozi payload copy removed from crypto_decoders (linkpayload is the live copy)', async () => {
  assert.strictEqual(cryptoDecoders.unpackNetMoziPayload, undefined);
  assert.strictEqual(cryptoDecoders.resolveNetMoziContent, undefined);
  const lp = require('../src/utils/linkpayload');
  assert.strictEqual(typeof lp.unpack, 'function');
});

check('UA is currently undefined on utils paths (pinned; fix gated on live re-verification)', async () => {
  // Documented hazard: any UA value assignment changes wire identity on
  // CF-fingerprinted paths. This pin makes a future fix a deliberate diff.
  const meta = require('../src/utils/meta');
  assert.strictEqual(meta.UA, undefined);
  const h = new Headers({ 'User-Agent': meta.UA });
  assert.strictEqual(h.get('user-agent'), 'undefined');
});

check('httpRequest caps oversized bodies and passes normal ones', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(Buffer.alloc(HTTP_REQUEST_MAX_BODY_BYTES + 1024, 65));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('hello-phase7');
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const big = await httpRequest(`http://127.0.0.1:${port}/big`, { allowLoopbackHttp: true });
    assert.strictEqual(big.status, 0, 'oversized body must be rejected, not buffered');
    const small = await httpRequest(`http://127.0.0.1:${port}/small`, { allowLoopbackHttp: true });
    assert.strictEqual(small.status, 200);
    assert.strictEqual(small.body, 'hello-phase7');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

check('httpRequest honors external abort signal', async () => {
  const server = http.createServer(() => { /* hang: never respond */ });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const ctrl = new AbortController();
    const t0 = Date.now();
    const p = httpRequest(`http://127.0.0.1:${port}/hang`, { signal: ctrl.signal, timeout: 60000, allowLoopbackHttp: true });
    setTimeout(() => ctrl.abort(), 60);
    const res = await p;
    assert.strictEqual(res.status, 0);
    assert.ok(Date.now() - t0 < 3000, 'abort settles promptly');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

check('concurrent requests for same id keep separate clientIp (meta copy isolation)', async () => {
  const mid = '95501';
  netmoziTitleCache.set(String(mid), 'Meta Isolation Test');
  const seen = [];
  addStub('metaIsoStub', async (meta) => {
    await new Promise(r => setTimeout(r, 40));
    seen.push(meta.clientIp);
    return [{ name: 'X', title: 'X', url: `https://cdn.example.com/iso-${mid}.mp4`, quality: '720p', height: 720, source: 'metaIsoStub' }];
  });
  const base = { sources: ['metaIsoStub'], qualities: ['1080p', '720p', '480p', '360p'], hostUrl: 'http://127.0.0.1:7000', timeoutMs: 6500 };
  await Promise.all([
    getStreams('movie', `netmozi:movie:${mid}`, { ...base, clientIp: '10.0.0.1' }),
    getStreams('movie', `netmozi:movie:${mid}`, { ...base, clientIp: '10.0.0.2' })
  ]);
  assert.deepStrictEqual([...seen].sort(), ['10.0.0.1', '10.0.0.2'], `each scrape must see its own IP: ${seen}`);
});

check('StreamRuby touch refreshes eviction order (active session survives)', async () => {
  const targetSid = 'abcdef012345';
  _sessions.set(targetSid, { mode: 'muxed-hu', variantUrl: 'http://127.0.0.1:9/x.m3u8', variantSegs: [], headers: {}, created: Date.now() - 1000 });
  const filler1 = '111111111111';
  _sessions.set(filler1, { mode: 'muxed-hu', variantUrl: 'http://127.0.0.1:9/x.m3u8', variantSegs: [], headers: {}, created: Date.now() - 900 });
  for (let i = 0; i < 98; i++) {
    _sessions.set(`f${String(i).padStart(11, '0')}`, { mode: 'muxed-hu', variantUrl: 'http://127.0.0.1:9/x.m3u8', variantSegs: [], headers: {}, created: Date.now() - 800 });
  }
  const mockRes = { writeHead() {}, end() {}, on() {} };
  const mockReq = { url: `/proxy-ruby/${targetSid}.m3u8`, method: 'GET', headers: {}, on() {} };
  await handleRubyProxy(mockReq, mockRes).catch(() => {});
  // Prune runs before insertion, so the cap settles at 101: register twice
  // to force one eviction round.
  registerRubySession({ mode: 'muxed-hu' });
  registerRubySession({ mode: 'muxed-hu' });
  assert.ok(_sessions.has(targetSid), 'touched session must survive the cap prune');
  assert.ok(!_sessions.has(filler1), 'oldest untouched session is evicted instead');
  _sessions.clear();
});

check('generation invalidation records timestamp for edge-cache branch', async () => {
  const before = getVodCacheLastInvalidatedAt();
  invalidateVodCacheOnVerification('phase7-test');
  const after = getVodCacheLastInvalidatedAt();
  assert.ok(after >= before && after > 0 && Date.now() - after < 5000);
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(serverSrc.includes('getVodCacheLastInvalidatedAt'), 'server.js consults generation timestamp');
  assert.ok(/private, max-age=60/.test(serverSrc));
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (e) {
      console.error(`  ❌ ${name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  for (const s of stubs) {
    const i = ALL_SCRAPERS.indexOf(s);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
