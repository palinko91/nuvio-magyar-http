#!/usr/bin/env node
// NetMozi CAPTCHA OCR-suggestion workflow — offline, deterministic.
// Fake transport + temp sessions + injected deps.ocr (Agent-5 pattern
// from test-vod-cache-generation.js). Asserts: suggestion is one-shot,
// single-flight, never auto-submitted, never logged, session read-only,
// and Sorozat.cc discovery is unaffected while verification is pending.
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

const {
  startNetMoziVerification,
  submitNetMoziVerification,
  fetchNetMoziCaptchaImage,
  getNetMoziCaptchaSuggestion,
} = require('../src/scrapers/netmozi');
const { createNetMoziSession } = require('../src/utils/netmozi_session');
const { getVodCacheGeneration, ALL_SCRAPERS } = require('../src/addon');
const { netmoziTitleCache } = require('../src/scrapers/netmozi');
const captchaOcr = require('../src/utils/captchaOcr');

const CSRF = '?c=' + 'a'.repeat(40);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(120, 7)]);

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-suggest-'));
  const file = path.join(dir, 'session.json');
  return { dir, file, session: createNetMoziSession({ filePath: file, now: nowFn || (() => Date.now()) }) };
}
function makeTransport(opts = {}) {
  const counts = { fetchPage: 0, postForm: 0, fetchImage: 0, captchaPosts: [] };
  const transport = {
    fetchPage: async () => {
      counts.fetchPage++;
      if (opts.pageDelayMs) await sleep(opts.pageDelayMs);
      return { statusCode: 200, headers: {}, body: fakeEpisodeHtml(opts.mid || '1390') };
    },
    postForm: async (url, body) => {
      counts.postForm++;
      if (String(body).includes('captcha=')) {
        counts.captchaPosts.push(String(body));
        if (opts.submitDelayMs) await sleep(opts.submitDelayMs);
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 1 }) };
      }
      const img = opts.imageSrc || '/details/guestLinkCaptchaImage' + CSRF + '&captcha_context=ctx123';
      return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm(img) }) };
    },
    fetchImage: async () => {
      counts.fetchImage++;
      if (opts.imageError) throw new Error('SECRETIMGERR');
      return { statusCode: 200, headers: { 'content-type': 'image/png' }, body: opts.imageBody || PNG };
    },
  };
  return { transport, counts };
}
async function startPending(session, transport, mid = '1390') {
  const r = await startNetMoziVerification({ mid }, { session, transport });
  assert.ok(r && r.verificationRequired && r.pendingId, `start must issue pending: ${JSON.stringify(r)}`);
  return r.pendingId;
}

