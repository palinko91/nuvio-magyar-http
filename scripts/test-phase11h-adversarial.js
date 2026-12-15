/**
 * Phase 11H adversarial corpus (offline only).
 *
 * Grouped, meaningful scenarios — not per-permutation inflation. Every
 * rejection asserts the transport/server was never contacted with the
 * bad destination (call counters), reusing the Phase 11F harness
 * pattern (injected DNS + fake transport).
 *
 * Covers (Agent F priority list): encoded-IP literals at both
 * enforcement points, single-hop rebinding as an explicit contract,
 * validateUrlAndDns TOCTOU pin, redirect-chain branches, trickle
 * timeout, gzip characterization, cfRequest/httpRequest pinning seams,
 * master/media confusion, unsafe HLS/DASH refs, fake-MP4 boundaries,
 * generic-cache rejection/retry + re-entrancy characterization,
 * limiter queue-abort storm, two-axis link scoring demotions, and the
 * static player pipeline (packer/b64/JSON/concat layers).
 */
const assert = require('node:assert');
const http = require('node:http');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const { createSafeFetcher } = require('../src/utils/safeFetch');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeResp(status, bodyChunks, headers = {}) {
  const stream = Readable.from((Array.isArray(bodyChunks) ? bodyChunks : [bodyChunks]).map(c => (Buffer.isBuffer(c) ? c : Buffer.from(String(c)))));
  const res = {
    status, headers, stream, destroyed: false,
    destroy() { res.destroyed = true; try { stream.destroy(); } catch {} },
  };
  return res;
}
function makeFetcher(dnsMap, handler) {
  const calls = [];
  const transport = async (args) => { calls.push(args); return handler(args, calls.length); };
  const dnsLookup = async (host) => {
    const v = dnsMap[host];
    if (typeof v === 'function') return v(host);
    if (!v) throw new Error('NXDOMAIN(fixture)');
    return v;
  };
  return { fetcher: createSafeFetcher({ dnsLookup, transport }), calls };
}
const PUB = [{ address: '93.184.216.34', family: 4 }];
async function expectCode(promise) {
  try { await promise; return null; } catch (e) { return e && e.code; }
}

