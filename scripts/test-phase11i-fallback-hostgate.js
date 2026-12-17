/**
 * Phase 11I adversarial regressions (offline only).
 *
 * 2A safeFetch ordered-address fallback (Agent A design): retry only
 * pre-response transport failures, cert errors never retried, POST
 * restricted to connect-phase codes, one total deadline across
 * hops/attempts/body, every attempt dials a validated IP with original
 * SNI/Host. 2B NetMozi caller-header isolation (pure helpers).
 * 2D getOrLoad ALS re-entrancy through a limiter-wrapped loader.
 * 2E production dispatch host gating (Agent E matrix): smuggled
 * trusted names in path/query/fragment/userinfo and suffix hosts must
 * never reach a trusted extractor (transport/fetch counters prove it);
 * legitimate aliases must still dispatch.
 */
const { Readable } = require('node:stream');
const { createSafeFetcher, setSafeFetcherForTests, createFetchBackedFetcher } = require('../src/utils/safeFetch');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeResp(status, body, headers = {}) {
  const stream = Readable.from([Buffer.from(String(body))]);
  return { status, headers, stream, destroy() { try { stream.destroy(); } catch {} } };
}
const V4A = { address: '93.184.216.34', family: 4 };
const V4B = { address: '93.184.216.35', family: 4 };
const V6 = { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 };
function errWith(code, msg) { const e = new Error(msg || code); e.code = code; return e; }

function makeFetcher({ dnsImpl, handler, attemptMs = 80 }) {
  const calls = [];
  let dnsCalls = 0;
  const fetcher = createSafeFetcher({
    connectAttemptTimeoutMs: attemptMs,
    dnsLookup: async (h) => { dnsCalls++; return dnsImpl(h); },
    transport: async (args) => { calls.push(args); return handler(args, calls.length); },
  });
  return { fetcher, calls, dnsCalls: () => dnsCalls };
}
async function codeOf(p) { try { await p; return null; } catch (e) { return e && e.code; } }

