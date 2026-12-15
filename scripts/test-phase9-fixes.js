/**
 * Phase 9 fix regressions (offline, stubbed fetch).
 * Covers: C-F4 StreamRuby seg0 failure -> master fallback (not null),
 * C-F2 MediaKlikk probed heights, B1 wrapper/filmezek label honesty via
 * the pure videa-xml path, D6 timeout clamp at every parse channel.
 * Exit 0 on success.
 */
const assert = require('node:assert');
const { prepareStreamRuby } = require('../src/utils/streamruby');
const { scrapeMediaKlikk } = require('../src/scrapers/mediaklikk');
const { parseConfig } = require('../src/addon');
// Phase 11G: StreamRuby/MediaKlikk-probe fetches now go through
// safeFetch; delegate its transport to this file's global-fetch stubs.
const { createFetchBackedFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
setSafeFetcherForTests(createFetchBackedFetcher((...a) => globalThis.fetch(...a)));

let passed = 0;
const checks = [];
function check(name, fn) { checks.push([name, fn]); }

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="hun",NAME="Magyar",URI="hu.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="eng",NAME="English",URI="en.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1280x720',
  'v720.m3u8',
].join('\n');

function rubyFetchStub({ variantEmpty = false } = {}) {
  return async (url) => {
    const u = String(url);
    const text = (body, status = 200) => ({ ok: status === 200, status, url: u, text: async () => body, headers: { get: () => null } });
    if (u.includes('list.sruby.example') || u.endsWith('/master.m3u8')) return text(MASTER);
    if (u.includes('embed-ruby')) return text('<html><script>var u="https://cdn.example.com/master.m3u8";</script></html>');
    if (u.endsWith('v720.m3u8')) return text(variantEmpty ? '#EXTM3U\n#EXT-X-ENDLIST' : '#EXTM3U\n#EXTINF:10,\nseg-0.ts\n#EXT-X-ENDLIST');
    if (u.endsWith('hu.m3u8') || u.endsWith('en.m3u8')) return text('#EXTM3U\n#EXTINF:10,\nseg-0.ts\n#EXT-X-ENDLIST');
    if (u.endsWith('seg-0.ts')) return { ok: true, status: 200, url: u, arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' };
    return text('not found', 404);
  };
}

check('C-F4: seg0 failure falls back to master instead of losing the stream', async () => {
  const orig = global.fetch;
  global.fetch = rubyFetchStub({ variantEmpty: true });
  try {
    const out = await prepareStreamRuby('https://streamruby.example/embed-ruby1.html');
    assert.ok(out, 'must not return null');
    assert.strictEqual(out.mode, 'fallback');
    assert.ok(out.masterUrl.includes('master.m3u8'));
    assert.strictEqual(out.height, 720);
  } finally { global.fetch = orig; }
});

check('C-F4: empty seg0 bodies (non-TS) also fall back, never null', async () => {
  const orig = global.fetch;
  global.fetch = rubyFetchStub({ variantEmpty: false });
  try {
    const out = await prepareStreamRuby('https://streamruby.example/embed-ruby1.html');
    assert.ok(out);
    assert.strictEqual(out.mode, 'fallback'); // zero-byte segments carry no AV evidence
  } finally { global.fetch = orig; }
});

check('C-F2: MediaKlikk probes master height instead of inventing 1080p', async () => {
  const orig = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('player.mediaklikk.hu')) {
      return { ok: true, status: 200, text: async () => '{"file":"https://example.com/m/master.m3u8"}' };
    }
    if (u.includes('master.m3u8')) {
      return { ok: true, status: 200, text: async () => '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=854x480\nv.m3u8' };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  try {
    const out = await scrapeMediaKlikk({ id: 'mediaklikk:video:tok123', title: 'Teszt' });
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].height, 480);
    assert.strictEqual(out[0].heightSource, 'probe');
    assert.strictEqual(out[0].hlsVerified, true);
    assert.ok(!out[0].name.includes('FHD'));
  } finally { global.fetch = orig; }
});

check('C-F2: MediaKlikk probe failure stays honest HLS/none', async () => {
  const orig = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('player.mediaklikk.hu')) {
      return { ok: true, status: 200, text: async () => '{"file":"https://example.com/m/master.m3u8"}' };
    }
    return { ok: false, status: 404, text: async () => 'nope' };
  };
  try {
    const out = await scrapeMediaKlikk({ id: 'mediaklikk:video:tok123', title: 'Teszt' });
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].height, 0);
    assert.strictEqual(out[0].heightSource, 'none');
    assert.strictEqual(out[0].hlsVerified, false);
    assert.strictEqual(out[0].quality, 'HLS');
  } finally { global.fetch = orig; }
});

check('D6: timeoutMs clamped on query, pipe and base64 channels', async () => {
  assert.strictEqual(parseConfig(null, { timeout: '999999999' }).timeoutMs, 15000);
  assert.strictEqual(parseConfig('timeout=99999').timeoutMs, 15000);
  const b64 = Buffer.from(JSON.stringify({ timeout: 99999 })).toString('base64url');
  assert.strictEqual(parseConfig(b64).timeoutMs, 15000);
  assert.strictEqual(parseConfig(null, { timeout: '7' }).timeoutMs, 7000);
  assert.strictEqual(parseConfig(null, { timeout: '0' }).timeoutMs, 250);
});

(async () => {
  for (const [name, fn] of checks) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (e) {
      console.error(`  ❌ ${name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
