#!/usr/bin/env node
// Phase 15 — generic extraction budget/hostgate/fallback/orchestration repair.
// Offline only: counting safeFetch transport (route table with delays)
// + env-guarded netmozi page-fetch seam + stubbed global fetch for VOE.
'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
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
function fakeResp(status, body, headers = {}) {
  const stream = Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(String(body))]);
  return { status, headers, stream, destroy() { try { stream.destroy(); } catch {} } };
}
const PUB = [{ address: '93.184.216.34', family: 4 }];
const FTYP = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1,mp4a"\nv.m3u8\n';
const MEDIA_PL = '#EXTM3U\n#EXTINF:4,\nseg0.ts\n';
const TS_BYTES = 'G' + '\x00'.repeat(187) + 'G' + '\x00'.repeat(187);

(async () => {
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  const PE = require('../src/utils/playerExtract');
  const { resolveAnyEmbed } = require('../src/utils/hosters');
  process.env.PHASE13_ALLOW_TEST_SEAMS = '1';
  const nmh = require('../src/utils/netmozi_hosters');
  const { probeMp4Signature } = require('../src/utils/crypto_decoders');
  const sc = require('../src/scrapers/sorozatcc');

  const routes = new Map();
  const seen = [];
  function route(key, body, statusCode = 200, opts = {}) { routes.set(key, { body, status: statusCode, delayMs: opts.delayMs || 0, headers: opts.headers }); }
  function resetRoutes() { routes.clear(); seen.length = 0; }
  const transport = async (args) => {
    seen.push({ servername: args.servername, path: args.path, headers: args.headers || {}, method: args.method });
    const key = `${args.servername}${args.path}`;
    if (key.includes('rangehostile.mp4')) {
      const hasRange = Object.keys(args.headers || {}).some(h => /^range$/i.test(h));
      return hasRange ? fakeResp(405, '') : fakeResp(200, FTYP.toString('latin1'));
    }
    if (key.includes('range410.mp4')) {
      const hasRange = Object.keys(args.headers || {}).some(h => /^range$/i.test(h));
      return hasRange ? fakeResp(405, '') : fakeResp(410, '');
    }
    if (key.includes('seg405.ts')) {
      const hasRange = Object.keys(args.headers || {}).some(h => /^range$/i.test(h));
      return hasRange ? fakeResp(416, '') : fakeResp(200, TS_BYTES);
    }
    let best = null;
    for (const [k, v] of routes) if (key.includes(k) && (!best || k.length > best.k.length)) best = { k, v };
    if (best) {
      if (best.v.delayMs) await new Promise(r => setTimeout(r, best.v.delayMs));
      return fakeResp(best.v.status, best.v.body, best.v.headers || {});
    }
    if (/\.mp4([?#]|$)/i.test(args.path)) return fakeResp(200, FTYP.toString('latin1'));
    if (/\.ts([?#]|$)/i.test(args.path)) return fakeResp(200, TS_BYTES);
    if (/\.m3u8([?#]|$)/i.test(args.path)) return fakeResp(200, MEDIA_PL);
    return fakeResp(404, '');
  };
  setSafeFetcherForTests(createSafeFetcher({ dnsLookup: async () => PUB, transport }));

  function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function makeByseBody(sources) {
    const version = 28;
    const parts = [];
    for (let i = 0; i < 30; i++) parts.push(b64url(crypto.randomBytes(4)));
    const key = crypto.randomBytes(32);
    parts[version - 1] = b64url(key.subarray(0, 16));
    parts[30 - version] = b64url(key.subarray(16));
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify({ sources }), 'utf8'), cipher.final()]);
    const payload = Buffer.concat([ct, cipher.getAuthTag()]);
    return JSON.stringify({ playback: { algorithm: 'AES-256-GCM', version, key_parts: parts, iv: b64url(iv), payload: b64url(payload) }, title: 'Fixture' });
  }
  function encodeVoePayload(obj) {
    const jsonB64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
    const reversed = jsonB64.split('').reverse().join('');
    let shifted = '';
    for (let i = 0; i < reversed.length; i++) shifted += String.fromCharCode(reversed.charCodeAt(i) + 3);
    const b64 = Buffer.from(shifted, 'utf8').toString('base64');
    return b64.replace(/[a-zA-Z]/g, (c) => {
      const base = c <= 'Z' ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
  }

  try {
    // ---------- Phase 1: Waaw budget starvation ----------
    await checkAsync('waaw-like: slow ad .js candidates never probed; same-host iframe valid wins', async () => {
      resetRoutes();
      const ads = [1, 2, 3].map(i => `<script src="https://ad${i}.example.net/px${i}.js"></script><script>var ad${i}={file:"https://ad${i}.example.net/track${i}.js"};</script>`).join('');
      route('waawlike.example/f/', `<html>${ads}<iframe src="/e/player99"></iframe></html>`);
      route('waawlike.example/e/', '<html><script>var cfg={file:"https://cdn.example.com/waaw-good.m3u8"};</script></html>');
      route('cdn.example.com/waaw-good.m3u8', MASTER);
      const t0 = Date.now();
      const out = await resolveAnyEmbed('https://waawlike.example/f/abc12345', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes('waaw-good.m3u8') && s.hlsVerified === true), JSON.stringify(out));
      assert.ok(!seen.some(a => a.servername.includes('ad1.example.net') || a.servername.includes('ad2.example.net') || a.servername.includes('ad3.example.net')),
        `ad hosts must not be probed/fetched: ${seen.map(a => a.servername).join(',')}`);
      assert.ok(Date.now() - t0 < 8000);
    });
    await checkAsync('wrapper: multiple same-host iframes — decoy first, real second', async () => {
      resetRoutes();
      route('wrapmulti.example/f/', '<html><iframe src="/e/decoy00"></iframe><iframe src="/e/real999"></iframe></html>');
      route('wrapmulti.example/e/decoy00', '<html>no media</html>');
      route('wrapmulti.example/e/real999', '<html><script>var cfg={file:"https://cdn.example.com/second.m3u8"};</script></html>');
      route('cdn.example.com/second.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://wrapmulti.example/f/abc12345', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes('second.m3u8')), JSON.stringify(out));
    });
    await checkAsync('wrapper: cross-domain iframe decoy never fetched', async () => {
      resetRoutes();
      route('wrapx.example/f/', '<html><iframe src="https://otherhost.example.net/e/evil99"></iframe><iframe src="/e/empty00"></iframe></html>');
      route('wrapx.example/e/', '<html>nothing here</html>');
      route('otherhost.example.net/', '<html><script>var cfg={file:"https://cdn.example.com/cross.m3u8"};</script></html>');
      const out = await resolveAnyEmbed('https://wrapx.example/f/abc12345', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
      assert.ok(!seen.some(a => a.servername.includes('otherhost.example.net')), 'cross-registrable iframe must not be fetched');
    });
    await checkAsync('wrapper: slow iframe times out bounded; no hang', async () => {
      resetRoutes();
      route('wrapslow.example/f/', '<html><iframe src="/e/slowplayer"></iframe></html>');
      route('wrapslow.example/e/', '<html>slow</html>', 200, { delayMs: 9000 });
      const t0 = Date.now();
      const out = await resolveAnyEmbed('https://wrapslow.example/f/abc12345', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
      assert.ok(Date.now() - t0 < 14000, `took ${Date.now() - t0}ms`);
    });

    // ---------- Phase 2: probe semantics unification ----------
    await checkAsync('mp4 probe: 403/429/500 inconclusive, 404 invalid, body rules intact', async () => {
      resetRoutes();
      route('cdn.example.com/guarded.mp4', '', 403);
      route('cdn.example.com/throttled.mp4', '', 429);
      route('cdn.example.com/broken.mp4', '', 500);
      route('cdn.example.com/gone.mp4', '', 404);
      route('cdn.example.com/htmlfake.mp4', '<html>portal</html>');
      const v403 = await probeMp4Signature('https://cdn.example.com/guarded.mp4', {}, 2000, null);
      assert.strictEqual(v403.verdict, 'unverified'); assert.strictEqual(v403.reason, 'blocked_or_auth');
      const v429 = await probeMp4Signature('https://cdn.example.com/throttled.mp4', {}, 2000, null);
      assert.strictEqual(v429.verdict, 'unverified');
      const v500 = await probeMp4Signature('https://cdn.example.com/broken.mp4', {}, 2000, null);
      assert.strictEqual(v500.verdict, 'unverified');
      const v404 = await probeMp4Signature('https://cdn.example.com/gone.mp4', {}, 2000, null);
      assert.strictEqual(v404.verdict, 'invalid'); assert.strictEqual(v404.reason, 'expired_token');
      const vh = await probeMp4Signature('https://cdn.example.com/htmlfake.mp4', {}, 2000, null);
      assert.strictEqual(vh.verdict, 'invalid');
    });
    await checkAsync('hls/mp4 consistency: guarded .mp4 kept demoted via dispatcher; guarded .m3u8 likewise', async () => {
      resetRoutes();
      route('cdn.example.com/guarded2.mp4', '', 403);
      const mp4 = await resolveAnyEmbed('https://cdn.example.com/guarded2.mp4', 'Test', 'Ep');
      assert.strictEqual(mp4.length, 1); assert.strictEqual(mp4[0].mp4Verified, false);
      route('cdn.example.com/guarded2.m3u8', '', 403);
      const hls = await resolveAnyEmbed('https://cdn.example.com/guarded2.m3u8', 'Test', 'Ep');
      assert.strictEqual(hls.length, 1); assert.strictEqual(hls[0].hlsVerified, false);
    });

    await checkAsync('mp4 probe: Range-hostile 405 retries without Range and verifies; token-burn 410 stays inconclusive', async () => {
      resetRoutes();
      const v = await probeMp4Signature('https://cdn.example.com/rangehostile.mp4', {}, 2000, null);
      assert.strictEqual(v.verdict, 'valid', JSON.stringify(v));
      const burned = await probeMp4Signature('https://cdn.example.com/range410.mp4', {}, 2000, null);
      assert.strictEqual(burned.verdict, 'unverified', '410 after our own Range request must not be definite-invalid');
    });
    await checkAsync('hls probe: Range-hostile segment origin verified via no-Range retry', async () => {
      resetRoutes();
      route('cdn.example.com/seghost.m3u8', '#EXTM3U\n#EXTINF:4,\nseg405.ts\n');
      const pr = await PE.probeHlsCandidate('https://cdn.example.com/seghost.m3u8', {}, null);
      assert.strictEqual(pr.verdict, 'valid', JSON.stringify(pr));
    });

    // ---------- Phase 3: hostgate coverage ----------
    await checkAsync('hostgate: query-bearing embed eligible; brand-smuggling query rejected', async () => {
      resetRoutes();
      route('qhost.example/e/', '<html><script>var cfg={file:"https://cdn.example.com/q1.m3u8"};</script></html>');
      route('cdn.example.com/q1.m3u8', MASTER);
      const ok = await resolveAnyEmbed('https://qhost.example/e/abcd1234?token=xyz987', 'Test', 'Ep');
      assert.ok(ok.some(s => s.url.includes('q1.m3u8')), JSON.stringify(ok));
      seen.length = 0;
      const bad = await resolveAnyEmbed('https://qhost.example/e/abcd1234?u=https://streamruby.com/x.html', 'Test', 'Ep');
      assert.deepStrictEqual(bad, []);
      assert.ok(!seen.some(a => a.servername === 'qhost.example'), 'smuggling query must not be contacted');
    });
    await checkAsync('hostgate: short and hyphenated codes eligible', async () => {
      resetRoutes();
      route('shorthost.example/0cnj', '<html><script>var cfg={file:"https://cdn.example.com/short1.m3u8"};</script></html>');
      route('cdn.example.com/short1.m3u8', MASTER);
      const a = await resolveAnyEmbed('https://shorthost.example/0cnj', 'Test', 'Ep');
      assert.ok(a.some(s => s.url.includes('short1.m3u8')), JSON.stringify(a));
      route('hyphhost.example/ab-cd1234', '<html><script>var cfg={file:"https://cdn.example.com/hyph1.m3u8"};</script></html>');
      route('cdn.example.com/hyph1.m3u8', MASTER);
      const b = await resolveAnyEmbed('https://hyphhost.example/ab-cd1234', 'Test', 'Ep');
      assert.ok(b.some(s => s.url.includes('hyph1.m3u8')), JSON.stringify(b));
    });
    await checkAsync('hostgate: .php embed endpoints eligible (query permitting)', async () => {
      resetRoutes();
      route('phphost.example/video_ext.php', '<html><script>var cfg={file:"https://cdn.example.com/php1.m3u8"};</script></html>');
      route('cdn.example.com/php1.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://phphost.example/video_ext.php?id=abc12345', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes('php1.m3u8')), JSON.stringify(out));
    });
    await checkAsync('hostgate: bok.xyz (ok-suffix innocent) eligible; notvidea still blocked', async () => {
      resetRoutes();
      route('bok.example/e/', '<html><script>var cfg={file:"https://cdn.example.com/bok1.m3u8"};</script></html>');
      route('cdn.example.com/bok1.m3u8', MASTER);
      const a = await resolveAnyEmbed('https://bok.example/e/abcd1234', 'Test', 'Ep');
      assert.ok(a.some(s => s.url.includes('bok1.m3u8')), JSON.stringify(a));
      seen.length = 0;
      const b = await resolveAnyEmbed('https://notvidea.hu/watch/abcd1234', 'Test', 'Ep');
      assert.deepStrictEqual(b, []);
      assert.ok(!seen.some(x => x.servername.includes('notvidea')), 'notvidea must not be contacted');
    });

    // ---------- Phase 4: harvesting gaps ----------
    check('harvest: bare boundaries colon/backtick/text-node/entity', () => {
      const cases = [
        `<script>x={file:https://cdn.example.com/b1.m3u8}</script>`,
        '<script>x=`https://cdn.example.com/b2.m3u8`</script>',
        '<p>https://cdn.example.com/b3.m3u8</p>',
        '<script>x="&quot;https://cdn.example.com/b4.m3u8&quot;"</script>',
      ];
      cases.forEach((html, i) => {
        const c = PE.extractMediaCandidates(html, 'https://e.example.com/');
        assert.ok(c.some(x => x.url.includes(`b${i + 1}.m3u8`)), `case ${i + 1}: ${JSON.stringify(c)}`);
      });
    });
    check('harvest: new structured keys + unquoted values', () => {
      const html = '<script>var a={manifest:"https://cdn.example.com/m1.m3u8",hlsUrl:"https://cdn.example.com/m2.m3u8",playbackUrl:"https://cdn.example.com/m3.m3u8"};var b={file:https://cdn.example.com/m4.m3u8};</script>';
      const c = PE.extractMediaCandidates(html, 'https://e.example.com/');
      for (const n of ['m1', 'm2', 'm3', 'm4']) assert.ok(c.some(x => x.url.includes(`/${n}.m3u8`)), `${n}: ${JSON.stringify(c)}`);
    });
    check('harvest: scheme-less + extensionless-relative references resolve', () => {
      const html = '<script>var a={file:"cdn.example.com/sless.m3u8"};var b={file:"stream/abc12345"};</script>';
      const c = PE.extractMediaCandidates(html, 'https://player.example.com/watch/xyz');
      assert.ok(c.some(x => x.url === 'https://cdn.example.com/sless.m3u8'), JSON.stringify(c));
      assert.ok(c.some(x => x.url === 'https://player.example.com/watch/stream/abc12345'), JSON.stringify(c));
    });
    await checkAsync('harvest: long signed query preserved intact', async () => {
      resetRoutes();
      const tok = 't' + 'x'.repeat(1400) + '9';
      route('longq.example/e/', `<html><script>var cfg={file:"https://cdn.example.com/long.m3u8?sig=${tok}"};</script></html>`);
      route('cdn.example.com/long.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://longq.example/e/abcd1234', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes(`sig=${tok}`)), `len=${out[0] && out[0].url.length}`);
    });
    await checkAsync('harvest: 60 bare decoys cannot evict structured genuine config', async () => {
      resetRoutes();
      const decoys = Array.from({ length: 60 }, (_, i) => `var d${i}="https://cdn.example.com/decoy${i}.m3u8";`).join('');
      route('caphost.example/e/', `<html><script>${decoys}var cfg={file:"https://cdn.example.com/genuine.m3u8"};</script></html>`);
      route('cdn.example.com/decoy', '<html>ad</html>');
      route('cdn.example.com/genuine.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://caphost.example/e/abcd1234', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes('genuine.m3u8') && s.hlsVerified === true), JSON.stringify(out).slice(0, 300));
    });
    await checkAsync('harvest: extensionless relative via structured config probed valid', async () => {
      resetRoutes();
      route('relhost.example/watch/xyz98765', '<html><script>var cfg={file:"stream/abc12345"};</script></html>');
      route('relhost.example/watch/stream/abc12345', MASTER);
      const out = await resolveAnyEmbed('https://relhost.example/watch/xyz98765', 'Test', 'Ep');
      assert.ok(out.some(s => s.isHls === true && s.hlsVerified === true), JSON.stringify(out));
    });

    // ---------- Phase 5: fallback & shadowing ----------
    await checkAsync('fallback: recognized-empty vtube wrapper rescued by generic iframe chase', async () => {
      resetRoutes();
      route('vtbe.to/watch/', '<html><iframe src="/e/player77"></iframe></html>');
      route('vtbe.to/e/', '<html><script>var cfg={file:"https://cdn.example.com/vtrescued.m3u8"};</script></html>');
      route('cdn.example.com/vtrescued.m3u8', MASTER);
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body: '<html><iframe src="/e/player77"></iframe></html>', finalUrl: 'https://vtbe.to/watch/1abc', headers: {} }));
      try {
        const out = await resolveAnyEmbed('https://vtbe.to/watch/1abc', 'Test', 'Ep');
        assert.ok(out.some(s => s.url.includes('vtrescued.m3u8')), JSON.stringify(out));
      } finally { nmh.__setHttpRequestForTests(null); }
    });
    await checkAsync('fallback: unverified packer does not shadow verified Byse secondary', async () => {
      resetRoutes();
      route('filemoon.example/e/', '<html><script>var cfg={file:"https://cdn.example.com/pack-unverified.m3u8"};</script></html>');
      route('cdn.example.com/pack-unverified.m3u8', '#EXTM3U\n#EXTINF:4,\nmysteryseg.ts\n');
      route('cdn.example.com/mysteryseg.ts', 'ZZZZ' + 'x'.repeat(300));
      route('cdn.example.com/byse-good.m3u8', MASTER);
      const body = makeByseBody([{ url: 'https://cdn.example.com/byse-good.m3u8', height: 720, label: '720p', mime_type: 'application/vnd.apple.mpegurl' }]);
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body, finalUrl: 'https://filemoon.example/api/videos/x', headers: {} }));
      try {
        const out = await resolveAnyEmbed('https://filemoon.example/e/abc12345', 'Test', 'Ep');
        assert.ok(out.some(s => s.url.includes('byse-good.m3u8') && s.hlsVerified === true), JSON.stringify(out).slice(0, 400));
      } finally { nmh.__setHttpRequestForTests(null); }
    });
    await checkAsync('fallback: unlisted VOE mirror payload extracted via VOE-guess after generic misses', async () => {
      resetRoutes();
      const payload = encodeVoePayload({ source: 'https://cdn.example.com/voe-mirror.m3u8' });
      const page = `<html><head><script type="application/json">["${payload}"]</script></head></html>`;
      route('mirrorname123.example/', page);
      const origFetch = global.fetch;
      global.fetch = async (url) => {
        if (String(url).includes('mirrorname123.example')) {
          return { ok: true, status: 200, url: String(url), headers: { get: () => null }, text: async () => page, body: null };
        }
        return origFetch(url);
      };
      try {
        const out = await resolveAnyEmbed('https://mirrorname123.example/AbC12345', 'Test', 'Ep');
        assert.ok(out.some(s => s.url.includes('voe-mirror.m3u8')), JSON.stringify(out));
      } finally { global.fetch = origFetch; }
    });
    await checkAsync('fallback: VOE-mirror-word host generic-rescued after VOE soft-fail', async () => {
      resetRoutes();
      route('timelyhost.example/e/', '<html><script>var cfg={file:"https://cdn.example.com/timely1.m3u8"};</script></html>');
      route('cdn.example.com/timely1.m3u8', MASTER);
      try {
        const out = await resolveAnyEmbed('https://timelyhost.example/e/abcd1234', 'Test', 'Ep');
        assert.ok(out.some(s => s.url.includes('timely1.m3u8')), JSON.stringify(out));
        // VOE leg (pinned transport) fetches the page first, generic rescue fetches it again.
        const timelyFetches = seen.filter(a => a.servername === 'timelyhost.example').length;
        assert.ok(timelyFetches >= 2, `VOE attempt + generic rescue expected >=2 page fetches, got ${timelyFetches}`);
      } finally {}
    });

    // ---------- Phase 6: orchestration ----------
    await checkAsync('batcher: wave deadline lets later waves start despite a hanging sibling', async () => {
      const targets = [
        { url: 'slow', lang: '' }, { url: 'fast1', lang: '' }, { url: 'fast2', lang: '' }, { url: 'fast3', lang: '' },
        { url: 'target5', lang: '' },
      ];
      const t0 = Date.now();
      const res = await sc.resolveLinkTargetsInBatches(targets, async (t) => {
        if (t.url === 'slow') { await new Promise(r => setTimeout(r, 4000)); return [{ url: 'https://cdn.example.com/slow.m3u8' }]; }
        if (t.url === 'target5') return [{ url: 'https://cdn.example.com/win5.m3u8' }];
        return [];
      }, { batchSize: 4, maxAttempts: 16, batchDeadlineMs: 300 });
      const elapsed = Date.now() - t0;
      assert.ok(res.batches.some(b => b.list.some(s => String(s.url).includes('win5'))), JSON.stringify(res));
      assert.ok(elapsed < 2500, `elapsed ${elapsed}ms`);
      assert.ok(res.waveTimeouts >= 1);
    });
    await checkAsync('batcher: canStart refusal is explicit (refused flag, zero attempted)', async () => {
      const res = await sc.resolveLinkTargetsInBatches([{ url: 'a' }], async () => [{ url: 'x' }], { batchSize: 2, maxAttempts: 16, canStart: () => false });
      assert.strictEqual(res.refused, true);
      assert.strictEqual(res.attempted, 0);
    });
    await checkAsync('deadline: pre-aborted dispatcher emits nothing', async () => {
      resetRoutes();
      const ac = new AbortController(); ac.abort();
      const out = await resolveAnyEmbed('https://qhost.example/e/abcd1234?token=xyz987', 'Test', 'Ep', null, null, ac.signal);
      assert.deepStrictEqual(out, []);
    });
    await checkAsync('ssrf: loopback structured candidate never emitted', async () => {
      resetRoutes();
      route('ssrfhost.example/e/', '<html><script>var cfg={file:"https://127.0.0.1:9999/x.m3u8"};var ok={file:"https://cdn.example.com/ssrf-ok.m3u8"};</script></html>');
      route('cdn.example.com/ssrf-ok.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://ssrfhost.example/e/abcd1234', 'Test', 'Ep');
      assert.ok(!out.some(s => s.url.includes('127.0.0.1')), JSON.stringify(out));
      assert.ok(out.some(s => s.url.includes('ssrf-ok.m3u8')), JSON.stringify(out));
    });
    await checkAsync('fallback D1: passthrough-invalid does not discard held packer fallback', async () => {
      resetRoutes();
      route('filemoon.example/movie.m3u8', '<html><script>var cfg={file:"https://cdn.example.com/packheld.m3u8"};</script></html>');
      route('cdn.example.com/packheld.m3u8', '#EXTM3U\n#EXTINF:4,\nmysteryseg2.ts\n');
      route('cdn.example.com/mysteryseg2.ts', 'ZZZZ' + 'x'.repeat(300));
      nmh.__setHttpRequestForTests(async () => ({ status: 404, body: '', finalUrl: 'https://filemoon.example/api/videos/x', headers: {} }));
      try {
        const out = await resolveAnyEmbed('https://filemoon.example/movie.m3u8', 'Test', 'Ep');
        assert.ok(out.some(x => x.url.includes('packheld.m3u8')), JSON.stringify(out));
      } finally { nmh.__setHttpRequestForTests(null); }
    });
    await checkAsync('fallback D7: abort during secondary never returns held fallback', async () => {
      resetRoutes();
      route('filemoon.example/e/abc12345.m3u8', '<html><script>var cfg={file:"https://cdn.example.com/packheld.m3u8"};</script></html>');
      route('cdn.example.com/packheld.m3u8', '#EXTM3U\n#EXTINF:4,\nmysteryseg2.ts\n');
      route('cdn.example.com/mysteryseg2.ts', 'ZZZZ' + 'x'.repeat(300));
      const ac = new AbortController();
      nmh.__setHttpRequestForTests(async () => { ac.abort(); return { status: 404, body: '', finalUrl: 'https://filemoon.example/api/videos/x', headers: {} }; });
      try {
        const out = await resolveAnyEmbed('https://filemoon.example/e/abc12345.m3u8', 'Test', 'Ep', null, null, ac.signal);
        assert.deepStrictEqual(out, []);
      } finally { nmh.__setHttpRequestForTests(null); }
    });
    await checkAsync('fallback D5: unverified generic held so VOE-guess payload wins', async () => {
      resetRoutes();
      const payload = encodeVoePayload({ source: 'https://cdn.example.com/voe-wins.m3u8' });
      const page = `<html><script>var cfg={file:"https://cdn.example.com/generic-unverified.m3u8"};</script><script type="application/json">["${payload}"]</script></html>`;
      route('mirrorword9.example/', page);
      route('cdn.example.com/generic-unverified.m3u8', '#EXTM3U\n#EXTINF:4,\nmysteryseg3.ts\n');
      route('cdn.example.com/mysteryseg3.ts', 'ZZZZ' + 'x'.repeat(300));
      const origFetch = global.fetch;
      global.fetch = async (url) => {
        if (String(url).includes('mirrorword9.example')) {
          return { ok: true, status: 200, url: String(url), headers: { get: () => null }, text: async () => page, body: null };
        }
        return origFetch(url);
      };
      try {
        const out = await resolveAnyEmbed('https://mirrorword9.example/AbC12345', 'Test', 'Ep');
        assert.ok(out.some(x => x.url.includes('voe-wins.m3u8')), JSON.stringify(out));
        assert.ok(!out.some(x => x.url.includes('generic-unverified')), 'held generic unverified must not shadow VOE payload');
      } finally { global.fetch = origFetch; }
    });
    await checkAsync('batcher E-M1: child settling within wave grace is retained', async () => {
      const targets = [{ url: 'slowish', lang: '' }, { url: 'fast', lang: '' }];
      const res = await sc.resolveLinkTargetsInBatches(targets, async (t) => {
        if (t.url === 'slowish') { await new Promise(r => setTimeout(r, 150)); return [{ url: 'https://cdn.example.com/grace.m3u8' }]; }
        return [];
      }, { batchSize: 2, maxAttempts: 16, batchDeadlineMs: 100 });
      assert.ok(res.batches.some(b => b.list.some(x => String(x.url).includes('grace'))), JSON.stringify(res));
    });

    await checkAsync('hostgate attacks: brand-prefix, encoded-query smuggle, creds, port, suffix-host never fetched', async () => {
      resetRoutes();
      route('example.com', '<html><script>var cfg={file:"https://cdn.example.com/atk.m3u8"};</script></html>');
      const attacks = [
        'https://voeevil.example.com/e/abcd1234',
        'https://evil.example.com/e/abcd1234?x=%73treamruby.com',
        'https://user:pass@evil.example.com/e/abcd1234',
        'https://evil.example.com:8443/e/abcd1234',
        'https://127.0.0.1/e/abcd1234',
        'https://sub.voe.sx.attacker.example/e/abcd1234',
        'https://evil.example.com/e/abcd1234?u=https%3A%2F%2Fevil.example.net/x',
      ];
      for (const u of attacks) {
        seen.length = 0;
        const out = await resolveAnyEmbed(u, 'Test', 'Ep');
        assert.deepStrictEqual(out, [], `${u} must not emit`);
        assert.deepStrictEqual(seen, [], `${u} must not be fetched, seen=${JSON.stringify(seen.map(x => x.servername))}`);
      }
    });

    // ---------- Phase 15 security repair F1-F6 ----------
    await checkAsync('F1: VOE payload loopback/credentialed/port MP4 never probed or emitted (hosters path)', async () => {
      resetRoutes();
      const mkPage = (obj) => `<html><script type="application/json">["${encodeVoePayload(obj)}"]</script></html>`;
      route('voe.sx/e/', mkPage({ source: 'https://cdn.example.com/voe-good.m3u8', direct_access_url: 'http://127.0.0.1:9999/evil.mp4' }));
      route('cdn.example.com/voe-good.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://voe.sx/e/abcd1234', 'Test', 'Ep');
      assert.ok(out.some(x => x.url.includes('voe-good.m3u8')), JSON.stringify(out));
      assert.ok(!out.some(x => x.url.includes('127.0.0.1')), 'loopback MP4 must not emit');
      assert.ok(!seen.some(a => a.servername.includes('127.0.0.1')), 'loopback MP4 must not be probed/contacted');
      // credentialed + non-default-port variants
      route('voe.sx/e/', mkPage({ source: 'https://user:pass@169.254.169.254/x.m3u8', direct_access_url: 'https://cdn.example.com:8443/x.mp4' }));
      seen.length = 0;
      const out2 = await resolveAnyEmbed('https://voe.sx/e/abcd1234', 'Test', 'Ep');
      assert.deepStrictEqual(out2, [], JSON.stringify(out2));
      assert.ok(!seen.some(a => a.servername.includes('169.254') || a.path.includes('8443')), 'gated payloads must not be contacted');
    });
    await checkAsync('F1: VOE direct-streams (crypto path) gates HLS+MP4 payload URLs before probe', async () => {
      resetRoutes();
      const { extractVoeDirectStreams } = require('../src/utils/crypto_decoders');
      const mkPage = (obj) => `<html><script type="application/json">["${encodeVoePayload(obj)}"]</script></html>`;
      route('voe.sx/e/', mkPage({ source: 'http://127.0.0.1:9999/x.m3u8', direct_access_url: 'https://cdn.example.com/ok-direct.mp4' }));
      route('cdn.example.com/ok-direct.mp4', FTYP.toString('latin1'));
      const out = await extractVoeDirectStreams('https://voe.sx/e/abcd1234', 'TestProv', 'Title', 'testsrc');
      assert.ok(!out.some(x => String(x.url).includes('127.0.0.1')), JSON.stringify(out));
      assert.ok(out.some(x => String(x.url).includes('ok-direct.mp4')), JSON.stringify(out));
      assert.ok(!seen.some(a => a.servername.includes('127.0.0.1')), 'loopback HLS source must not be probed');
    });
    await checkAsync('F2: IDN homoglyph hosts get zero network contact via generic', async () => {
      resetRoutes();
      route('example.com', '<html><script>var cfg={file:"https://cdn.example.com/homoglyph.m3u8"};</script></html>');
      for (const u of ['https://v\u043ee.sx/e/abcd1234', 'https://str\u0435amruby.xyz/e/abcd1234']) {
        seen.length = 0;
        const out = await resolveAnyEmbed(u, 'Test', 'Ep');
        assert.deepStrictEqual(out, [], `${u} must not emit`);
        assert.deepStrictEqual(seen, [], `${u} must not be fetched`);
      }
    });
    check('F3: sameRegistrable separates tenants, keeps ordinary subdomains', () => {
      assert.strictEqual(PE.sameRegistrable('https://a.github.io/x', 'https://b.github.io/y'), false);
      assert.strictEqual(PE.sameRegistrable('https://a.github.io/x', 'https://sub.a.github.io/y'), true);
      assert.strictEqual(PE.sameRegistrable('https://www.example.com/x', 'https://cdn.example.com/y'), true);
      assert.strictEqual(PE.sameRegistrable('https://example.com/x', 'https://example.net/y'), false);
      assert.strictEqual(PE.sameRegistrable('https://a.vercel.app/x', 'https://b.vercel.app/y'), false);
    });
    await checkAsync('F3 e2e: cross-tenant iframe document never fetched', async () => {
      resetRoutes();
      route('a.github.io/f/', '<html><iframe src="https://b.github.io/e/player99"></iframe></html>');
      route('b.github.io/e/', '<html><script>var cfg={file:"https://cdn.example.com/cross-tenant.m3u8"};</script></html>');
      const out = await resolveAnyEmbed('https://a.github.io/f/abc12345', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
      assert.ok(!seen.some(a => a.servername === 'b.github.io'), 'cross-tenant iframe must not be fetched');
    });
    await checkAsync('F3b: deceptive VOE redirect target content discarded (no emission)', async () => {
      resetRoutes();
      const payload = encodeVoePayload({ source: 'https://cdn.example.com/deceptive.m3u8' });
      route('voe.sx/e/', '', 302, { headers: { location: 'https://sub.voe.attacker.example/e/abcd1234' } });
      route('sub.voe.attacker.example/', `<html><script type="application/json">["${payload}"]</script></html>`);
      route('cdn.example.com/deceptive.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://voe.sx/e/abcd1234', 'Test', 'Ep');
      assert.ok(!out.some(x => x.url.includes('deceptive.m3u8')), `deceptive redirect content must be discarded: ${JSON.stringify(out)}`);
    });
    await checkAsync('F4: double-encoded query brand evasion blocked; duplicate token params legit', async () => {
      resetRoutes();
      route('qhost2.example/e/', '<html><script>var cfg={file:"https://cdn.example.com/q2.m3u8"};</script></html>');
      route('cdn.example.com/q2.m3u8', MASTER);
      seen.length = 0;
      const bad = await resolveAnyEmbed('https://qhost2.example/e/abcd1234?x=%2573treamruby.com', 'Test', 'Ep');
      assert.deepStrictEqual(bad, []);
      assert.ok(!seen.some(a => a.servername === 'qhost2.example'), 'double-encoded smuggle must not be contacted');
      const ok = await resolveAnyEmbed('https://qhost2.example/e/abcd1234?token=aaa&token=bbb', 'Test', 'Ep');
      assert.ok(ok.some(x => x.url.includes('q2.m3u8')), JSON.stringify(ok));
    });
    await checkAsync('F5: suspicious brand-prefix host never reaches VOE guessing', async () => {
      resetRoutes();
      const payload = encodeVoePayload({ source: 'https://cdn.example.com/voe-guess-sneak.m3u8' });
      route('voeevil.example.com/', `<html><script type="application/json">["${payload}"]</script></html>`);
      const out = await resolveAnyEmbed('https://voeevil.example.com/AbC12345', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
      assert.deepStrictEqual(seen, [], `suspicious host must not be contacted at all: ${JSON.stringify(seen.map(a => a.servername))}`);
    });
    await checkAsync('F6: DNS rebinding to private address blocked before connect (VOE redirect)', async () => {
      resetRoutes();
      const payload = encodeVoePayload({ source: 'https://cdn.example.com/rebound.m3u8' });
      route('voe.sx/e/', '', 302, { headers: { location: 'https://rebind.example/e/abcd1234' } });
      route('rebind.example/', `<html><script type="application/json">["${payload}"]</script></html>`);
      const rebindFetcher = createSafeFetcher({
        dnsLookup: async (h) => (String(h).includes('rebind') ? [{ address: '127.0.0.1', family: 4 }] : PUB),
        transport,
      });
      setSafeFetcherForTests(rebindFetcher);
      try {
        const out = await resolveAnyEmbed('https://voe.sx/e/abcd1234', 'Test', 'Ep');
        assert.ok(!out.some(x => x.url.includes('rebound.m3u8')), 'rebound content must not emit');
        assert.ok(!seen.some(a => a.servername === 'rebind.example'), 'private-resolving host must never reach transport');
      } finally {
        setSafeFetcherForTests(createSafeFetcher({ dnsLookup: async () => PUB, transport }));
      }
    });

    await checkAsync('F1-equivalent: *.localhost passthrough URLs never emitted (re-review finding)', async () => {
      resetRoutes();
      for (const u of ['https://foo.localhost/x.m3u8', 'https://foo.localhost/x.mp4', 'https://bar.localhost:8443/x.m3u8']) {
        seen.length = 0;
        const out = await resolveAnyEmbed(u, 'Test', 'Ep');
        assert.deepStrictEqual(out, [], `${u} must not emit`);
        assert.ok(!seen.some(a => a.servername.includes('localhost')), `${u} must not be contacted`);
      }
    });
    await checkAsync('F1-equivalent: DTube variant URLs pass payload emit gate', async () => {
      resetRoutes();
      const { extractDtube } = require('../src/utils/hosters');
      route('nas2.d.tube/videos/', '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=640x720\nhttp://127.0.0.1:9999/x.m3u8\n#EXT-X-STREAM-INF:RESOLUTION=854x480\nhttps://cdn.example.com/dtube-ok.m3u8\n#EXT-X-STREAM-INF:RESOLUTION=640x360\nhttps://user:pass@nas2.d.tube/v360.m3u8\n');
      const out = await extractDtube('https://play.d.tube?v=EwTAf6d7fJ6PJck625Mo9U', 'Test', 'Ep');
      assert.ok(out.some(x => x.url.includes('dtube-ok.m3u8')), JSON.stringify(out));
      assert.ok(!out.some(x => String(x.url).includes('127.0.0.1') || String(x.url).includes('user:pass')), `gated variants must not emit: ${JSON.stringify(out)}`);
    });

    await checkAsync('savefiles: download-only host pre-filtered (no generic attempt)', async () => {
      resetRoutes();
      const out = await resolveAnyEmbed('https://savefiles.com/abc12345', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
      assert.ok(!seen.some(a => a.servername.includes('savefiles')), 'savefiles must not be fetched');
    });
  } finally {
    nmh.__setHttpRequestForTests(null);
    setSafeFetcherForTests(null);
  }

  console.log(`\nphase15-orchestration-repair: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
