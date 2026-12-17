#!/usr/bin/env node
// Phase 11M Batch 3 — media validation & honest evidence.
// Loopback only: bounded MP4 signature probe verdicts, direct-MP4
// drop/keep policy, unverified-MP4 demotion, declared-vs-probed
// source tier, quality-filter substring loophole, HU-flag gating,
// phantom-tier source pin.
'use strict';
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { probeMp4Signature } = require('../src/utils/crypto_decoders');
const { passesQualityFilter, compareAddonStreams, stripUnevidencedHuFlag } = require('../src/addon');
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

function box(type, payloadLen = 8) {
  const b = Buffer.alloc(8 + payloadLen);
  b.writeUInt32BE(8 + payloadLen, 0);
  b.write(type, 4, 'latin1');
  return b;
}
const FTYP = Buffer.concat([box('ftyp', 16), box('free', 8), box('mdat', 64)]);

const server = http.createServer((req, res) => {
  const send = (code, body, type = 'application/octet-stream') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  if (req.url.startsWith('/valid.mp4')) return send(200, FTYP);
  if (req.url.startsWith('/free-first.mp4')) return send(200, Buffer.concat([box('free', 8), box('ftyp', 16)]));
  if (req.url.startsWith('/html.mp4')) return send(200, '<html><body>error page</body></html>', 'text/html');
  if (req.url.startsWith('/playlist.mp4')) return send(200, '#EXTM3U\n#EXTINF:4,\nseg.ts\n', 'application/vnd.apple.mpegurl');
  if (req.url.startsWith('/init.mp4')) return send(200, Buffer.concat([box('styp', 16), box('moof', 32)]));
  if (req.url.startsWith('/forbidden.mp4')) return send(403, 'expired');
  if (req.url.startsWith('/slow.mp4')) return setTimeout(() => send(200, FTYP), 3000);
  return send(404, 'nf');
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  await checkAsync('mp4 probe: ftyp signature -> valid', async () => {
    assert.strictEqual((await probeMp4Signature(`${base}/valid.mp4`)).verdict, 'valid');
  });
  await checkAsync('mp4 probe: free-box-first then ftyp -> valid', async () => {
    assert.strictEqual((await probeMp4Signature(`${base}/free-first.mp4`)).verdict, 'valid');
  });
  await checkAsync('mp4 probe: HTML error page with .mp4 URL -> invalid', async () => {
    assert.strictEqual((await probeMp4Signature(`${base}/html.mp4`)).verdict, 'invalid');
  });
  await checkAsync('mp4 probe: playlist body -> invalid', async () => {
    assert.strictEqual((await probeMp4Signature(`${base}/playlist.mp4`)).verdict, 'invalid');
  });
  await checkAsync('mp4 probe: styp init segment disguised as file -> invalid', async () => {
    assert.strictEqual((await probeMp4Signature(`${base}/init.mp4`)).verdict, 'invalid');
  });
  await checkAsync('mp4 probe: HTTP 403 -> inconclusive (unverified/blocked_or_auth)', async () => {
    // Phase 15: unified probe semantics — 401/403 are inconclusive
    // (hotlink/IP/header-gated), never definite-invalid; only
    // 404/410 and contradictory bodies are invalid.
    const v = await probeMp4Signature(`${base}/forbidden.mp4`);
    assert.strictEqual(v.verdict, 'unverified');
    assert.strictEqual(v.reason, 'blocked_or_auth');
  });
  await checkAsync('mp4 probe: timeout -> unverified (never valid)', async () => {
    assert.strictEqual((await probeMp4Signature(`${base}/slow.mp4`, {}, 300)).verdict, 'unverified');
  });

  // ---- direct passthrough policy via resolveAnyEmbed ----
  const { resolveAnyEmbed } = require('../src/utils/hosters');
  await checkAsync('direct .mp4: HTML body dropped entirely', async () => {
    const streams = await resolveAnyEmbed(`${base}/html.mp4`, 'Test', 'T', null, null);
    assert.deepStrictEqual(streams, []);
  });
  await checkAsync('direct .mp4: valid signature kept with mp4Verified:true', async () => {
    const streams = await resolveAnyEmbed(`${base}/valid.mp4`, 'Test', 'T', null, null);
    assert.strictEqual(streams.length, 1);
    assert.strictEqual(streams[0].mp4Verified, true);
    assert.strictEqual(streams[0].height, 0);
    assert.strictEqual(streams[0].heightSource, 'none');
  });
  await checkAsync('direct .mp4: unverified kept but flagged mp4Verified:false', async () => {
    const streams = await resolveAnyEmbed(`${base}/slow.mp4`, 'Test', 'T', null, null);
    assert.strictEqual(streams.length, 1);
    assert.strictEqual(streams[0].mp4Verified, false);
  });

  // ---- sorter / filter honesty ----
  check('sorter: mp4Verified:false demoted below verified at equal tier/height', () => {
    const a = { url: 'https://x/a.mp4', height: 720, heightSource: 'declared', huEvidence: 'none', mp4Verified: false, yearVerified: true };
    const b = { url: 'https://x/b.mp4', height: 720, heightSource: 'declared', huEvidence: 'none', mp4Verified: true, yearVerified: true };
    assert.ok(compareAddonStreams(a, b, 'tt1') > 0, 'unverified must rank after verified');
    assert.ok(compareAddonStreams(b, a, 'tt1') < 0);
  });
  check('sorter: probed height beats declared at equal height/tier', () => {
    const a = { url: 'https://x/a.m3u8', height: 720, heightSource: 'declared', huEvidence: 'none', yearVerified: true, isHls: true };
    const b = { url: 'https://x/b.m3u8', height: 720, heightSource: 'probe', huEvidence: 'none', yearVerified: true, isHls: true };
    assert.ok(compareAddonStreams(a, b, 'tt1') > 0);
  });
  check('quality filter: known height governs, name substring cannot rescue wrong height', () => {
    const fake = { height: 480, heightSource: 'declared', quality: '480p', name: 'Movie 1080p HD' };
    assert.strictEqual(passesQualityFilter(fake, new Set(['1080p'])), false);
    assert.strictEqual(passesQualityFilter(fake, new Set(['480p'])), true);
    const unknown = { height: 0, heightSource: 'none', quality: 'MP4', name: 'Movie 1080p' };
    assert.strictEqual(passesQualityFilter(unknown, new Set(['1080p'])), true);
  });

  // ---- HU flag gating ----
  check('flag: none/en evidence strips 🇭🇺 and [HU]', () => {
    const s = stripUnevidencedHuFlag({ name: '🇭🇺 VOE\n720p MP4', title: 'T\n🇭🇺 VOE • MP4', huEvidence: 'none' });
    assert.ok(!s.name.includes('🇭🇺') && !s.title.includes('🇭🇺'));
    const s2 = stripUnevidencedHuFlag({ name: '[HU] VOE MP4', title: 'x', huEvidence: 'en' });
    assert.ok(!s2.name.includes('[HU]'));
  });
  check('flag: pts/row evidence keeps 🇭🇺', () => {
    assert.ok(stripUnevidencedHuFlag({ name: '🇭🇺 X', huEvidence: 'pts' }).name.includes('🇭🇺'));
    assert.ok(stripUnevidencedHuFlag({ name: '🇭🇺 X', huEvidence: 'row' }).name.includes('🇭🇺'));
  });

  // ---- phantom tiers: no production producer ----
  check('phantom tiers: no src emitter assigns inband/rendition', () => {
    const root = path.join(__dirname, '..', 'src');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? walk(path.join(d, e.name)) : (e.name.endsWith('.js') ? [path.join(d, e.name)] : []));
    const offenders = [];
    for (const f of walk(root)) {
      if (f.includes('discovery')) continue;
      const src = fs.readFileSync(f, 'utf8');
      if (/huEvidence:\s*'(inband|rendition)'/.test(src)) offenders.push(f);
    }
    assert.deepStrictEqual(offenders, []);
  });
  check('legacy inventions removed: indavideo 360/token-borrow, onlinefilmek 720', () => {
    const inda = fs.readFileSync(path.join(__dirname, '..', 'src/scrapers/indavideo.js'), 'utf8');
    assert.ok(!inda.includes(": 360"), 'invented 360 remains');
    assert.ok(!inda.includes('Object.values(filesh)[0]'), 'token borrowing remains');
    const onl = fs.readFileSync(path.join(__dirname, '..', 'src/scrapers/onlinefilmek.js'), 'utf8');
    assert.ok(!onl.includes('height: 720'), 'invented 720 remains');
  });

  server.close();
  console.log(`\nphase11m-evidence: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
