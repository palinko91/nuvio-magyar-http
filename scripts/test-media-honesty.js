/**
 * Phase 6 honest media metadata tests (offline, stubbed fetch).
 * Covers: no invented resolutions in direct/packer/Vidmoly builders,
 * normalizer non-resurrection, EXTINF detector pure functions,
 * working-MP4 vs unverified-HLS ordering, height-0 filter exemption.
 * Exit 0 on success.
 */
const assert = require('node:assert');

const { resolveAnyEmbed } = require('../src/utils/hosters');
const { normalizeSorozatCcStream } = require('../src/scrapers/sorozatcc');
const { parseHlsHeight, sumExtinf, extinfDrift } = require('../src/utils/crypto_decoders');
const { getStreams, ALL_SCRAPERS } = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
// Phase 11G: Vidmoly now fetches via safeFetch; delegate its transport
// to this file's global-fetch stubs.
const { createFetchBackedFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
setSafeFetcherForTests(createFetchBackedFetcher((...a) => globalThis.fetch(...a)));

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
async function withStubbedFetch(text, fn) {
  const orig = global.fetch;
  // Phase 13: .m3u8 probe paths serve a real (resolution-less) media
  // playlist; everything else serves the embed HTML fixture.
  global.fetch = async (u) => {
    const isMedia = /\.m3u8([?#]|$)/i.test(String(u || ''));
    const body = /\.ts([?#]|$)/i.test(String(u || ''))
      ? 'G' + '\x00'.repeat(187) + 'G' + '\x00'.repeat(187)
      : (isMedia ? '#EXTM3U\n#EXTINF:4,\nseg.ts\n' : text);
    return { ok: true, status: 200, url: 'https://embed.example.com/e/x', text: async () => body, headers: new Map() };
  };
  try { return await fn(); } finally { global.fetch = orig; }
}

console.log('Phase 6 media honesty');

check('direct .m3u8 passthrough does not invent 1080p', async () => {
  const out = await resolveAnyEmbed('https://cdn.example.com/movie.m3u8', 'Test', 'T');
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].height, 0);
  assert.strictEqual(out[0].heightSource, 'none');
  assert.strictEqual(out[0].hlsVerified, false);
  assert.strictEqual(out[0].quality, 'HLS');
  assert.ok(!/\d{3,4}p/.test(out[0].name + out[0].title));
});

check('direct .mp4 passthrough does not invent 720p', async () => {
  const out = await resolveAnyEmbed('https://cdn.example.com/movie.mp4', 'Test', 'T');
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].height, 0);
  assert.strictEqual(out[0].heightSource, 'none');
  assert.strictEqual(out[0].quality, 'MP4');
});

check('packer HLS does not invent 1080p', async () => {
  const html = '<html><body>var s="https://cdn.example.com/p.m3u8";</body></html>';
  const out = await withStubbedFetch(html, () => resolveAnyEmbed('https://filemoon.to/e/abc123', 'Test', 'T'));
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.strictEqual(out[0].height, 0);
  assert.strictEqual(out[0].heightSource, 'none');
  // Phase 13: the probe verified a real playlist (no RESOLUTION ->
  // height stays honestly 0/'none'); previously this was emitted
  // unverified without any fetch.
  assert.strictEqual(out[0].hlsVerified, true);
});

check('Vidmoly extraction does not invent 1080p', async () => {
  // Phase 9 (E4): Vidmoly now requires a real playlist fetch (#EXTM3U)
  // before emitting — the stub serves embed HTML first, then a master.
  const orig = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    const text = calls === 1
      ? '<html><body>"https://cdn.example.com/v.m3u8"</body></html>'
      : '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv720.m3u8';
    return { ok: true, status: 200, url: 'https://embed.example.com/e/x', text: async () => text, headers: new Map() };
  };
  try {
    const out = await resolveAnyEmbed('https://vidmoly.biz/embed-abc123.html', 'Test', 'T');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].height, 0);
    assert.strictEqual(out[0].heightSource, 'none');
    assert.strictEqual(calls, 2, 'playlist must be fetched and verified');
  } finally { global.fetch = orig; }
});

check('malformed HLS (no RESOLUTION) parses to height 0', async () => {
  assert.strictEqual(parseHlsHeight('#EXTM3U\n#EXTINF:12.0,\nseg.m4s'), 0);
  assert.strictEqual(parseHlsHeight(''), 0);
});

