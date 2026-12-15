/**
 * Phase 5 Hungarian-audio evidence tests (offline).
 * Covers: buildStreamObject evidence labels, inferHeightWithSource,
 * Sorozat.cc + NetMozi finalizer composition (conflicting evidence),
 * legacy-row fabrication fix, sorter HU tier. Exit 0 on success.
 */
const assert = require('node:assert');

const { buildStreamObject, inferHeightWithSource, inferHeight } = require('../src/utils/netmozi_hosters');
const { normalizeSorozatCcStream } = require('../src/scrapers/sorozatcc');
const { finalizeNetMoziStream, parseMindjartRows } = require('../src/scrapers/netmozi');
const { getStreams, ALL_SCRAPERS } = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');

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

console.log('Phase 5 HU evidence');

check('buildStreamObject defaults to huEvidence none with no Magyar claim', async () => {
  const o = buildStreamObject({ url: 'https://x/y.m3u8', sourceLabel: 'NetMozi', customTitle: 'T', hosterName: 'vTube', height: 720, isHls: true, headers: {} });
  assert.strictEqual(o.huEvidence, 'none');
  assert.ok(!o.title.includes('🔊 Magyar'), `title must not assert Magyar: ${o.title}`);
  assert.ok(o.title.includes('Nyelv ismeretlen'));
});

check('buildStreamObject pts keeps Magyar claim', async () => {
  const o = buildStreamObject({ url: 'https://x/y.m3u8', sourceLabel: 'NetMozi', customTitle: 'T', hosterName: 'StreamRuby', height: 720, isHls: true, headers: {}, huEvidence: 'pts', heightSource: 'probe' });
  assert.strictEqual(o.huEvidence, 'pts');
  assert.ok(o.title.includes('🔊 Magyar'));
  assert.strictEqual(o.heightSource, 'probe');
});

check('inferHeightWithSource distinguishes declared title hits from fallback', async () => {
  assert.deepStrictEqual(inferHeightWithSource('Movie 1080p'), { height: 1080, source: 'declared' });
  assert.deepStrictEqual(inferHeightWithSource('Plain Title'), { height: 0, source: 'none' });
  assert.strictEqual(inferHeight('Plain Title'), 720, 'legacy inferHeight compat preserved');
});

check('Sorozat.cc composition: HU hint -> row, label kept', async () => {
  const raw = { name: 'X\n720p', title: 'T S01E01', url: 'https://cdn.example.com/a.m3u8', quality: '720p', height: 720 };
  const out = normalizeSorozatCcStream(raw, 'T S01E01', 'Magyar szinkron');
  assert.strictEqual(out.huEvidence, 'row');
  assert.ok(out.title.includes('Magyar'));
});

check('Sorozat.cc composition: no hint + builder Magyar stamp -> none, stripped', async () => {
  const raw = { name: 'X\nHLS', title: 'T\n📺 HLS • 🔊 Magyar • 🌐 VOE', url: 'https://cdn.example.com/a.m3u8', quality: 'HLS', height: 0, heightSource: 'none', huEvidence: 'none' };
  const out = normalizeSorozatCcStream(raw, 'T S01E01', '');
  assert.strictEqual(out.huEvidence, 'none');
  assert.ok(!out.title.includes('🔊 Magyar'), out.title);
  assert.ok(out.title.includes('Nyelv ismeretlen'));
});

check('Sorozat.cc composition: pts beats English hint; en beats HU hint', async () => {
  const base = { name: 'X\n720p', title: 'T S01E01', url: 'https://cdn.example.com/a.m3u8', quality: '720p', height: 720 };
  assert.strictEqual(normalizeSorozatCcStream({ ...base, huEvidence: 'pts' }, 'E', 'English').huEvidence, 'pts');
  const en = normalizeSorozatCcStream({ ...base, huEvidence: 'en', title: 'T\n🔊 Magyar' }, 'E', 'Magyar szinkron');
  assert.strictEqual(en.huEvidence, 'en');
  assert.ok(!en.title.includes('🔊 Magyar'), en.title);
  assert.strictEqual(normalizeSorozatCcStream(base, 'E', 'English').huEvidence, 'en');
});