async function main() {
  // ---------- A. Encoded IP literals (both enforcement points) ----------
  console.log('== encoded IP literals ==');
  {
    const ENCODED = [
      'https://0x7f000001/admin',
      'https://2130706433/admin',
      'https://0177.0.0.1/admin',
      'https://127.1/admin',
      'https://2852039166/latest/meta-data/',
      'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'https://[0:0:0:0:0:ffff:127.0.0.1]/admin',
    ];
    // DNS fixture WOULD resolve any non-literal form to a public IP, so a
    // rejection cannot be explained away by DNS failure.
    const anyPub = new Proxy({}, { get: () => PUB });
    const calls = [];
    const fetcher = createSafeFetcher({
      dnsLookup: async () => PUB,
      transport: async (args) => { calls.push(args); return fakeResp(200, 'ok'); },
    });
    const rejected = [];
    for (const u of ENCODED) {
      const code = await expectCode(fetcher(u));
      if (code !== 'prohibited-ip' && code !== 'invalid-url') rejected.push(`${u} -> ${code}`);
    }
    check('encoded literals rejected by safeFetch with transport never called',
      rejected.length === 0 && calls.length === 0, { rejected, calls: calls.length });

    const app = require('../server');
    const srv = app.listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    const port = srv.address().port;
    const get = (path) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
    });
    try {
      const bad = [];
      for (const u of ENCODED) {
        const status = await get('/proxy/hls?url=' + encodeURIComponent(u));
        if (status !== 400) bad.push(`${u} -> ${status}`);
      }
      check('encoded literals rejected by /proxy/hls (400, no redirect)', bad.length === 0, bad);
      check('/proxy/hls still allows public https target (302)',
        await get('/proxy/hls?url=' + encodeURIComponent('https://cdn.example.com/x.m3u8')) === 302);
    } finally {
      await new Promise(r => srv.close(r));
    }
  }

  // ---------- B. Rebinding contract + preflight TOCTOU pin ----------
  console.log('== DNS pinning contract ==');
  {
    let dnsCalls = 0;
    const dnsLookup = async () => { dnsCalls++; return dnsCalls === 1 ? PUB : [{ address: '10.0.0.9', family: 4 }]; };
    const calls = [];
    const fetcher = createSafeFetcher({
      dnsLookup,
      transport: async (args) => { calls.push(args); return fakeResp(200, 'ok'); },
    });
    const r = await fetcher('https://good.example/x');
    check('single-hop pinning: resolver called exactly once, validated IP used',
      r.status === 200 && dnsCalls === 1 && calls.length === 1 && calls[0].ip === '93.184.216.34',
      { dnsCalls, calls: calls.length });
  }
  {
    // validateUrlAndDns is pre-flight only: passing it must never be
    // treated as pinning. A resolver flipping public->private between
    // the preflight and the real fetch must fail the real fetch closed.
    let n = 0;
    const dnsLookup = async () => { n++; return n === 1 ? PUB : [{ address: '192.168.0.5', family: 4 }]; };
    const calls = [];
    const fetcher = createSafeFetcher({
      dnsLookup,
      transport: async (args) => { calls.push(args); return fakeResp(200, 'ok'); },
    });
    await fetcher.validateUrlAndDns('https://good.example/x');
    const code = await expectCode(fetcher('https://good.example/x'));
    check('validateUrlAndDns TOCTOU pin: preflight passes, pinned fetch revalidates and rejects',
      code === 'dns-prohibited' && calls.length === 0, { code, calls: calls.length });
  }

  // ---------- C. Redirect-chain branches ----------
  console.log('== redirect chains ==');
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB, 'cdn.example': PUB }, (args) => {
      if (args.path === '/r1') return fakeResp(302, '', { location: '/r2' });
      if (args.path === '/r2') return fakeResp(302, '', { location: 'https://169.254.169.254/latest/meta-data/' });
      return fakeResp(200, 'ok');
    });
    const code = await expectCode(fetcher('https://good.example/r1'));
    check('late-evil hop 3 (metadata literal) rejected before hop-3 transport',
      code === 'prohibited-ip' && calls.length === 2, { code, calls: calls.length });
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB }, (args) => {
      if (args.path === '/proto') return fakeResp(302, '', { location: '//127.0.0.1/admin' });
      if (args.path === '/cred') return fakeResp(302, '', { location: 'https://user:pass@good.example/x' });
      return fakeResp(200, 'ok');
    });
    const c1 = await expectCode(fetcher('https://good.example/proto'));
    const n1 = calls.length;
    const c2 = await expectCode(fetcher('https://good.example/cred'));
    check('protocol-relative Location to loopback rejected, no extra call',
      c1 === 'prohibited-ip' && n1 === 1 && calls.length === n1 + 1, { c1, n1, calls: calls.length });
    check('credentialed Location rejected as credentials', c2 === 'credentials', { c2 });
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB }, (args, n) => {
      if (n === 1) return fakeResp(307, '', { location: '/final' });
      return fakeResp(200, 'ok');
    });
    const r = await fetcher('https://good.example/start', { method: 'POST', body: 'payload-1' });
    check('307 POST preserves method+body across redirect',
      r.status === 200 && calls.length === 2 && calls[1].method === 'POST' && calls[1].body === 'payload-1',
      calls.map(c => ({ m: c.method, b: c.body })));
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB }, (args, n) => {
      if (n === 1) return fakeResp(303, '', { location: '/final' });
      return fakeResp(200, 'ok');
    });
    await fetcher('https://good.example/start', { method: 'POST', body: 'payload-1' });
    check('303 POST -> GET drops body', calls.length === 2 && calls[1].method === 'GET' && !calls[1].body,
      calls.map(c => ({ m: c.method, b: c.body })));
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB }, () => fakeResp(302, 'no-location-body'));
    const r = await fetcher('https://good.example/x');
    check('3xx without Location returned as normal response', r.status === 302 && r.text === 'no-location-body' && calls.length === 1);
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB }, () => fakeResp(302, '', { location: '/again' }));
    const code = await expectCode(fetcher('https://good.example/x', { maxRedirects: 0 }));
    check('maxRedirects:0 bounds at first redirect (redirect-limit, 1 call)',
      code === 'redirect-limit' && calls.length === 1, { code, calls: calls.length });
  }

  // ---------- D. Trickle timeout + gzip characterization ----------
  console.log('== body bounds ==');
  {
    let destroyed = false;
    const transport = async (args) => {
      const stream = new Readable({
        read() {
          if (this._t) return;
          this._t = setInterval(() => { try { this.push('x'); } catch {} }, 15);
        },
        destroy(err, cb) { destroyed = true; if (this._t) clearInterval(this._t); cb(err); },
      });
      if (args.signal) {
        const onAbort = () => { try { stream.destroy(new Error('aborted')); } catch {} };
        if (args.signal.aborted) onAbort();
        else args.signal.addEventListener('abort', onAbort, { once: true });
      }
      return { status: 200, headers: {}, stream, destroy: () => { destroyed = true; try { stream.destroy(); } catch {} } };
    };
    const fetcher = createSafeFetcher({ dnsLookup: async () => PUB, transport });
    const t0 = Date.now();
    let settled = null;
    try { await fetcher('https://good.example/trickle', { timeoutMs: 150 }); settled = 'resolved'; }
    catch (e) { settled = e && e.code; }
    const wall = Date.now() - t0;
    check('trickle body bounded by timeoutMs alone (no caller signal), stream destroyed',
      settled !== 'resolved' && wall < 2500 && destroyed, { settled, wall, destroyed });
  }
  {
    const gz = zlib.gzipSync(Buffer.from('a'.repeat(100000)));
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB }, () => fakeResp(200, gz, { 'content-encoding': 'gzip' }));
    const r = await fetcher('https://good.example/x.gz');
    const sentKeys = Object.keys(calls[0].headers).map(k => k.toLowerCase());
    check('safeFetch negotiates no decompression (no Accept-Encoding sent; wire bytes counted)',
      !sentKeys.includes('accept-encoding') && r.bytes === gz.length, { bytes: r.bytes, gzLen: gz.length });
  }

  // ---------- E. cfRequest / httpRequest pinning seams ----------
  console.log('== custom client pinning ==');
  {
    const { cfRequest } = require('../src/utils/http');
    const t0 = Date.now();
    const res = await cfRequest('https://good.example/x', {
      dnsLookup: async () => [{ address: '10.0.0.9', family: 4 }],
      timeoutMs: 3000,
    });
    check('cfRequest https: private DNS answer -> null (pinned, fail-closed)',
      res === null && Date.now() - t0 < 2500);
    const res2 = await cfRequest('https://127.0.0.1/x', { timeoutMs: 2000 });
    check('cfRequest https: prohibited literal initial URL -> null', res2 === null);
  }
  {
    const { httpRequest } = require('../src/utils/netmozi_hosters');
    const res = await httpRequest('https://good.example/x', {
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      timeout: 2000,
    });
    check('httpRequest: metadata DNS answer -> empty status 0 (pinned, fail-closed)', res.status === 0);
    const res2 = await httpRequest('https://2852039166/latest/meta-data/', { timeout: 2000 });
    check('httpRequest: decimal-encoded metadata literal -> empty status 0', res2.status === 0);
  }

  // ---------- F. Media validation ----------
  console.log('== media validation ==');
  {
    const { validateHls, validateDash, validateMp4Sample, validateMediaCandidate } = require('../src/discovery/media');
    const mixed = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360', 'v.m3u8', '#EXTINF:10,', 's1.ts', '#EXT-X-ENDLIST'].join('\n');
    const vm = validateHls(mixed);
    check('mixed master+media playlist -> invalid (mixed-master-media)', vm.stage2 === 'invalid' && vm.problems.includes('mixed-master-media-playlist'), vm.problems);
    const uriLess = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1', '#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=640x360', 'v.m3u8'].join('\n');
    const vu = validateHls(uriLess);
    check('master with a URI-less variant -> variant-without-uri', vu.problems.includes('variant-without-uri'), vu.problems);
    const evilRefs = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="hu",LANGUAGE="hu",URI="http://169.254.169.254/x.m3u8"',
      '#EXT-X-MAP:URI="data:text/plain;base64,AAAA"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,AUDIO="a"',
      'v.m3u8',
    ].join('\n');
    const ve = validateHls(evilRefs);
    check('unsafe HLS refs (metadata MEDIA URI, data: MAP) flagged', ve.stage2 === 'invalid' && ve.problems.some(p => p.startsWith('unsafe-hls-ref:')), ve.problems);
    const goodMaster = ['#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="hu",LANGUAGE="hu",URI="audio/hun.m3u8"', '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360,AUDIO="a"', 'v.m3u8'].join('\n');
    const vg = validateHls(goodMaster);
    check('benign master with relative refs stays plausible + HU rendition tier',
      vg.stage2 === 'plausible-playlist' && vg.hu.evidence === 'rendition', { s: vg.stage2, hu: vg.hu.evidence, p: vg.problems });

    const dashGood = '<?xml version="1.0"?><MPD><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1"/></AdaptationSet><AdaptationSet mimeType="audio/mp4" lang="hu"><Representation id="a" bandwidth="1"/></AdaptationSet></Period></MPD>';
    const dg = validateDash(dashGood);
    check('benign DASH plausible + HU on audio set = rendition', dg.stage2 === 'plausible-dash-manifest' && dg.hu.evidence === 'rendition', { s: dg.stage2, hu: dg.hu.evidence });
    const dashBad = '<?xml version="1.0"?><MPD><Period><BaseURL>http://169.254.169.254/latest/</BaseURL><AdaptationSet mimeType="video/mp4"><SegmentTemplate media="http://127.0.0.1/$Number$.m4s"/><Representation id="v" bandwidth="1"/></AdaptationSet></Period></MPD>';
    const db = validateDash(dashBad);
    check('DASH with metadata BaseURL + loopback template flagged unsafe', db.stage2 === 'invalid' && db.problems.some(p => p.startsWith('unsafe-dash-ref:')), db.problems);
    const dashHuWrong = '<?xml version="1.0"?><MPD><Period><AdaptationSet mimeType="video/mp4" lang="hu"><Representation id="v" bandwidth="1"/></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a" bandwidth="1"/></AdaptationSet></Period></MPD>';
    check('DASH HU on video set only -> evidence none (no over-claim)', validateDash(dashHuWrong).hu.evidence === 'none');

    const tiny = Buffer.alloc(11); tiny.write('ftyp', 4, 'ascii');
    check('11-byte ftyp sample -> insufficient-bytes', validateMp4Sample(tiny).stage2 === 'insufficient-bytes');
    const styp = Buffer.alloc(16); styp.write('styp', 4, 'ascii');
    const vs = validateMp4Sample(styp);
    check('styp sample -> mp4-family-signature with init-segment note (never full-file proof)',
      vs.stage2 === 'mp4-family-signature' && /segment-init/.test(vs.note || ''), vs);
    const htmlBytes = Buffer.from('<html><body>not video</body></html>');
    const vc = validateMediaCandidate({ url: 'https://cdn.example/x.mp4', contentType: 'video/mp4', bodyBytes: htmlBytes });
    check('HTML bytes at .mp4 URL -> invalid (extension is not evidence)', vc.kind === 'mp4' && vc.stage2 === 'invalid', { k: vc.kind, s: vc.stage2 });
  }

  // ---------- G. Cache + limiter races ----------
  console.log('== cache/limiter races ==');
  {
    const { createBoundedCache } = require('../src/cache');
    const cache = createBoundedCache({ maxEntries: 10, ttlMs: 60000 });
    let calls = 0;
    const failing = async () => { calls++; await sleep(20); throw new Error('boom-fixture'); };
    const settled = await Promise.allSettled([
      cache.getOrLoad('k', failing), cache.getOrLoad('k', failing), cache.getOrLoad('k', failing),
    ]);
    const retry = await cache.getOrLoad('k', async () => { calls++; return 'recovered'; }).catch(e => `err:${e.message}`);
    check('cache: rejecting loader shared by joiners once, not cached, retry re-invokes',
      settled.every(s => s.status === 'rejected') && calls === 2 && retry === 'recovered',
      { statuses: settled.map(s => s.status), calls, retry });
  }
  {
    // Phase 11I (2D): the sync-IIFE window is fixed — deferred promise
    // is registered before the loader runs, and same-key re-entry from
    // the loader's own causal chain fails fast (ERR_CACHE_REENTRANT)
    // instead of duplicate-loading (sync prefix) or self-deadlocking
    // (post-await). Replaces the 11H characterization of the old window.
    const { createBoundedCache } = require('../src/cache');
    const cache = createBoundedCache({ maxEntries: 10, ttlMs: 60000 });
    let outer = 0;
    const caught = await cache.getOrLoad('re', async () => {
      outer++;
      try {
        await cache.getOrLoad('re', async () => { outer++; return 'inner'; });
        return 'no-error';
      } catch (e) {
        return `caught:${e.code}`;
      }
    });
    check('cache: sync re-entrant await caught -> ERR_CACHE_REENTRANT, single load, loader fallback works',
      caught === 'caught:ERR_CACHE_REENTRANT' && outer === 1, { caught, outer });

    let outer2 = 0;
    const uncaught = await cache.getOrLoad('re2', async () => {
      outer2++;
      await cache.getOrLoad('re2', async () => { outer2++; return 'inner'; });
      return 'unreachable';
    }).then(v => `resolved:${v}`, e => `rejected:${e.code}`);
    const retry2 = await cache.getOrLoad('re2', async () => { outer2++; return 'recovered'; });
    check('cache: uncaught re-entrancy rejects ERR_CACHE_REENTRANT, inflight cleaned, retry succeeds',
      uncaught === 'rejected:ERR_CACHE_REENTRANT' && retry2 === 'recovered' && outer2 === 2,
      { uncaught, retry2, outer2 });

    let gateResolve;
    const gate = new Promise(r => { gateResolve = r; });
    let outer3 = 0;
    const postAwait = cache.getOrLoad('re3', async () => {
      outer3++;
      await gate;
      await cache.getOrLoad('re3', async () => { outer3++; return 'inner'; });
      return 'unreachable';
    }).then(v => `resolved:${v}`, e => `rejected:${e.code}`);
    setTimeout(gateResolve, 10);
    const postAwaitResult = await postAwait;
    check('cache: post-await re-entrancy also fails fast (was permanent self-deadlock)',
      postAwaitResult === 'rejected:ERR_CACHE_REENTRANT' && outer3 === 1, { postAwaitResult, outer3 });

    // Independent concurrent joiners still single-flight (distinct loaders ignored).
    let loads = 0;
    let releaseGate;
    const gate2 = new Promise(r => { releaseGate = r; });
    const p1 = cache.getOrLoad('join', async () => { loads++; await gate2; return 'shared'; });
    const p2 = cache.getOrLoad('join', async () => { loads++; return 'other'; });
    const p3 = cache.getOrLoad('join', async () => { loads++; return 'other2'; });
    releaseGate();
    const joined = await Promise.all([p1, p2, p3]);
    check('cache: independent concurrent joiners single-flight to one load',
      loads === 1 && joined.every(v => v === 'shared'), { loads, joined });

    // Settle-microtask join: cacheable result is stored before resolve.
    let lateLoads = 0;
    const late = await cache.getOrLoad('join', async () => { lateLoads++; return 'late'; });
    check('cache: post-settle call is a pure cache hit (no extra load)',
      late === 'shared' && lateLoads === 0, { late, lateLoads });

    // Signal option is ignored by design: aborting one caller cannot
    // cancel loader-owned shared work or poison other joiners.
    const ctrl = new AbortController();
    let sigLoads = 0;
    let sigGate;
    const sigPromise = new Promise(r => { sigGate = r; });
    const s1 = cache.getOrLoad('sig', async () => { sigLoads++; await sigPromise; return 'sig-ok'; }, { signal: ctrl.signal });
    const s2 = cache.getOrLoad('sig', async () => { sigLoads++; return 'other'; });
    ctrl.abort();
    sigGate();
    const sigResults = await Promise.all([s1, s2]);
    check('cache: caller signal ignored — shared load completes for all joiners',
      sigLoads === 1 && sigResults.every(v => v === 'sig-ok'), { sigLoads, sigResults });
  }
  {
    const { createLimiter } = require('../src/utils/limiter');
    const lim = createLimiter({ name: 'h11s-storm', maxConcurrent: 1, maxQueue: 3, queueWaitMs: 5000 });
    const holder = await lim.acquire();
    const ctrls = [new AbortController(), new AbortController(), new AbortController()];
    const waiters = ctrls.map(c => lim.acquire({ signal: c.signal }).then(() => 'granted', e => e.reason || e.code));
    await sleep(15);
    ctrls[0].abort(); ctrls[2].abort();
    await sleep(15);
    holder();
    const outcome = await waiters[1];
    const rel = outcome === 'granted' ? null : null;
    check('limiter: queue-abort storm — aborted waiters removed, survivor granted',
      outcome === 'granted', { outcome, stats: lim.stats() });
    // release survivor slot via stats-driven cleanup: acquire returns release fn handled above
    const st = lim.stats();
    check('limiter: after storm grant, slot accounting consistent (queued drained)',
      st.queued === 0 && st.active === 1, st);
    // find release: the granted waiter resolved with a release function is unwrapped by .then mapping;
    // poll active back to 0 is not possible without it — assert via a fresh limiter instead.
    const lim2 = createLimiter({ name: 'h11s-clean', maxConcurrent: 1, maxQueue: 3, queueWaitMs: 5000 });
    const h2 = await lim2.acquire();
    const c2 = new AbortController();
    const w2 = lim2.acquire({ signal: c2.signal }).then(r => r, e => e);
    const w3 = lim2.acquire().then(r => r, e => e);
    await sleep(10);
    c2.abort();
    h2();
    const r3 = await w3;
    if (typeof r3 === 'function') r3();
    await w2;
    check('limiter: aborted head does not block later live waiter; drains to 0/0',
      lim2.stats().queued === 0 && lim2.stats().active === 0, lim2.stats());
  }

  // ---------- H. Link scoring demotions + player pipeline ----------
  console.log('== link scoring + player pipeline ==');
  {
    const { classifyLink, analyzeLinks } = require('../src/discovery/analyze');
    const { analyzePlayerDeep } = require('../src/discovery/player');
    const qExt = classifyLink('https://cdn.example/watch?file=movie.mp4', 'https://site.example/');
    check('.mp4 in query only -> not media-endpoint (pathname rule)', qExt.kind !== 'media-endpoint', qExt.kind);
    const nested = classifyLink('https://evil.example/redir?u=' + encodeURIComponent('https://voe.sx/e/abc12345'), 'https://site.example/');
    check('hoster nested in query param -> unknown + nested-url-param signal, never hoster',
      nested.kind === 'unknown' && nested.hosterId !== 'voe' && nested.score.signals.some(s => s.id === 'nested-url-param'),
      { kind: nested.kind, ids: nested.score.signals.map(s => s.id) });
    const short = classifyLink('https://bit.ly/3abcXYZ', 'https://site.example/');
    check('known shortener -> redirector kind', short.kind === 'redirector', short.kind);
    const adMedia = classifyLink('https://doubleclick.net/v/movie.mp4', 'https://site.example/');
    check('ad registrable with .mp4 path -> advertisement (extension demoted)', adMedia.kind === 'advertisement', adMedia.kind);
    const idn = classifyLink('https://videа.hu/player?v=abcd1234abcd1234', 'https://site.example/');
    check('unicode lookalike host carries idn-lookalike signal', idn.score.signals.some(s => s.id === 'idn-lookalike'), idn.score.signals.map(s => s.id));
    const lure = analyzeLinks('<a href="https://files.example/movie.mp4">Letöltés most ingyen</a>', 'https://site.example/');
    const lureLink = lure.links.find(l => l.canonicalHost === 'files.example');
    check('Hungarian download anchor demotes .mp4 link to download-only', !!lureLink && lureLink.kind === 'download-only', lureLink && lureLink.kind);
    check('every classified link carries two-axis score + missingEvidence',
      !!qExt.score && typeof qExt.score.legitimacy === 'number' && Array.isArray(qExt.score.missingEvidence));

    const packedHtml = `<html><body><script>eval(function(p,a,c,k,e,d){}('0+1',36,2,'https://cdn.example.com/packed|.m3u8'.split('|'),0,{}))</script><script>var u=0+1;</script></body></html>`;
    const deepPacked = analyzePlayerDeep(packedHtml, 'https://player.example/e/1');
    check('player pipeline: packed-layer .m3u8 recovered statically',
      deepPacked.candidates.some(c => c.via.startsWith('packer') && c.kind === 'media-endpoint'), deepPacked.candidates.map(c => `${c.via}:${c.kind}`).slice(0, 5));

    const b64 = Buffer.from('https://cdn.example.com/b64.m3u8').toString('base64');
    const b64Html = `<html><body><div data-setup='{"sources":[{"file":"${b64}"}]}'></div></body></html>`;
    const deepB64 = analyzePlayerDeep(b64Html, 'https://player.example/e/1');
    check('player pipeline: base64 in data-setup trial-decode recovered',
      deepB64.candidates.some(c => c.via.startsWith('trial-decode')), deepB64.candidates.map(c => c.via));

    const jsonHtml = `<html><body><script type="application/json">{"player":{"sources":[{"file":"https://cdn.example.com/json.m3u8"}]}}</script></body></html>`;
    const deepJson = analyzePlayerDeep(jsonHtml, 'https://player.example/e/1');
    check('player pipeline: JSON script block source harvested',
      deepJson.candidates.some(c => c.url.includes('json.m3u8') && c.kind === 'media-endpoint'),
      deepJson.candidates.map(c => `${c.via}:${c.url}`));

    const concatHtml = `<html><body><script>var u='https://cdn.example.com/con'+'cat.m3u8';</script></body></html>`;
    const deepConcat = analyzePlayerDeep(concatHtml, 'https://player.example/e/1');
    check('player pipeline: literal concat folded statically',
      deepConcat.candidates.some(c => c.via === 'concat-fold:inline-media' || c.via.includes('concat')), deepConcat.candidates.map(c => c.via));

    const vidHtml = `<html><body><video poster="https://cdn.example.com/p.jpg" src="https://cdn.example.com/direct.mp4"></video></body></html>`;
    const deepVid = analyzePlayerDeep(vidHtml, 'https://player.example/e/1');
    check('player pipeline: <video src> harvested as tag-video media candidate',
      deepVid.candidates.some(c => c.via === 'tag-video' && c.kind === 'media-endpoint'), deepVid.candidates.map(c => `${c.via}:${c.kind}`));
  }

  console.log(`\nphase11h-adversarial: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
