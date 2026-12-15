/**
 * Regression tests for audit Phase 0-3 safe fixes (2026-12-15):
 *  - missing `isTitleMatch` imports in dmdamedia / onlinefilmek
 *  - hardcoded `yearVerified: true` removed; page-verification propagated
 *  - `hlsVerified` preserved through Sorozat.cc stream normalization
 *  - provider errors (not just timeouts) mark the VOD aggregate partial
 * Offline: stub providers + in-memory meta only, no network.
 * Exit code 0 on success.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  getStreams,
  ALL_SCRAPERS,
  VOD_PARTIAL_CACHE_TTL_MS,
  __vodCacheTestHooks
} = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const { normalizeSorozatCcStream } = require('../src/scrapers/sorozatcc');

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  asyncChecks.push([name, fn]);
}

const stubs = [];
function addStub(id, fn) {
  const s = { id, name: `Test-${id}`, fn, fast: true };
  ALL_SCRAPERS.push(s);
  stubs.push(s);
  return s;
}
function seedTitle(mid, title) {
  netmoziTitleCache.set(String(mid), title);
}
function baseCfg(sources, extra = {}) {
  return {
    sources,
    qualities: ['1080p', '720p', '480p', '360p'],
    hostUrl: 'http://127.0.0.1:7000',
    clientIp: 'audit-phase03-test',
    timeoutMs: 6500,
    ...extra
  };
}
function findEntry(idPart) {
  for (const [k, v] of __vodCacheTestHooks.cache.entries()) {
    if (k.includes(idPart)) return { key: k, entry: v };
  }
  return null;
}
function readSrc(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

console.log('Audit Phase 0-3 fixes');

check('dmdamedia and onlinefilmek import isTitleMatch from ./videa', async () => {
  for (const rel of ['src/scrapers/dmdamedia.js', 'src/scrapers/onlinefilmek.js']) {
    const src = readSrc(rel);
    const destructure = src.match(/const\s*\{([^}]*)\}\s*=\s*require\('\.\/videa'\)/);
    assert.ok(destructure, `${rel}: videa require destructuring found`);
    assert.ok(/\bisTitleMatch\b/.test(destructure[1]), `${rel}: isTitleMatch is destructured from ./videa`);
    // The binding must be the real export, not a local shadow.
    const { isTitleMatch } = require('../src/scrapers/videa');
    assert.strictEqual(typeof isTitleMatch, 'function');
  }
  // Modules load cleanly (require-time binding errors would throw here).
  require('../src/scrapers/dmdamedia');
  require('../src/scrapers/onlinefilmek');
});

check('no hardcoded yearVerified:true remains in page-check scrapers', async () => {
  const files = [
    'src/scrapers/filmvilag.js',
    'src/scrapers/hdmozi.js',
    'src/scrapers/filmezek.js',
    'src/scrapers/jobbmintatv.js',
    'src/scrapers/dmdamedia.js',
    'src/scrapers/onlinefilmek.js'
  ];
  for (const rel of files) {
    const src = readSrc(rel);
    assert.ok(!/yearVerified\s*[:=]\s*true/.test(src), `${rel}: no hardcoded yearVerified:true`);
    assert.ok(/pageVerified/.test(src), `${rel}: propagates pageVerified`);
    assert.ok(/pageCheck\.verified\s*===\s*true/.test(src) || /verifiedOut\.verified\s*=\s*pageCheck\.verified/.test(src),
      `${rel}: pageVerified derives from pageCheck.verified`);
  }
});

check('Sorozat.cc normalization preserves hlsVerified', async () => {
  const raw = {
    name: '[HU] Sorozat.cc\n720p',
    title: 'T S01E01',
    url: 'https://cdn.example.com/master.m3u8',
    quality: '720p',
    height: 720,
    hlsVerified: false,
    hoster: 'VOE'
  };
  const out = normalizeSorozatCcStream(raw, 'S01E01', '');
  assert.strictEqual(out.hlsVerified, false, 'hlsVerified:false must survive normalization so the sorter can demote it');
  const rawOk = { ...raw, hlsVerified: true };
  assert.strictEqual(normalizeSorozatCcStream(rawOk, 'S01E01', '').hlsVerified, true);
  const rawAbsent = { ...raw };
  delete rawAbsent.hlsVerified;
  assert.strictEqual(normalizeSorozatCcStream(rawAbsent, 'S01E01', '').hlsVerified, undefined);
});

check('throwing provider does not break others and marks aggregate partial', async () => {
  const mid = '94101';
  seedTitle(mid, 'Audit Error Test One');
  const id = `netmozi:movie:${mid}`;
  addStub('auditE1ok', async () => ([{ name: 'OK1', title: 'OK1', url: `https://cdn.example.com/ok1-${mid}.mp4`, quality: '720p', height: 720, source: 'auditE1ok' }]));
  addStub('auditE1boom', async () => { throw new Error('simulated provider outage'); });
  const res = await getStreams('movie', id, baseCfg(['auditE1ok', 'auditE1boom']));
  assert.strictEqual((res.streams || []).length, 1, 'healthy provider streams survive a throwing sibling');
  assert.strictEqual(res.streams[0].source, 'auditE1ok');
  const found = findEntry(id);
  assert.ok(found, 'aggregate is cached');
  assert.strictEqual(found.entry.partial, true, 'provider error must mark the entry partial (short TTL), not full-hour');
});

check('clean scrape (no error, no timeout) is not marked partial', async () => {
  const mid = '94102';
  seedTitle(mid, 'Audit Error Test Two');
  const id = `netmozi:movie:${mid}`;
  addStub('auditE2ok', async () => ([{ name: 'OK2', title: 'OK2', url: `https://cdn.example.com/ok2-${mid}.mp4`, quality: '720p', height: 720, source: 'auditE2ok' }]));
  const res = await getStreams('movie', id, baseCfg(['auditE2ok']));
  assert.strictEqual((res.streams || []).length, 1);
  const found = findEntry(id);
  assert.ok(found && !found.entry.partial, 'clean scrape must keep the full TTL');
});

check('error-only aggregate (all providers threw) is partial and re-scrapes after short TTL', async () => {
  const mid = '94103';
  seedTitle(mid, 'Audit Error Test Three');
  const id = `netmozi:movie:${mid}`;
  let calls = 0;
  addStub('auditE3boom', async () => { calls++; throw new Error('still down'); });
  const r1 = await getStreams('movie', id, baseCfg(['auditE3boom']));
  assert.deepStrictEqual(r1.streams, []);
  const found = findEntry(id);
  assert.ok(found && found.entry.partial === true, 'error-only aggregate must be partial');
  found.entry.ts -= (VOD_PARTIAL_CACHE_TTL_MS + 1000);
  await getStreams('movie', id, baseCfg(['auditE3boom']));
  assert.strictEqual(calls, 2, 'expired partial entry must re-scrape instead of serving the failure for an hour');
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