async function main() {
  console.log('== 2A safeFetch fallback ==');
  {
    const { fetcher, calls, dnsCalls } = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      handler: (a) => { if (a.ip === V4A.address) throw errWith('ECONNREFUSED'); return fakeResp(200, 'ok'); },
    });
    const r = await fetcher('https://good.example/x');
    check('first address refused -> second succeeds; identical SNI/Host/path; one DNS resolution',
      r.text === 'ok' && calls.length === 2 && calls[0].ip === V4A.address && calls[1].ip === V4B.address
      && calls[0].servername === 'good.example' && calls[1].servername === 'good.example'
      && calls[0].headers.Host === 'good.example' && calls[1].headers.Host === 'good.example'
      && dnsCalls() === 1, { calls: calls.map(c => c.ip), dns: dnsCalls() });
  }
  {
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V6, V4A, V4A, V4B],
      handler: (a) => { if (a.ip === V4A.address) throw errWith('ECONNREFUSED'); return fakeResp(200, 'ok'); },
    });
    await fetcher('https://good.example/x');
    check('ordering: IPv4-first, deduped (v6 never attempted when v4 succeeds)',
      calls.length === 2 && calls[0].ip === V4A.address && calls[1].ip === V4B.address,
      calls.map(c => c.ip));
  }
  {
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      handler: () => fakeResp(500, 'err'),
    });
    const r = await fetcher('https://good.example/x');
    check('HTTP 500 response is never retried to next address', r.status === 500 && calls.length === 1);
  }
  {
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      handler: () => { throw errWith('ERR_TLS_CERT_ALTNAME_INVALID', 'cert altname mismatch'); },
    });
    const code = await codeOf(fetcher('https://good.example/x'));
    check('TLS certificate error is never retried (fail-closed binding)', code === 'transport' && calls.length === 1, { code, n: calls.length });
  }
  {
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      handler: (a) => { if (a.ip === V4A.address) throw errWith('ECONNRESET'); return fakeResp(200, 'ok'); },
    });
    const code = await codeOf(fetcher('https://good.example/x', { method: 'POST', body: 'payload' }));
    check('POST + ECONNRESET not retried (possible duplicate submission)', code === 'transport' && calls.length === 1, { code, n: calls.length });
    const g = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      handler: (a) => { if (a.ip === V4A.address) throw errWith('ECONNRESET'); return fakeResp(200, 'ok'); },
    });
    const r = await g.fetcher('https://good.example/x');
    check('GET + ECONNRESET retried to next address', r.text === 'ok' && g.calls.length === 2);
  }
  {
    const ctrl = new AbortController();
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      handler: async (a) => {
        await new Promise((res, rej) => {
          a.signal.addEventListener('abort', () => rej(errWith('ABORT_ERR')), { once: true });
          setTimeout(res, 5000).unref?.();
        });
        return fakeResp(200, 'late');
      },
    });
    setTimeout(() => ctrl.abort(), 40);
    const t0 = Date.now();
    const code = await codeOf(fetcher('https://good.example/x', { signal: ctrl.signal, timeoutMs: 5000 }));
    check('caller abort during attempt: no second attempt, code aborted, prompt',
      code === 'aborted' && calls.length === 1 && Date.now() - t0 < 1500, { code, n: calls.length, wall: Date.now() - t0 });
  }
  {
    // Attempt timeout race: first address stalls ignoring signal;
    // attempt cap fires, second address succeeds well within total budget.
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      attemptMs: 80,
      handler: async (a) => {
        if (a.ip === V4A.address) { await sleep(600); return fakeResp(200, 'late'); }
        return fakeResp(200, 'second');
      },
    });
    const t0 = Date.now();
    const r = await fetcher('https://good.example/x', { timeoutMs: 2000 });
    check('attempt timeout races to next address (wall << total budget)',
      r.text === 'second' && calls.length === 2 && Date.now() - t0 < 1000, { wall: Date.now() - t0 });
  }
  {
    // Last/single address gets the full remaining budget, not the attempt cap.
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V4A],
      attemptMs: 50,
      handler: async () => { await sleep(120); return fakeResp(200, 'slow-ok'); },
    });
    const r = await fetcher('https://good.example/x', { timeoutMs: 900 });
    check('single/last address uses full remaining budget (no 50ms cap kill)', r.text === 'slow-ok' && calls.length === 1);
  }
  {
    // Total deadline across redirects: hop1 consumes budget, hop2 cannot.
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async () => [V4A],
      handler: async (a) => {
        if (a.path === '/r1') { await sleep(150); return fakeResp(302, '', { location: '/final' }); }
        await sleep(200);
        return fakeResp(200, 'late');
      },
    });
    const t0 = Date.now();
    const code = await codeOf(fetcher('https://good.example/r1', { timeoutMs: 250 }));
    check('total deadline spans redirects (not multiplied per hop)',
      code !== null && Date.now() - t0 < 1200, { code, wall: Date.now() - t0, n: calls.length });
  }
  {
    // Exhaustion: all refused -> transport error, attempts counted, one DNS.
    const m = makeFetcher({
      dnsImpl: async () => [V4A, V4B],
      handler: () => { throw errWith('ECONNREFUSED'); },
    });
    let thrown = null;
    try { await m.fetcher('https://good.example/x'); } catch (e) { thrown = e; }
    check('all addresses fail -> transport error with attempt count, single DNS resolution',
      !!thrown && thrown.code === 'transport' && thrown.attempts === 2 && m.calls.length === 2 && m.dnsCalls() === 1,
      { code: thrown && thrown.code, attempts: thrown && thrown.attempts, dns: m.dnsCalls() });
  }
  {
    // Hanging DNS bounded by total timeoutMs even without caller signal.
    const fetcher = createSafeFetcher({
      dnsLookup: () => new Promise(() => {}),
      transport: async () => fakeResp(200, 'ok'),
    });
    const t0 = Date.now();
    const code = await codeOf(fetcher('https://good.example/x', { timeoutMs: 120 }));
    check('hanging DNS bounded by total deadline (timeoutMs alone)',
      code !== null && Date.now() - t0 < 1500, { code, wall: Date.now() - t0 });
  }
  {
    // Redirect hop gets FRESH resolution + its own fallback list.
    let dnsN = 0;
    const { fetcher, calls } = makeFetcher({
      dnsImpl: async (h) => { dnsN++; return h === 'good.example' ? [V4A] : [V4A, V4B]; },
      handler: (a) => {
        if (a.path === '/r') return fakeResp(302, '', { location: 'https://cdn.example/final' });
        if (a.ip === V4A.address) throw errWith('ECONNREFUSED');
        return fakeResp(200, 'hop2-ok');
      },
    });
    const r = await fetcher('https://good.example/r');
    check('redirect hop re-resolves DNS and applies its own fallback list',
      r.text === 'hop2-ok' && dnsN === 2 && calls.length === 3, { dnsN, calls: calls.map(c => `${c.servername}:${c.ip}`) });
  }

  console.log('== 2B NetMozi header isolation (pure helpers) ==');
  {
    const { isNetmoziStrippedCallerHeader, sanitizeNetmoziHeaderValue, isValidRawHeaderName } = require('../src/scrapers/netmozi');
    const stripped = ['Host', 'Cookie', 'Authorization', 'X-Forwarded-For', 'X-Real-IP', 'Client-IP', 'Forwarded', 'True-Client-IP', 'CF-Connecting-IP']
      .every(h => isNetmoziStrippedCallerHeader(h));
    const kept = ['X-Custom', 'Accept-Language'].every(h => !isNetmoziStrippedCallerHeader(h));
    check('NetMozi: Host/Cookie/Auth/XFF-family caller headers are stripped set',
      stripped && kept);
    check('NetMozi: CRLF in header value sanitized (no splitting)',
      sanitizeNetmoziHeaderValue('1.2.3.4\r\nHost: evil') === '1.2.3.4 Host: evil'
      && !/[\r\n]/.test(sanitizeNetmoziHeaderValue('a\r\nb\nc')));
    check('NetMozi: invalid raw header names rejected',
      isValidRawHeaderName('X-Custom_1') && !isValidRawHeaderName('Bad Name') && !isValidRawHeaderName('X:Injected'));
  }

  console.log('== 2D getOrLoad through limiter ==');
  {
    const { createBoundedCache } = require('../src/cache');
    const { createLimiter } = require('../src/utils/limiter');
    const cache = createBoundedCache({ maxEntries: 10, ttlMs: 60000 });
    const lim = createLimiter({ name: 'h11i-als', maxConcurrent: 2, maxQueue: 8, queueWaitMs: 2000 });
    let loads = 0;
    const outcome = await cache.getOrLoad('lk', () => lim.run(async () => {
      loads++;
      await cache.getOrLoad('lk', async () => { loads++; return 'inner'; });
      return 'unreachable';
    })).then(v => `resolved:${v}`, e => `rejected:${e.code}`);
    check('cache: ALS re-entrancy survives limiter queue (ERR_CACHE_REENTRANT, one load)',
      outcome === 'rejected:ERR_CACHE_REENTRANT' && loads === 1, { outcome, loads });
  }

  console.log('== 2E dispatch host gating ==');
  {
    const { resolveAnyEmbed } = require('../src/utils/hosters');
    const { addonRejectReason } = require('../src/addon');
    // Counting transport: records every safeFetch attempt (servername+path).
    const seen = [];
    const counting = createSafeFetcher({
      dnsLookup: async () => PUB_SAFE,
      transport: async (args) => {
        seen.push(args);
        // Phase 11M: direct-.mp4 passthrough now signature-probes via
        // safeFetchBytes; serve a valid ftyp body for .mp4 paths.
        const reqPath = String(args.path || args.url || '');
        if (/\.mp4([?#]|$)/i.test(reqPath)) {
          const stream = Readable.from([Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)])]);
          return { status: 200, headers: {}, stream, destroy() { try { stream.destroy(); } catch {} } };
        }
        return fakeResp(200, '<html><title>Watch</title><body>plain</body></html>');
      },
    });
    const PUB_SAFE = [{ address: '93.184.216.34', family: 4 }];
    const origFetch = global.fetch;
    const fetchSeen = [];
    global.fetch = async (url) => { fetchSeen.push(String(url)); const isMp4 = /\.mp4([?#]|$)/i.test(String(url)); const body = isMp4 ? Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]) : '<html>plain</html>'; return { ok: true, status: 200, url: String(url), text: async () => String(body), arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength), headers: { get: () => null } }; };
    setSafeFetcherForTests(counting);
    try {
      const cases = [
        // [label, url, expectDispatchServername|null]
        ['voe path smuggle', 'https://evil.example/voe.sx/e/abc12345', null],
        ['voe suffix host', 'https://voe.sx.attacker.example/e/abc12345', null],
        ['voe userinfo', 'https://voe.sx@evil.example/e/abc12345', null],
        ['videa suffix host', 'https://notvidea.hu/player?v=abcd1234abcd1234', null],
        ['videa userinfo', 'https://videa.hu@evil.example/player?v=abcd1234abcd1234', null],
        ['idn lookalike videa', 'https://videа.hu/player?v=abcd1234abcd1234', null],
        ['ok.ru suffix host', 'https://fakeok.ru/video/123', null],
        ['filemoon suffix host', 'https://filemoon.attacker.example/e/x1', null],
        ['streamruby query smuggle', 'https://evil.example/watch?u=streamruby.com/x.html', null],
        ['query-only mp4 not passthrough', 'https://cdn.example/watch?file=movie.mp4', null],
        ['fragment m3u8 not passthrough', 'https://evil.example/watch#episode.m3u8', null],
        ['legit videa dispatches', 'https://videa.hu/player?v=abcd1234abcd1234', 'videa.hu'],
        ['legit voe dispatches (fetch leg)', 'https://voe.sx/e/abc12345', null], // Phase 15 F6: VOE leg migrated to pinned safeFetch transport (seen leg below)
        ['legit direct mp4 passthrough', 'https://cdn.example.com/movie.mp4?token=x', null],
      ];
      for (const [label, url, expectHost] of cases) {
        seen.length = 0; fetchSeen.length = 0;
        const out = await resolveAnyEmbed(url, 'Test', 'Ep 1').catch(() => []);
        const dispatched = seen.some(a => a.servername === expectHost) || fetchSeen.some(u => u.includes(expectHost));
        const evilContacted = seen.some(a => ['evil.example', 'attacker.example'].some(h => a.servername.includes(h)))
          || fetchSeen.some(u => ['evil.example', 'attacker.example'].includes(((u.match(/^https?:\/\/([^\/@]+@)?([^\/:]+)/) || [])[2] || '')));
        if (label === 'legit voe dispatches (fetch leg)') {
          check(label, seen.some(a => a.servername === 'voe.sx'), seen.slice(0, 2).map(a => a.servername));
        } else if (label === 'legit direct mp4 passthrough') {
          check(label, Array.isArray(out) && out.length === 1 && out[0].url === url, out && out[0] && out[0].url);
        } else if (expectHost) {
          check(label, dispatched && !evilContacted, { seen: seen.map(a => a.servername), fetchSeen: fetchSeen.slice(0, 2) });
        } else {
          check(label + ' -> no trusted dispatch, no evil contact',
            !evilContacted && !seen.some(a => ['videa.hu', 'voe.sx', 'ok.ru', 'streamruby.com', 'filemoon'].some(x => a.servername.includes(x))),
            { seen: seen.map(a => a.servername), fetchSeen: fetchSeen.slice(0, 2), outLen: out && out.length });
        }
      }
      // bigwarp in query must NOT suppress a legit mp4 anymore
      const bw = await resolveAnyEmbed('https://cdn.example.com/movie.mp4?ref=bigwarp', 'Test', 'Ep 1');
      check('bigwarp in query no longer suppresses legit mp4', bw.length === 1 && bw[0].url.includes('movie.mp4'));
      const bwReal = await resolveAnyEmbed('https://bigwarp.pro/e/abc123', 'Test', 'Ep 1');
      check('real bigwarp host still fail-closed', Array.isArray(bwReal) && bwReal.length === 0);
    } finally {
      setSafeFetcherForTests(null);
      global.fetch = origFetch;
    }

    check('addon: .mp4 in query does not bypass html-embed reject',
      addonRejectReason({ url: 'https://unknown-host.example/e/abc123?file=x.mp4' }) === 'html-embed');
    check('addon: legit mp4 with videa.hu/player in query passes',
      addonRejectReason({ url: 'https://cdn.example/movie.mp4?src=videa.hu/player' }) === null);
    check('addon: suffix host filemoon.attacker.example rejected as embed on /e/ path',
      addonRejectReason({ url: 'https://filemoon.attacker.example/e/abc' }) === 'html-embed');
    check('addon: legit cases preserved (mp4, okcdn, vkuser path, proxy)',
      addonRejectReason({ url: 'https://cdn.example.com/a.mp4' }) === null
      && addonRejectReason({ url: 'https://okcdn.ru/video.mp4' }) === null
      && addonRejectReason({ url: 'https://cdn.example.com/vkuser/video' }) === null
      && addonRejectReason({ url: 'http://localhost:7000/proxy/hls/a.m3u8' }) === null);
  }

  console.log(`\nphase11i-fallback-hostgate: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