check('NetMozi finalizer composition: dub row -> row; pts beats foreign row; en beats dub row', async () => {
  const mk = (extra = {}) => ({ url: 'https://cdn.example.com/a.mp4', height: 720, quality: '720p', isHls: false, hoster: 'MixDrop', ...extra });
  const dub = finalizeNetMoziStream(mk(), { langType: 'dub', langLabel: 'Magyar Szinkron', host: 'x' }, 'Title', {});
  assert.strictEqual(dub.huEvidence, 'row');
  assert.ok(dub.title.includes('Magyar Szinkron'));
  const pts = finalizeNetMoziStream(mk({ huEvidence: 'pts' }), { langType: 'foreign', langLabel: 'Külföldi', host: 'x' }, 'Title', {});
  assert.strictEqual(pts.huEvidence, 'pts');
  assert.ok(pts.title.includes('Magyar Szinkron'));
  const en = finalizeNetMoziStream(mk({ huEvidence: 'en' }), { langType: 'dub', langLabel: 'Magyar Szinkron', host: 'x' }, 'Title', {});
  assert.strictEqual(en.huEvidence, 'en');
  assert.ok(!en.title.includes('Magyar Szinkron'), en.title);
});

check('NetMozi finalizer: null rowMeta -> none without Magyar claim; sub row keeps Felirat', async () => {
  const mk = () => ({ url: 'https://cdn.example.com/a.mp4', height: 720, quality: '720p', isHls: false, hoster: 'MixDrop' });
  const none = finalizeNetMoziStream(mk(), null, 'Title', {});
  assert.strictEqual(none.huEvidence, 'none');
  assert.ok(none.title.includes('Nyelv ismeretlen'), none.title);
  const sub = finalizeNetMoziStream(mk(), { langType: 'sub', langLabel: 'Magyar Felirat', host: 'x' }, 'Title', {});
  assert.strictEqual(sub.huEvidence, 'en');
  assert.ok(sub.title.includes('Magyar Felirat'), sub.title);
});

check('legacy Mindjart rows without signals are unknown, not fabricated dub', async () => {
  const rows = parseMindjartRows('<a href="/links/open/12345">x</a>', {});
  assert.ok(rows.length >= 1);
  assert.strictEqual(rows[0].langType, 'unknown');
  assert.strictEqual(rows[0].langLabel, 'Nyelv ismeretlen');
});

check('sorter HU tier: pts720 > row1080 > none720 > en1080, nothing dropped', async () => {
  const mid = '95301';
  netmoziTitleCache.set(String(mid), 'HU Order Test');
  const id = `netmozi:movie:${mid}`;
  const mkStream = (tag, huEvidence, height) => ({
    name: tag, title: tag,
    url: `https://cdn.example.com/${tag}-${mid}.mp4`,
    quality: `${height}p`, height, heightSource: 'declared', huEvidence,
    source: 'huOrderStub', isHls: false
  });
  addStub('huOrderStub', async () => [
    mkStream('EN1080', 'en', 1080),
    mkStream('NONE720', 'none', 720),
    mkStream('ROW1080', 'row', 1080),
    mkStream('PTS720', 'pts', 720)
  ]);
  const res = await getStreams('movie', id, {
    sources: ['huOrderStub'],
    qualities: ['1080p', '720p', '480p', '360p'],
    hostUrl: 'http://127.0.0.1:7000', clientIp: 'hu-evidence-test', timeoutMs: 6500
  });
  const order = (res.streams || []).map(s => s.name);
  assert.strictEqual(order.length, 4, 'demoted, never dropped');
  assert.deepStrictEqual(order, ['PTS720', 'ROW1080', 'NONE720', 'EN1080']);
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
