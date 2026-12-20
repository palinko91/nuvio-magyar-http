#!/usr/bin/env node
// NetMozi CAPTCHA OCR benchmark store + workflow — offline, deterministic.
// Uses fake transport/session/OCR (pattern from test-vod-cache-generation.js
// and test-netmozi-captcha-suggest.js). Proves: explicit save only, 10-image
// cap, no secrets in stored rows, scoring/summary correctness, cleanup,
// benchmark never submits, pending survives benchmarking, provider
// independence untouched. No real NetMozi images are used or claimed.
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const origLog = console.log;
const origWarn = console.warn;
let logs = [];
console.log = (...a) => { logs.push(a.join(' ')); };
console.warn = (...a) => { logs.push(a.join(' ')); };

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; origLog(`ok - ${name}`); }
  catch (e) { fail++; origLog(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; origLog(`ok - ${name}`); }
  catch (e) { fail++; origLog(`FAIL - ${name}: ${e.message}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const bench = require('../src/utils/captchaBenchmark');
const {
  startNetMoziVerification,
  submitNetMoziVerification,
  fetchNetMoziCaptchaImage,
  getNetMoziCaptchaSuggestion,
} = require('../src/scrapers/netmozi');
const { createNetMoziSession } = require('../src/utils/netmozi_session');
const { getVodCacheGeneration } = require('../src/addon');

const CSRF = '?c=' + 'a'.repeat(40);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 7)]);
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'nm-bench-')); }
function fakeEpisodeHtml(mid) {
  return `<div data-link-loader data-movie-id="${mid}" data-token="" data-csrf="${CSRF}"></div>`;
}
function fakeCaptchaForm(imageSrc) {
  return `<form class="card link-captcha" data-link-captcha data-endpoint="/details/guestLinkCaptcha">` +
    `<img src="${imageSrc}" data-link-captcha-image>` +
    `<input type="hidden" name="csrf_token" value="SECRETTOK123">` +
    `<input type="hidden" name="captcha_context" value="SECRETCTX123">` +
    `<input type="hidden" name="token" value="SECRETTOK123">` +
    `<input type="text" name="captcha" maxlength="4"></form>`;
}
function tempSession(nowFn) {
  const dir = tmpDir();
  const file = path.join(dir, 'session.json');
  return { dir, file, session: createNetMoziSession({ filePath: file, now: nowFn || (() => Date.now()) }) };
}
function makeTransport() {
  const counts = { fetchPage: 0, postForm: 0, fetchImage: 0, captchaPosts: [] };
  const transport = {
    fetchPage: async () => { counts.fetchPage++; return { statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390') }; },
    postForm: async (url, body) => {
      counts.postForm++;
      if (String(body).includes('captcha=')) {
        counts.captchaPosts.push(String(body));
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 1 }) };
      }
      return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/details/guestLinkCaptchaImage' + CSRF + '&captcha_context=ctx123') }) };
    },
    fetchImage: async () => { counts.fetchImage++; return { statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }; },
  };
  return { transport, counts };
}

(async () => {
  try {
    // ---------- store unit ----------
    check('store: ext mapping + charAccuracy + scoreRow', () => {
      assert.strictEqual(bench.extForContentType('image/png'), 'png');
      assert.strictEqual(bench.extForContentType('image/jpeg'), 'jpg');
      assert.strictEqual(bench.extForContentType('image/gif'), 'gif');
      assert.strictEqual(bench.extForContentType('text/html'), 'bin');
      assert.strictEqual(bench.charAccuracy('AB12', 'AB12'), 1);
      assert.strictEqual(bench.charAccuracy('AB12', 'AB13'), 0.75);
      assert.strictEqual(bench.charAccuracy('AB1', 'AB12'), 0.75);
      assert.strictEqual(bench.charAccuracy('', ''), 1);
      assert.deepStrictEqual(bench.scoreRow('AB12', 'AB12', 42), { exact: true, charAccuracy: 1, ocrMs: 42 });
      assert.deepStrictEqual(bench.scoreRow('AB12', 'AX12', 42), { exact: false, charAccuracy: 0.75, ocrMs: 42 });
    });
    await checkAsync('store: save cap 10, 0600 modes, random non-pending ids', async () => {
      const dir = tmpDir();
      try {
        const ids = new Set();
        for (let i = 0; i < 10; i++) {
          const r = bench.saveBenchmarkImage(dir, PNG, 'image/png');
          assert.strictEqual(r.ok, true, JSON.stringify(r));
          ids.add(r.id);
          const st = fs.statSync(path.join(dir, r.filename));
          assert.strictEqual(st.mode & 0o777, 0o600, 'image must be 0600');
        }
        assert.strictEqual(ids.size, 10);
        const extra = bench.saveBenchmarkImage(dir, PNG, 'image/png');
        assert.strictEqual(extra.ok, false); assert.strictEqual(extra.code, 'benchmark_full');
        assert.strictEqual(bench.listBenchmarkImages(dir).length, 10);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('store: report rows carry only safe keys; summary math + confusions', async () => {
      const dir = tmpDir();
      try {
        bench.appendBenchmarkResult(dir, { id: 'r1', imageId: 'bench-a', suggestion: 'O0I1', userAnswer: '00L1', exact: false, charAccuracy: 0.5, ocrMs: 120, at: '2026-01-01T00:00:00.000Z', pendingId: 'SHOULDNOTSTORE', cookie: 'SECRET' });
        bench.appendBenchmarkResult(dir, { id: 'r2', imageId: null, suggestion: 'AB12', userAnswer: 'AB12', exact: true, charAccuracy: 1, ocrMs: 300, at: '2026-01-01T00:01:00.000Z' });
        const rows = bench.readReport(dir);
        assert.strictEqual(rows.length, 2);
        assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['at', 'charAccuracy', 'exact', 'id', 'imageId', 'ocrMs', 'suggestion', 'userAnswer']);
        const st = fs.statSync(path.join(dir, bench.REPORT_FILE));
        assert.strictEqual(st.mode & 0o777, 0o600, 'report must be 0600');
        const s = bench.summarizeReport(rows);
        assert.strictEqual(s.samples, 2);
        assert.strictEqual(s.exactMatches, 1);
        assert.strictEqual(s.exactAccuracy, 0.5);
        assert.strictEqual(s.charAccuracy, 0.75);
        assert.strictEqual(s.avgOcrMs, 210);
        assert.strictEqual(s.maxOcrMs, 300);
        assert.deepStrictEqual(s.confusions, {}, 'confusions suppressed below 3 samples');
        bench.appendBenchmarkResult(dir, { id: 'r3', imageId: null, suggestion: 'AB12', userAnswer: 'AB13', exact: false, charAccuracy: 0.75, ocrMs: 60, at: '2026-01-01T00:02:00.000Z' });
        const s3 = bench.summarizeReport(bench.readReport(dir));
        assert.strictEqual(s3.samples, 3);
        assert.strictEqual(s3.confusions['O->0'], 1);
        assert.strictEqual(s3.confusions['I->L'], 1);
        assert.strictEqual(s3.confusions['2->3'], 1);
        assert.deepStrictEqual(bench.summarizeReport([]), {
          samples: 0, exactMatches: 0, exactAccuracy: null, charAccuracy: null, avgOcrMs: null, maxOcrMs: null, confusions: {},
        });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('store: cleanup removes images + report, idempotent', async () => {
      const dir = tmpDir();
      try {
        bench.saveBenchmarkImage(dir, PNG, 'image/png');
        bench.saveBenchmarkImage(dir, PNG, 'image/jpeg');
        bench.appendBenchmarkResult(dir, { id: 'r1', imageId: null, suggestion: 'AB12', userAnswer: 'AB12', exact: true, charAccuracy: 1, ocrMs: 5, at: 'x' });
        const c1 = bench.clearBenchmark(dir);
        assert.strictEqual(c1.imagesRemoved, 2);
        assert.strictEqual(c1.reportRowsRemoved, 1);
        assert.strictEqual(bench.listBenchmarkImages(dir).length, 0);
        assert.deepStrictEqual(bench.readReport(dir), []);
        const c2 = bench.clearBenchmark(dir);
        assert.strictEqual(c2.imagesRemoved, 0);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('store: stash/take benchmark start is single-use with TTL', async () => {
      const id = bench.stashBenchmarkStart({ suggestion: 'AB12', ocrMs: 9, imageId: null }, 1000);
      const taken = bench.takeBenchmarkStart(id, 2000);
      assert.strictEqual(taken.suggestion, 'AB12');
      assert.strictEqual(bench.takeBenchmarkStart(id, 2000), null, 'second take must fail');
      const id2 = bench.stashBenchmarkStart({ suggestion: 'AB12', ocrMs: 9, imageId: null }, 1000);
      assert.strictEqual(bench.takeBenchmarkStart(id2, 1000 + 16 * 60 * 1000), null, 'expired stash must fail');
    });

    // ---------- workflow composition (mirrors benchmark/start handler) ----------
    await checkAsync('workflow: explicit save + timed OCR + record + summary; pending survives; never submits', async () => {
      const { dir: sessDir, session } = tempSession();
      const benchDir = tmpDir();
      try {
        const { transport, counts } = makeTransport();
        const genBefore = getVodCacheGeneration();
        const startR = await startNetMoziVerification({ mid: '1390' }, { session, transport });
        const pendingId = startR.pendingId;
        // handler-equivalent: fetch bytes once via existing path, wrap transport
        const img = await fetchNetMoziCaptchaImage(pendingId, { session, transport });
        assert.strictEqual(img.ok, true);
        const saved = bench.saveBenchmarkImage(benchDir, img.data, img.contentType);
        assert.strictEqual(saved.ok, true);
        const wrapped = { fetchImage: async () => ({ statusCode: 200, headers: { 'content-type': img.contentType }, body: img.data }) };
        const fetchBefore = counts.fetchImage;
        const t0 = Date.now();
        const sug = await getNetMoziCaptchaSuggestion(pendingId, {
          session, transport: wrapped,
          ocr: async () => { await sleep(30); return { ok: true, suggestion: 'AB12' }; },
        });
        const ocrMs = Date.now() - t0;
        assert.strictEqual(sug.suggestion, 'AB12');
        assert.ok(ocrMs >= 30, `ocrMs measured ${ocrMs}`);
        assert.strictEqual(counts.fetchImage, fetchBefore, 'wrapped transport must not refetch upstream');
        assert.strictEqual(counts.captchaPosts.length, 0, 'benchmark must never submit');
        assert.strictEqual(session.isVerified(), false);
        assert.strictEqual(getVodCacheGeneration(), genBefore, 'benchmark must not roll generation');
        const benchId = bench.stashBenchmarkStart({ suggestion: sug.suggestion, ocrMs, imageId: saved.id });
        const started = bench.takeBenchmarkStart(benchId);
        const appended = bench.appendBenchmarkResult(benchDir, {
          id: 'bench-x', imageId: started.imageId, suggestion: started.suggestion, userAnswer: 'AB13',
          ...bench.scoreRow(started.suggestion, 'AB13', started.ocrMs),
          at: new Date().toISOString(),
        });
        assert.strictEqual(appended.ok, true);
        const row = appended.row;
        assert.strictEqual(row.exact, false); assert.strictEqual(row.charAccuracy, 0.75);
        const summary = bench.summarizeReport(bench.readReport(benchDir));
        assert.strictEqual(summary.samples, 1);
        assert.deepStrictEqual(summary.confusions, {}, 'confusions suppressed below 3 samples');
        // pending still submittable after benchmarking (not consumed)
        const sub = await submitNetMoziVerification({ pendingId, captcha: 'AB12' }, { session, transport });
        assert.strictEqual(sub.ok, true);
      } finally {
        fs.rmSync(sessDir, { recursive: true, force: true });
        fs.rmSync(benchDir, { recursive: true, force: true });
      }
    });
    await checkAsync('workflow: no save without explicit request; OCR unavailable still records nothing', async () => {
      const { dir: sessDir, session } = tempSession();
      const benchDir = tmpDir();
      try {
        const { transport } = makeTransport();
        const startR = await startNetMoziVerification({ mid: '1390' }, { session, transport });
        const sug = await getNetMoziCaptchaSuggestion(startR.pendingId, {
          session, transport, ocr: async () => ({ ok: false, code: 'ocr_unavailable' }),
        });
        assert.strictEqual(sug.ok, false);
        assert.strictEqual(bench.listBenchmarkImages(benchDir).length, 0, 'nothing may be saved implicitly');
        assert.deepStrictEqual(bench.readReport(benchDir), []);
      } finally {
        fs.rmSync(sessDir, { recursive: true, force: true });
        fs.rmSync(benchDir, { recursive: true, force: true });
      }
    });
    await checkAsync('no leakage: benchmark rows/logs contain no pendingId/cookies/csrf', async () => {
      const { dir: sessDir, session } = tempSession();
      const benchDir = tmpDir();
      try {
        const { transport } = makeTransport();
        logs = [];
        const startR = await startNetMoziVerification({ mid: '1390' }, { session, transport });
        const sug = await getNetMoziCaptchaSuggestion(startR.pendingId, { session, transport, ocr: async () => ({ ok: true, suggestion: 'QZ7X9K' }) });
        bench.appendBenchmarkResult(benchDir, { id: 'r1', imageId: 'bench-abc', suggestion: sug.suggestion, userAnswer: 'QZ7X9K', exact: true, charAccuracy: 1, ocrMs: 12, at: 'x' });
        const raw = fs.readFileSync(path.join(benchDir, bench.REPORT_FILE), 'utf8');
        for (const secret of ['SECRETTOK123', 'SECRETCTX123', startR.pendingId]) {
          assert.ok(!raw.includes(secret), `report leaks secret`);
          assert.ok(!logs.join('\n').includes(secret), `logs leak secret`);
        }
        assert.ok(!logs.join('\n').includes('QZ7X9K'), 'logs must not contain the suggestion');
      } finally {
        fs.rmSync(sessDir, { recursive: true, force: true });
        fs.rmSync(benchDir, { recursive: true, force: true });
      }
    });

    // ---------- final-review regressions ----------
    await checkAsync('store: magic/size guards refuse spoofed content; cleanup clears starters', async () => {
      const dir = tmpDir();
      try {
        assert.strictEqual(bench.saveBenchmarkImage(dir, Buffer.from('AAAA not an image'), 'image/png').code, 'invalid_image');
        const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
        assert.strictEqual(bench.saveBenchmarkImage(dir, big, 'image/png').code, 'image_too_large');
        assert.strictEqual(bench.listBenchmarkImages(dir).length, 0, 'refused saves must not persist');
        const id = bench.stashBenchmarkStart({ suggestion: 'AB12', ocrMs: 1, imageId: null });
        bench.clearBenchmark(dir);
        assert.strictEqual(bench.takeBenchmarkStart(id), null, 'cleanup must clear starters');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('store: report row cap refuses beyond 500 rows', async () => {
      const dir = tmpDir();
      try {
        for (let i = 0; i < bench.MAX_REPORT_ROWS; i++) {
          const r = bench.appendBenchmarkResult(dir, { id: 'r' + i, imageId: null, suggestion: 'AB12', userAnswer: 'AB12', exact: true, charAccuracy: 1, ocrMs: 1, at: 'x' });
          assert.strictEqual(r.ok, true);
        }
        const over = bench.appendBenchmarkResult(dir, { id: 'over', imageId: null, suggestion: 'AB12', userAnswer: 'AB12', exact: true, charAccuracy: 1, ocrMs: 1, at: 'x' });
        assert.strictEqual(over.ok, false); assert.strictEqual(over.code, 'benchmark_report_full');
        assert.strictEqual(bench.readReport(dir).length, bench.MAX_REPORT_ROWS);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('bypass: benchmark suggestion does not burn the plain-suggest one-shot (either order)', async () => {
      const { dir, session } = tempSession();
      try {
        const { transport } = makeTransport();
        let ocrCalls = 0;
        const ocr = async () => { ocrCalls++; return { ok: true, suggestion: 'AB12' }; };
        const startR = await startNetMoziVerification({ mid: '1390' }, { session, transport });
        const b1 = await getNetMoziCaptchaSuggestion(startR.pendingId, { session, transport, ocr, benchmark: true });
        assert.strictEqual(b1.suggestion, 'AB12');
        const s1 = await getNetMoziCaptchaSuggestion(startR.pendingId, { session, transport, ocr });
        assert.strictEqual(s1.suggestion, 'AB12', 'plain suggest must still work after benchmark');
        const s2 = await getNetMoziCaptchaSuggestion(startR.pendingId, { session, transport, ocr });
        assert.strictEqual(s2.code, 'suggestion_unavailable', 'plain suggest remains one-shot');
        // reverse order on a fresh pending: suggest first, benchmark still works
        const startR2 = await startNetMoziVerification({ mid: '1391' }, { session, transport });
        const ps = await getNetMoziCaptchaSuggestion(startR2.pendingId, { session, transport, ocr });
        assert.strictEqual(ps.suggestion, 'AB12');
        const pb = await getNetMoziCaptchaSuggestion(startR2.pendingId, { session, transport, ocr, benchmark: true });
        assert.strictEqual(pb.suggestion, 'AB12', 'benchmark must still work after plain suggest');
        assert.strictEqual(ocrCalls, 4);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await checkAsync('jar safety: benchmark prefetch (checkin:false) never merges a stale snapshot', async () => {
      const { dir, session } = tempSession();
      try {
        session.checkinJar(new Map([['PHPSESSID', 'ORIGINAL']]));
        const { transport } = makeTransport();
        const startR = await startNetMoziVerification({ mid: '1390' }, { session, transport });
        const mutating = {
          fetchImage: async (url, jar) => { jar.set('PHPSESSID', 'MUTATED'); return { statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }; },
        };
        const r1 = await fetchNetMoziCaptchaImage(startR.pendingId, { session, transport: mutating, checkin: false });
        assert.strictEqual(r1.ok, true);
        assert.strictEqual(session.checkoutJar().get('PHPSESSID'), 'ORIGINAL', 'checkin:false must not merge');
        const r2 = await fetchNetMoziCaptchaImage(startR.pendingId, { session, transport: mutating });
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(session.checkoutJar().get('PHPSESSID'), 'MUTATED', 'default check-in preserved');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- server wiring (static) ----------
    check('server: benchmark routes gated/throttled; report aggregate-only; cleanup present', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
      for (const route of ['/api/netmozi/verify/benchmark/start', '/api/netmozi/verify/benchmark/record', '/api/netmozi/verify/benchmark/cleanup', '/api/netmozi/verify/benchmark/report']) {
        assert.ok(src.includes(route), `missing route ${route}`);
      }
      assert.ok(src.includes('benchmarkSuggestGate'), 'benchmark gate missing');
      assert.ok(src.includes("charge: false"), 'record/cleanup/report must not charge the suggest budget');
      assert.ok(src.includes('confirm_required'), 'cleanup must require explicit confirm');
      assert.ok(src.includes("benchmark: true"), 'benchmark must use the one-shot bypass');
      const ocrIdx = src.indexOf('getNetMoziCaptchaSuggestion(pendingId, { transport: wrappedTransport, benchmark: true })');
      const saveIdx = src.indexOf('saveBenchmarkImage(benchmarkDir()');
      assert.ok(ocrIdx > 0 && saveIdx > 0 && saveIdx < ocrIdx, 'handler must save (when requested) before OCR so harvesting works without a binary');
      assert.ok(src.includes('checkin: false'), 'benchmark prefetch must be read-only w.r.t. the session jar');
      assert.ok(src.includes('light: true'), 'record/cleanup/report must use the light gate');
      assert.ok(src.includes('saveBenchmarkImage'), 'save path missing');
      assert.ok(src.includes('summarizeReport'), 'summary missing');
      const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'netmozi-verify.html'), 'utf8');
      for (const id of ['benchSave', 'benchBtn', 'benchRecordBtn', 'benchCleanupBtn']) {
        assert.ok(page.includes(`id="${id}"`), `page missing #${id}`);
      }
      // benchmark dir default must be under gitignored data/
      const store = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'captchaBenchmark.js'), 'utf8');
      assert.ok(store.includes("'captcha-benchmark'"), 'benchmark dir must live under data/');
    });
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  origLog(`\nnetmozi-captcha-benchmark: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log = origLog; console.warn = origWarn; origLog('FATAL', e); process.exit(1); });
