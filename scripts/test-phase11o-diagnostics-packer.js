#!/usr/bin/env node
// Phase 11O Batch A+B — structured extractor diagnostics + packer
// dispatcher correctness. Offline fixtures only (counting safeFetch
// transport + stubbed global fetch for MP4 probes, loopback probe
// server). Each check maps to a reproduced 11N-deferred defect.
'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { Readable } = require('node:stream');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}
function fakeResp(status, body) {
  const stream = Readable.from([Buffer.from(String(body))]);
  return { status, headers: {}, stream, destroy() { try { stream.destroy(); } catch {} } };
}
const PUB = [{ address: '93.184.216.34', family: 4 }];

(async () => {
  const status = require('../src/utils/scraper_status');

  // ---------- ALS reason plumbing (unit) ----------
  check('scraper_status: noteReason records capped enum events in ALS context', () => {
    assert.strictEqual(typeof status.noteReason, 'function');
    status.runWithScraperStatus('testprov', () => {
      status.noteReason('extraction_failed', 'embed');
      status.noteReason('bogus_code_xyz', 'embed'); // must be rejected
      const ctx = status.getStatusContext();
      assert.ok(Array.isArray(ctx.events), 'events array exists');
      assert.deepStrictEqual(ctx.events, [{ code: 'extraction_failed', stage: 'embed' }]);
      assert.deepStrictEqual(status.terminalReason(ctx.events, 'no_links'), { code: 'extraction_failed', stage: 'embed' });
    });
  });
  check('diagFromErr maps SafeFetchError codes without err.message', () => {
    assert.strictEqual(typeof status.diagFromErr, 'function');
    assert.strictEqual(status.diagFromErr({ code: 'dns-prohibited' }), 'invalid_url_or_redirect');
    assert.strictEqual(status.diagFromErr({ code: 'scheme' }), 'invalid_url_or_redirect');
    assert.strictEqual(status.diagFromErr({ code: 'transport', cause: { code: 'ETIMEDOUT' } }), 'timeout');
    assert.strictEqual(status.diagFromErr({ code: 'transport' }), 'provider_request_failed');
    assert.strictEqual(status.diagFromErr({ code: 'oversize' }), 'provider_request_failed');
    assert.strictEqual(status.diagFromErr(new Error('secret token=abc123')), 'provider_request_failed');
    const ac = new AbortController(); ac.abort();
    assert.strictEqual(status.diagFromErr(new Error('x'), ac.signal), 'cancelled');
  });

  // ---------- probe reason field ----------
  const { probeMp4Signature } = require('../src/utils/crypto_decoders');
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));
  const probeServer = http.createServer((req, res) => {
    if (req.url.startsWith('/html.mp4')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>err</html>'); }
    if (req.url.startsWith('/forbidden.mp4')) { res.writeHead(403); return res.end('no'); }
    if (req.url.startsWith('/gone.mp4')) { res.writeHead(410); return res.end('gone'); }
    if (req.url.startsWith('/slow.mp4')) return setTimeout(() => { res.writeHead(200); res.end(Buffer.alloc(32)); }, 3000);
    res.writeHead(404); res.end('nf');
  });
  await new Promise(r => probeServer.listen(0, '127.0.0.1', r));
  const pb = `http://127.0.0.1:${probeServer.address().port}`;

  await checkAsync('probe reason: HTML body -> invalid_media', async () => {
    const v = await probeMp4Signature(`${pb}/html.mp4`, {}, 2000);
    assert.strictEqual(v.verdict, 'invalid');
    assert.strictEqual(v.reason, 'invalid_media');
  });
  await checkAsync('probe reason: HTTP 403 -> blocked_or_auth, 410 -> expired_token', async () => {
    assert.strictEqual((await probeMp4Signature(`${pb}/forbidden.mp4`, {}, 2000)).reason, 'blocked_or_auth');
    assert.strictEqual((await probeMp4Signature(`${pb}/gone.mp4`, {}, 2000)).reason, 'expired_token');
  });
  await checkAsync('probe reason: own-deadline timeout (caller alive) -> media_validation_timeout', async () => {
    const v = await probeMp4Signature(`${pb}/slow.mp4`, {}, 300);
    assert.strictEqual(v.verdict, 'unverified');
    assert.strictEqual(v.reason, 'media_validation_timeout');
  });
  await checkAsync('probe reason: caller pre-aborted -> cancelled', async () => {
    const ac = new AbortController(); ac.abort();
    const v = await probeMp4Signature(`${pb}/slow.mp4`, {}, 2000, ac.signal);
    assert.strictEqual(v.reason, 'cancelled');
  });

  // ---------- dispatcher + packer fixtures ----------
  const { resolveAnyEmbed } = require('../src/utils/hosters');
  const seen = [];
  let pageBody = '';
  const FTYP = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
  const counting = createSafeFetcher({
    dnsLookup: async () => PUB,
    transport: async (args) => {
      seen.push(`${args.servername}${args.path}`);
      // Phase 11P: probe reads via pinned transport now — serve a
      // valid ftyp body for .mp4 probe paths.
      if (/\.mp4([?#]|$)/i.test(String(args.path || ''))) return fakeResp(200, FTYP.toString('latin1'));
      // Phase 13: HLS candidates are probe-gated — serve a real master
      // playlist for .m3u8 probe paths (the old fixture served the
      // embed HTML for every path, i.e. exactly the HTML-as-media
      // decoy the probe exists to reject).
      if (/\.m3u8([?#]|$)/i.test(String(args.path || ''))) return fakeResp(200, '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv.m3u8\n#EXTINF:4,\nseg.ts\n');
      return fakeResp(200, pageBody);
    }
  });
  setSafeFetcherForTests(counting);
  const origFetch = global.fetch;
  const probeFetches = [];
  global.fetch = async (url) => {
    probeFetches.push(String(url));
    const body = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
    return {
      ok: true, status: 200, url: String(url),
      headers: { get: () => null },
      body: new ReadableStream({ start(c) { c.enqueue(body); c.close(); } })
    };
  };

  async function runDiag(url) {
    let streams;
    await status.runWithScraperStatus('diagtest', async () => {
      streams = await resolveAnyEmbed(url, 'Test', 'Ep 1', null, null);
    });
    return streams;
  }
  // Re-run capturing events: wrap again capturing ctx via probe inside ALS is
  // not accessible after run; use events recorded on ctx object captured by ref.
  async function runWithEvents(url) {
    let captured;
    const streams = await status.runWithScraperStatus('diagtest', async () => {
      captured = status.getStatusContext();
      return resolveAnyEmbed(url, 'Test', 'Ep 1', null, null);
    });
    return { streams, events: captured ? captured.events || [] : [] };
  }

  try {
    await checkAsync('dispatcher: bigwarp -> unsupported_host event, no streams', async () => {
      const { streams, events } = await runWithEvents('https://bigwarp.pro/e/abc123XYZ9');
      assert.deepStrictEqual(streams, []);
      assert.ok(events.some(e => e.code === 'unsupported_host'), JSON.stringify(events));
    });
    await checkAsync('dispatcher: credentialed URL -> invalid_url_or_redirect event', async () => {
      const { streams, events } = await runWithEvents('https://user:pass@cdn.example.com/movie.m3u8');
      assert.deepStrictEqual(streams, []);
      assert.ok(events.some(e => e.code === 'invalid_url_or_redirect'), JSON.stringify(events));
    });
    await checkAsync('packer: BBB HLS filtered, valid MP4 sibling emitted (no decoy shadowing)', async () => {
      seen.length = 0; probeFetches.length = 0;
      pageBody = '<html><script>var a="https://cdn.example.com/Big_Buck_Bunny.m3u8"; var b="https://cdn.example.com/real.mp4";</script></html>';
      const streams = await resolveAnyEmbed('https://filemoon.example/e/abc12345', 'Test', 'Ep 1', null, null);
      assert.ok(streams.length >= 1, 'expected a stream');
      assert.ok(!streams.some(s => String(s.url).includes('Big_Buck_Bunny')), 'BBB decoy must not be emitted');
      assert.ok(streams.some(s => String(s.url).includes('real.mp4')), 'real MP4 must be emitted');
    });
    await checkAsync('packer: valid HLS still terminal (secondary not attempted)', async () => {
      seen.length = 0;
      pageBody = '<html><script>var a="https://cdn.example.com/real.m3u8?tok=1";</script></html>';
      const streams = await resolveAnyEmbed('https://filemoon.example/e/zz99zz99', 'Test', 'Ep 1', null, null);
      assert.ok(streams.some(s => String(s.url).includes('real.m3u8')));
      assert.strictEqual(seen.filter(u => u.includes('filemoon')).length, 1, 'packer fetched once, no secondary fetch');
    });
    await checkAsync('packer: direct .m3u8 URL on streamwish SLD reaches passthrough (empty packer falls through)', async () => {
      seen.length = 0;
      pageBody = '#EXTM3U\n#EXTINF:4,\nseg0.ts\n'; // playlist served as "page": no .m3u8 string inside
      const streams = await resolveAnyEmbed('https://streamwish.example/movie.m3u8', 'Test', 'Ep 1', null, null);
      assert.strictEqual(streams.length, 1);
      assert.strictEqual(streams[0].url, 'https://streamwish.example/movie.m3u8');
    });
    await checkAsync('packer: empty decoded on streamwish -> [] with exactly one page fetch (no VOE re-fetch loop)', async () => {
      seen.length = 0;
      pageBody = '<html>no media here</html>';
      const streams = await resolveAnyEmbed('https://streamwish.example/e/abcd1234', 'Test', 'Ep 1', null, null);
      assert.deepStrictEqual(streams, []);
      assert.strictEqual(seen.filter(u => u.includes('streamwish')).length, 1, 'page fetched exactly once');
    });
    await checkAsync('packer: malformed payload (no media) on filemoon falls through to secondary attempt', async () => {
      seen.length = 0;
      pageBody = '<html><script>var p={packer:{a:1,c:99999}};</script>nothing</html>';
      const streams = await resolveAnyEmbed('https://filemoon.example/e/qw12qw12', 'Test', 'Ep 1', null, null);
      assert.ok(Array.isArray(streams)); // fails closed offline; must not hang/throw
      assert.ok(seen.some(u => u.includes('/api/videos/')) || streams.length === 0, 'secondary attempted or clean empty');
    });
  } finally {
    global.fetch = origFetch;
    setSafeFetcherForTests(null);
  }

  // ---------- addon integration: stub scraper reason surfaces in diag log ----------
  await checkAsync('addon: stub scraper extraction_failed event appears in diag log; public shape unchanged', async () => {
    setSafeFetcherForTests(null);
    const addon = require('../src/addon');
    const { netmoziTitleCache } = require('../src/scrapers/netmozi');
    const mid = '93001';
    netmoziTitleCache.set(mid, 'Diag Test Film');
    const stub = {
      id: 'diagstub', name: 'DiagStub', fast: true,
      fn: async () => { status.noteReason('extraction_failed', 'embed'); return []; }
    };
    addon.ALL_SCRAPERS.push(stub);
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => { logs.push(a.join(' ')); };
    try {
      const r = await addon.getStreams('movie', `netmozi:movie:${mid}`, { sources: ['diagstub'], hostUrl: 'http://127.0.0.1:7000', clientIp: 'diag-test' });
      assert.deepStrictEqual(Object.keys(r).sort(), ['metaInfo', 'streams'], 'public shape unchanged');
      assert.deepStrictEqual(r.streams, []);
    } finally {
      console.log = origLog;
      const i = addon.ALL_SCRAPERS.indexOf(stub);
      if (i >= 0) addon.ALL_SCRAPERS.splice(i, 1);
    }
    assert.ok(logs.some(l => l.includes('[Stream] diag') && l.includes('reason=extraction_failed')), logs.filter(l => l.includes('diag')).join(' | '));
  });

  probeServer.close();
  console.log(`\nphase11o-diagnostics-packer: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
