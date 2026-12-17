#!/usr/bin/env node
// Phase 13 — general hoster extraction coverage & reliability.
// Offline only: counting safeFetch transport (route table) + the
// netmozi_hosters page-fetch seam. No external network, no secrets.
'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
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
function fakeResp(status, body, headers = {}) {
  const stream = Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(String(body))]);
  return { status, headers, stream, destroy() { try { stream.destroy(); } catch {} } };
}
const PUB = [{ address: '93.184.216.34', family: 4 }];
const FTYP = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="avc1,mp4a"\nv.m3u8\n';
const MEDIA_PL = '#EXTM3U\n#EXTINF:4,\nseg0.ts\n';

(async () => {
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  const status = require('../src/utils/scraper_status');
  const PE = require('../src/utils/playerExtract');
  const { resolveAnyEmbed } = require('../src/utils/hosters');
  process.env.PHASE13_ALLOW_TEST_SEAMS = '1';
  const nmh = require('../src/utils/netmozi_hosters');

  // ---------- route-table transport ----------
  const routes = new Map();
  const seen = [];
  function route(key, body, statusCode = 200, headers) { routes.set(key, { body, status: statusCode, headers }); }
  function resetRoutes() { routes.clear(); seen.length = 0; }
  let transportHook = null;
  const transport = async (args) => {
    seen.push({ servername: args.servername, path: args.path, headers: args.headers || {}, method: args.method });
    if (transportHook) { try { transportHook(args); } catch {} }
    const key = `${args.servername}${args.path}`;
    // Longest matching route key wins (specific before generic).
    let best = null;
    for (const [k, v] of routes) if (key.includes(k) && (!best || k.length > best.k.length)) best = { k, v };
    if (best) return fakeResp(best.v.status, best.v.body, best.v.headers || {});
    if (/\.mp4([?#]|$)/i.test(args.path)) return fakeResp(200, FTYP.toString('latin1'));
    // Phase 13 segment-sync probe fixtures: TS sync bytes for .ts,
    // a media playlist for unlisted .m3u8 (variant) paths.
    if (/\.ts([?#]|$)/i.test(args.path)) return fakeResp(200, 'G' + '\x00'.repeat(187) + 'G' + '\x00'.repeat(187));
    if (/\.m3u8([?#]|$)/i.test(args.path)) return fakeResp(200, MEDIA_PL);
    return fakeResp(404, '');
  };
  setSafeFetcherForTests(createSafeFetcher({ dnsLookup: async () => PUB, transport }));

  async function runWithEvents(fn) {
    let captured;
    const streams = await status.runWithScraperStatus('p13', async () => {
      captured = status.getStatusContext();
      return fn();
    });
    return { streams, events: captured ? captured.events || [] : [] };
  }

  try {
    // ---------- pure candidate harvesting ----------
    check('candidates: structured JWPlayer sources[{file}] + dedupe with bare', () => {
      const html = `<script>jwplayer.setup({sources:[{file:"https://cdn.example.com/a.m3u8?tok=1"}],width:"100%"}); var x="https://cdn.example.com/a.m3u8?tok=1";</script>`;
      const c = PE.extractMediaCandidates(html, 'https://embed.example.com/e/1');
      assert.strictEqual(c.length, 1, JSON.stringify(c));
      assert.strictEqual(c[0].kind, 'hls');
      assert.strictEqual(c[0].via, 'structured');
    });
    check('candidates: escaped https:\\/\\/ URL and &amp; signed query decoded', () => {
      const html = `<script>var s="https:\\/\\/cdn.example.com\\/b.m3u8?x=1&amp;y=2";</script>`;
      const c = PE.extractMediaCandidates(html, 'https://embed.example.com/e/1');
      assert.ok(c.some(x => x.url === 'https://cdn.example.com/b.m3u8?x=1&y=2'), JSON.stringify(c));
    });
    check('candidates: relative + protocol-relative media URLs resolved', () => {
      const html = `<script>var a="/hls/rel.m3u8"; var b="//cdn2.example.com/p.mp4";</script>`;
      const c = PE.extractMediaCandidates(html, 'https://embed.example.com/e/1');
      assert.ok(c.some(x => x.url === 'https://embed.example.com/hls/rel.m3u8'), JSON.stringify(c));
      assert.ok(c.some(x => x.url === 'https://cdn2.example.com/p.mp4'), JSON.stringify(c));
    });
    check('candidates: <video src>, <source src>, og:video meta', () => {
      const html = `<video src="https://cdn.example.com/v.mp4"></video><source src="/s.m3u8"><meta property="og:video" content="https://cdn.example.com/og.m3u8">`;
      const c = PE.extractMediaCandidates(html, 'https://embed.example.com/e/1');
      assert.ok(c.some(x => x.url.includes('v.mp4')));
      assert.ok(c.some(x => x.url === 'https://embed.example.com/s.m3u8'));
      assert.ok(c.some(x => x.url.includes('og.m3u8')));
    });
    check('candidates: BBB decoy filtered; credentials/private-literal rejected', () => {
      const html = `<script>var a="https://cdn.example.com/Big_Buck_Bunny.m3u8"; var b="https://user:pass@cdn.example.com/x.m3u8"; var c="https://127.0.0.1/x.m3u8";</script>`;
      const out = PE.extractMediaCandidates(html, 'https://embed.example.com/e/1');
      assert.deepStrictEqual(out, [], JSON.stringify(out));
    });
    check('candidates: data-* style unstructured page yields none (no guessing)', () => {
      const out = PE.extractMediaCandidates('<html><body><div data-id="12345">x</div></body></html>', 'https://embed.example.com/');
      assert.deepStrictEqual(out, []);
    });
    check('iframe srcs: relative resolved, capped, self skipped', () => {
      const html = `<iframe src="/e/abc"></iframe><iframe src="https://embed.example.com/e/abc"></iframe><iframe src="https://other.example.com/x"></iframe>`;
      const out = PE.extractIframeSrcs(html, 'https://embed.example.com/f/abc', 2);
      assert.deepStrictEqual(out, ['https://embed.example.com/e/abc', 'https://other.example.com/x']);
    });
    check('challenge detection: strong markers only', () => {
      assert.strictEqual(PE.looksLikeChallenge('<div class="turnstile"></div>'), true);
      assert.strictEqual(PE.looksLikeChallenge('<script src="https://challenges.cloudflare.com/x.js"></script>'), true);
      assert.strictEqual(PE.looksLikeChallenge('<p>powered by cloudflare</p>'), false);
    });
    await checkAsync('probeHlsCandidate verdicts', async () => {
      resetRoutes();
      route('good.example.com/m.m3u8', MASTER);
      route('html.example.com', '<html>nope</html>');
      route('missing.example.com', '', 404);
      const v = await PE.probeHlsCandidate('https://good.example.com/m.m3u8', {}, null);
      assert.strictEqual(v.verdict, 'valid'); assert.strictEqual(v.height, 720);
      const h = await PE.probeHlsCandidate('https://html.example.com/m.m3u8', {}, null);
      assert.strictEqual(h.verdict, 'invalid');
      const n = await PE.probeHlsCandidate('https://missing.example.com/m.m3u8', {}, null);
      assert.strictEqual(n.verdict, 'invalid');
    });

    // ---------- generic unknown-host extraction (dispatcher) ----------
    await checkAsync('generic: waaw-style wrapper -> nested iframe -> validated HLS with probed height', async () => {
      resetRoutes();
      route('waaw.example.com/f/', '<html><iframe src="/e/nested123"></iframe></html>');
      route('waaw.example.com/e/', `<html><script>var s={file:"https://cdn.example.com/nested.m3u8"};</script></html>`);
      route('cdn.example.com/nested.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://waaw.example.com/f/abc12345', 'Test', 'Ep');
      assert.strictEqual(out.length, 1, JSON.stringify(out));
      assert.strictEqual(out[0].url, 'https://cdn.example.com/nested.m3u8');
      assert.strictEqual(out[0].hlsVerified, true);
      assert.strictEqual(out[0].height, 720);
      assert.strictEqual(out[0].heightSource, 'probe');
      assert.strictEqual(out[0].huEvidence, 'none');
    });
    await checkAsync('generic: HTML-as-media decoy dropped (200 HTML pretending to be .m3u8)', async () => {
      resetRoutes();
      route('unknown.example.com/', '<html><script>var s={file:"https://cdn.example.com/decoy.m3u8"};</script></html>');
      route('cdn.example.com/decoy.m3u8', '<html><body>ad landing</body></html>');
      const out = await resolveAnyEmbed('https://unknown.example.com/watch/1', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
    });
    await checkAsync('generic: expired signed candidate (404) dropped, sibling MP4 surfaces', async () => {
      resetRoutes();
      route('unknown2.example.com/', '<html><script>var a="https://cdn.example.com/dead.m3u8?tok=expired"; var b="https://cdn.example.com/real.mp4";</script></html>');
      route('cdn.example.com/dead.m3u8', '', 404);
      const out = await resolveAnyEmbed('https://unknown2.example.com/e/xyz1234', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes('real.mp4')), JSON.stringify(out));
      assert.ok(!out.some(s => s.url.includes('dead.m3u8')));
    });
    await checkAsync('generic: extensionless structured source emitted only on valid probe', async () => {
      resetRoutes();
      route('unknown3.example.com/', '<html><script>var cfg={file:"https://cdn.example.com/hls/abc"};</script></html>');
      route('cdn.example.com/hls/abc', MASTER);
      const out = await resolveAnyEmbed('https://unknown3.example.com/e/xyz1234', 'Test', 'Ep');
      assert.strictEqual(out.length, 1, JSON.stringify(out));
      assert.strictEqual(out[0].isHls, true); assert.strictEqual(out[0].hlsVerified, true);
    });
    await checkAsync('generic: extensionless source with invalid probe never emitted', async () => {
      resetRoutes();
      route('unknown4.example.com/', '<html><script>var cfg={file:"https://cdn.example.com/hls/dead"};</script></html>');
      route('cdn.example.com/hls/dead', '<html>404-ish</html>', 404);
      const out = await resolveAnyEmbed('https://unknown4.example.com/e/xyz1234', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
    });
    await checkAsync('generic: anti-bot challenge page -> [] + blocked_or_auth, no retry storm', async () => {
      resetRoutes();
      route('botwall.example.com/', '<html><div class="turnstile" data-sitekey="x"></div><p>checking your browser</p></html>');
      const { streams, events } = await runWithEvents(() => resolveAnyEmbed('https://botwall.example.com/f/abc1234', 'Test', 'Ep'));
      assert.deepStrictEqual(streams, []);
      assert.ok(events.some(e => e.code === 'blocked_or_auth'), JSON.stringify(events));
    });
    await checkAsync('generic: embed fetch sends Referer (referer-required embed)', async () => {
      resetRoutes();
      route('refwall.example.com/', '<html><script>var s={file:"https://cdn.example.com/r.m3u8"};</script></html>');
      route('cdn.example.com/r.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://refwall.example.com/e/ref1234', 'Test', 'Ep');
      assert.ok(out.length >= 1);
      const hit = seen.find(s => s.servername === 'refwall.example.com');
      assert.ok(hit && /refwall\.example\.com/.test(String(hit.headers.Referer || hit.headers.referer || '')), JSON.stringify(hit));
    });
    await checkAsync('generic: pre-aborted signal -> [] without throwing', async () => {
      resetRoutes();
      const ac = new AbortController(); ac.abort();
      const out = await resolveAnyEmbed('https://unknown.example.com/e/pre1234', 'Test', 'Ep', null, null, ac.signal);
      assert.deepStrictEqual(out, []);
    });

    // ---------- packer family via shared harvester ----------
    await checkAsync('packer: packed config decoded and probe-validated', async () => {
      resetRoutes();
      const packed = `<html><script>eval(function(p,a,c,k,e,d){}('0-1',36,2,'https://cdn.example.com/packed|.m3u8'.split('|'),0,{}))</script></html>`;
      route('streamwish.example/e/', packed);
      route('cdn.example.com/packed-.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://streamwish.example/e/abc123', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes('packed-.m3u8') && s.hlsVerified === true), JSON.stringify(out));
    });
    await checkAsync('packer: relative structured MP4 resolved against page and signature-validated', async () => {
      resetRoutes();
      route('filemoon.example/e/', '<html><script>var cfg={file:"/v/real.mp4"};</script></html>');
      const out = await resolveAnyEmbed('https://filemoon.example/e/abc123', 'Test', 'Ep');
      assert.ok(out.some(s => s.url === 'https://filemoon.example/v/real.mp4' && s.mp4Verified === true), JSON.stringify(out));
    });
    await checkAsync('packer: www subdomain variant routed (filemoon)', async () => {
      resetRoutes();
      route('filemoon.example/e/', '<html><script>var s="https://cdn.example.com/w.m3u8";</script></html>');
      route('cdn.example.com/w.m3u8', MEDIA_PL);
      const out = await resolveAnyEmbed('https://www.filemoon.example/e/abc123', 'Test', 'Ep');
      assert.ok(out.length >= 1, 'www variant must reach packer');
    });

    // ---------- direct passthrough ordering/probing ----------
    await checkAsync('direct .m3u8: HTML body dropped (not emitted unverified)', async () => {
      resetRoutes();
      route('cdn.example.com/fake.m3u8', '<html>portal</html>');
      const out = await resolveAnyEmbed('https://cdn.example.com/fake.m3u8', 'Test', 'Ep');
      assert.deepStrictEqual(out, []);
    });
    await checkAsync('direct .m3u8 on clone host: secondary tried first, passthrough after failure', async () => {
      resetRoutes();
      // StreamRuby-clone landing via safeFetch seam: no master on the
      // .m3u8 URL itself (prepare fails), then probe-gated passthrough
      // serves the playlist at that same URL.
      route('rubystream.example/movie.m3u8', MASTER);
      const out = await resolveAnyEmbed('https://rubystream.example/movie.m3u8', 'Test', 'Ep');
      assert.strictEqual(out.length, 1, JSON.stringify(out));
      assert.strictEqual(out[0].hlsVerified, true);
    });
    await checkAsync('streamruby clone routing: rubystream landing resolves via prepare (fallback master)', async () => {
      resetRoutes();
      route('rubystream.example/watch/', '<html><title>Watch X</title><script>var s="https://cdn.example.com/clone-master.m3u8";</script></html>');
      route('cdn.example.com/clone-master.m3u8', '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv.m3u8\n');
      const out = await resolveAnyEmbed('https://rubystream.example/watch/abc123', 'Test', 'Ep');
      assert.ok(out.some(s => s.url.includes('clone-master.m3u8')), JSON.stringify(out));
    });

    // ---------- netmozi extra adapters via page-fetch seam ----------
    function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
    function makeByseBody(sources) {
      const version = 28;
      const parts = [];
      for (let i = 0; i < 30; i++) parts.push(b64url(crypto.randomBytes(4)));
      const key = crypto.randomBytes(32);
      parts[version - 1] = b64url(key.subarray(0, 16));
      parts[30 - version] = b64url(key.subarray(16));
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(JSON.stringify({ sources }), 'utf8'), cipher.final()]);
      const payload = Buffer.concat([ct, cipher.getAuthTag()]);
      return JSON.stringify({ playback: { algorithm: 'AES-256-GCM', version, key_parts: parts, iv: b64url(iv), payload: b64url(payload) }, title: 'Fixture 720p' });
    }
    await checkAsync('byse: bare code + prefixed code both resolve; top-2 sources emitted', async () => {
      resetRoutes();
      const body = makeByseBody([
        { url: 'https://cdn.example.com/low.mp4', height: 360, label: '360p', mime_type: 'video/mp4' },
        { url: 'https://cdn.example.com/high.m3u8', height: 720, label: '720p', mime_type: 'application/vnd.apple.mpegurl' },
      ]);
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body, finalUrl: 'https://byse.example/api/videos/x', headers: {} }));
      const a = await nmh.resolveExtraNetMoziHoster('https://byse.example/abc123xyz', 'Test', 'Ep');
      assert.ok(Array.isArray(a) && a.length === 2, `bare code: ${JSON.stringify(a)}`);
      assert.ok(a[0].url.includes('high.m3u8') && a[0].isHls === true, JSON.stringify(a[0]));
      assert.strictEqual(a[0].hlsVerified, true, 'Byse HLS must be probe-verified (adversarial D H1)');
      assert.strictEqual(a[1].mp4Verified, true, 'Byse MP4 must be signature-verified');
      const b = await nmh.resolveExtraNetMoziHoster('https://byse.example/e/abc123xyz', 'Test', 'Ep');
      assert.ok(Array.isArray(b) && b.length === 2, `prefixed code: ${JSON.stringify(b)}`);
      nmh.__setHttpRequestForTests(null);
    });
    await checkAsync('vidara.com: alternate source key + probe decides HLS vs MP4', async () => {
      resetRoutes();
      route('cdn.example.com/vid.m3u8', MASTER);
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body: JSON.stringify({ source: 'https://cdn.example.com/vid.m3u8' }), finalUrl: 'https://vidara.com/api/stream', headers: {} }));
      const hls = await nmh.resolveExtraNetMoziHoster('https://vidara.com/v/abc123', 'Test', 'Ep');
      assert.ok(hls && hls.length === 1 && hls[0].isHls === true, JSON.stringify(hls));
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body: JSON.stringify({ streaming_url: 'https://cdn.example.com/vid.mp4' }), finalUrl: 'https://vidara.com/api/stream', headers: {} }));
      const mp4 = await nmh.resolveExtraNetMoziHoster('https://vidara.com/v/abc123', 'Test', 'Ep');
      assert.ok(mp4 && mp4.length === 1 && mp4[0].isHls !== true && mp4[0].mp4Verified === true, JSON.stringify(mp4));
      nmh.__setHttpRequestForTests(null);
    });
    await checkAsync('mixdrop: relative wurl resolved + raw-text fallback + ftyp probe', async () => {
      resetRoutes();
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body: '<title>X 720p</title><script>MDCore.wurl="/v/real.mp4";</script>', finalUrl: 'https://mxdrop.example/e/abc', headers: {} }));
      const out = await nmh.resolveExtraNetMoziHoster('https://mxdrop.example/f/abc', 'Test', 'Ep');
      assert.ok(out && out.length === 1 && out[0].url === 'https://mxdrop.example/v/real.mp4' && out[0].mp4Verified === true, JSON.stringify(out));
      nmh.__setHttpRequestForTests(null);
    });
    await checkAsync('vtube: decoy HLS (HTML probe) skipped, real playlist emitted', async () => {
      resetRoutes();
      route('cdn.example.com/decoy.m3u8', '<html>ad</html>');
      route('cdn.example.com/realv.m3u8', MASTER);
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body: '<script>var a="https://cdn.example.com/decoy.m3u8"; var b="https://cdn.example.com/realv.m3u8";</script>', finalUrl: 'https://vtbe.to/watch/1abc', headers: {} }));
      const out = await nmh.resolveExtraNetMoziHoster('https://vtbe.to/watch/1abc', 'Test', 'Ep');
      assert.ok(out && out.length === 1 && out[0].url.includes('realv.m3u8') && out[0].hlsVerified === true, JSON.stringify(out));
      nmh.__setHttpRequestForTests(null);
    });
    await checkAsync('luluvid: raw-page candidate found and probe-validated', async () => {
      resetRoutes();
      route('cdn.example.com/lulu.m3u8', MASTER);
      nmh.__setHttpRequestForTests(async () => ({ status: 200, body: '<script>var s="https://cdn.example.com/lulu.m3u8";</script>', finalUrl: 'https://luluvid.example/e/abc', headers: {} }));
      const out = await nmh.resolveExtraNetMoziHoster('https://luluvid.example/abc', 'Test', 'Ep');
      assert.ok(out && out.length === 1 && out[0].hlsVerified === true, JSON.stringify(out));
      nmh.__setHttpRequestForTests(null);
    });

    // ---------- orchestration (sorozatcc batcher + prefilter) ----------
    const sc = require('../src/scrapers/sorozatcc');
    await checkAsync('batcher: rank-14 link attempted under Phase 13 cap (16) at batchSize 3', async () => {
      const targets = Array.from({ length: 14 }, (_, i) => ({ url: `https://h${i}.example.com/e/${i}`, kind: 'direct' }));
      const res = await sc.resolveLinkTargetsInBatches(targets, async (t) => (t.url.includes('h13') ? [{ url: 'https://cdn.example.com/win.m3u8' }] : []), { batchSize: 3, maxAttempts: 16 });
      assert.strictEqual(res.attempted, 14);
      assert.ok(res.batches.some(b => b.list.some(s => String(s.url).includes('win.m3u8'))));
    });
    await checkAsync('sorozatcc scrape: download-only direct link never consumes an attempt', async () => {
      const attempted = [];
      const page = '<html><head><link href="https://www.imdb.com/title/tt111/"></head><body><h1>Generic Show <span>— 2. évad</span></h1><table><tr id="episode-44"><td><button wire:click="getLinks(4,44,77)">x</button></td></tr></table></body></html>';
      const linksHtml = '<table><tr id="episode-links-4"><tbody>'
        + '<tr><td><a href="https://katfile.com/d/abc123">M</a></td><td>h0</td><td>HD</td><td>Magyar szinkron</td></tr>'
        + '<tr><td><a href="https://filemoon.example.com/e/abc123">M</a></td><td>h1</td><td>HD</td><td>Magyar szinkron</td></tr>'
        + '</tbody></table>';
      const seams = {
        searchFn: async () => [{ seriesId: '77', slug: 'generic-show', title: 'Generic Show', year: '2020', poster: '' }],
        fetchSeasonPageFn: async () => page,
        livewireFn: async () => ({ html: linksHtml, snapshot: '{}', session: null }),
        resolveEmbedFn: async (u) => { attempted.push(u); return [{ url: 'https://cdn.example.com/ep4.m3u8', height: 720, quality: '720p', huEvidence: 'none' }]; },
      };
      const out = await sc.scrapeSorozatCc({ hungarianTitle: 'Generic Show', englishTitle: 'Generic Show', year: 2020, season: 2, episode: 4, imdbId: 'tt111', __testSeams: seams });
      assert.strictEqual(out.length, 1, JSON.stringify(out));
      assert.ok(!attempted.some(u => u.includes('katfile')), `katfile must be pre-filtered, attempted=${attempted.join(',')}`);
      assert.ok(attempted.some(u => u.includes('filemoon')), 'playable hoster after katfile still attempted');
    });

    await checkAsync('hostgate: brand-smuggled URLs are never contacted by the generic fallback', async () => {
      resetRoutes();
      route('example.com', '<html><script>var s={file:"https://cdn.example.com/x.m3u8"};</script></html>');
      route('cdn.example.com/x.m3u8', MASTER);
      const locked = seen;
      for (const u of [
        'https://evil.example/voe.sx/e/abc12345',
        'https://voe.sx.attacker.example/e/abc12345',
        'https://notvidea.hu/watch/abcd1234',
        'https://evil.example/watch?u=streamruby.com/x.html',
        'https://evil.example/watch#episode.m3u8',
        'https://filemoon.attacker.example/e/abcd1234',
      ]) {
        locked.length = 0;
        const out = await resolveAnyEmbed(u, 'Test', 'Ep');
        assert.deepStrictEqual(out, [], `${u} must not dispatch`);
        assert.ok(!locked.some(a => a.servername.includes('evil.example') || a.servername.includes('attacker.example') || a.servername.includes('notvidea')), `${u} contacted: ${JSON.stringify(locked.map(a=>a.servername))}`);
      }
    });

    await checkAsync('probe: PNG-wrapped segment playlist is invalid (Minochinos-class gate)', async () => {
      resetRoutes();
      route('wrap.example.com/', '<html><script>var s={file:"https://cdn.example.com/wrapped.m3u8"};</script></html>');
      route('cdn.example.com/wrapped.m3u8', '#EXTM3U\n#EXTINF:4,\nseg0.ts\n');
            route('cdn.example.com/seg0.ts', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('G' + '\x00'.repeat(300))]));
      const out = await resolveAnyEmbed('https://wrap.example.com/e/wrap1234', 'Test', 'Ep');
      assert.deepStrictEqual(out, [], 'PNG-wrapped segments must not emit as verified HLS');
    });
    await checkAsync('probe: comment-spoofed RESOLUTION ignored; no-URI playlist invalid', async () => {
      resetRoutes();
      route('cdn.example.com/spoof.m3u8', '#EXTM3U\n# RESOLUTION=1920x1080 fake\n#EXT-X-STREAM-INF:RESOLUTION=640x360\nv.m3u8\n');
      const pr = await PE.probeHlsCandidate('https://cdn.example.com/spoof.m3u8', {}, null);
      assert.strictEqual(pr.height, 360, `height must come from STREAM-INF only, got ${pr.height}`);
      route('cdn.example.com/nouri.m3u8', '#EXTM3U\n#EXTINF:4,\n');
      const bad = await PE.probeHlsCandidate('https://cdn.example.com/nouri.m3u8', {}, null);
      assert.strictEqual(bad.verdict, 'invalid');
    });
    await checkAsync('probe cap: candidates beyond budget are never emitted unprobed', async () => {
      resetRoutes();
      const decoys = [1,2,3,4].map(i => `<script>var s${i}={file:"https://cdn.example.com/decoy${i}.m3u8"};</script>`).join('');
      route('capwall.example.com/', `<html>${decoys}</html>`);
      for (const i of [1,2,3,4]) route(`cdn.example.com/decoy${i}.m3u8`, '<html>decoy</html>');
      const out = await resolveAnyEmbed('https://capwall.example.com/e/cap12345', 'Test', 'Ep');
      assert.deepStrictEqual(out, [], 'unprobed decoys beyond cap must not emit');
    });
    await checkAsync('direct passthrough: loopback/private/non-default-port .m3u8 never emitted', async () => {
      resetRoutes();
      for (const u of ['https://127.0.0.1/movie.m3u8', 'https://169.254.169.254/movie.m3u8', 'https://cdn.example.com:8443/movie.m3u8']) {
        const out = await resolveAnyEmbed(u, 'Test', 'Ep');
        assert.deepStrictEqual(out, [], `${u} must not emit`);
      }
    });

    check('adversarial B: pathological token does not quadratic-blowup the bare regex', () => {
      const doc = 'https://' + 'ahttps://'.repeat(22222);
      const t0 = Date.now();
      const c = PE.extractMediaCandidates(doc, 'https://embed.example.com/');
      assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0}ms`);
      assert.deepStrictEqual(c, []);
    });
    check('adversarial B: crafted segment prefixes are inconclusive, not valid', () => {
      assert.strictEqual(PE.classifySegmentBytes(Buffer.from('G' + 'x'.repeat(50))), 'unknown');
      assert.strictEqual(PE.classifySegmentBytes(Buffer.from('xxxxftypzzzz')), 'unknown');
      assert.strictEqual(PE.classifySegmentBytes(Buffer.from('G' + '\x00'.repeat(187) + 'G' + '\x00'.repeat(187))), 'ok');
    });
    check('adversarial B: expanded decoy/sample names filtered; localhost emit-gated', () => {
      const html = '<script>var a="https://c.example.com/BigBuckBunny.mp4"; var b="https://c.example.com/elephants-dream.mp4"; var c="https://c.example.com/for-bigger-blazes.mp4"; var d="https://foo.localhost/x.m3u8";</script>';
      assert.deepStrictEqual(PE.extractMediaCandidates(html, 'https://e.example.com/'), []);
    });
    await checkAsync('adversarial B: unverified-only wrapper still chases iframe for a valid source', async () => {
      resetRoutes();
      // Wrapper candidate probes unverified (master host hangs->404 route
      // returns non-playlist text = invalid actually; use a playlist whose
      // segment check is inconclusive: unknown bytes).
      route('wrap2.example.com/', '<html><script>var s={file:"https://cdn.example.com/mystery.m3u8"};</script><iframe src="/e/player1234"></iframe></html>');
      route('cdn.example.com/mystery.m3u8', '#EXTM3U\n#EXTINF:4,\nmseg.ts\n');
      route('cdn.example.com/mseg.ts', 'ZZZZ' + 'x'.repeat(300));
      route('wrap2.example.com/e/', '<html><script>var s={file:"https://cdn.example.com/good.m3u8"};</script></html>');
      route('cdn.example.com/good.m3u8', '#EXTM3U\n#EXTINF:4,\nseg0.ts\n');
      route('cdn.example.com/seg0.ts', 'G' + '\x00'.repeat(187) + 'G' + '\x00'.repeat(187));
      const out = await resolveAnyEmbed('https://wrap2.example.com/f/wrap1234', 'Test', 'Ep');
      assert.ok(out.some(x => x.url.includes('good.m3u8') && x.hlsVerified === true), JSON.stringify(out));
    });

    await checkAsync('integrity: abort during probe emits nothing (no post-abort emission)', async () => {
      resetRoutes();
      route('abort.example.com/m.m3u8', MASTER);
      const ac = new AbortController();
      transportHook = (args) => { if (String(args.servername).includes('abort.example.com')) ac.abort(); };
      try {
        const out = await PE.buildStreamsFromCandidates(
          [{ url: 'https://abort.example.com/m.m3u8', kind: 'hls', via: 'test' }],
          { sourceLabel: 'Test', customTitle: 'Ep', hosterName: 'Abort', headers: {}, signal: ac.signal }
        );
        assert.deepStrictEqual(out, [], 'aborted probe verdicts must never emit');
      } finally { transportHook = null; }
    });
    await checkAsync('integrity: HTTP 403 playlist is inconclusive (unverified), 404 is definite-invalid', async () => {
      resetRoutes();
      route('hotlink.example.com/m.m3u8', '', 403);
      route('gone.example.com/m.m3u8', '', 404);
      const a = await PE.probeHlsCandidate('https://hotlink.example.com/m.m3u8', {}, null);
      assert.strictEqual(a.verdict, 'unverified', `403 must be inconclusive, got ${a.verdict}`);
      const b = await PE.probeHlsCandidate('https://gone.example.com/m.m3u8', {}, null);
      assert.strictEqual(b.verdict, 'invalid');
    });
    check('integrity: JPEG/GIF disguised segments are definite-invalid', () => {
      assert.strictEqual(PE.classifySegmentBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), 'bad');
      assert.strictEqual(PE.classifySegmentBytes(Buffer.from('GIF89a' + '\x00'.repeat(40))), 'bad');
    });

    // ---------- structured failure reasons (no secret leakage) ----------
    await checkAsync('diagnostics: 404 embed -> expired_token, events carry codes only', async () => {
      resetRoutes();
      const { streams, events } = await runWithEvents(() => resolveAnyEmbed('https://unknown9.example.com/e/gone', 'Test', 'Ep'));
      assert.deepStrictEqual(streams, []);
      assert.ok(events.length >= 1 && events.every(e => typeof e.code === 'string' && !/https?:/.test(e.code)), JSON.stringify(events));
    });
  } finally {
    nmh.__setHttpRequestForTests(null);
    setSafeFetcherForTests(null);
  }

  console.log(`\nphase13-hoster-extraction: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
