/**
 * Regression tests for the NetMozi/HDMozi safe-fix batch.
 * Pure unit tests — no network access. Exit code 0 on success.
 */
const assert = require('node:assert');

const {
  normalize,
  canonicalTitle,
  scoreTitleMatch,
  parseCandidatesFromHtml,
  parseAjaxVariants,
  parseMindjartRows,
  classifyLoadLinksBody,
  isMindjartMissingTokenPage,
  classifyMindjartGate,
  isSameMissingTokenTarget,
  scrapeMindjartDirect,
  extractLoaders,
  pickLoader,
  parseCaptchaForm,
  startNetMoziVerification,
  submitNetMoziVerification,
  fetchNetMoziCaptchaImage,
  getNetMoziSession,
  setNetMoziStatus,
  getNetMoziStatus,
  resetNetMoziStatus
} = require('../src/scrapers/netmozi');

const {
  isHdmoziNoResultsPage,
  setHdmoziStatus,
  getHdmoziStatus,
  resetHdmoziStatus
} = require('../src/scrapers/hdmozi');

const { runWithScraperStatus, getStatusContext } = require('../src/utils/scraper_status');
const { createNetMoziSession, defaultFilePath, isDockerEnvironment } = require('../src/utils/netmozi_session');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    console.error(`  ❌ ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

console.log('NetMozi title matching');
resetNetMoziStatus();

check('EN query matches HU result (Rick and Morty / Rick és Morty)', () => {
  assert.strictEqual(scoreTitleMatch(normalize('Rick és Morty'), normalize('Rick and Morty')), 80);
});

check('Ampersand variant matches (Rick & Morty)', () => {
  assert.strictEqual(scoreTitleMatch(normalize('Rick és Morty'), normalize('Rick & Morty')), 80);
});

check('canonicalTitle strips és/and conjunctions', () => {
  assert.strictEqual(canonicalTitle(normalize('Rick and Morty')), 'rick morty');
  assert.strictEqual(canonicalTitle(normalize('Rick és Morty')), 'rick morty');
  assert.strictEqual(canonicalTitle(normalize('Rick & Morty')), 'rick morty');
});

check('exact match still ranks above partial (100 > 80 > 75 > 60)', () => {
  const exact = scoreTitleMatch(normalize('Rick és Morty'), normalize('Rick és Morty'));
  const conj = scoreTitleMatch(normalize('Rick és Morty'), normalize('Rick and Morty'));
  assert.strictEqual(exact, 100);
  assert.ok(exact > conj, `expected 100 > ${conj}`);
});

check('canonical match outranks unrelated legacy partial', () => {
  // 'Morty' alone only shares a single word with the query (legacy
  // reverse whole-phrase, 75), while 'Rick és Morty' is the true
  // cross-language title (canonical, 80).
  const canonical = scoreTitleMatch(normalize('Rick és Morty'), normalize('Rick and Morty'));
  const legacyPartial = scoreTitleMatch(normalize('Morty'), normalize('Rick and Morty'));
  assert.strictEqual(legacyPartial, 75);
  assert.ok(canonical > legacyPartial, `expected ${canonical} > ${legacyPartial}`);
});

check('numbered sequels stay distinguishable', () => {
  assert.strictEqual(scoreTitleMatch(normalize('John Wick 4'), normalize('John Wick 3')), 0);
  assert.strictEqual(scoreTitleMatch(normalize('John Wick 3'), normalize('John Wick 4')), 0);
  assert.strictEqual(scoreTitleMatch(normalize('Rocky 2'), normalize('Rocky 3')), 0);
  assert.strictEqual(scoreTitleMatch(normalize('Dune: Part Two'), normalize('Dune: Part Three')), 0);
});

check('numeric tokens do not collapse matching titles', () => {
  assert.strictEqual(scoreTitleMatch(normalize('John Wick 4'), normalize('John Wick 4')), 100);
  assert.strictEqual(scoreTitleMatch(normalize('Rick és Morty'), normalize('Rick and Morty')), 80);
});

check('unrelated titles sharing one word do not match', () => {
  assert.strictEqual(scoreTitleMatch(normalize('Morty Smith kalandjai'), normalize('Rick and Morty')), 0);
  assert.strictEqual(scoreTitleMatch(normalize('Végső állomás'), normalize('Rick and Morty')), 0);
});

check('single-token item keeps legacy whole-phrase behavior', () => {
  // Item "Morty" is a whole-phrase subset of the query: preserved legacy
  // behavior scores it 75 (below exact), it is not an unrelated title.
  assert.strictEqual(scoreTitleMatch(normalize('Morty'), normalize('Rick and Morty')), 75);
});

check('token-overlap fallback: reordered words score 60', () => {
  assert.strictEqual(scoreTitleMatch(normalize('Morty Rick'), normalize('Rick and Morty')), 60);
});

console.log('NetMozi candidate parsing');
const classicFixture = `
<div class="row" role="list">
  <div class="col-12 col-md-6 col-xl-4 col_main" title="desc">
    <a href="/sorozatok/1390/OR8gJBweDxxpGxEtD1IfF3sJfhsZPjQ3F3YYLB1xRE9RBRAC" class="col_a">
      <div class="col_name">Rick és Morty <small>(sorozat)</small></div>
    </a>
    <div class="row"><div class="col-sm-6"><strong>Év:&nbsp;</strong>2013</div></div>
  </div>
  <div class="col-12 col-md-6 col-xl-4 col_main" title="desc2">
    <a href="/sorozatok/40460/OR8gJBweDxxpGxEtD1IfF3sJfhsZPjQ3F3YYLB1xRE9RBRACfEYcHRccXD0" class="col_a">
      <div class="col_name">Rick és Morty: Anime <small>(sorozat)</small></div>
    </a>
    <div class="row"><div class="col-sm-6"><strong>Év:&nbsp;</strong>2024</div></div>
  </div>
</div>`;

const modernFixture = `
<div class="movie-grid" role="list">
  <article class="movie-card" title="desc">
    <div class="movie-card-cover">
      <a href="/sorozatok/1390/OR8gJBweDxxpGxEtD1IfF3sJfhsZPjQ3F3YYLB1xRE9RBRAC">
        <h3 class="movie-title">Rick és Morty <small>(sorozat)</small></h3>
      </a>
    </div>
  </article>
</div>`;

check('EN query finds HU classic result and preserves opaque slug', () => {
  const cands = parseCandidatesFromHtml(classicFixture, true, normalize('Rick and Morty'), null);
  assert.strictEqual(cands.length, 2);
  const best = [...cands].sort((a, b) => b.score - a.score)[0];
  assert.strictEqual(best.mid, '1390');
  assert.strictEqual(best.link, '/sorozatok/1390/OR8gJBweDxxpGxEtD1IfF3sJfhsZPjQ3F3YYLB1xRE9RBRAC');
});

check('modern movie-card variant is parsed', () => {
  const cands = parseCandidatesFromHtml(modernFixture, true, normalize('Rick and Morty'), null);
  assert.strictEqual(cands.length, 1);
  assert.strictEqual(cands[0].mid, '1390');
});

check('parseAjaxVariants merges classic+modern without duplicates', () => {
  const merged = parseAjaxVariants({ classic: classicFixture, modern: modernFixture, tv: '' }, true, normalize('Rick and Morty'), null);
  const mids = merged.map(c => c.mid).sort();
  assert.deepStrictEqual(mids, ['1390', '40460']);
  const rick = merged.find(c => c.mid === '1390');
  assert.strictEqual(rick.link, '/sorozatok/1390/OR8gJBweDxxpGxEtD1IfF3sJfhsZPjQ3F3YYLB1xRE9RBRAC');
});

check('parseAjaxVariants tolerates missing/empty variants', () => {
  assert.deepStrictEqual(parseAjaxVariants(null, true, 'rick morty', null), []);
  assert.deepStrictEqual(parseAjaxVariants({}, true, 'rick morty', null), []);
  const only = parseAjaxVariants({ classic: classicFixture }, true, normalize('Rick and Morty'), null);
  assert.strictEqual(only.length, 2);
});

console.log('NetMozi terminal-state classifiers');
check('loadLinks captcha:1 is classified as captcha_required', () => {
  assert.strictEqual(classifyLoadLinksBody('{"success":0,"captcha":1,"error":"","html":"<form>"}'), 'captcha_required');
});
check('loadLinks success is ok, other failures are no_results', () => {
  assert.strictEqual(classifyLoadLinksBody('{"success":1,"html":"x"}'), 'ok');
  assert.strictEqual(classifyLoadLinksBody('{"success":0,"error":"x"}'), 'no_results');
  assert.strictEqual(classifyLoadLinksBody('not json'), 'no_results');
  assert.strictEqual(classifyLoadLinksBody(''), 'no_results');
});
check('Mindjart missing-token page detected only on 403 with markers', () => {
  const gate = 'A hivatkozás lejárt vagy érvénytelen … Nem érkezett token a hivatkozással. Tokenazonosító: Nincs token';
  assert.strictEqual(isMindjartMissingTokenPage(403, gate), true);
  assert.strictEqual(isMindjartMissingTokenPage(200, gate), false);
  assert.strictEqual(isMindjartMissingTokenPage(403, '<html>random</html>'), false);
  assert.strictEqual(isMindjartMissingTokenPage(500, gate), false);
});
check('classifyMindjartGate distinguishes missing vs expired tokens', () => {
  const missing = '<dl><dt>Eredmény</dt><dd>Nem érkezett token a hivatkozással.</dd><dt>Hibakód</dt><dd>missing</dd></dl>';
  const expired = '<dl><dt>Eredmény</dt><dd>A hivatkozás lejárt.</dd><dt>Hibakód</dt><dd>expired</dd></dl>';
  assert.strictEqual(classifyMindjartGate(403, missing), 'missing_token');
  assert.strictEqual(classifyMindjartGate(403, expired), 'expired_token');
  assert.strictEqual(classifyMindjartGate(200, '<div data-link-row></div>ok'), null);
  assert.strictEqual(classifyMindjartGate(403, '<html>random</html>'), null);
  assert.strictEqual(classifyMindjartGate(0, ''), null);
  assert.strictEqual(classifyMindjartGate(403, '<html>A hivatkozás lejárt vagy érvénytelen … Nem érkezett token</html>'), 'missing_token');
});

console.log('NetMozi loader and CAPTCHA form parsing');
const loaderFixture = '<div class="tab-content"><div class="tab-pane active" id="season_9_episode_3">' +
  '<div data-link-loader data-movie-id="1390" data-plain-links="1" data-season="9" data-episode="3" ' +
  'data-browser-challenge="null" data-token="" data-csrf="?c=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"></div></div></div>';
check('extractLoaders finds episode loaders', () => {
  const loaders = extractLoaders(loaderFixture);
  assert.strictEqual(loaders.length, 1);
  assert.strictEqual(loaders[0].movieId, '1390');
  assert.strictEqual(loaders[0].season, '9');
  assert.strictEqual(loaders[0].episode, '3');
  assert.strictEqual(loaders[0].csrf, '?c=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.deepStrictEqual(extractLoaders('no loaders here'), []);
});
check('pickLoader prefers the requested episode', () => {
  const loaders = [
    { movieId: '1390', season: '9', episode: '1', csrf: '?c=1' },
    { movieId: '1390', season: '9', episode: '3', csrf: '?c=3' }
  ];
  assert.strictEqual(pickLoader(loaders, 9, 3).episode, '3');
  assert.strictEqual(pickLoader(loaders, 9, 9).episode, '1'); // fallback: first
  assert.strictEqual(pickLoader([], 9, 3), null);
});
const captchaFormFixture = '<form class="card link-captcha" data-link-captcha ' +
  'data-endpoint="/details/loadLinks/1390?c=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb">' +
  '<div class="card-block"><div class="link-captcha-entry"><div class="link-captcha-image">' +
  '<img src="/details/guestLinkCaptchaImage?c=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb&amp;captcha_context=cccccccccccccccccccccccccccccccc" ' +
  'data-link-captcha-image></div>' +
  '<input type="hidden" name="csrf_token" value="dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd">' +
  '<input type="hidden" name="captcha_context" value="cccccccccccccccccccccccccccccccc">' +
  '<input type="hidden" name="token" value="">' +
  '<input class="form-control" type="text" name="captcha" maxlength="4">' +
  '</div></div></form>';
check('parseCaptchaForm extracts endpoint, image and hidden fields', () => {
  const f = parseCaptchaForm(captchaFormFixture);
  assert.ok(f);
  assert.strictEqual(f.endpoint, '/details/loadLinks/1390?c=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  assert.strictEqual(f.imageSrc, '/details/guestLinkCaptchaImage?c=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb&captcha_context=cccccccccccccccccccccccccccccccc');
  assert.strictEqual(f.csrf_token, 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd');
  assert.strictEqual(f.captcha_context, 'cccccccccccccccccccccccccccccccc');
  assert.strictEqual(f.token, '');
  assert.strictEqual(parseCaptchaForm('<div>no form</div>'), null);
  assert.strictEqual(parseCaptchaForm(''), null);
});

console.log('NetMozi session store');
function tempSessionPath() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'netmozi-test-')), 'session.json');
}
check('session round-trips cookies and verified flag', () => {
  const file = tempSessionPath();
  const s = createNetMoziSession({ filePath: file });
  assert.strictEqual(s.isVerified(), false);
  const jar = s.checkoutJar();
  jar.set('netmozi_browser', 'SECRET_COOKIE_VALUE_abc123');
  jar.set('PHPSESSID', 'sess456');
  s.checkinJar(jar);
  s.markVerified();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(raw.cookies.netmozi_browser, 'SECRET_COOKIE_VALUE_abc123');
  assert.ok(raw.verifiedAt > 0);
  const mode = fs.statSync(file).mode & 0o777;
  assert.strictEqual(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
  const s2 = createNetMoziSession({ filePath: file });
  assert.strictEqual(s2.isVerified(), true);
  assert.strictEqual(s2.checkoutJar().get('PHPSESSID'), 'sess456');
  s2.markUnverified();
  assert.strictEqual(createNetMoziSession({ filePath: file }).isVerified(), false);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});
check('session tolerates malformed files and expiry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netmozi-test-'));
  const file = path.join(dir, 'session.json');
  fs.writeFileSync(file, '{not json');
  const s = createNetMoziSession({ filePath: file });
  assert.strictEqual(s.isVerified(), false);
  assert.deepStrictEqual([...s.checkoutJar().keys()], []);
  let now = 1_000_000;
  const s2 = createNetMoziSession({ filePath: path.join(dir, 's2.json'), now: () => now });
  s2.markVerified();
  assert.strictEqual(s2.isVerified(), true);
  now += 7 * 60 * 60 * 1000; // past the 6h window
  assert.strictEqual(s2.isVerified(), false);
  assert.ok(s2.verifiedUntil() <= now);
  fs.rmSync(dir, { recursive: true, force: true });
});
check('default session path honors env and Docker default', () => {
  const prevFile = process.env.NETMOZI_SESSION_FILE;
  const prevDocker = process.env.DOCKER;
  try {
    process.env.NETMOZI_SESSION_FILE = 'relative/sess.json';
    assert.ok(path.isAbsolute(defaultFilePath()), 'env path must resolve to absolute');
    assert.ok(defaultFilePath().endsWith(path.join('relative', 'sess.json')));
    delete process.env.NETMOZI_SESSION_FILE;
    process.env.DOCKER = '1';
    assert.strictEqual(defaultFilePath(), '/app/data/netmozi-session.json');
    delete process.env.DOCKER;
    if (!isDockerEnvironment()) {
      const local = defaultFilePath();
      assert.ok(path.isAbsolute(local), 'local default must be absolute');
      assert.ok(local.endsWith(path.join('data', 'netmozi-session.json')), `unexpected local default ${local}`);
    }
  } finally {
    if (prevFile === undefined) delete process.env.NETMOZI_SESSION_FILE; else process.env.NETMOZI_SESSION_FILE = prevFile;
    if (prevDocker === undefined) delete process.env.DOCKER; else process.env.DOCKER = prevDocker;
  }
});
check('save writes atomically with 0600 and no temp leftovers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netmozi-test-'));
  try {
    const file = path.join(dir, 'sub', 'session.json');
    const s = createNetMoziSession({ filePath: file });
    const jar = s.checkoutJar();
    jar.set('c', 'v123');
    s.checkinJar(jar);
    const r = s.markVerified();
    assert.deepStrictEqual(r, { ok: true });
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'sub')), ['session.json']);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    JSON.parse(fs.readFileSync(file, 'utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check('unwritable path produces a clear safe error, never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netmozi-test-'));
  try {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    const s = createNetMoziSession({ filePath: path.join(blocker, 'session.json') });
    let r;
    assert.doesNotThrow(() => { r = s.markVerified(); });
    assert.strictEqual(r.ok, false);
    assert.ok(r.error.includes('blocker'), 'error must name the blocking path');
    assert.ok(!r.error.includes('SECRET'), 'error must not leak values');
    assert.strictEqual(s.isVerified(), true, 'in-memory verification still holds');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log('HDMozi no-results detection');
check('search-no-results body class is detected', () => {
  assert.strictEqual(isHdmoziNoResultsPage('<body class="search search-no-results foo">x'), true);
});
check('normal search page is not flagged', () => {
  assert.strictEqual(isHdmoziNoResultsPage('<body class="search search-results">x'), false);
  assert.strictEqual(isHdmoziNoResultsPage(''), false);
});

console.log('Status tracking');
check('netmozi priority: captcha_required wins, downgrades ignored', () => {
  resetNetMoziStatus();
  setNetMoziStatus('no_results', { season: 9, episode: 3 });
  assert.strictEqual(getNetMoziStatus().code, 'no_results');
  setNetMoziStatus('missing_token', { mid: '1390', season: 9, episode: 3 });
  assert.strictEqual(getNetMoziStatus().code, 'missing_token');
  setNetMoziStatus('captcha_required', { mid: '1390', season: 9, episode: 3 });
  const st = getNetMoziStatus();
  assert.strictEqual(st.code, 'captcha_required');
  assert.strictEqual(st.mid, '1390');
  assert.strictEqual(st.season, 9);
  assert.strictEqual(st.episode, 3);
  setNetMoziStatus('no_results', {});
  assert.strictEqual(getNetMoziStatus().code, 'captcha_required');
  resetNetMoziStatus();
  assert.strictEqual(getNetMoziStatus().code, 'ok');
});
check('hdmozi status set/get/reset', () => {
  resetHdmoziStatus();
  setHdmoziStatus('not_found');
  assert.strictEqual(getHdmoziStatus().code, 'not_found');
  resetHdmoziStatus();
  assert.strictEqual(getHdmoziStatus().code, 'ok');
});

console.log('Mindjart duplicate-request skip');
check('isSameMissingTokenTarget matches only the identical target', () => {
  const gated = { code: 'missing_token', provider: 'netmozi', mid: '1390', season: 9, episode: 3 };
  assert.strictEqual(isSameMissingTokenTarget(gated, '1390', 9, 3), true);
  assert.strictEqual(isSameMissingTokenTarget(gated, 1390, 9, 3), true); // numeric mid
  assert.strictEqual(isSameMissingTokenTarget(gated, '1390', '9', '3'), true); // string s/e
  assert.strictEqual(isSameMissingTokenTarget(gated, '1390', 9, 4), false); // other episode
  assert.strictEqual(isSameMissingTokenTarget(gated, '1390', 8, 3), false); // other season
  assert.strictEqual(isSameMissingTokenTarget(gated, '40460', 9, 3), false); // other mid
  assert.strictEqual(isSameMissingTokenTarget(gated, '', 9, 3), false); // empty mid
  assert.strictEqual(isSameMissingTokenTarget({ code: 'ok', mid: '1390', season: 9, episode: 3 }, '1390', 9, 3), false);
  assert.strictEqual(isSameMissingTokenTarget({ code: 'captcha_required', mid: '1390', season: 9, episode: 3 }, '1390', 9, 3), false);
  assert.strictEqual(isSameMissingTokenTarget(null, '1390', 9, 3), false);
  assert.strictEqual(isSameMissingTokenTarget(gated, '1390', 'x', 3), false); // uncoercible
});

console.log('NetMozi guest verification flow');

const sleep = ms => new Promise(r => setTimeout(r, ms));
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netmozi-verify-'));
  const file = path.join(dir, 'session.json');
  return { dir, file, session: createNetMoziSession({ filePath: file, now: nowFn || (() => Date.now()) }) };
}
function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

checkAsync('duplicate identical Mindjart direct attempt is skipped', async () => {
  // Simulates the fast-path → detail-pre-check sequence for the same
  // mid/season/episode with a stubbed 403 missing-token listing page.
  // The second identical call must not issue another HTTP request.
  const gateHtml = '<html><body>A hivatkozás lejárt vagy érvénytelen. ' +
    'Nem érkezett token a hivatkozással. Tokenazonosító: Nincs token</body></html>';
  let fetchCalls = 0;
  const origFetch = global.fetch;
  global.fetch = async () => {
    fetchCalls++;
    return { ok: false, status: 403, text: async () => gateHtml };
  };
  try {
    await runWithScraperStatus('netmozi', async () => {
      const r1 = await scrapeMindjartDirect('1390', true, 9, 3, 'Rick és Morty', {});
      assert.deepStrictEqual(r1, []);
      assert.strictEqual(fetchCalls, 1);
      assert.strictEqual(getNetMoziStatus().code, 'missing_token');
      const r2 = await scrapeMindjartDirect('1390', true, 9, 3, 'Rick és Morty', {});
      assert.deepStrictEqual(r2, []);
      assert.strictEqual(fetchCalls, 1); // skipped: no second request
      // A different episode is a different target and must still be tried.
      await scrapeMindjartDirect('1390', true, 9, 4, 'Rick és Morty', {});
      assert.strictEqual(fetchCalls, 2);
      // A different mid must still be tried.
      await scrapeMindjartDirect('40460', true, 9, 3, 'Anime', {});
      assert.strictEqual(fetchCalls, 3);
    });
  } finally {
    global.fetch = origFetch;
  }
});

checkAsync('already verified session skips network entirely', async () => {
  const { dir, session } = tempSession();
  try {
    session.markVerified();
    let calls = 0;
    const transport = {
      fetchPage: async () => { calls++; throw new Error('must not be called'); },
      postForm: async () => { calls++; throw new Error('must not be called'); },
      fetchImage: async () => { calls++; throw new Error('must not be called'); }
    };
    const r = await startNetMoziVerification({ mid: '1390', season: 9, episode: 3 }, { session, transport });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.verified, true);
    assert.strictEqual(r.alreadyVerified, true);
    assert.strictEqual(calls, 0);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('start returns a pending challenge with a local image URL', async () => {
  const { dir, file, session } = tempSession();
  try {
    const jar = session.checkoutJar();
    jar.set('netmozi_browser', 'SECRET_JAR_COOKIE_aaa111');
    session.checkinJar(jar);
    const csrf = '?c=ffffffffffffffffffffffffffffffffffffffff';
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, 3, csrf) }),
      postForm: async () => ({ statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/details/loadLinks/1390' + csrf, '/details/guestLinkCaptchaImage' + csrf + '&captcha_context=ctx123', 'tokA', 'ctx123') }) }),
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const r = await startNetMoziVerification({ mid: '1390', season: 9, episode: 3 }, { session, transport });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.verificationRequired, true);
    assert.match(r.pendingId, /^[a-f0-9]{32}$/);
    assert.strictEqual(r.imageUrl, `/api/netmozi/verify/image?id=${r.pendingId}`);
    assert.strictEqual(r.mid, '1390');
    assert.strictEqual(session.isVerified(), false);
    const leaked = JSON.stringify(r);
    assert.ok(!leaked.includes('SECRET_JAR_COOKIE_aaa111'), 'session cookie leaked');
    assert.ok(!leaked.includes('ctx123'), 'challenge context leaked');
    assert.ok(!leaked.includes('tokA'), 'csrf token leaked');
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('submit with the human code verifies the episode-scoped session', async () => {
  const { dir, file, session } = tempSession();
  try {
    const csrf = '?c=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    let postedUrl = '';
    let postedBody = '';
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, 3, csrf) }),
      postForm: async (url, body) => {
        postedUrl = url;
        postedBody = body;
        if (body.includes('captcha=')) {
          return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 1, html: '<div>links</div>' }) };
        }
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/details/loadLinks/1390' + csrf, '/img0', 'tok0', 'ctx0') }) };
      },
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const start = await startNetMoziVerification({ mid: '1390', season: 9, episode: 3 }, { session, transport });
    assert.strictEqual(start.verificationRequired, true);
    const done = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'AB12' }, { session, transport });
    assert.strictEqual(done.ok, true);
    assert.strictEqual(done.verified, true);
    assert.strictEqual(done.mid, '1390');
    assert.strictEqual(session.isVerified(), true);
    // The verification POST targets this exact episode with its fields.
    assert.ok(postedUrl.includes('/details/loadLinks/1390'), `unexpected url ${postedUrl}`);
    assert.ok(postedBody.includes('season=9') && postedBody.includes('episode=3'), `unexpected body ${postedBody}`);
    assert.ok(postedBody.includes('captcha=AB12'), 'code missing from submit body');
    // Single-use: the same pending id is now dead.
    const reuse = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'AB12' }, { session, transport });
    assert.strictEqual(reuse.ok, false);
    // Nothing token-like is persisted: only cookies + timestamp.
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(Object.keys(raw).sort(), ['cookies', 'verifiedAt']);
    assert.ok(!JSON.stringify(raw).includes('links/vv'), 'tokenized URL persisted');
    // A later start reuses the verified session without network.
    let calls = 0;
    const counting = { ...transport, fetchPage: async () => { calls++; throw new Error('must not be called'); } };
    const again = await startNetMoziVerification({ mid: '1390', season: 9, episode: 4 }, { session, transport: counting });
    assert.strictEqual(again.ok && again.verified && again.alreadyVerified, true);
    assert.strictEqual(calls, 0);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('wrong code keeps the session unverified', async () => {
  const { dir, session } = tempSession();
  try {
    const csrf = '?c=dddddddddddddddddddddddddddddddddddddddd';
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, 3, csrf) }),
      postForm: async (url, body) => {
        if (body.includes('captcha=')) {
          return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, error: 'Hibás kód' }) };
        }
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/details/loadLinks/1390' + csrf, '/img' + csrf, 'tokB', 'ctxB') }) };
      },
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const start = await startNetMoziVerification({ mid: '1390', season: 9, episode: 3 }, { session, transport });
    assert.strictEqual(start.verificationRequired, true);
    const done = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'ZZ99' }, { session, transport });
    assert.strictEqual(done.ok, false);
    assert.strictEqual(session.isVerified(), false);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('successful verification writes the session file at the configured path', async () => {
  const { dir, file, session } = tempSession();
  try {
    assert.strictEqual(fs.existsSync(file), false);
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, 9, '?c=ffffffffffffffffffffffffffffffffffffffff') }),
      postForm: async (url, body) => {
        if (body.includes('captcha=')) {
          return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 1, html: '<div>links</div>' }) };
        }
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/e', '/i', 'tok', 'ctx') }) };
      },
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const start = await startNetMoziVerification({ mid: '1390', season: 9, episode: 9 }, { session, transport });
    const done = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'AB12' }, { session, transport });
    assert.strictEqual(done.ok, true);
    assert.strictEqual(done.persisted, true);
    assert.strictEqual(fs.existsSync(file), true);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(raw.verifiedAt > 0);
    assert.deepStrictEqual(Object.keys(raw).sort(), ['cookies', 'verifiedAt']);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('a new session instance loads verification (restart-proof)', async () => {
  const { dir, file, session } = tempSession();
  try {
    const jar = session.checkoutJar();
    jar.set('PHPSESSID', 'sess-restart-123');
    session.checkinJar(jar);
    session.markVerified();
    const restarted = createNetMoziSession({ filePath: file });
    assert.strictEqual(restarted.isVerified(), true);
    assert.strictEqual(restarted.checkoutJar().get('PHPSESSID'), 'sess-restart-123');
    const start = await startNetMoziVerification({ mid: '1390', season: 9, episode: 4 }, { session: restarted, transport: { fetchPage: async () => { throw new Error('must not be called'); } } });
    assert.strictEqual(start.ok && start.verified && start.alreadyVerified, true);
    assert.strictEqual(start.persisted, true);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('unwritable session path yields a clear safe error on submit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netmozi-test-'));
  try {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    const session = createNetMoziSession({ filePath: path.join(blocker, 'session.json') });
    const jar = session.checkoutJar();
    jar.set('netmozi_browser', 'SECRET_COOKIE_xyz');
    session.checkinJar(jar);
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, 3, '?c=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') }),
      postForm: async (url, body) => {
        if (body.includes('captcha=')) {
          return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 1 }) };
        }
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/details/loadLinks/1390', '/img', 'tokU', 'ctxU') }) };
      },
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const done = await submitNetMoziVerification({ pendingId: 'nonexistent', captcha: 'AB12' }, { session, transport });
    assert.strictEqual(done.ok, false);
    // Bypass pending lookup with a real pending id by starting (fails at submit due to unwritable path).
    const start = await startNetMoziVerification({ mid: '1390', season: 9, episode: 3 }, { session, transport });
    assert.strictEqual(start.verificationRequired, true);
    const done2 = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'AB12' }, { session, transport });
    assert.strictEqual(done2.ok, true);
    assert.strictEqual(done2.verified, true);
    assert.strictEqual(done2.persisted, false);
    assert.ok(typeof done2.persistWarning === 'string' && done2.persistWarning.includes('blocker'), 'warning must name the blocking path');
    assert.ok(!done2.persistWarning.includes('SECRET_COOKIE_xyz'), 'warning must not leak cookies');
    assert.strictEqual(session.isVerified(), true, 'in-memory verification still holds for this run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

checkAsync('expired pending challenges are rejected', async () => {
  let now = 5_000_000;
  const { dir, session } = tempSession(() => now);
  try {
    const csrf = '?c=cccccccccccccccccccccccccccccccccccccccc';
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, 3, csrf) }),
      postForm: async () => ({ statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/e', '/i', 'tokC', 'ctxC') }) }),
      fetchImage: async () => { throw new Error('must not be called'); }
    };
    const start = await startNetMoziVerification({ mid: '1390', season: 9, episode: 3 }, { session, transport });
    assert.strictEqual(start.verificationRequired, true);
    now += 11 * 60 * 1000; // past the 10-minute pending TTL
    const done = await submitNetMoziVerification({ pendingId: start.pendingId, captcha: 'AB12' }, { session, transport });
    assert.strictEqual(done.ok, false);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('challenge image proxies bytes with strict validation', async () => {
  const { dir, session } = tempSession();
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const seen = [];
    const transport = {
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, 3, '?c=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb') }),
      postForm: async () => ({ statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/e2', '/img2', 'tokD', 'ctxD') }) }),
      fetchImage: async (url) => {
        seen.push(url);
        return { statusCode: 200, headers: { 'content-type': 'image/png' }, body: png };
      }
    };
    const start = await startNetMoziVerification({ mid: '1390' }, { session, transport });
    assert.strictEqual(start.verificationRequired, true);
    const img = await fetchNetMoziCaptchaImage(start.pendingId, { session, transport });
    assert.strictEqual(img.ok, true);
    assert.strictEqual(img.contentType, 'image/png');
    assert.ok(Buffer.isBuffer(img.data) && img.data.equals(png));
    assert.strictEqual(seen.length, 1);
    const bad = await fetchNetMoziCaptchaImage('nope', { session, transport });
    assert.strictEqual(bad.ok, false);
    const nonImage = await (async () => {
      const t2 = { ...transport, fetchImage: async () => ({ statusCode: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>') }) };
      return fetchNetMoziCaptchaImage(start.pendingId, { session, transport: t2 });
    })();
    assert.strictEqual(nonImage.ok, false);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('invalid verification inputs are rejected without network', async () => {
  const { dir, session } = tempSession();
  try {
    let calls = 0;
    const transport = {
      fetchPage: async () => { calls++; throw new Error('must not be called'); },
      postForm: async () => { calls++; throw new Error('must not be called'); },
      fetchImage: async () => { calls++; throw new Error('must not be called'); }
    };
    assert.strictEqual((await startNetMoziVerification({ mid: 'abc' }, { session, transport })).ok, false);
    assert.strictEqual((await startNetMoziVerification({ mid: '1390', season: -1 }, { session, transport })).ok, false);
    assert.strictEqual((await submitNetMoziVerification({ pendingId: 'xyz', captcha: 'AB12' }, { session, transport })).ok, false);
    assert.strictEqual((await submitNetMoziVerification({ pendingId: 'a'.repeat(32), captcha: '!!!' }, { session, transport })).ok, false);
    assert.strictEqual((await fetchNetMoziCaptchaImage('xyz', { session, transport })).ok, false);
    assert.strictEqual(calls, 0);
  } finally {
    cleanupDir(dir);
  }
});

checkAsync('concurrent verifications for different episodes stay independent', async () => {
  const mk = () => {
    const d = tempSession();
    return d;
  };
  const a = mk();
  const b = mk();
  try {
    const mkTransport = (sfx) => ({
      fetchPage: async () => ({ statusCode: 200, headers: {}, body: fakeEpisodeHtml('1390', 9, sfx === 'A' ? 3 : 9, '?c=' + sfx.toLowerCase().repeat(40).slice(0, 40)) }),
      postForm: async (url, body) => {
        if (body.includes('captcha=')) return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 1 }) };
        return { statusCode: 200, headers: {}, body: JSON.stringify({ success: 0, captcha: 1, html: fakeCaptchaForm('/e' + sfx, '/i' + sfx, 'tok' + sfx, 'ctx' + sfx) }) };
      },
      fetchImage: async () => { throw new Error('must not be called'); }
    });
    const [ra, rb] = await Promise.all([
      (async () => {
        const st = await startNetMoziVerification({ mid: '1390', season: 9, episode: 3 }, { session: a.session, transport: mkTransport('A') });
        assert.strictEqual(st.verificationRequired, true);
        const done = await submitNetMoziVerification({ pendingId: st.pendingId, captcha: 'AA11' }, { session: a.session, transport: mkTransport('A') });
        assert.strictEqual(done.verified, true);
        return done;
      })(),
      (async () => {
        const st = await startNetMoziVerification({ mid: '1390', season: 9, episode: 9 }, { session: b.session, transport: mkTransport('B') });
        assert.strictEqual(st.verificationRequired, true);
        const done = await submitNetMoziVerification({ pendingId: st.pendingId, captcha: 'BB22' }, { session: b.session, transport: mkTransport('B') });
        assert.strictEqual(done.verified, true);
        return done;
      })()
    ]);
    assert.strictEqual(ra.episode, 3);
    assert.strictEqual(rb.episode, 9);
    assert.ok(a.session.isVerified() && b.session.isVerified());
  } finally {
    cleanupDir(a.dir);
    cleanupDir(b.dir);
  }
});

console.log('Mindjart tokenized open-links');
const tokenizedRowsFixture = '<table class="links">' +
  '<tr data-link-row data-link-type="watch" data-link-host="voe.sx" data-link-language="dubbed">' +
  '<td class="col-host">voe.sx</td><td class="col-quality">1080p</td>' +
  '<td><a class="btn btn-outline-primary btn-sm action-btn" href="/links/open/2978774?token=FAKETOKENaaa">Megnézem</a></td></tr>' +
  '<tr data-link-row data-link-type="watch" data-link-host="vidmoly" data-link-language="dubbed">' +
  '<td class="col-host">vidmoly</td>' +
  '<td><a class="btn" href="/links/open/2978609">Megnézem</a></td></tr></table>';
check('parseMindjartRows keeps server-issued tokenized routes verbatim', () => {
  const rows = parseMindjartRows(tokenizedRowsFixture, {});
  assert.strictEqual(rows.length, 2);
  const byHost = {};
  for (const r of rows) byHost[r.host] = r.route;
  assert.strictEqual(byHost['voe.sx'], '/links/open/2978774?token=FAKETOKENaaa');
  assert.strictEqual(byHost['vidmoly'], '/links/open/2978609');
});
check('tokenized routes survive the legacy no-row fallback too', () => {
  const html = '<div><a href="/links/open/2989494?token=FAKETOKENbbb">x</a></div>';
  const rows = parseMindjartRows(html, {});
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].route, '/links/open/2989494?token=FAKETOKENbbb');
});
check('plain numeric routes still parse (backward compatibility)', () => {
  const html = '<table><tr data-link-row data-link-type="watch" data-link-host="voe.sx" data-link-language="dubbed">' +
    '<td class="col-host">voe.sx</td><td><a href="/links/open/123">x</a></td></tr></table>';
  const rows = parseMindjartRows(html, {});
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].route, '/links/open/123');
});

console.log('Concurrency isolation (AsyncLocalStorage contexts)');

checkAsync('overlapping diagnostic runs keep independent statuses', async () => {
  // Two interleaved provider-test-like runs with different terminal states.
  // With the old module-global status, the second run would observe the
  // first run's captcha state (or vice versa); with per-request contexts
  // each run must see only its own status and content ID.
  const [a, b] = await Promise.all([
    runWithScraperStatus('netmozi', async () => {
      setNetMoziStatus('no_results', { season: 1, episode: 1 });
      await sleep(50);
      setNetMoziStatus('captcha_required', { mid: '1390', season: 9, episode: 3 });
      await sleep(50);
      return getNetMoziStatus();
    }),
    runWithScraperStatus('netmozi', async () => {
      await sleep(25);
      setNetMoziStatus('missing_token', { mid: '40460', season: 1, episode: 1 });
      await sleep(75);
      return getNetMoziStatus();
    })
  ]);
  assert.strictEqual(a.code, 'captcha_required');
  assert.strictEqual(a.mid, '1390');
  assert.strictEqual(a.season, 9);
  assert.strictEqual(a.episode, 3);
  assert.strictEqual(b.code, 'missing_token');
  assert.strictEqual(b.mid, '40460');
});

checkAsync('ordinary stream traffic cannot overwrite a diagnostic status', async () => {
  // Writes outside any diagnostic context go to the module fallback and
  // must not touch the in-flight diagnostic context (or vice versa).
  resetNetMoziStatus();
  const diagnostic = runWithScraperStatus('netmozi', async () => {
    setNetMoziStatus('captcha_required', { mid: '1390', season: 9, episode: 3 });
    await sleep(50);
    return getNetMoziStatus();
  });
  await sleep(10);
  setNetMoziStatus('no_results', { season: 1, episode: 1 }); // fallback write
  assert.strictEqual(getNetMoziStatus().code, 'no_results'); // fallback changed
  const st = await diagnostic;
  assert.strictEqual(st.code, 'captcha_required'); // context untouched
  assert.strictEqual(st.mid, '1390');
  resetNetMoziStatus();
});

checkAsync('hdmozi contexts are isolated per request', async () => {
  const [a, b] = await Promise.all([
    runWithScraperStatus('hdmozi', async () => {
      setHdmoziStatus('not_found');
      await sleep(30);
      return getHdmoziStatus();
    }),
    runWithScraperStatus('hdmozi', async () => {
      await sleep(10);
      return getHdmoziStatus();
    })
  ]);
  assert.strictEqual(a.code, 'not_found');
  assert.strictEqual(b.code, 'ok');
});

checkAsync('provider mismatch falls back to module state', async () => {
  resetHdmoziStatus();
  const st = await runWithScraperStatus('netmozi', async () => {
    setHdmoziStatus('not_found'); // wrong provider for this context
    return getHdmoziStatus(); // must read the shared fallback
  });
  assert.strictEqual(st.code, 'not_found');
  resetHdmoziStatus();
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
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