check('EXTINF detector: matched sums not mistimed, drifted sums flagged, live window null', async () => {
  const mk = (durs, endlist = true) => '#EXTM3U\n' + durs.map(d => `#EXTINF:${d},\nseg.ts`).join('\n') + (endlist ? '\n#EXT-X-ENDLIST' : '');
  assert.deepStrictEqual(sumExtinf(mk([10, 10])), { total: 20, count: 2 });
  assert.strictEqual(sumExtinf('no extinf here'), null);
  const ok = extinfDrift(mk([10, 10]), mk([10, 10]));
  assert.strictEqual(ok.mistimed, false);
  const sameTotal = extinfDrift(mk([16, 16]), mk([12, 12, 8]));
  assert.strictEqual(sameTotal.mistimed, false, 'equal EXTINF sums are not mistimed regardless of segmentation');
  assert.strictEqual(sameTotal.videoTotal, 32);
  assert.strictEqual(sameTotal.audioTotal, 32);
  assert.strictEqual(sameTotal.delta, 0);
  const drifted = extinfDrift(mk([20, 20]), mk([12, 12]));
  assert.strictEqual(drifted.mistimed, true);
  assert.strictEqual(extinfDrift(mk([10], false), mk([10], false)), null, 'live/sliding playlists are unknown, never a verdict');
  assert.strictEqual(extinfDrift(mk([10]), 'no extinf'), null);
});

check('Sorozat.cc normalizer does not resurrect invented heights', async () => {
  const raw = { name: 'X\n1080p', title: 'T', url: 'https://cdn.example.com/a.m3u8', quality: 1080, heightSource: 'none', hlsVerified: false };
  const out = normalizeSorozatCcStream(raw, 'E', '');
  assert.strictEqual(out.height, undefined);
  assert.strictEqual(out.heightSource, 'none');
  assert.strictEqual(out.hlsVerified, false);
  // Legacy raw streams (no heightSource) keep deriving, for compat.
  const legacy = normalizeSorozatCcStream({ name: 'X\n1080p', title: 'T', url: 'https://cdn.example.com/a.m3u8', quality: 1080 }, 'E', '');
  assert.strictEqual(legacy.height, 1080);
});

check('working MP4 (probed 360) outranks unverified HLS advertising 1080', async () => {
  const mid = '95401';
  netmoziTitleCache.set(String(mid), 'Media Order Test');
  addStub('mediaOrderStub', async () => ([
    { name: 'FAKE1080', title: 'F', url: `https://cdn.example.com/${mid}-fake.m3u8`, quality: '1080p', height: 1080, heightSource: 'invented', isHls: true, source: 'mediaOrderStub' },
    { name: 'REAL360', title: 'R', url: `https://cdn.example.com/${mid}-real.mp4`, quality: '360p', height: 360, heightSource: 'probe', isHls: false, source: 'mediaOrderStub' }
  ]));
  const res = await getStreams('movie', `netmozi:movie:${mid}`, {
    sources: ['mediaOrderStub'],
    qualities: ['1080p', '720p', '480p', '360p'],
    hostUrl: 'http://127.0.0.1:7000', clientIp: 'media-honesty-test', timeoutMs: 6500
  });
  assert.deepStrictEqual((res.streams || []).map(s => s.name), ['REAL360', 'FAKE1080']);
});

check('quality filter: unknown-height streams survive, known wrong heights still dropped', async () => {
  const mid = '95402';
  netmoziTitleCache.set(String(mid), 'Filter Test');
  addStub('mediaFilterStub', async () => ([
    { name: 'UNKNOWN', title: 'U', url: `https://cdn.example.com/${mid}-u.m3u8`, quality: 'HLS', height: 0, heightSource: 'none', hlsVerified: false, isHls: true, source: 'mediaFilterStub' },
    { name: 'LOW360', title: 'L', url: `https://cdn.example.com/${mid}-l.mp4`, quality: '360p', height: 360, heightSource: 'declared', isHls: false, source: 'mediaFilterStub' }
  ]));
  const res = await getStreams('movie', `netmozi:movie:${mid}`, {
    sources: ['mediaFilterStub'],
    qualities: ['1080p'],
    hostUrl: 'http://127.0.0.1:7000', clientIp: 'media-honesty-test', timeoutMs: 6500
  });
  const names = (res.streams || []).map(s => s.name);
  assert.ok(names.includes('UNKNOWN'), `unknown-height stream must survive filter: ${names}`);
  assert.ok(!names.includes('LOW360'), 'known wrong height still filtered');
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