(async () => {
  try {
    // ---------- captchaOcr unit ----------
    check('ocr unit: sanitize + magic + size + env gate', () => {
      assert.strictEqual(captchaOcr.sanitizeSuggestion(' AB12 \n'), 'AB12');
      assert.strictEqual(captchaOcr.sanitizeSuggestion('ab 12!!'), null);
      assert.strictEqual(captchaOcr.sanitizeSuggestion('TOOLONGVALUE9'), null);
      assert.strictEqual(captchaOcr.sanitizeSuggestion(42), null);
      assert.ok(captchaOcr.hasImageMagic(PNG));
      assert.ok(!captchaOcr.hasImageMagic(Buffer.from('<html>nope</html>')));
      assert.strictEqual(captchaOcr.ocrSuggestEnabled({ NETMOZI_OCR_SUGGEST: '0' }), false);
      assert.strictEqual(captchaOcr.ocrSuggestEnabled({}), true);
    });
    await checkAsync('ocr unit: fake execFile success/garbage/ENOENT/timeout', async () => {
      const okExec = (file, args, opts, cb) => { assert.strictEqual(file, 'tesseract'); cb(null, 'AB12\n', ''); };
      const r1 = await captchaOcr.suggestFromImage(PNG, { execFileImpl: okExec });
      assert.deepStrictEqual(r1, { ok: true, suggestion: 'AB12' });
      const badExec = (f, a, o, cb) => cb(null, '?!? \n', '');
      assert.deepStrictEqual(await captchaOcr.suggestFromImage(PNG, { execFileImpl: badExec }), { ok: false, code: 'ocr_no_text' });
      const enoent = (f, a, o, cb) => { const e = new Error('spawn SECRETENOENT'); e.code = 'ENOENT'; cb(e, '', 'SECRETSTDERR'); };
      const r3 = await captchaOcr.suggestFromImage(PNG, { execFileImpl: enoent });
      assert.strictEqual(r3.code, 'ocr_unavailable');
      assert.ok(!JSON.stringify(r3).includes('SECRET'), 'error paths must not echo stderr');
      const timeoutExec = (f, a, o, cb) => { const e = new Error('killed'); e.killed = true; cb(e, '', ''); };
      assert.deepStrictEqual(await captchaOcr.suggestFromImage(PNG, { execFileImpl: timeoutExec }), { ok: false, code: 'ocr_timeout' });
      const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
      assert.deepStrictEqual(await captchaOcr.suggestFromImage(big, { execFileImpl: okExec }), { ok: false, code: 'image_too_large' });
      assert.deepStrictEqual(await captchaOcr.suggestFromImage(Buffer.from('notanimage'), { execFileImpl: okExec }), { ok: false, code: 'unsupported_image' });
      const missing = await captchaOcr.suggestFromImage(PNG, { binary: '/nonexistent-tesseract-xyz' });
      assert.strictEqual(missing.code, 'ocr_unavailable');
    });

    // ---------- happy path: suggestion does not submit; manual submit does ----------
    await checkAsync('happy: suggestion returned, NO auto-submit, manual submit verifies + persists', async () => {
      const { dir, file, session } = tempSession();
      try {
        const { transport, counts } = makeTransport();
        const genBefore = getVodCacheGeneration();
        const pendingId = await startPending(session, transport);
        let ocrCalls = 0;
        const sug = await getNetMoziCaptchaSuggestion(pendingId, {
          session, transport,
          ocr: async (buf) => { ocrCalls++; assert.ok(Buffer.isBuffer(buf)); return { ok: true, suggestion: 'AB12' }; },
        });
        assert.deepStrictEqual(sug, { ok: true, suggestion: 'AB12', code: 'suggestion_ready' });
        assert.strictEqual(ocrCalls, 1);
        assert.strictEqual(counts.captchaPosts.length, 0, 'suggestion must never reach postForm');
        assert.strictEqual(session.isVerified(), false, 'suggestion must not verify the session');
        assert.strictEqual(getVodCacheGeneration(), genBefore, 'suggestion must not roll generation');
        const sub = await submitNetMoziVerification({ pendingId, captcha: 'AB12' }, { session, transport });
        assert.strictEqual(sub.ok, true); assert.strictEqual(sub.code, 'verified');
        assert.ok(counts.captchaPosts[0].includes('captcha=AB12'));
        assert.strictEqual(session.isVerified(), true);
        assert.strictEqual(getVodCacheGeneration(), genBefore + 1, 'submit rolls generation exactly once');
        const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.deepStrictEqual(Object.keys(onDisk).sort(), ['cookies', 'verifiedAt'], 'session file keeps exact shape');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('user-edited suggestion is submitted verbatim', async () => {
      const { dir, session } = tempSession();
      try {
        const { transport, counts } = makeTransport();
        const pendingId = await startPending(session, transport);
        await getNetMoziCaptchaSuggestion(pendingId, { session, transport, ocr: async () => ({ ok: true, suggestion: 'AB12' }) });
        const sub = await submitNetMoziVerification({ pendingId, captcha: 'XY99' }, { session, transport });
        assert.strictEqual(sub.ok, true);
        assert.ok(counts.captchaPosts[0].includes('captcha=XY99'), counts.captchaPosts[0]);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- one-shot / single-flight ----------
    await checkAsync('one-shot: second suggestion for same pending refused, OCR ran once', async () => {
      const { dir, session } = tempSession();
      try {
        const { transport } = makeTransport();
        const pendingId = await startPending(session, transport);
        let ocrCalls = 0;
        const ocr = async () => { ocrCalls++; await sleep(30); return { ok: true, suggestion: 'AB12' }; };
        const [a, b] = await Promise.all([
          getNetMoziCaptchaSuggestion(pendingId, { session, transport, ocr }),
          getNetMoziCaptchaSuggestion(pendingId, { session, transport, ocr }),
        ]);
        assert.strictEqual(a.suggestion, 'AB12'); assert.strictEqual(b.suggestion, 'AB12');
        assert.strictEqual(ocrCalls, 1, 'concurrent suggests must single-flight the OCR');
        const again = await getNetMoziCaptchaSuggestion(pendingId, { session, transport, ocr });
        assert.strictEqual(again.ok, false); assert.strictEqual(again.code, 'suggestion_unavailable');
        assert.strictEqual(ocrCalls, 1);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- verified-session gate ----------
    await checkAsync('already-verified: suggestion refused BEFORE any fetch/OCR', async () => {
      const { dir, session } = tempSession();
      try {
        session.markVerified();
        const { transport, counts } = makeTransport();
        let ocrCalls = 0;
        const r = await getNetMoziCaptchaSuggestion('a'.repeat(32), {
          session, transport, ocr: async () => { ocrCalls++; return { ok: true, suggestion: 'AB12' }; },
        });
        assert.deepStrictEqual(r, { ok: true, suggestion: null, code: 'already_verified' });
        assert.strictEqual(counts.fetchImage, 0); assert.strictEqual(ocrCalls, 0);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- OCR failure matrix degrades to manual ----------
    await checkAsync('failure matrix: throw/garbage/no-text degrade ok:false, image still served, no submit', async () => {
      const variants = [
        ['throws', async () => { throw new Error('boom SECRET'); }],
        ['garbage-suggestion', async () => ({ ok: true, suggestion: 'ab 12!!' })],
        ['no-text', async () => ({ ok: false, code: 'ocr_no_text' })],
        ['non-string', async () => ({ ok: true, suggestion: 1234 })],
      ];
      for (const [label, ocr] of variants) {
        const { dir, session } = tempSession();
        try {
          const { transport, counts } = makeTransport();
          const pendingId = await startPending(session, transport);
          const sug = await getNetMoziCaptchaSuggestion(pendingId, { session, transport, ocr });
          assert.strictEqual(sug.ok, false, `${label}: ${JSON.stringify(sug)}`);
          assert.strictEqual(counts.captchaPosts.length, 0, `${label}: must not submit`);
          assert.strictEqual(session.isVerified(), false, `${label}: session untouched`);
          const img = await fetchNetMoziCaptchaImage(pendingId, { session, transport });
          assert.strictEqual(img.ok, true, `${label}: image still served after failed suggestion`);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      }
    });
    await checkAsync('oversize image refused before OCR; image-fetch error degrades', async () => {
      const { dir, session } = tempSession();
      try {
        const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
        const t1 = makeTransport({ imageBody: big });
        const p1 = await startPending(session, t1.transport);
        let ocrCalls = 0;
        const ocr = async (buf) => { ocrCalls++; return captchaOcr.suggestFromImage(buf); };
        const r1 = await getNetMoziCaptchaSuggestion(p1, { session, transport: t1.transport, ocr });
        assert.strictEqual(r1.ok, false);
        assert.strictEqual(r1.code, 'image_too_large');
        assert.strictEqual(ocrCalls, 1, 'helper rejects pre-spawn; wrapping counter still counts the call');
        const t2 = makeTransport({ imageError: true });
        const p2 = await startPending(session, t2.transport);
        const r2 = await getNetMoziCaptchaSuggestion(p2, { session, transport: t2.transport, ocr: async () => ({ ok: true, suggestion: 'AB12' }) });
        assert.strictEqual(r2.ok, false); assert.strictEqual(r2.code, 'ocr_unavailable');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- host allowlist ----------
    await checkAsync('off-host captcha imageSrc fails closed at start (no pending issued)', async () => {
      const { dir, session } = tempSession();
      try {
        const { transport } = makeTransport({ imageSrc: 'https://evil.example.net/cap.png' });
        const r = await startNetMoziVerification({ mid: '1390' }, { session, transport });
        assert.strictEqual(r.ok, false);
        assert.ok(!r.pendingId, 'no pending may be issued for off-host images');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- expiry ----------
    await checkAsync('expired pending: suggestion returns generic pending_unavailable', async () => {
      const t0 = Date.now();
      let now = t0;
      const { dir, session } = tempSession(() => now);
      try {
        const { transport } = makeTransport();
        const pendingId = await startPending(session, transport);
        now = t0 + 11 * 60 * 1000;
        let ocrCalls = 0;
        const r = await getNetMoziCaptchaSuggestion(pendingId, { session, transport, ocr: async () => { ocrCalls++; return { ok: true, suggestion: 'AB12' }; } });
        assert.strictEqual(r.ok, false); assert.strictEqual(r.code, 'pending_unavailable');
        assert.strictEqual(ocrCalls, 0);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('expired session on disk: start goes to network, not alreadyVerified', async () => {
      const t0 = Date.now();
      const a = tempSession(() => t0);
      try {
        a.session.markVerified();
        const b = createNetMoziSession({ filePath: a.file, now: () => t0 + 7 * 60 * 60 * 1000 });
        assert.strictEqual(b.isVerified(), false);
        const { transport, counts } = makeTransport();
        const r = await startNetMoziVerification({ mid: '1390' }, { session: b, transport });
        assert.ok(counts.fetchPage >= 1, 'expired session must hit network');
        assert.ok(r.verificationRequired || r.ok === false, JSON.stringify(r));
        assert.ok(!r.alreadyVerified);
      } finally { fs.rmSync(a.dir, { recursive: true, force: true }); }
    });

    // ---------- concurrency: suggest vs submit race; double submit; start single-flight ----------
    await checkAsync('race: submit landing mid-OCR drops the suggestion', async () => {
      const { dir, session } = tempSession();
      try {
        const { transport } = makeTransport();
        const pendingId = await startPending(session, transport);
        let releaseOcr;
        const ocrGate = new Promise(r => { releaseOcr = r; });
        const sugP = getNetMoziCaptchaSuggestion(pendingId, {
          session, transport,
          ocr: async () => { await ocrGate; return { ok: true, suggestion: 'AB12' }; },
        });
        await sleep(20);
        const sub = await submitNetMoziVerification({ pendingId, captcha: 'AB12' }, { session, transport });
        assert.strictEqual(sub.ok, true);
        releaseOcr();
        const sug = await sugP;
        assert.strictEqual(sug.ok, false);
        assert.strictEqual(sug.code, 'pending_unavailable', 'stale suggestion must be dropped, never returned');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('concurrent double-submit: exactly one wins, one captcha POST', async () => {
      const { dir, session } = tempSession();
      try {
        const { transport, counts } = makeTransport({ submitDelayMs: 40 });
        const pendingId = await startPending(session, transport);
        const [a, b] = await Promise.all([
          submitNetMoziVerification({ pendingId, captcha: 'AB12' }, { session, transport }),
          submitNetMoziVerification({ pendingId, captcha: 'AB12' }, { session, transport }),
        ]);
        assert.strictEqual([a, b].filter(r => r.ok).length, 1, JSON.stringify([a, b]));
        assert.strictEqual(counts.captchaPosts.length, 1);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    await checkAsync('concurrent starts single-flight per target; distinct targets independent', async () => {
      const { dir, session } = tempSession();
      try {
        const { transport, counts } = makeTransport({ pageDelayMs: 50 });
        const [a, b] = await Promise.all([
          startNetMoziVerification({ mid: '1390' }, { session, transport }),
          startNetMoziVerification({ mid: '1390' }, { session, transport }),
        ]);
        assert.strictEqual(counts.fetchPage, 1, 'duplicate concurrent starts must share one flow');
        assert.strictEqual(a.pendingId, b.pendingId);
        const c = await startNetMoziVerification({ mid: '1391' }, { session, transport });
        assert.ok(c.pendingId && c.pendingId !== a.pendingId);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- no credential leakage ----------
    await checkAsync('no leakage: suggestion/secret tokens/cookies absent from results and logs', async () => {
      const { dir, session } = tempSession();
      try {
        session.checkinJar(new Map([['PHPSESSID', 'SECRETCOOKIE999']]));
        const { transport } = makeTransport();
        logs = [];
        const startR = await startNetMoziVerification({ mid: '1390' }, { session, transport });
        const pendingId = startR.pendingId;
        const sug = await getNetMoziCaptchaSuggestion(pendingId, { session, transport, ocr: async () => ({ ok: true, suggestion: 'QZ7X9K' }) });
        assert.strictEqual(sug.suggestion, 'QZ7X9K');
        const resultsJson = JSON.stringify([startR, sug]);
        for (const secret of ['SECRETTOK123', 'SECRETCTX123', 'SECRETCOOKIE999']) {
          assert.ok(!resultsJson.includes(secret), `result leaks ${secret}`);
        }
        const joined = logs.join('\n');
        for (const secret of ['QZ7X9K', 'SECRETTOK123', 'SECRETCTX123', 'SECRETCOOKIE999']) {
          assert.ok(!joined.includes(secret), `logs leak ${secret}`);
        }
        const desc = session.describeForStatus();
        assert.ok(!JSON.stringify(desc).includes('SECRETCOOKIE999'));
        assert.ok(!JSON.stringify(desc).includes('QZ7X9K'));
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- restart recovery ----------
    await checkAsync('restart: persisted verified session reloads; unknown pending fails generically', async () => {
      const { dir, file, session } = tempSession();
      try {
        session.markVerified();
        const reloaded = createNetMoziSession({ filePath: file });
        assert.strictEqual(reloaded.isVerified(), true);
        const { transport } = makeTransport();
        const r = await getNetMoziCaptchaSuggestion('f'.repeat(32), { session: reloaded, transport, ocr: async () => ({ ok: true, suggestion: 'AB12' }) });
        // verified session short-circuits before pending lookup
        assert.strictEqual(r.code, 'already_verified');
        const c = createNetMoziSession({ filePath: path.join(dir, 'none.json') });
        const r2 = await getNetMoziCaptchaSuggestion('e'.repeat(32), { session: c, transport, ocr: async () => ({ ok: true, suggestion: 'AB12' }) });
        assert.strictEqual(r2.ok, false); assert.strictEqual(r2.code, 'pending_unavailable');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- provider independence with a REAL pending entry ----------
    await checkAsync('sorozatcc discovery works while a real netmozi pending is outstanding', async () => {
      const { dir, session } = tempSession();
      const netmoziEntry = ALL_SCRAPERS.find(s => s.id === 'netmozi');
      const sorozatEntry = ALL_SCRAPERS.find(s => s.id === 'sorozatcc');
      const realN = netmoziEntry.fn, realS = sorozatEntry.fn;
      try {
        const { transport } = makeTransport();
        const pendingId = await startPending(session, transport, '1390');
        const genBefore = getVodCacheGeneration();
        const { noteReason } = require('../src/utils/scraper_status');
        let sorozatCalls = 0;
        netmoziEntry.fn = async () => { noteReason('blocked_or_auth', 'site'); return []; };
        sorozatEntry.fn = async () => { sorozatCalls++; return [{ name: 'S', title: 'S', url: 'https://cdn.example.com/soropending.mp4', quality: '720p', height: 720, source: 'sorozatcc', yearVerified: true }]; };
        netmoziTitleCache.set('1390', 'Pending Independence Title');
        const { getStreams, __vodCacheTestHooks } = require('../src/addon');
        const res = await getStreams('movie', 'netmozi:movie:1390', {
          sources: ['netmozi', 'sorozatcc'], timeoutMs: 1500,
          qualities: ['1080p', '720p', '480p', '360p'],
          hostUrl: 'http://127.0.0.1:7000', clientIp: 'nm-suggest-test',
        });
        assert.strictEqual(sorozatCalls, 1);
        assert.ok((res.streams || []).some(s => s.source === 'sorozatcc'), JSON.stringify(res.streams));
        assert.strictEqual(getVodCacheGeneration(), genBefore, 'pending verification must not roll generation');
        const entry = [...__vodCacheTestHooks.cache.entries()].find(([k]) => k.includes('1390'));
        assert.ok(entry && entry[1].partial === true, 'captcha-gated aggregate must be partial');
        // pending still submittable afterwards (suggestion/discovery did not consume it)
        const sub = await submitNetMoziVerification({ pendingId, captcha: 'AB12' }, { session, transport });
        assert.strictEqual(sub.ok, true);
      } finally {
        netmoziEntry.fn = realN; sorozatEntry.fn = realS;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    await checkAsync('ttl overrun: pending expiring DURING OCR drops the suggestion', async () => {
      const t0 = Date.now();
      let now = t0;
      const { dir, session } = tempSession(() => now);
      try {
        const { transport } = makeTransport();
        const pendingId = await startPending(session, transport);
        const sug = await getNetMoziCaptchaSuggestion(pendingId, {
          session, transport,
          ocr: async () => { now = t0 + 11 * 60 * 1000; return { ok: true, suggestion: 'AB12' }; },
        });
        assert.strictEqual(sug.ok, false);
        assert.strictEqual(sug.code, 'pending_unavailable', 'expired-mid-OCR suggestion must be dropped');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    // ---------- server wiring (static) ----------
    check('server: suggest route registered with gate/throttle/limiter, submit unchanged manual', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
      assert.ok(src.includes("app.post('/api/netmozi/verify/suggest'"), 'suggest route missing');
      assert.ok(src.includes('netmoziSuggestAllowed'), 'suggest throttle missing');
      assert.ok(src.includes('netmoziSuggestLimiter'), 'suggest concurrency limiter missing');
      assert.ok(src.includes("NETMOZI_OCR_SUGGEST === '0'"), 'env kill-switch missing');
      assert.ok(src.includes('getNetMoziCaptchaSuggestion'), 'suggestion fn not wired');
      assert.ok(src.includes('req.socket && req.socket.remoteAddress'), 'suggest throttle must key on socket address, not XFF');
      assert.ok(src.includes('admissionDisabled()'), 'route must refuse suggestions when admission is disabled');
      assert.ok(!src.includes('netmoziSuggestAttempts.clear()'), 'throttle map must not wholesale-clear budgets');
      const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'netmozi-verify.html'), 'utf8');
      assert.ok(page.includes('id="suggestBtn"'), 'suggest button missing');
      assert.ok(page.includes('/api/netmozi/verify/suggest'), 'page must call suggest endpoint');
      assert.ok(!page.includes('nem fejti meg helyetted'), 'stale never-solves copy must be gone');
    });
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  origLog(`\nnetmozi-captcha-suggest: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log = origLog; console.warn = origWarn; origLog('FATAL', e); process.exit(1); });
