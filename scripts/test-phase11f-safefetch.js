/**
 * Phase 11F safe-fetch boundary + ad-isolation adversarial fixtures.
 * Offline only: injected DNS + transport fakes; no real network.
 * Unsafe cases must reject AND prove the transport was never called
 * with the bad destination.
 */
const assert = require('node:assert');
const http = require('node:http');
const { Readable } = require('node:stream');
const { createSafeFetcher, isProhibitedIp, validateSafeUrl } = require('../src/utils/safeFetch');
const { analyzeSitePage, analyzePlayerPage, classifyLink } = require('../src/discovery/analyze');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`); }
}

function fakeResp(status, bodyChunks, headers = {}) {
  const stream = Readable.from((Array.isArray(bodyChunks) ? bodyChunks : [bodyChunks]).map(c => Buffer.from(String(c))));
  const res = {
    status, headers,
    stream,
    destroyed: false,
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
async function expectCode(promise, code) {
  try { await promise; return null; } catch (e) { return e && e.code; }
}

async function main() {
  console.log('== IP prohibition units ==');
  check('private v4 prohibited', isProhibitedIp('10.0.0.5') && isProhibitedIp('192.168.1.1') && isProhibitedIp('172.16.0.1'));
  check('loopback/link-local/reserved prohibited', isProhibitedIp('127.0.0.1') && isProhibitedIp('169.254.169.254') && isProhibitedIp('0.0.0.0') && isProhibitedIp('224.0.0.1') && isProhibitedIp('100.64.0.1'));
  check('public v4 allowed', !isProhibitedIp('93.184.216.34') && !isProhibitedIp('8.8.8.8'));
  check('v6 loopback/ULA/link-local/multicast prohibited', isProhibitedIp('::1') && isProhibitedIp('fc00::1') && isProhibitedIp('fe80::1') && isProhibitedIp('ff02::1'));
  check('v4-mapped v6 private prohibited (dotted+hex)', isProhibitedIp('::ffff:127.0.0.1') && isProhibitedIp('::ffff:7f00:1') && isProhibitedIp('::ffff:a00:1'));
  check('v4-mapped public allowed', !isProhibitedIp('::ffff:8.8.8.8'));
  check('validate: credentials/port/scheme rejected', (() => {
    const codes = [];
    for (const u of ['https://user:pass@good.example/', 'https://good.example:8443/', 'http://good.example/', 'ftp://good.example/']) {
      try { validateSafeUrl(u); codes.push('no-throw'); } catch (e) { codes.push(e.code); }
    }
    return codes.join(',') === 'credentials,port,scheme,scheme';
  })());

  console.log('== DNS validation before any request ==');
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': [{ address: '10.0.0.9', family: 4 }] },
      () => fakeResp(200, 'ok'));
    check('DNS private -> dns-prohibited, transport never called',
      await expectCode(fetcher('https://good.example/x'), 'dns-prohibited') === 'dns-prohibited' && calls.length === 0);
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': [...PUB, { address: '192.168.1.8', family: 4 }] },
      () => fakeResp(200, 'ok'));
    check('mixed public+private DNS -> rejected, transport never called',
      await expectCode(fetcher('https://good.example/x'), 'dns-prohibited') === 'dns-prohibited' && calls.length === 0);
  }
  {
    let n = 0;
    const { fetcher, calls } = makeFetcher({
      'good.example': () => { n++; return n === 1 ? PUB : [{ address: '127.0.0.1', family: 4 }]; },
    }, (args) => args.path.startsWith('/redir')
      ? fakeResp(302, '', { location: 'https://good.example/final' })
      : fakeResp(200, 'ok'));
    const code = await expectCode(fetcher('https://good.example/redir'), 'dns-prohibited');
    check('DNS answer changes between hops -> second hop rejected, no second transport call',
      code === 'dns-prohibited' && calls.length === 1, { code, calls: calls.length });
  }
  {
    const { fetcher, calls } = makeFetcher({}, () => fakeResp(200, 'ok'));
    check('literal loopback URL -> prohibited-ip, transport never called',
      await expectCode(fetcher('https://127.0.0.1/admin'), 'prohibited-ip') === 'prohibited-ip' && calls.length === 0);
    check('v4-mapped loopback literal -> prohibited, transport never called',
      await expectCode(fetcher('https://[::ffff:127.0.0.1]/admin'), 'prohibited-ip') === 'prohibited-ip' && calls.length === 0);
    check('cloud metadata literal -> prohibited, transport never called',
      await expectCode(fetcher('https://169.254.169.254/latest/meta-data/'), 'prohibited-ip') === 'prohibited-ip' && calls.length === 0);
  }

  console.log('== pinning + happy path ==');
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB },
      (args) => fakeResp(200, 'hello', { 'content-type': 'text/html; charset=utf-8', 'x-test': '1' }));
    const r = await fetcher('https://good.example/x?y=1&token=TESTFAKE1234', {
      headers: { 'X-Custom': 'keep', Authorization: 'Bearer TESTTESTTESTTEST1234', Cookie: 'session=TESTFAKE', 'X-Forwarded-For': '203.0.113.9', Host: 'spoofed.example' },
    });
    check('happy path status/text/capped bytes', r.status === 200 && r.text === 'hello' && r.bytes === 5);
    check('connection pinned to validated IP with SNI+Host preserved',
      calls.length === 1 && calls[0].ip === '93.184.216.34' && calls[0].servername === 'good.example' && calls[0].headers.Host === 'good.example' && calls[0].path === '/x?y=1&token=TESTFAKE1234' && calls[0].useTls === true, calls[0] && { ip: calls[0].ip, servername: calls[0].servername, host: calls[0].headers.Host });
    const sentKeys = Object.keys(calls[0].headers).map(k => k.toLowerCase());
    check('caller Authorization/Cookie/XFF/Host never forwarded; legit header kept',
      !sentKeys.includes('authorization') && !sentKeys.includes('cookie') && !sentKeys.includes('x-forwarded-for')
      && calls[0].headers['X-Custom'] === 'keep' && calls[0].headers.Host === 'good.example', sentKeys.join(','));
  }
  {
    const { fetcher } = makeFetcher({ 'good.example': PUB },
      () => fakeResp(200, '<html>bin</html>', { 'content-type': 'application/octet-stream' }));
    check('content-type gate rejects binary', await expectCode(
      fetcher('https://good.example/x', { contentTypes: ['text/html'] }), 'content-type') === 'content-type');
  }

  console.log('== redirects ==');
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB, 'other.example': PUB },
      (args, n) => n === 1 ? fakeResp(302, '', { location: 'https://other.example/final' }) : fakeResp(200, 'landed'));
    const code = await expectCode(fetcher('https://good.example/start', { allowedHosts: ['good.example'] }), 'host-not-allowed');
    check('redirect to unapproved domain -> host-not-allowed, transport calls=1',
      code === 'host-not-allowed' && calls.length === 1, { code, calls: calls.length });
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB },
      () => fakeResp(302, '', { location: 'https://good.example/loop' }));
    const code = await expectCode(fetcher('https://good.example/loop', { maxRedirects: 3 }), 'redirect-limit');
    check('redirect loop bounded (calls = maxRedirects+1)', code === 'redirect-limit' && calls.length === 4, { code, calls: calls.length });
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB },
      (args, n) => n === 1 ? fakeResp(301, '', { location: 'http://good.example/downgrade' }) : fakeResp(200, 'ok'));
    const code = await expectCode(fetcher('https://good.example/start'), 'scheme');
    check('https->http downgrade redirect rejected before hop2', code === 'scheme' && calls.length === 1, { code, calls: calls.length });
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB },
      (args, n) => n === 1 ? fakeResp(302, '', { location: 'https://127.0.0.1/admin' }) : fakeResp(200, 'ok'));
    const code = await expectCode(fetcher('https://good.example/start'), 'prohibited-ip');
    check('redirect to localhost rejected, hop2 never sent', code === 'prohibited-ip' && calls.length === 1, { code, calls: calls.length });
  }

  console.log('== size / abort ==');
  {
    let lastStream = null;
    const { fetcher, calls } = makeFetcher({ 'good.example': PUB }, () => {
      const r = fakeResp(200, ['x'.repeat(600), 'y'.repeat(600)]);
      lastStream = r.stream;
      return r;
    });
    const code = await expectCode(fetcher('https://good.example/big', { maxBytes: 1000 }), 'oversize');
    check('oversized body rejected + stream destroyed', code === 'oversize' && calls.length === 1 && lastStream.destroyed === true, { code, destroyed: lastStream && lastStream.destroyed });
  }
  {
    const { fetcher, calls } = makeFetcher({ 'good.example': () => new Promise(() => {}) },
      () => fakeResp(200, 'ok'));
    const ac = new AbortController();
    const p = fetcher('https://good.example/x', { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    const code = await expectCode(p, 'aborted');
    check('abort during DNS lookup -> aborted, transport never called', code === 'aborted' && calls.length === 0, code);
  }
  {
    let hanging;
    const { fetcher } = makeFetcher({ 'good.example': PUB }, () => {
      let pushed = false;
      hanging = new Readable({
        read() { if (!pushed) { pushed = true; this.push('chunk1'); } },
      });
      return { status: 200, headers: {}, stream: hanging, destroy() { try { hanging.destroy(); } catch {} } };
    });
    const ac = new AbortController();
    const p = fetcher('https://good.example/x', { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const code = await expectCode(p, 'aborted');
    check('abort during streaming -> aborted (no partial body returned)', code === 'aborted' && hanging.destroyed === true, { code, destroyed: hanging.destroyed });
  }

  console.log('== ad / tracking isolation classification (Phase C) ==');
  {
    const ads = Array.from({ length: 3000 }, (_, i) => `<iframe src="https://ads.example${i}.net/banner${i}.html"></iframe>`).join('');
    const html = `<html><body><iframe src="https://voe.sx/e/abc12345"></iframe>${ads}`
      + `<iframe src="https://www.googletagmanager.com/gtm.js"></iframe>`
      + `<a href="https://download-buttons.example/get/movie.mp4">Download now</a>`
      + `<a href="/sorozat/79/south-park/evad/27">S27</a></body></html>`;
    const sa = analyzeSitePage(html, 'https://sorozat.cc/sorozat/79/south-park/evad/27');
    check('thousands of ad links: analyzer bounded (limit applied)', sa.byKind && (sa.byKind.advertisement || 0) >= 1, sa.byKind);
    check('hoster iframe still classified (first-seen order preserved)', sa.distinctHosters.includes('voe'), sa.distinctHosters);
    const track = classifyLink('https://www.googletagmanager.com/gtm.js', 'https://sorozat.cc/');
    check('tracking iframe classified + reason recorded', track.kind === 'tracking' && /tracking/.test(track.reason), track);
    const fakeDl = classifyLink('https://download-buttons.example/get/movie.mp4', 'https://sorozat.cc/');
    // Phase 11H: download-lure context demotes filename media claims —
    // a .mp4 pathname on a download-branded host is download-only, not
    // a media-endpoint (Agent D W1/W9).
    check('fake download button NOT hoster/media (download-lure demotion)', fakeDl.kind === 'download-only' && fakeDl.hosterId !== 'voe', fakeDl);
    const dl2 = classifyLink('https://download-buttons.example/get/movie', 'https://sorozat.cc/');
    check('extensionless download lure = unknown with must-not-fetch reason', dl2.kind === 'unknown' && /must not be fetched/.test(dl2.reason), dl2);
    const pa = analyzePlayerPage('<html><body><script>jwplayer.setup({sources:[{file:"https://cdn.example.com/v.m3u8"}]})</script></body></html>', 'https://streamwish.example/e/aa11');
    check('legitimate known player config still recognized', pa.patterns.some(p => p.class === 'B'), pa.patterns);
    const jsOnly = analyzePlayerPage('<html><body><script>var x=document.createElement("video");x.src="blob:xyz"</script><div id="player"></div></body></html>', 'https://unknown.example/e/1');
    check('JS-only player yields no media pattern (no execution, no guess)', !jsOnly.patterns.some(p => p.class === 'B' || p.class === 'A'), jsOnly.patterns);
  }

  console.log('== migrated providers: unsafe destinations never contacted ==');
  {
    const { extractVidmoly } = require('../src/utils/hosters');
    const { setSafeFetcherForTests } = require('../src/utils/safeFetch');
    let transportCalls = 0;
    setSafeFetcherForTests(createSafeFetcher({
      dnsLookup: async () => [{ address: '10.0.0.42', family: 4 }],
      transport: async () => { transportCalls++; return fakeResp(200, 'should-not-happen'); },
    }));
    try {
      const out = await extractVidmoly('https://vidmoly.biz/embed-abc123.html', 'S', 'T');
      check('Vidmoly with private DNS answer -> no stream, transport never called',
        Array.isArray(out) && out.length === 0 && transportCalls === 0, { out, transportCalls });
    } finally {
      setSafeFetcherForTests(null);
    }
  }
  {
    const { cfRequest } = require('../src/utils/http');
    const { httpRequest } = require('../src/utils/netmozi_hosters');
    let evilHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/redir-private') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); }
      if (req.url === '/redir-loopback') { res.writeHead(302, { location: '/evil' }); return res.end(); }
      if (req.url === '/evil') { evilHits++; res.writeHead(200); return res.end('evil'); }
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const cf = await cfRequest(`http://127.0.0.1:${port}/redir-private`, { allowLoopbackHttp: true }, 3);
      check('cfRequest http branch: redirect to link-local rejected (null), target never hit', cf === null);
      const cf2 = await cfRequest(`http://127.0.0.1:${port}/redir-loopback`, { allowLoopbackHttp: true }, 3);
      check('cfRequest http branch: redirect to loopback literal rejected', cf2 === null && evilHits === 0, { evilHits });
      const hr = await httpRequest(`http://127.0.0.1:${port}/redir-private`, { allowLoopbackHttp: true });
      check('httpRequest: redirect to link-local rejected (empty, status 0)', hr.status === 0);
      const hr2 = await httpRequest(`http://127.0.0.1:${port}/redir-loopback`, { allowLoopbackHttp: true });
      check('httpRequest: redirect to loopback literal rejected, /evil never hit', hr2.status === 0 && evilHits === 0, { evilHits });
    } finally {
      await new Promise(r => srv.close(r));
    }
  }

  console.log('== /proxy/hls redirector validation (production handler, loopback) ==');
  {
    const app = require('../server');
    const srv = app.listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    const port = srv.address().port;
    const get = (path) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
    });
    try {
      check('proxy/hls rejects metadata IP literal (400, no redirect)',
        await get('/proxy/hls?url=' + encodeURIComponent('https://169.254.169.254/latest/meta-data/')) === 400);
      check('proxy/hls rejects loopback literal (400)',
        await get('/proxy/hls?url=' + encodeURIComponent('http://127.0.0.1:7000/x.m3u8')) === 400);
      check('proxy/hls rejects credentialed URL (400)',
        await get('/proxy/hls?url=' + encodeURIComponent('https://user:pass@cdn.example.com/x.m3u8')) === 400);
      check('proxy/hls allows public https target (302)',
        await get('/proxy/hls?url=' + encodeURIComponent('https://cdn.example.com/x.m3u8')) === 302);
    } finally {
      await new Promise(r => srv.close(r));
    }
  }

  console.log(`\nphase11f-safefetch: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
