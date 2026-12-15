/**
 * Phase 11 discovery engine — offline tests (stdlib only).
 * Fixtures model known integrations (sorozatcc-like site page, VOE/Videa/
 * StreamRuby hoster URLs, HLS/DASH shapes). Live requests: 0 except a
 * loopback (127.0.0.1 ephemeral) integration server. Simulated extraction
 * is NEVER counted as live verification here.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { canonicalUrl, canonicalHost, registrableDomain, redactUrl, expiryShape } = require('../src/discovery/canonical');
const { classifyHosterUrl, getHoster } = require('../src/discovery/hosterRegistry');
const { classifySiteDomain, getSite } = require('../src/discovery/siteRegistry');
const media = require('../src/discovery/media');
const { analyzeSitePage, analyzePlayerPage, extractionSpec } = require('../src/discovery/analyze');
const { siteScore, hosterScore, relationshipScore, maturity } = require('../src/discovery/score');
const { Journal, readJournal, loadState } = require('../src/discovery/journal');
const { crawl, parseRobots } = require('../src/discovery/crawler');
const { buildReport } = require('../src/discovery/report');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  console.log('== canonicalization ==');
  check('www+case+trailing dot stripped', canonicalHost('https://WWW.Example.HU./x') === 'example.hu');
  check('registrable .hu last-two', registrableDomain('www.foo.bar.hu') === 'bar.hu');
  check('registrable co.uk last-three', registrableDomain('a.b.example.co.uk') === 'example.co.uk');
  check('canonical dedupe query order', canonicalUrl('https://EXAMPLE.hu:443/p/?b=2&a=1#frag') === canonicalUrl('https://example.hu/p/?a=1&b=2'));
  const red = redactUrl('https://voe.example/e/abc123?token=TESTFAKEVALUE123456&expires=1893456000&other=keep');
  check('redact strips token value', !!red && !red.includes('TESTFAKEVALUE123456') && red.includes('token=[redacted]'), red);
  const exp = expiryShape('https://x.example/v.m3u8?expires=1893456000&token=TESTFAKE123456');
  check('expiry shape (name+epoch only)', exp.params.includes('expires') && exp.expiresAt === 1893456000 * 1000 && exp.hasTokenShape === true, exp);

  console.log('== hoster canonicalization (Agent C) ==');
  check('voe mirror -> voe', classifyHosterUrl('https://susanexpectcare.com/abc12345').hosterId === 'voe');
  check('videa+videakid merge', classifyHosterUrl('https://videa.hu/player?v=abcd1234efgh5678').hosterId === 'videa' && classifyHosterUrl('https://videakid.hu/player?v=x').hosterId === 'videa');
  const fm = classifyHosterUrl('https://filemoon.example/e/xyz789');
  check('filemoon canonical w/ byse shadow reported', fm.hosterId === 'filemoon' && (fm.shadowedByOrder || []).includes('byse'), fm);
  check('streamwish distinct (packer family not merged)', classifyHosterUrl('https://streamwish.example/e/aa11').hosterId === 'packer:streamwish');
  check('luluvdo canonical packer, luluvid shadow noted', classifyHosterUrl('https://luluvdo.example/e/aa').hosterId === 'packer:luluvdo');
  check('streamruby core', classifyHosterUrl('https://streamruby.com/abc123.html').hosterId === 'streamruby');
  const clone = classifyHosterUrl('https://rubystream.example/abc.html');
  check('streamruby clone separate + probe_required', clone.hosterId === 'streamruby-clones' && getHoster('streamruby-clones').status === 'probe_required', clone);
  check('rubyvidhub clone (rubyvid. dot trap)', classifyHosterUrl('https://rubyvidhub.example/a.html').hosterId === 'streamruby-clones');
  check('unknown host', classifyHosterUrl('https://totally-unknown.example/watch/1').kind === 'unknown');
  check('mpd -> media-endpoint dash (absent handler)', classifyHosterUrl('https://cdn.example/x/manifest.mpd').mediaFormat === 'dash');
  check('m3u8 -> media-endpoint', classifyHosterUrl('https://cdn.example/x/index.m3u8?a=1').kind === 'media-endpoint');
  check('download-only', classifyHosterUrl('https://rapidgator.example/file/1').kind === 'download-only');
  check('sbot registry impl_unverified (Phase 11B prod branch)', getHoster('sbot').status === 'impl_unverified' && !!getHoster('sbot').extractor.module);
  check('minochinos registry unimplemented', getHoster('minochinos').status === 'unimplemented');
  check('bigwarp intentionally unsupported', getHoster('bigwarp').status === 'intentionally_unsupported');
  check('hqq absent not supported', getHoster('hqq').status === 'absent');

  console.log('== site registry (Agents A/B) ==');
  check('sorozatcc site', classifySiteDomain('https://sorozat.cc/sorozat/1/x/evad/2').id === 'sorozatcc');
  check('mafab candidate only', getSite('mafab').status === 'candidate_speculative');
  check('filmvilag P0 gap recorded', (getSite('filmvilag2').gaps || []).some(g => /no episode/i.test(g)));
  check('mesefilm P0 gap recorded', (getSite('mesefilm').gaps || []).some(g => /Inda branch/i.test(g)));

  console.log('== media validation (Stages 1-3; Agent E) ==');
  const master = [
    '#EXTM3U', '#EXT-X-VERSION:6',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hun",NAME="Magyar",DEFAULT=YES,URI="audio-hu.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="eng",NAME="English",URI="audio-en.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",LANGUAGE="hun",NAME="Magyar felirat",URI="subs.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
    'video.m3u8', '',
  ].join('\n');
  const mv = media.validateHls(master);
  check('hls master plausible + height 720', mv.stage2 === 'plausible-playlist' && mv.parsed.maxHeightDeclared === 720, mv.stage2);
  check('HU audio rendition (AUDIO hun)', mv.hu.evidence === 'rendition' && mv.parsed.audioHu.length === 1, mv.hu);
  check('subtitle hun separate (not dub)', mv.parsed.subtitleHu.length === 1 && mv.hu.subtitleHuOnly === false, mv.parsed.subtitleHu);
  const subsOnly = media.validateHls(master.replace('TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="hun"', 'TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="eng"'));
  check('subtitle/name-only never proves dub', subsOnly.hu.evidence === 'none' && subsOnly.hu.subtitleHuOnly === true, subsOnly.hu);
  const nameOnly = media.validateHls('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Magyar",URI="a.m3u8"\n#EXT-X-STREAM-INF:RESOLUTION=640x360\nv.m3u8\n');
  check('NAME=magyar alone = none (stricter than streamruby)', nameOnly.hu.evidence === 'none' && nameOnly.hu.nameOnlyMagyar === true, nameOnly.hu);
  const fmp4 = media.parseHlsFull('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nseg1.m4s\n#EXT-X-ENDLIST\n');
  check('fMP4/CMAF detection via EXT-X-MAP', fmp4.suspectedFormat === 'hls-fmp4' && fmp4.hasMap, fmp4.suspectedFormat);
  const tsmedia = media.parseHlsFull('#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXTINF:6,\nseg2.ts\n#EXT-X-ENDLIST\n');
  check('HLS-TS detection', tsmedia.suspectedFormat === 'hls-ts' && tsmedia.strictMedia && tsmedia.strictMedia.count === 2, tsmedia);
  check('malformed playlist rejected', media.validateHls('not a playlist').stage2 === 'invalid');
  check('malformed media strict null', media.parseHlsFull('#EXTM3U\n#EXTINF:bad\nx.ts\n').strictMedia === null);
  const dash = '<?xml version="1.0"?><MPD mediaPresentationDuration="PT1H"><Period>' +
    '<AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="2000000"/></AdaptationSet>' +
    '<AdaptationSet mimeType="audio/mp4" lang="hun"><Representation id="a1" bandwidth="128000"/></AdaptationSet>' +
    '</Period></MPD>';
  const dv = media.validateDash(dash);
  check('DASH plausible + hu rendition', dv.stage2 === 'plausible-dash-manifest' && dv.hu.evidence === 'rendition' && dv.videoAdaptationSets === 1, dv);
  check('DASH malformed rejected', media.validateDash('<html>nope</html>').stage2 === 'invalid');
  const mp4buf = Buffer.alloc(32); mp4buf.write('ftyp', 4, 'ascii'); mp4buf.write('isom', 8, 'ascii');
  check('MP4 ftyp signature', media.validateMp4Sample(mp4buf).stage2 === 'mp4-family-signature');
  check('MP4 bad brand rejected', media.validateMp4Sample(Buffer.alloc(32, 65)).stage2 === 'invalid');
  const tsbuf = Buffer.alloc(376); tsbuf[0] = 0x47; tsbuf[188] = 0x47;
  check('TS sync ok', media.validateTsSample(tsbuf).stage2 === 'ts-sync-ok');
  const png = Buffer.alloc(300); png[0] = 0x89; png[70] = 0x47; png[258] = 0x47;
  const cand = media.validateMediaCandidate({ url: 'https://cdn.example/seg.ts', bodyBytes: png });
  check('PNG-wrapped TS (Minochinos) detected', cand.kind === 'hls-ts-png-wrapped', cand.kind);
  const candHls = media.validateMediaCandidate({ url: 'https://cdn.example/master.m3u8?expires=1000000000', bodyText: master });
  check('candidate: stage4/5 not-tested, no LG claim', candHls.stage4Playback === 'not-tested' && /not-tested/.test(candHls.stage5Lg) && candHls.ffprobeAvailable === false, candHls.stage5Lg);

  console.log('== page analysis ==');
  const siteHtml = `<html><head><title>Example Show</title></head><body>
    <form action="/search"><input name="s"></form>
    <a href="/sorozat/79/example/evad/27">27. évad</a>
    <a href="/episodes/example-27x1/">S27E01</a>
    <a href="/filmek/123/example/">Film</a>
    <a href="/sorozat/79/example/evad/27">Évad link</a>
    <span>Magyar szinkron</span><span>Magyar felirat</span>
    <iframe src="https://voe.example/e/abc12345"></iframe>
    <iframe src="https://videa.hu/player?v=abcd1234efgh5678"></iframe>
    <iframe src="https://unknown-hoster.example/e/zz99"></iframe>
    <a href="https://cdn.example.net/poster.jpg">poster</a></body></html>`;
  const sa = analyzeSitePage(siteHtml, 'https://sorozat.cc/sorozat/79/example/evad/27');
  check('site-candidate verdict', sa.verdict === 'site-candidate', sa.verdict);
  check('episode+search signals', sa.episodeSignals.length >= 2 && sa.searchSignals.length >= 1, sa);
  check('hosters classified voe+videa, unknown separate', sa.distinctHosters.includes('voe') && sa.distinctHosters.includes('videa') && sa.unknownExternalDomains.includes('unknown-hoster.example'), sa.distinctHosters);
  check('lang claims row-tier only', sa.langRowClaims.length === 2 && sa.langRowClaims.some(c => /NOT dub/.test(c)), sa.langRowClaims);
  const home = analyzeSitePage('<html><head><title>Home</title></head><body><a href="/about">About</a></body></html>', 'https://random.example/');
  check('homepage alone insufficient', home.verdict.startsWith('insufficient'), home.verdict);
  const playerHtml = `<html><body><script>eval(function(p,a,c,k,e,d){}('packed .m3u8 link https://cdn.example/hls/master.m3u8 end'))</script>
    <script>jwplayer.setup({sources:[{file:"https://cdn.example/v.mp4"}]})</script>
    <iframe src="https://streamwish.example/e/aa11bb"></iframe></body></html>`;
  const pa = analyzePlayerPage(playerHtml, 'https://streamwish.example/e/aa11bb');
  check('player patterns B+D+E', ['B', 'D', 'E'].every(c => pa.patterns.some(p => p.class === c)), pa.patterns);
  check('player hoster id', pa.hosterId === 'packer:streamwish', pa);
  const chal = analyzePlayerPage('<html><body><div>Just a moment... captcha turnstile</div></body></html>', 'https://x.example/e/1');
  check('challenge -> stop, no bypass', !!chal.stop && /captcha|cloudflare/i.test(chal.stop), chal.stop);
  const spec = extractionSpec('sbot', { evidenceRefs: [{ file: 'docs/research/hoster-findings.md', line: 79 }] });
  check('extraction spec safety fields', spec.safety.no_captcha_bypass === true && spec.safety.static_decode_only === true && spec.canonical_hoster.id === 'sbot', spec.safety);

  console.log('== scoring (separate, explainable) ==');
  const ss = siteScore({ search: true, detail: true, episodeDiscovery: true, linkExtraction: true, bogusControl: false });
  check('site score lists missing bogusControl', ss.missingEvidence.some(m => /bogusControl/.test(m)) && ss.score < ss.max, ss);
  const hsPts = hosterScore({ urlRecognition: true, extractionReliability: 'verified', huAudioEvidence: 'pts', lgVerified: true });
  const hsRow = hosterScore({ urlRecognition: true, extractionReliability: 'sampled', huAudioEvidence: 'row' });
  check('HU pts earns, row label earns 0', hsPts.breakdown.huAudioEvidence.earned === 2 && hsRow.breakdown.huAudioEvidence.earned === 0, [hsPts.breakdown.huAudioEvidence, hsRow.breakdown.huAudioEvidence]);
  const rs = relationshipScore({ discovered: true, extracted: true, resolved: true, mediaValidated: true });
  check('relationship missing lg/hu listed', rs.missingEvidence.some(m => /lgVerified/.test(m)) && rs.missingEvidence.some(m => /huVerified/.test(m)), rs.missingEvidence);
  check('maturity never exceeds evidence', maturity({ discovered: true }).reached === 'discovered' && maturity({}).reached === 'not-discovered');

  console.log('== robots ==');
  const rb = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok\nCrawl-delay: 5\n', '/');
  check('robots longest-match allow wins', rb.allowed('https://x.example/private/ok') === true && rb.allowed('https://x.example/private/no') === false && rb.crawlDelayMs === 5000, rb);

  console.log('== journal / resume ==');
  const jfile = '/tmp/phase11-test-journal-' + process.pid + '.jsonl';
  try { fs.unlinkSync(jfile); } catch {}
  const j = new Journal(jfile);
  j.append({ type: 'done', url: 'https://EXAMPLE.hu/a/?token=TESTFAKEVALUE9999', host: 'example.hu' });
  j.append({ type: 'fail', url: 'https://example.hu/b', host: 'example.hu', attempt: 1 });
  j.append({ type: 'discovered', url: 'https://example.hu/c', host: 'example.hu' });
  j.close();
  // torn trailing line tolerated
  fs.appendFileSync(jfile, '{"type":"done","url":"https://example.hu/torn"');
  const recs = readJournal(jfile);
  const st = loadState(recs);
  check('journal redacts token value', !fs.readFileSync(jfile, 'utf8').includes('TESTFAKEVALUE9999'));
  check('resume: done terminal, fail retryable', st.done.size === 1 && st.retry.length === 1, { done: [...st.done], retry: st.retry });

  console.log('== crawler (injected fetcher) ==');
  const pages = {
    'https://site.example/': { status: 200, contentType: 'text/html', text: siteHtml.replaceAll('sorozat.cc', 'site.example') + '<link href="/assets/app.css"><link href="/favicon.ico">' },
    'https://site.example/episodes/example-27x1/': { status: 200, contentType: 'text/html', text: '<html><body><iframe src="https://voe.example/e/ep1abc12"></iframe><a href="/">home</a></body></html>' },
    'https://site.example/private/secret': { status: 200, contentType: 'text/html', text: 'secret' },
    'https://site.example/big': { status: 200, contentType: 'text/html', text: 'x'.repeat(5000) },
    'https://site.example/file.bin': { status: 200, contentType: 'application/octet-stream', text: 'binary' },
  };
  const robotsTxt = 'User-agent: *\nDisallow: /private/\n';
  function stubFetch(url, opts) {
    stubFetch.calls++;
    stubFetch.urls.push(url);
    if (url.endsWith('/robots.txt')) return Promise.resolve({ status: 200, contentType: 'text/plain', text: robotsTxt, finalUrl: url });
    const p = pages[url] || pages[new URL(url).origin + new URL(url).pathname] || { status: 404, contentType: 'text/html', text: 'nf' };
    return Promise.resolve({ ...p, finalUrl: url });
  }
  stubFetch.calls = 0; stubFetch.urls = [];
  const j2file = '/tmp/phase11-crawl-' + process.pid + '.jsonl';
  try { fs.unlinkSync(j2file); } catch {}
  const journal2 = new Journal(j2file);
  const sum1 = await crawl({
    seeds: ['https://site.example/'], maxTotalRequests: 50, maxDepth: 1, maxPagesPerDomain: 10,
    perHostIntervalMs: 60, maxBodyBytes: 8192, timeoutMs: 1000, fetchPage: stubFetch, journal: journal2,
  });
  journal2.close();
  check('crawl done>=1, candidates found', sum1.done >= 1 && sum1.candidates.some(c => c.hosterId === 'voe'), sum1);
  check('external unknown NOT fetched as page', !stubFetch.urls.some(u => u.includes('unknown-hoster.example')), stubFetch.urls);
  check('static assets NOT fetched (Phase 11B live lesson)', !stubFetch.urls.some(u => /\.(css|ico)(\?|$)/.test(u)), stubFetch.urls);
  check('robots disallow enforced (no private fetch)', !stubFetch.urls.some(u => u.includes('/private/secret')), stubFetch.urls);
  check('oversize/binary not analyzed as done', sum1.done <= 3, sum1);
  const txt2 = fs.readFileSync(j2file, 'utf8');
  check('journal has done+discovered, no bodies', txt2.includes('"done"') && txt2.includes('"discovered"') && !txt2.includes('binary'), txt2.slice(0, 400));

  // cancellation: pre-aborted -> zero fetches
  stubFetch.calls = 0; stubFetch.urls = [];
  const ac = new AbortController(); ac.abort();
  const sumAbort = await crawl({ seeds: ['https://site.example/'], perHostIntervalMs: 0, fetchPage: stubFetch, signal: ac.signal });
  check('pre-aborted -> 0 fetches', stubFetch.calls === 0 && sumAbort.stoppedReason === 'aborted', sumAbort);

  // bounds: maxTotal stops cleanly
  stubFetch.calls = 0; stubFetch.urls = [];
  const sumBound = await crawl({ seeds: ['https://site.example/'], maxTotalRequests: 2, maxDepth: 3, perHostIntervalMs: 0, fetchPage: stubFetch, priorState: null });
  check('maxTotalRequests bound stops', sumBound.requests <= 3, sumBound); // robots + pages share budget; allow one in-flight robots fetch

  // resume: prior done URLs are not refetched
  stubFetch.calls = 0; stubFetch.urls = [];
  const prior = loadState(readJournal(j2file));
  const journal3 = new Journal(j2file);
  const sumResume = await crawl({ seeds: ['https://site.example/'], maxTotalRequests: 50, maxDepth: 1, perHostIntervalMs: 0, fetchPage: stubFetch, priorState: prior, journal: journal3 });
  journal3.close();
  check('resume skips journal-done seed', sumResume.done === 0 && !stubFetch.urls.includes('https://site.example/'), { urls: stubFetch.urls, done: sumResume.done });
  try { fs.unlinkSync(jfile); fs.unlinkSync(j2file); } catch {}

  console.log('== loopback integration (default fetcher) ==');
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nAllow: /\n'); }
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(siteHtml.replaceAll('https://sorozat.cc', '')); }
    res.writeHead(404, { 'content-type': 'text/html' }); res.end('nf');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const sumLive = await crawl({
      seeds: [`http://127.0.0.1:${port}/`], maxTotalRequests: 10, maxDepth: 0, perHostIntervalMs: 10,
      allowLoopback: true, allowHosts: [`127.0.0.1:${port}`],
    });
    check('loopback crawl done=1 (depth 0)', sumLive.done === 1, sumLive);
    check('loopback candidates voe found', sumLive.candidates.some(c => c.hosterId === 'voe'), sumLive.candidates.map(c => c.hosterId));
  } finally { await new Promise(r => server.close(r)); }

  console.log('== production isolation + report ==');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const addonSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'addon.js'), 'utf8');
  check('server/addon do not import discovery', !/require\([^)]*discovery\//.test(serverSrc) && !/require\([^)]*discovery\//.test(addonSrc));
  const report = buildReport({ liveRequests: 0 });
  check('report separates sites/hosters/relationships', report.includes('## 1. Sites') && report.includes('## 2. Hosters') && report.includes('## 3. Site -> Hoster'), report.slice(0, 200));
  check('report never claims LG for relationships', !report.includes('| Y | Y | Y | Y | Y | Y |') , '');
  check('report lists Sbot prio + candidates', report.includes('Sbot') && report.includes('mafab'), '');

  console.log(`\nphase11-discovery: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
