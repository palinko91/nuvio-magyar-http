/**
 * Regression tests for the NetMozi verification -> VOD cache generation fix.
 * Pure unit tests — no live NetMozi requests, no network access. Exit code 0 on success.
 *
 * A stub scraper plus pre-seeded NetMozi title cache drives getStreams()
 * fully offline: `netmozi:movie:<mid>` metadata resolves from memory, and
 * only the stubbed scraper runs.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getStreams,
  ALL_SCRAPERS,
  getVodCacheGeneration,
  invalidateVodCacheOnVerification,
  __vodCacheTestHooks
} = require('../src/addon');

const {
  netmoziTitleCache,
  startNetMoziVerification,
  submitNetMoziVerification
} = require('../src/scrapers/netmozi');

const { createNetMoziSession } = require('../src/utils/netmozi_session');

let passed = 0;
const asyncChecks = [];
function checkAsync(name, fn) {
  asyncChecks.push([name, fn]);
}

function fakeEpisodeHtml(mid, season, episode, csrf) {
  return `<div class="tab-content"><div data-link-loader data-movie-id="${mid}" data-token="" ` +
    `data-csrf="${csrf}" data-season="${season}" data-episode="${episode}"></div></div>`;
}
function fakeCaptchaForm(endpoint, imageSrc, csrfToken, captchaContext) {
  return `<form class="card link-captcha" data-link-captcha data-endpoint="${endpoint}">` +
    `<img src="${imageSrc}" data-link-captcha-image>` +
    `<input type="hidden" name="csrf_token" value="${csrfToken}">` +
    `<input type="hidden" name="captcha_context" value="${captchaContext}">` +
    `<input type="hidden" name="token" value="">` +
    `<input type="text" name="captcha" maxlength="4"></form>`;
}
function tempSession(nowFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodgen-verify-'));
  const file = path.join(dir, 'session.json');
  return { dir, file, session: createNetMoziSession({ filePath: file, now: nowFn || (() => Date.now()) }) };
}
function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Offline stub scraper: behavior is fully scriptable per test.
let stubCalls = 0;
let stubImpl = async () => [];
const stubScraper = { id: 'vodgentest', name: 'VODGenTest', fn: (...args) => { stubCalls++; return stubImpl(...args); }, fast: true };
ALL_SCRAPERS.push(stubScraper);

function streamCfg() {
  return { sources: ['vodgentest'], hostUrl: 'http://127.0.0.1:7000', clientIp: 'vodgen-test-client' };
}
function seedTitle(mid, title) {
  netmoziTitleCache.set(String(mid), title);
}
function mkStream(tag) {
  return {
    name: `[HU] VODGenTest ${tag}`,
    title: `Gen test ${tag}`,
    url: `https://cdn.example.com/vodgen-${tag}.mp4`,
    quality: '720p',
    height: 720,
    source: 'vodgentest',
    yearVerified: true
  };
}
function urls(result) {
  return (result.streams || []).map(s => s.url).sort();
}
// Full manual verification (start challenge + human-typed submit) with an
// injected transport: exercises the real `netmozi-submit` invalidation path.
async function doManualVerification(fakeMid) {
  const { dir, session } = tempSession();
  try {
    const csrf = '?c=' + 'a'.repeat(40);
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml(fakeMid, 1, 1, csrf) }),
      postForm: async (url, body) => {
        if (body.includes('captcha=')) {
          return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 1, html: '<div>links</div>' }) };
        }
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/e', '/i', 'tok', 'ctx') }) };
      },
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const start = await startNetMoziVerification({ mid: fakeMid }, { session, transport });
    assert.strictEqual(start.verificationRequired, true);
    const done = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'AB12' }, { session, transport });
    assert.strictEqual(done.ok, true);
    assert.strictEqual(done.verified, true);
  } finally {
    cleanupDir(dir);
  }
}
// Verification that succeeds without a challenge (start `data.success`
// path): exercises the real `netmozi-start` invalidation path.
async function doStartVerification(fakeMid) {
  const { dir, session } = tempSession();
  try {
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml(fakeMid, 1, 1, '?c=' + 'd'.repeat(40)) }),
      postForm: async () => ({ statusCode: 200, headers: {}, body: JSON.stringify({ success: 1, html: '<div>links</div>' }) }),
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const start = await startNetMoziVerification({ mid: fakeMid }, { session, transport });
    assert.strictEqual(start.ok, true);
    assert.strictEqual(start.verified, true);
    assert.strictEqual(start.alreadyVerified, false);
  } finally {
    cleanupDir(dir);
  }
}

console.log('VOD cache generation invalidation');

checkAsync('empty cached result is replaced after successful manual verification', async () => {
  const mid = '91101';
  seedTitle(mid, 'Gen Test Film Empty');
  const id = `netmozi:movie:${mid}`;
  stubCalls = 0;
  stubImpl = async () => [];
  try {
    const r1 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r1), []);
    assert.strictEqual(stubCalls, 1);
    stubImpl = async () => [mkStream('after-empty')];
    const r2 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r2), [], 'stale empty entry must still be served before verification');
    assert.strictEqual(stubCalls, 1);
    const genBefore = getVodCacheGeneration();
    await doManualVerification('139001');
    assert.strictEqual(getVodCacheGeneration(), genBefore + 1, 'submit success must roll the generation exactly once');
    const r3 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r3), ['https://cdn.example.com/vodgen-after-empty.mp4']);
    assert.strictEqual(stubCalls, 2, 'post-verification request must rescrape under the new generation');
  } finally {
    stubImpl = async () => [];
  }
});

checkAsync('non-empty stale result is replaced after start-path verification success', async () => {
  const mid = '91102';
  seedTitle(mid, 'Gen Test Film Stale');
  const id = `netmozi:movie:${mid}`;
  stubCalls = 0;
  stubImpl = async () => [mkStream('old-mix')];
  try {
    const r1 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r1), ['https://cdn.example.com/vodgen-old-mix.mp4']);
    stubImpl = async () => [mkStream('new-mix')];
    const r2 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r2), ['https://cdn.example.com/vodgen-old-mix.mp4'], 'stale non-empty entry hides fresh streams');
    assert.strictEqual(stubCalls, 1);
    const genBefore = getVodCacheGeneration();
    await doStartVerification('139002');
    assert.strictEqual(getVodCacheGeneration(), genBefore + 1, 'start success must roll the generation exactly once');
    const r3 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r3), ['https://cdn.example.com/vodgen-new-mix.mp4']);
    assert.strictEqual(stubCalls, 2);
  } finally {
    stubImpl = async () => [];
  }
});

checkAsync('new requests use the new generation key, old keys are unreachable', async () => {
  const mid = '91103';
  seedTitle(mid, 'Gen Test Film Keys');
  const id = `netmozi:movie:${mid}`;
  stubImpl = async () => [mkStream('keyed')];
  try {
    await getStreams('movie', id, streamCfg());
    const genBefore = getVodCacheGeneration();
    await doManualVerification('139003');
    const genAfter = getVodCacheGeneration();
    assert.strictEqual(genAfter, genBefore + 1);
    await getStreams('movie', id, streamCfg());
    const keys = [...__vodCacheTestHooks.cache.keys()].filter(k => k.includes(mid));
    assert.ok(keys.some(k => k.endsWith(`|g${genBefore}`)), 'old-generation entry is retained but scoped');
    assert.ok(keys.some(k => k.endsWith(`|g${genAfter}`)), 'fresh result is stored under the new generation');
    assert.ok(!keys.some(k => !k.endsWith(`|g${genBefore}`) && !k.endsWith(`|g${genAfter}`)), 'no key escapes generation scoping');
  } finally {
    stubImpl = async () => [];
  }
});

checkAsync('old in-flight scrape finishing after invalidation cannot poison the new generation', async () => {
  const mid = '91104';
  seedTitle(mid, 'Gen Test Film Inflight');
  const id = `netmozi:movie:${mid}`;
  stubCalls = 0;
  let releaseOld;
  const gate = new Promise(resolve => { releaseOld = resolve; });
  stubImpl = async () => gate.then(() => [mkStream('stale-old')]);
  try {
    const pA = getStreams('movie', id, streamCfg());
    for (let i = 0; i < 500 && stubCalls === 0; i++) await new Promise(r => setImmediate(r));
    assert.strictEqual(stubCalls, 1, 'old scrape must be in flight before invalidating');
    assert.strictEqual(__vodCacheTestHooks.inflight.size, 1);
    await doManualVerification('139004');
    stubImpl = async () => [mkStream('fresh-new')];
    releaseOld();
    const rA = await pA;
    assert.deepStrictEqual(urls(rA), ['https://cdn.example.com/vodgen-stale-old.mp4'], 'old request still receives its own computed result');
    const rB = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(rB), ['https://cdn.example.com/vodgen-fresh-new.mp4'], 'new request must not be poisoned by the old in-flight result');
    assert.strictEqual(stubCalls, 2, 'new generation must trigger a fresh scrape, not reuse the old promise');
    assert.strictEqual(__vodCacheTestHooks.inflight.size, 0, 'in-flight map must be fully drained');
  } finally {
    stubImpl = async () => [];
  }
});

checkAsync('failed verification does not invalidate the cache', async () => {
  const genBefore = getVodCacheGeneration();
  // Unknown pending id: rejected before any session or cache effect.
  const tUnknown = tempSession();
  try {
    const bad = await submitNetMoziVerification({ pendingId: '0'.repeat(32), captcha: 'AB12' }, {
      session: tUnknown.session,
      transport: { fetchPage: async () => { throw new Error('must not be called'); } }
    });
    assert.strictEqual(bad.ok, false);
  } finally {
    cleanupDir(tUnknown.dir);
  }
  assert.strictEqual(getVodCacheGeneration(), genBefore);
  // Wrong human code: session stays unverified, generation untouched.
  const { dir, session } = tempSession();
  try {
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('139005', 1, 1, '?c=' + 'b'.repeat(40)) }),
      postForm: async (url, body) => {
        if (body.includes('captcha=')) {
          return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, error: 'Hibás kód' }) };
        }
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/e', '/i', 'tok', 'ctx') }) };
      },
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const start = await startNetMoziVerification({ mid: '139005' }, { session, transport });
    assert.strictEqual(start.verificationRequired, true);
    const done = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'ZZ99' }, { session, transport });
    assert.strictEqual(done.ok, false);
    assert.strictEqual(session.isVerified(), false);
    assert.strictEqual(getVodCacheGeneration(), genBefore, 'failed submit must not roll the generation');
  } finally {
    cleanupDir(dir);
  }
  // Merely starting verification (challenge issued, unsolved) is not success.
  assert.strictEqual(getVodCacheGeneration(), genBefore);
});

checkAsync('concurrent requests deduplicate within the same generation', async () => {
  const mid = '91106';
  seedTitle(mid, 'Gen Test Film Dedup');
  const id = `netmozi:movie:${mid}`;
  stubCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  stubImpl = async () => gate.then(() => [mkStream('shared')]);
  try {
    const [r1, r2] = await (async () => {
      const p1 = getStreams('movie', id, streamCfg());
      const p2 = getStreams('movie', id, streamCfg());
      for (let i = 0; i < 500 && stubCalls === 0; i++) await new Promise(r => setImmediate(r));
      assert.strictEqual(stubCalls, 1, 'second request must join the in-flight scrape');
      release();
      return Promise.all([p1, p2]);
    })();
    assert.deepStrictEqual(urls(r1), ['https://cdn.example.com/vodgen-shared.mp4']);
    assert.deepStrictEqual(urls(r2), ['https://cdn.example.com/vodgen-shared.mp4']);
    assert.strictEqual(stubCalls, 1, 'exactly one scrape for two concurrent same-generation requests');
  } finally {
    stubImpl = async () => [];
  }
});

checkAsync('cache TTL behavior remains intact (hits serve, expiry refetches)', async () => {
  const mid = '91107';
  seedTitle(mid, 'Gen Test Film TTL');
  const id = `netmozi:movie:${mid}`;
  stubCalls = 0;
  stubImpl = async () => [];
  try {
    const r1 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r1), []);
    const r2 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r2), []);
    assert.strictEqual(stubCalls, 1, 'empty entry must be served from cache within its TTL');
    // Force-expiry the empty entry and confirm a refetch happens.
    const emptyKey = [...__vodCacheTestHooks.cache.keys()].find(k => k.includes(mid));
    assert.ok(emptyKey, 'empty entry must be present in the cache');
    __vodCacheTestHooks.cache.get(emptyKey).ts -= (5 * 60 * 1000 + 1000);
    stubImpl = async () => [mkStream('ttl-fresh')];
    const r3 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r3), ['https://cdn.example.com/vodgen-ttl-fresh.mp4']);
    assert.strictEqual(stubCalls, 2, 'expired entry must trigger a refetch');
    const r4 = await getStreams('movie', id, streamCfg());
    assert.deepStrictEqual(urls(r4), ['https://cdn.example.com/vodgen-ttl-fresh.mp4']);
    assert.strictEqual(stubCalls, 2, 'non-empty entry must be served from cache within its TTL');
  } finally {
    stubImpl = async () => [];
  }
});

checkAsync('generation roll is observable and monotonic', async () => {
  const before = getVodCacheGeneration();
  const next = invalidateVodCacheOnVerification('test-probe');
  assert.strictEqual(next, before + 1);
  assert.strictEqual(getVodCacheGeneration(), before + 1);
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
  try {
    const i = ALL_SCRAPERS.indexOf(stubScraper);
    if (i >= 0) ALL_SCRAPERS.splice(i, 1);
  } catch (e) {}
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
