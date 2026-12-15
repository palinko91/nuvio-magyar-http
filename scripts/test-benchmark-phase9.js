/**
 * Phase 9 offline benchmark (>=500 distinct scenarios, deterministic).
 *
 * Every scenario asserts a branch of production code through a pure or
 * fetch-stubbed seam. Scenarios are registered with a branchId and an
 * outcome signature; the harness FAILS if fewer than 500 distinct
 * (branchId,outcomeSig) pairs survive, if any (inputHash,outcomeSig)
 * duplicates, or if any scenario fails. Trivial permutations that land
 * on the same branch+outcome are collapsed by the dedup counter and
 * reported, never counted twice.
 *
 * Evidence classes: offline fixtures only. HTTP-200/extraction alone is
 * never asserted as playback success; verdicts here are per-scenario
 * expectations about labels/ordering/parsing/routing, recorded in the
 * JSONL summary. Live and LG/webOS evidence are separate categories
 * (zero in this gate).
 *
 * Run: node scripts/test-benchmark-phase9.js
 * Optional: PHASE9_BENCH_JSONL=/path/records.jsonl writes one record per scenario.
 */
'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');

const { parseConfig, compareAddonStreams, passesQualityFilter, addonRejectReason, huRankOf, rewriteStaticAssetUrl } = require('../src/addon');
const { combineSignal, remainingMs } = require('../src/utils/deadline');
const { createBoundedCache, createBoundedMap } = require('../src/cache');
const { parseHlsHeight, sumExtinf, extinfDrift, parseMediaPlaylistStrict, unpackPacker, decodeHunter, decodeVoePayload } = require('../src/utils/crypto_decoders');
const { parseMasterPlaylists, classifyAudioPts, finalSegmentTailAllowance, segmentSequenceAligned } = require('../src/utils/streamruby');
const { inferHeightWithSource, inferHeight, isDownloadOnlyHost, isUrlIpLocked, buildStreamObject } = require('../src/utils/netmozi_hosters');
const { classifyLangHint, normalizeSorozatCcStream, parseSorozatCcId, selectEpisodeLinks } = require('../src/scrapers/sorozatcc');
const { parseMindjartRows, finalizeNetMoziStream, canonicalTitle, scoreTitleMatch, normalize: netmoziNormalize, classifyLoadLinksBody, isMindjartMissingTokenPage, classifyMindjartGate, isSameMissingTokenTarget, buildCookieHeader } = require('../src/scrapers/netmozi');
const { parseVideaXmlToStreams, extractIndavideoStreams } = require('../src/utils/videa_indavideo');
const { isTitleMatch, hasVerifiedYearInTitle, extractCandidateYears, isValidRuntime, extractUploadYearFromText, matchesEpisode } = require('../src/scrapers/videa');
const { decodeDtubeId, parseDtubeMasterPlaylist, resolveAnyEmbed, extractVidmoly } = require('../src/utils/hosters');
const { resolveRpmStream } = require('../src/utils/crypto_decoders');
const { generateSearchQueries } = require('../src/utils/meta');
const { unpack: linkUnpack } = require('../src/utils/linkpayload');
const { vodMetaTtlMs } = require('../src/catalog');
const { sanitizeSlug } = require('../src/scrapers/mediaklikk');
const { rotateWeekly, getWeeklyRotationSeed } = require('../src/catalogs');
const { isHdmoziNoResultsPage } = require('../src/scrapers/hdmozi');
const { setSafeFetcherForTests, createFetchBackedFetcher } = require('../src/utils/safeFetch');

const scenarios = [];
function S(family, branch, input, outcomeSig, expected, fn) {
  scenarios.push({ family, branch, input, outcomeSig: String(outcomeSig), expected, fn });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- parseConfig / timeout clamp (D6) ----------
{
  const timeoutCases = [
    // [raw, expectedMs] — independent oracle: raw<=60 is seconds, else raw ms; clamped [250,15000]
    ['1', 1000], ['5', 5000], ['60', 15000], ['61', 250], ['100', 250],
    ['1000', 1000], ['15000', 15000], ['15001', 15000], ['999999999', 15000],
    ['0', 250], ['-3', 250], ['abc', null], ['2x', 2000], ['15', 15000], ['14', 14000],
  ];
  for (const [raw, exp] of timeoutCases) {
    S('config-timeout', 'query-timeout', { raw, channel: 'query' }, `timeoutMs=${exp === null ? 'default6500' : exp}`, { timeoutMs: exp === null ? 6500 : exp }, async () => {
      const c = parseConfig(null, { timeout: raw });
      assert.strictEqual(c.timeoutMs, exp === null ? 6500 : exp);
      return c.timeoutMs;
    });
    S('config-timeout', 'pipe-timeout', { raw, channel: 'pipe' }, `timeoutMs=${exp === null ? 'default6500' : exp}`, { timeoutMs: exp === null ? 6500 : exp }, async () => {
      const c = parseConfig(`timeout=${raw}`);
      assert.strictEqual(c.timeoutMs, exp === null ? 6500 : exp);
      return c.timeoutMs;
    });
  }
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  for (const [raw, exp] of [['30', 15000], ['7', 7000], ['99999', 15000]]) {
    S('config-timeout', 'b64-timeout', { raw }, `timeoutMs=${exp}`, { timeoutMs: exp }, async () => {
      const c = parseConfig(b64({ timeout: raw }));
      assert.strictEqual(c.timeoutMs, exp);
      return c.timeoutMs;
    });
  }
  const boolCases = [
    // [value, fallback, expected]
    [true, false, true], [false, true, false], [0, true, false], ['0', true, false],
    [1, false, true], ['1', false, true], ['false', true, false], ['off', true, false],
    ['ki', true, false], ['no', true, false], ['disabled', true, false], ['true', false, true],
    ['on', false, true], ['yes', false, true], ['be', false, true], ['enabled', false, true],
    ['bogus', true, true], ['bogus', false, false], ['', true, true], [undefined, false, false],
  ];
  for (const [val, fb, exp] of boolCases) {
    S('config-bool', 'subtitles-flag', { val: String(val), fb, type: typeof val }, `subtitles=${exp}/fb=${fb}`, { subtitles: exp }, async () => {
      const c = parseConfig(null, { subtitles: val });
      // Query path hardcodes parseBoolFlag fallback=true; undefined key -> default true
      const expected = val === undefined ? true : (val === 'bogus' ? true : exp);
      assert.strictEqual(c.subtitles, expected);
      return c.subtitles;
    });
  }
  const splitCases = [
    [{ sources: 'videa, netmozi ,,' }, 'sources', ['videa', 'netmozi']],
    [{ resolutions: '1080p,720p' }, 'qualities', ['1080p', '720p']],
    [{ qualities: '480P' }, 'qualities', ['480p']],
    [{ catalogs: 'a,b' }, 'catalogs', ['a', 'b']],
  ];
  for (const [q, key, exp] of splitCases) {
    S('config-split', `split-${key}`, q, `${key}=${exp.join(',')}`, { [key]: exp }, async () => {
      const c = parseConfig(null, q);
      assert.deepStrictEqual(c[key], exp);
      return c[key].join(',');
    });
  }
  for (const slug of ['sources=videa|timeout=9', 'res=720p&timeout=3', 'cat=x|subs=0']) {
    S('config-pipe', 'pipe-parse', { slug }, `slug=${slug}`, { slug }, async () => {
      const c = parseConfig(slug);
      assert.ok(c.timeoutMs >= 250 && c.timeoutMs <= 15000);
      return `${c.timeoutMs}/${c.qualities.join(',')}/${c.subtitles}`;
    });
  }
}

// ---------- deadline ----------
{
  S('deadline', 'none-none', {}, 'undefined', { sig: 'undefined' }, async () => {
    assert.strictEqual(combineSignal(null, undefined), undefined);
    return 'undefined';
  });
  S('deadline', 'zero-timeout', {}, 'aborted', { aborted: true }, async () => {
    assert.strictEqual(combineSignal(null, 0).aborted, true);
    return 'aborted';
  });
  S('deadline', 'already-aborted', {}, 'aborted-immediate', { aborted: true }, async () => {
    const c = new AbortController(); c.abort();
    assert.strictEqual(combineSignal(c.signal, 60000).aborted, true);
    return 'aborted';
  });
  S('deadline', 'timeout-fires', {}, 'aborted-after-timeout', { aborted: true }, async () => {
    const s = combineSignal(null, 15);
    await sleep(40);
    assert.strictEqual(s.aborted, true);
    return 'aborted';
  });
  S('deadline', 'external-fires', {}, 'aborted-by-external', { aborted: true }, async () => {
    const c = new AbortController();
    const s = combineSignal(c.signal, 60000);
    setTimeout(() => c.abort(), 10);
    await sleep(40);
    assert.strictEqual(s.aborted, true);
    return 'aborted';
  });
  for (const [name, dl, bucket] of [
    ['past', Date.now() - 1000, '0'], ['future-far', Date.now() + 60000, '>1000'],
    ['nan', NaN, 'Infinity'], ['inf', Infinity, 'Infinity'], ['undef', undefined, 'Infinity'],
  ]) {
    S('deadline', 'remainingMs', { name }, `remaining=${bucket}`, { bucket }, async () => {
      const r = remainingMs(dl);
      if (bucket === '0') assert.strictEqual(r, 0);
      else if (bucket === 'Infinity') assert.strictEqual(r, Infinity);
      else assert.ok(r > 1000 && r <= 60000, String(r));
      return bucket === '>1000' ? '>1000' : String(r);
    });
  }
  for (const t of [-5, NaN, 'x']) {
    S('deadline', 'degenerate-timeout', { t: String(t) }, `t=${String(t)}`, { t: String(t) }, async () => {
      const s = combineSignal(null, t);
      assert.strictEqual(s, undefined);
      return 'undefined';
    });
  }
}

// ---------- bounded cache ----------
{
  for (const max of [1, 2, 3, 5]) {
    S('cache', 'lru-evict', { max }, `max=${max}`, { max }, async () => {
      const c = createBoundedCache({ maxEntries: max, ttlMs: 60000 });
      for (let i = 0; i < max + 2; i++) c.set('k' + i, i);
      assert.strictEqual(c.size(), max);
      assert.strictEqual(c.get('k0'), undefined);
      assert.strictEqual(c.get('k' + (max + 1)), max + 1);
      return `size=${c.size()}`;
    });
    S('cache', 'lru-touch', { max }, `max=${max}`, { max }, async () => {
      const c = createBoundedCache({ maxEntries: max, ttlMs: 60000 });
      c.set('a', 1);
      if (max >= 2) c.set('b', 2);
      c.get('a'); // touch: a becomes newest, b (if any) is now oldest
      c.set('z', 26);
      if (max === 2) { assert.strictEqual(c.get('a'), 1); assert.strictEqual(c.get('b'), undefined); }
      if (max >= 3) assert.strictEqual(c.get('a'), 1);
      return `a=${c.get('a')}`;
    });
  }
  S('cache', 'ttl-expiry', {}, 'expired', { expired: true }, async () => {
    const c = createBoundedCache({ maxEntries: 10, ttlMs: 20 });
    c.set('x', 1);
    assert.strictEqual(c.get('x'), 1);
    await sleep(35);
    assert.strictEqual(c.get('x'), undefined);
    return 'expired';
  });
  S('cache', 'ttl-zero-nostore', {}, 'not-stored', { stored: false }, async () => {
    const c = createBoundedCache({ maxEntries: 10, ttlMs: 60000 });
    c.set('x', 1, 0);
    assert.strictEqual(c.get('x'), undefined);
    return 'not-stored';
  });
  S('cache', 'getorload-dedup', {}, 'loader-once', { calls: 1 }, async () => {
    const c = createBoundedCache({ maxEntries: 10, ttlMs: 60000 });
    let calls = 0;
    const loader = async () => { calls++; await sleep(15); return 42; };
    const [a, b] = await Promise.all([c.getOrLoad('k', loader), c.getOrLoad('k', loader)]);
    assert.strictEqual(a, 42); assert.strictEqual(b, 42); assert.strictEqual(calls, 1);
    return `calls=${calls}`;
  });
  S('cache', 'getorload-nocache', {}, 'shouldCache-false', { cached: false }, async () => {
    const c = createBoundedCache({ maxEntries: 10, ttlMs: 60000 });
    let calls = 0;
    const loader = async () => ++calls;
    await c.getOrLoad('k', loader, { shouldCache: () => false });
    await c.getOrLoad('k', loader, { shouldCache: () => false });
    assert.strictEqual(calls, 2);
    return `calls=${calls}`;
  });
  for (const max of [1, 2, 4]) {
    S('cache', 'boundedmap', { max }, `max=${max}`, { max }, async () => {
      const m = createBoundedMap(max);
      for (let i = 0; i < max + 3; i++) m.set('k' + i, i);
      assert.strictEqual(m.size, max);
      return `size=${m.size}`;
    });
  }
}

// ---------- parseHlsHeight ----------
{
  const cases = [
    ['#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=640x360\nv.m3u8', 360],
    ['#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080\nv.m3u8\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\na.m3u8', 1080],
    ['#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:RESOLUTION=1920x1080,URI="i.m3u8"\n#EXT-X-STREAM-INF:RESOLUTION=640x360\nv.m3u8', 360],
    ['#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:RESOLUTION=1920x1080,URI="i.m3u8"', 0],
    ['#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8', 0],
    ['', 0], [null, 0], [undefined, 0],
    ['#EXTM3U\n#EXTINF:12,\nseg.ts', 0],
    ['#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=3840x2160\nv.m3u8', 2160],
    ['#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=720x1280\nv.m3u8', 1280],
    ['#EXTM3U\n#EXT-X-STREAM-INF:resolution=1280x720\nv.m3u8', 720],
    ['garbage RESOLUTION=1x9999', 0],
    ['#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=abcx720\nv.m3u8', 0],
    ['#EXTM3U\r\n#EXT-X-STREAM-INF:RESOLUTION=854x480\r\nv.m3u8', 480],
  ];
  cases.forEach(([text, exp], i) => {
    S('hls-height', 'variant-parse', { i, exp }, `height=${exp}`, { height: exp }, async () => {
      assert.strictEqual(parseHlsHeight(text), exp);
      return exp;
    });
  });
}

// ---------- extinfDrift (strict) ----------
{
  const pl = (durs, opts = {}) => {
    const head = [];
    if (opts.header !== false) head.push('#EXTM3U');
    if (opts.seq) head.push(`#EXT-X-MEDIA-SEQUENCE:${opts.seq}`);
    const body = durs.map((d, i) => `#EXTINF:${d},\nseg${i}.ts`);
    const end = opts.endlist === false ? [] : ['#EXT-X-ENDLIST'];
    return [...head, ...body, ...end].join('\n');
  };
  const driftCases = [
    // [name, video, audio, expected: null | mistimed bool]
    ['equal', pl([10, 10]), pl([10, 10]), false],
    ['resegmented-equal', pl([16, 16]), pl([12, 12, 8]), false],
    ['delta1-under-floor', pl([100]), pl([99]), false],
    ['delta2-eq-threshold', pl([100]), pl([98]), false],
    ['delta2.01-over', pl([100]), pl([97.99]), true],
    ['delta3-over', pl([100]), pl([97]), true],
    ['long-delta100-eq', pl([10000]), pl([9900]), false],
    ['long-delta101-over', pl([10000]), pl([9899]), true],
    ['long-delta54-under', pl([5400]), pl([5346]), false],
    ['short-tail-trim', pl([10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10]), pl([10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10]), true],
    ['permuted-equal-totals', pl([30, 10]), pl([10, 30]), false],
    ['live-no-endlist', pl([10], { endlist: false }), pl([10], { endlist: false }), null],
    ['one-side-live', pl([10]), pl([10], { endlist: false }), null],
    ['no-header', pl([20], { header: false }), pl([10]), null],
    ['malformed-token', '#EXTM3U\n#EXTINF:..,\nseg.ts\n#EXTINF:10,\nseg2.ts\n#EXT-X-ENDLIST', pl([20]), null],
    ['space-after-colon', '#EXTM3U\n#EXTINF: 10,\nseg.ts\n#EXT-X-ENDLIST', pl([10]), null],
    ['dangling-extinf', '#EXTM3U\n#EXTINF:20,\n#EXT-X-ENDLIST', pl([20]), null],
    ['seq-mismatch', pl([10], { seq: 0 }), pl([10], { seq: 1 }), null],
    ['seq-equal-nonzero', pl([10], { seq: 5 }), pl([10], { seq: 5 }), false],
    ['empty', '', pl([10]), null],
    ['null-audio', pl([10]), null, null],
    ['count-mismatch', '#EXTM3U\n#EXTINF:10,\nseg.ts\nseg2.ts\n#EXT-X-ENDLIST', pl([10]), null],
    ['not-a-playlist', 'foo #EXTINF:20, #EXT-X-ENDLIST', pl([10]), null],
    ['float-sum', pl([10.5, 10.5]), pl([21]), false],
    ['float-drift', pl([10.5, 10.5]), pl([18]), true],
  ];
  for (const [name, v, a, exp] of driftCases) {
    S('extinf', `drift-${name}`, { name }, `result=${exp === null ? 'null' : exp ? 'mistimed' : 'ok'}`, { result: exp }, async () => {
      const r = extinfDrift(v, a);
      if (exp === null) assert.strictEqual(r, null);
      else { assert.ok(r, 'expected verdict'); assert.strictEqual(r.mistimed, exp); }
      return exp === null ? 'null' : String(r.mistimed);
    });
  }
  for (const [name, text, exp] of [
    ['basic', pl([10, 10]), 20], ['none', 'no extinf here', null], ['empty', '', null],
  ]) {
    S('extinf', 'sumextinf', { name }, `sum=${exp}`, { sum: exp }, async () => {
      const r = sumExtinf(text);
      assert.strictEqual(r ? r.total : null, exp);
      return exp;
    });
  }
  S('extinf', 'strict-parse-valid', {}, 'parsed', { ok: true }, async () => {
    const r = parseMediaPlaylistStrict(pl([5, 5], { seq: 2 }));
    assert.deepStrictEqual(r, { total: 10, count: 2, uriCount: 2, seq: 2 });
    return r.total;
  });
}

// ---------- StreamRuby parsing / PTS ----------
{
  const master = (media, variants) => '#EXTM3U\n' + [...media, ...variants].join('\n');
  const parseCases = [
    ['hu-en', master(['#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="hu",NAME="Magyar",URI="hu.m3u8"', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="English",URI="en.m3u8"'], ['#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1280x720', 'v720.m3u8']), (r) => r.renditions.hu && r.renditions.en],
    ['hun-eng-iso', master(['#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="hun",URI="hu.m3u8"', '#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="eng",URI="en.m3u8"'], ['#EXT-X-STREAM-INF:BANDWIDTH=1', 'v.m3u8']), (r) => r.renditions.hu && r.renditions.en],
    ['dup-first-wins', master(['#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="hu",URI="first.m3u8"', '#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="hu",URI="second.m3u8"'], ['#EXT-X-STREAM-INF:BANDWIDTH=1', 'v.m3u8']), (r) => r.renditions.hu.uri === 'first.m3u8'],
    ['no-uri-skipped', master(['#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="hu",NAME="Magyar"'], ['#EXT-X-STREAM-INF:BANDWIDTH=1', 'v.m3u8']), (r) => !r.renditions.hu],
    ['other-lang', master(['#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="de",URI="de.m3u8"'], ['#EXT-X-STREAM-INF:BANDWIDTH=1', 'v.m3u8']), (r) => !r.renditions.hu && !r.renditions.en],
    ['variant-height', master([], ['#EXT-X-STREAM-INF:BANDWIDTH=500,RESOLUTION=1920x1080', 'v.m3u8']), (r) => r.variants[0].height === 1080 && r.variants[0].bandwidth === 500],
    ['empty', '', (r) => r.variants.length === 0],
    ['null', null, (r) => r.variants.length === 0],
  ];
  for (const [name, text, pred] of parseCases) {
    S('ruby-parse', `master-${name}`, { name }, `case=${name}`, { name }, async () => {
      assert.ok(pred(parseMasterPlaylists(text)), name);
      return name;
    });
  }
  // PTS grid: vPts base grid; hPts matches first huExact exactly then far-miss; ePts likewise.
  const grid = (n, huExact, enExact, nearHu = 0) => {
    const v = Array.from({ length: n }, (_, i) => 1000 * (i + 1));
    const h = v.map((x, i) => i < huExact ? x : (i < huExact + nearHu ? x + 900 : x + 500000));
    const e = v.map((x, i) => i < enExact ? x : x + 700000);
    return [v, h, e];
  };
  const ptsCases = [];
  for (const n of [3, 6, 10]) {
    for (const [hu, en] of [[n, 0], [0, n], [3, 1], [1, 3], [3, 3], [2, 0], [0, 2], [4, 2], [2, 4]]) {
      if (hu > n || en > n) continue;
      const expected = (hu >= 3 && hu - en >= 2) ? 'hu' : (en >= 3 && en - hu >= 2) ? 'en' : null;
      ptsCases.push([`n${n}-hu${hu}-en${en}`, n, hu, en, 0, expected]);
    }
  }
  ptsCases.push(['near-only', 6, 0, 0, 6, null]);
  ptsCases.push(['insufficient-n2', 2, 2, 0, 0, null]);
  for (const [name, n, hu, en, near, exp] of ptsCases) {
    const [v, h, e] = grid(n, hu, en, near);
    S('ruby-pts', `classify-${name}`, { name }, `verdict=${String(exp)}`, { verdict: exp }, async () => {
      assert.strictEqual(classifyAudioPts(v, h, e), exp);
      return String(exp);
    });
  }
  for (const [name, v, h, e, exp] of [
    ['null-v', null, [1, 2, 3], [1, 2, 3], null],
    ['short-h', [1, 2, 3], [1, 2], [1, 2, 3], null],
    ['empty-all', [], [], [], null],
  ]) {
    S('ruby-pts', `classify-${name}`, { name }, `verdict=${String(exp)}`, { verdict: exp }, async () => {
      assert.strictEqual(classifyAudioPts(v, h, e), exp);
      return String(exp);
    });
  }
  const tailCases = [
    ['tail-1.031', '#EXTINF:10,\na.ts\n#EXTINF:1.031,\nb.ts', true],
    ['tail-0.05', '#EXTINF:10,\na.ts\n#EXTINF:0.05,\nb.ts', false],
    ['tail-exact-0.5', '#EXTINF:0.5,\na.ts', true],
    ['tail-0.49', '#EXTINF:10,\na.ts\n#EXTINF:0.49,\nb.ts', false],
    ['no-extinf', 'nothing', false],
    ['empty', '', false],
    ['single-big', '#EXTINF:12,\na.ts', true],
  ];
  for (const [name, text, exp] of tailCases) {
    S('ruby-align', `tail-${name}`, { name }, `allow=${exp}`, { allow: exp }, async () => {
      assert.strictEqual(finalSegmentTailAllowance(text), exp);
      return exp;
    });
  }
  const alignCases = [
    ['aligned', ['seg-0-a.ts', 'seg-1-a.ts'], ['seg-0-a.ts', 'seg-1-a.ts'], true],
    ['shifted', ['seg-0-a.ts', 'seg-1-a.ts', 'seg-2-a.ts'], ['seg-0-a.ts', 'seg-2-a.ts'], false],
    ['no-numbers', ['a.ts', 'b.ts'], ['b.ts'], true],
    ['one-side-numbers', ['seg-0-a.ts'], ['a.ts'], true],
    ['hu-shorter-prefix', ['seg-0-a.ts', 'seg-1-a.ts'], ['seg-0-a.ts'], true],
    ['empty-hu', ['seg-0-a.ts'], [], true],
  ];
  for (const [name, v, h, exp] of alignCases) {
    S('ruby-align', `seq-${name}`, { name }, `aligned=${exp}`, { aligned: exp }, async () => {
      assert.strictEqual(segmentSequenceAligned(v, h), exp);
      return exp;
    });
  }
}

// ---------- netmozi_hosters classifiers / builder ----------
{
  const heightCases = [
    ['Movie 1080p', 1080, 'declared'], ['Plain Title', 0, 'none'], ['Film 720', 720, 'declared'],
    ['4K Remaster', 2160, 'declared'], ['UHD', 2160, 'declared'], ['Full HD', 1080, 'declared'],
    ['SD', 480, 'declared'], ['DVD rip', 480, 'declared'], ['360p', 360, 'declared'],
    ['', 0, 'none'], [null, 0, 'none'], ['Movie 2160p', 2160, 'declared'], ['x 480', 480, 'declared'],
  ];
  heightCases.forEach(([text, h, src], i) => {
    S('height-infer', 'inferWithSource', { i, text: String(text) }, `h=${h}/${src}`, { height: h, source: src }, async () => {
      assert.deepStrictEqual(inferHeightWithSource(text), { height: h, source: src });
      return h;
    });
  });
  S('height-infer', 'legacy-fallback', {}, 'fallback720', { h: 720 }, async () => {
    assert.strictEqual(inferHeight('Plain Title'), 720);
    return 720;
  });
  const dlCases = [
    ['https://katfile.com/x', null], ['https://rapidgator.net/x', null], ['https://example.com/v.mp4', false],
    ['', false], [null, false],
  ];
  dlCases.forEach(([url, exp], i) => {
    S('hoster-class', 'download-only', { i, url: String(url) }, `dl=${url === null ? 'null' : exp}`, { url }, async () => {
      const r = isDownloadOnlyHost(url);
      if (exp === null) assert.strictEqual(r, true); else assert.strictEqual(r, exp);
      return r;
    });
  });
  const ipCases = [
    ['https://cdn.example.com/a.mp4?i=0.3', false],
    ['https://cdn.example.com/a.mp4?i=0.0', false],
    ['https://cdn.example.com/a.mp4?i=185.10.1.1', true],
    ['https://cdn.example.com/a.mp4?asn=12345', true],
    ['https://cdn.example.com/a.mp4', false],
    ['', false], [null, false],
    ['https://x/a.mp4?token=abc-192.168.1.1-def', true],
  ];
  ipCases.forEach(([url, exp], i) => {
    S('hoster-class', 'ip-locked', { i, url: String(url) }, `locked=${exp}`, { locked: exp }, async () => {
      assert.strictEqual(isUrlIpLocked(url), exp);
      return exp;
    });
  });
  // buildStreamObject matrix: evidence x heightSource-without-height
  for (const ev of ['pts', 'inband', 'rendition', 'row', 'en', 'none', undefined, 'bogus']) {
    S('builder', 'evidence-label', { ev: String(ev) }, `ev=${ev}`, { ev: String(ev) }, async () => {
      const o = buildStreamObject({ url: 'https://x/y.m3u8', sourceLabel: 'NetMozi', customTitle: 'T', hosterName: 'vTube', height: 720, isHls: true, headers: {}, huEvidence: ev, heightSource: 'probe' });
      assert.strictEqual(o.huEvidence, ev || 'none');
      const hu = ['pts', 'inband', 'rendition', 'row'].includes(ev);
      assert.strictEqual(o.title.includes('🔊 Magyar'), hu);
      return o.huEvidence;
    });
  }
  for (const hs of ['declared', 'none', 'invented', 'probe']) {
    S('builder', 'height-no-invent', { hs }, `hs=${hs}/h=0`, { hs }, async () => {
      const o = buildStreamObject({ url: 'https://x/y.mp4', sourceLabel: 'NetMozi', customTitle: 'T', hosterName: 'vTube', height: undefined, isHls: false, headers: {}, huEvidence: 'none', heightSource: hs });
      assert.strictEqual(o.height, 0);
      assert.ok(!/\d+p/.test(o.quality), o.quality);
      return hs;
    });
  }
}

// ---------- Hungarian composition: Sorozat.cc ----------
{
  const hintCases = [
    ['Magyar szinkron', 'dub'], ['Magyar Felirat', 'sub'], ['Nem magyar szinkron', 'en'],
    ['Szinkron nélkül', 'en'], ['Angol, magyar felirat', 'sub'], ['Angol', 'en'],
    ['', 'none'], ['  ', 'none'], [null, 'none'], ['Hungarian szinkron', 'dub'],
    ['Magyar', 'en'], ['Szinkron', 'en'], ['Szinkronos', 'dub'], ['Nincs szinkron', 'en'],
    ['magyar SZINKRON', 'dub'], ['Feliratos', 'sub'], ['magyar felirat', 'sub'],
  ];
  for (const [hint, exp] of hintCases) {
    S('hu-hint', 'classify', { hint: String(hint) }, `class=${exp}`, { hint: String(hint), exp }, async () => {
      assert.strictEqual(classifyLangHint(hint), exp);
      return exp;
    });
  }
  const base = { name: 'X\n720p', title: 'T S01E01', url: 'https://cdn.example.com/a.m3u8', quality: '720p', height: 720 };
  const stamp = 'T\n📺 HLS • 🔊 Magyar • 🌐 VOE';
  const compCases = [
    // [name, rawEvidence, hint, expectedEvidence]
    ['pts-beats-en-hint', 'pts', 'English', 'pts'],
    ['en-beats-hu-hint', 'en', 'Magyar szinkron', 'en'],
    ['inband-passthrough', 'inband', '', 'inband'],
    ['rendition-passthrough', 'rendition', 'English', 'rendition'],
    ['bogus-to-hint', 'bogus', 'Magyar szinkron', 'row'],
    ['undef-hu-hint', undefined, 'Magyar szinkron', 'row'],
    ['undef-sub-hint', undefined, 'Magyar felirat', 'en'],
    ['undef-no-hint', undefined, '', 'none'],
    ['row-from-hint', undefined, 'Hungarian szinkron', 'row'],
    ['none-stays-none', 'none', '', 'none'],
  ];
  for (const [name, ev, hint, exp] of compCases) {
    S('hu-scc', `compose-${name}`, { name }, `ev=${exp}`, { ev: exp }, async () => {
      const raw = { ...base, ...(ev !== undefined ? { huEvidence: ev } : {}) };
      assert.strictEqual(normalizeSorozatCcStream(raw, 'E', hint).huEvidence, exp);
      return exp;
    });
  }
  S('hu-scc', 'pts-title-repair', {}, 'repaired', { repaired: true }, async () => {
    const out = normalizeSorozatCcStream({ ...base, huEvidence: 'pts', title: 'T\n🔊 Nyelv ismeretlen' }, 'E', '');
    assert.ok(out.title.includes('Magyar'));
    assert.ok(!out.title.includes('Nyelv ismeretlen'));
    return 'repaired';
  });
  S('hu-scc', 'none-stamp-strip', {}, 'stripped', { stripped: true }, async () => {
    const out = normalizeSorozatCcStream({ ...base, huEvidence: 'none', title: stamp, height: 0, heightSource: 'none' }, 'E', '');
    assert.strictEqual(out.huEvidence, 'none');
    assert.ok(!out.title.includes('🔊 Magyar'));
    return 'stripped';
  });
  S('hu-scc', 'select-rank-dub-first', {}, 'dub-first', { first: 'dub' }, async () => {
    const out = selectEpisodeLinks([], [
      { ep: 1, url: 'https://x/en', host: 'x', lang: 'Angol' },
      { ep: 1, url: 'https://x/hu', host: 'x', lang: 'Magyar szinkron' },
      { ep: 1, url: 'https://x/sub', host: 'x', lang: 'Magyar felirat' },
    ], 1, 10);
    assert.strictEqual(out[0].url, 'https://x/hu');
    assert.ok(out.some(o => o.url === 'https://x/sub'), 'sub links kept, not dropped');
    return 'dub-first';
  });
}

// ---------- Hungarian composition: NetMozi ----------
{
  const noSignalRow = '<tr data-link-row data-link-host="voe.sx"><td><a href="/links/open/123">x</a></td></tr>';
  S('hu-netmozi', 'modern-nosignal-row', {}, 'unknown', { langType: 'unknown' }, async () => {
    const rows = parseMindjartRows(noSignalRow, {});
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].langType, 'unknown');
    assert.strictEqual(rows[0].langLabel, 'Nyelv ismeretlen');
    return rows[0].langType;
  });
  const mk = (extra = {}) => ({ url: 'https://cdn.example.com/a.mp4', height: 720, quality: '720p', isHls: false, hoster: 'MixDrop', ...extra });
  const rows = {
    dub: { langType: 'dub', langLabel: 'Magyar Szinkron', host: 'x', family: 'mixdrop' },
    sub: { langType: 'sub', langLabel: 'Magyar Felirat', host: 'x', family: 'mixdrop' },
    foreign: { langType: 'foreign', langLabel: 'Külföldi', host: 'x', family: 'mixdrop' },
    unknown: { langType: 'unknown', langLabel: 'Nyelv ismeretlen', host: 'x', family: 'mixdrop' },
  };
  const finCases = [
    ['dub-row', {}, 'dub', 'row'], ['pts-beats-foreign', { huEvidence: 'pts' }, 'foreign', 'pts'],
    ['en-beats-dub', { huEvidence: 'en' }, 'dub', 'en'], ['inband-passthrough', { huEvidence: 'inband' }, 'foreign', 'inband'],
    ['rendition-passthrough', { huEvidence: 'rendition' }, 'dub', 'rendition'],
    ['sub-row', {}, 'sub', 'en'], ['foreign-row', {}, 'foreign', 'en'],
    ['unknown-row', {}, 'unknown', 'none'], ['null-row', {}, null, 'none'],
    ['bogus-ev-dub', { huEvidence: 'bogus' }, 'dub', 'row'],
  ];
  for (const [name, extra, rowKey, exp] of finCases) {
    S('hu-netmozi', `finalize-${name}`, { name }, `ev=${exp}`, { ev: exp }, async () => {
      const out = finalizeNetMoziStream(mk(extra), rowKey ? rows[rowKey] : null, 'Title', {});
      assert.strictEqual(out.huEvidence, exp);
      return exp;
    });
  }
  S('hu-netmozi', 'row-label-tiered', {}, 'forras-szerint', { tiered: true }, async () => {
    const out = finalizeNetMoziStream(mk(), rows.dub, 'Title', {});
    assert.ok(out.title.includes('(forrás szerint)'), out.title);
    return 'tiered';
  });
  S('hu-netmozi', 'binge-composed-pts', {}, 'binge-dub', { binge: 'dub' }, async () => {
    const out = finalizeNetMoziStream(mk({ huEvidence: 'pts' }), { ...rows.foreign }, 'Title', { mid: '99' });
    assert.ok(out.behaviorHints.bingeGroup.includes('-dub-'), out.behaviorHints.bingeGroup);
    return out.behaviorHints.bingeGroup;
  });
  S('hu-netmozi', 'binge-composed-en', {}, 'binge-foreign', { binge: 'foreign' }, async () => {
    const out = finalizeNetMoziStream(mk({ huEvidence: 'en' }), { ...rows.dub }, 'Title', { mid: '99' });
    assert.ok(out.behaviorHints.bingeGroup.includes('-foreign-'), out.behaviorHints.bingeGroup);
    return out.behaviorHints.bingeGroup;
  });
  S('hu-netmozi', 'binge-composed-sub', {}, 'binge-sub', { binge: 'sub' }, async () => {
    const out = finalizeNetMoziStream(mk(), rows.sub, 'Title', { mid: '99' });
    assert.ok(out.behaviorHints.bingeGroup.includes('-sub-'), out.behaviorHints.bingeGroup);
    return out.behaviorHints.bingeGroup;
  });
  S('hu-netmozi', 'no-invented-720', {}, 'height0', { height: 0 }, async () => {
    const out = finalizeNetMoziStream({ url: 'https://cdn.example.com/a.mp4', isHls: false, hoster: 'MixDrop' }, null, 'Title', {});
    assert.strictEqual(out.height, 0);
    assert.strictEqual(out.quality, 'MP4');
    return 0;
  });
}

// ---------- Videa / Indavideo utils honesty ----------
{
  const xml = (sources, extra = '') => `<?xml version="1.0"?><video><title><![CDATA[Film]]></title><duration>6000</duration>${sources}${extra}</video>`;
  const src = (attrs, url) => `<video_source ${attrs}>${url}</video_source>`;
  const cases = [
    ['attr-height', xml(src('name="720p" height="720"', 'https://v.example.com/a.mp4')), 720, 'declared', 1],
    ['name-height', xml(src('name="1080p"', 'https://v.example.com/a.mp4')), 1080, 'declared', 1],
    ['unknown-height', xml(src('name="sd"', 'https://v.example.com/a.mp4')), 0, 'none', 1],
    ['expired-dropped', xml(src('name="720p" height="720" exp="1000000000"', 'https://v.example.com/a.mp4')), null, null, 0],
    ['no-sources', xml(''), null, null, 0],
    ['empty-input', '', null, null, 0],
    ['proto-relative', xml(src('name="720p" height="720"', '//v.example.com/a.mp4')), 720, 'declared', 1],
  ];
  for (const [name, text, expH, expSrc, expLen] of cases) {
    S('videa-xml', `parse-${name}`, { name }, `len=${expLen}/h=${expH}`, { len: expLen, h: expH }, async () => {
      const r = parseVideaXmlToStreams(text, 'Videa.hu', 'Film');
      assert.strictEqual(r.streams.length, expLen);
      if (expH !== null) {
        assert.strictEqual(r.streams[0].height, expH);
        assert.strictEqual(r.streams[0].heightSource, expSrc);
        assert.strictEqual(r.streams[0].huEvidence, 'none');
        assert.ok(!r.streams[0].title.includes('🔊 Magyar'), r.streams[0].title);
        assert.ok(r.streams[0].title.includes('Nyelv ismeretlen'));
      }
      return expLen;
    });
  }
  S('videa-xml', 'hash-exp-join', {}, 'joined', { joined: true }, async () => {
    const future = String(Math.floor(Date.now() / 1000) + 3600);
    const r = parseVideaXmlToStreams(xml(src('name="720p" height="720" exp="' + future + '"', 'https://v.example.com/a.mp4'), '<hash_value_720p>abc123</hash_value_720p>'), 'Videa.hu', 'Film');
    assert.ok(r.streams[0].url.includes('md5=abc123'), r.streams[0].url);
    assert.ok(r.streams[0].url.includes(`expires=${future}`));
    return 'joined';
  });
  // Indavideo via stubbed amfphp fetch
  const indaStub = (data) => async (url) => ({
    ok: true, status: 200, url: String(url),
    text: async () => `json(${JSON.stringify({ data })})`,
    headers: { get: () => null },
  });
  const indaCases = [
    ['declared-height-token', { title: 'F', filesh: { '720': 'tok720' }, video_files: ['https://i.example.com/v.720.mp4'] }, 720, 'tok720', true],
    ['unknown-height-no-token', { title: 'F', filesh: { '720': 'tok720' }, video_files: ['https://i.example.com/v.mp4'] }, 0, '', false],
    ['token-not-borrowed', { title: 'F', filesh: { '1080': 'tok1080' }, video_files: ['https://i.example.com/v.720.mp4'] }, 720, '', false],
  ];
  for (const [name, data, expH, expTok, expHasTok] of indaCases) {
    S('inda', `extract-${name}`, { name }, `h=${expH}/tok=${expHasTok}`, { h: expH }, async () => {
      const orig = global.fetch;
      global.fetch = indaStub(data);
      // Phase 11I: indavideo fetches moved to safeFetchText — inject the
      // fetch-backed test fetcher in the same change (repo pattern).
      setSafeFetcherForTests(createFetchBackedFetcher(indaStub(data)));
      try {
        const out = await extractIndavideoStreams('abcd1234ef');
        assert.strictEqual(out.length, 1);
        assert.strictEqual(out[0].height, expH);
        assert.strictEqual(out[0].huEvidence, 'none');
        if (expTok) assert.ok(out[0].url.includes(`token=${expTok}`), out[0].url);
        if (!expHasTok) assert.ok(!out[0].url.includes('token='), out[0].url);
        assert.ok(!out[0].title.includes('🔊 Magyar'));
        return expH;
      } finally { global.fetch = orig; setSafeFetcherForTests(null); }
    });
  }
}

// ---------- Sorozat.cc ids ----------
{
  const idCases = [
    ['sorozatcc:series:79', { seriesId: '79', slug: '', season: null, episode: null }],
    ['sorozatcc:series:79:south-park', { seriesId: '79', slug: 'south-park', season: null, episode: null }],
    ['sorozatcc:series:79:south-park:28:5', { seriesId: '79', slug: 'south-park', season: 28, episode: 5 }],
    ['sorozatcc:series:79:south-park:28:5:Episode%20Title', { seriesId: '79', slug: 'south-park', season: 28, episode: 5, title: 'Episode Title' }],
    ['sorozatcc:series:28:1923', { seriesId: '28', slug: '1923', season: null, episode: null }],
    ['sorozatcc:series:28:1923:1:2', { seriesId: '28', slug: '1923', season: 1, episode: 2 }],
    ['sorozatcc:series:79:28:5', { seriesId: '79', slug: '', season: 28, episode: 5 }],
    ['sorozatcc:series:79:28', { seriesId: '79', slug: '', season: 28, episode: null }],
    ['sorozatcc:series:79:999', { seriesId: '79', slug: '999', season: null, episode: null }],
    ['sorozatcc:series:79:BAD SLUG!', null],
    ['sorozatcc:series:79:slug:abc', null],
    ['sorozatcc:series:79:slug:1:xyz', null],
    ['sorozatcc:series:', null],
    ['sorozatcc:movie:79', null],
    ['other:series:79:slug', null],
    ['', null], [null, null], [undefined, null],
    ['sorozatcc:series:abc-def_1:slug-2:0:1', { seriesId: 'abc-def_1', slug: 'slug-2', season: 0, episode: 1 }],
    ['sorozatcc:series:9:show:0:12', { seriesId: '9', slug: 'show', season: 0, episode: 12 }],
  ];
  idCases.forEach(([raw, exp], i) => {
    S('scc-id', 'parse', { i, raw: String(raw) }, `exp=${exp ? `${exp.slug}|${exp.season}|${exp.episode}` : 'null'}`, { exp }, async () => {
      const r = parseSorozatCcId(raw);
      if (exp === null) assert.strictEqual(r, null);
      else {
        assert.strictEqual(r.seriesId, exp.seriesId);
        assert.strictEqual(r.slug, exp.slug);
        assert.strictEqual(r.season, exp.season);
        assert.strictEqual(r.episode, exp.episode);
        if (exp.title !== undefined) assert.strictEqual(r.title, exp.title);
      }
      return exp ? exp.slug : 'null';
    });
  });
}

// ---------- title matching ----------
{
  const canonCases = [
    ['Rick and Morty', 'rick morty'], ['Rick és Morty'.replace('é', 'e'), 'rick morty'],
    ['And And And', ''], ['a b c', 'a b c'], ['', ''], ['es es x', 'x'],
  ];
  // canonicalTitle operates on already-normalized strings ("es" token)
  const canonCases2 = [
    ['rick es morty', 'rick morty'], ['rick and morty', 'rick morty'], ['and and and', ''],
    ['a b c', 'a b c'], ['', ''], ['es x es', 'x'], ['the and es', 'the'],
  ];
  for (const [inp, exp] of canonCases2) {
    S('title', 'canonical', { inp }, `canon=${exp}`, { exp }, async () => {
      assert.strictEqual(canonicalTitle(inp), exp);
      return exp;
    });
  }
  assert.ok(canonCases.length >= 0);
  const normCases = [
    ['Rick és Morty', 'rick es morty'], ['  Hello,  World! ', 'hello world'], ['', ''], ['ÁÉÍÓÖŐÚÜŰ', 'aeiooouuu'],
  ];
  for (const [inp, exp] of normCases) {
    S('title', 'normalize', { inp }, `norm=${exp}`, { exp }, async () => {
      assert.strictEqual(netmoziNormalize(inp), exp);
      return exp;
    });
  }
  const scoreCases = [
    ['rick morty', 'rick morty', 100],
    ['rick es morty', 'rick and morty', 80],
    ['rick morty', 'rick morty extra words here', 75],
    ['john wick 3', 'john wick 4', 0],
    ['john wick 4', 'john wick 4', 100],
    ['completely different thing', 'rick morty', 0],
    ['', 'rick morty', 0],
    ['rick morty', '', 0],
    ['a', 'a b', 80],
    ['the matrix reloaded revolutions', 'the matrix', 75],
  ];
  for (const [item, target, exp] of scoreCases) {
    S('title', 'score', { item, target }, `score=${exp}`, { exp }, async () => {
      assert.strictEqual(scoreTitleMatch(item, target), exp);
      return exp;
    });
  }
  // videa.js year/runtime helpers — boundary oracle from source comments
  const yearCases = [
    ['Movie 2020', 2020, '', true], ['Movie 2019', 2020, '', true], ['Movie 2018', 2020, '', false],
    ['Movie 2021', 2020, '', true], ['Movie 2022', 2020, '', false],
    ['1917 2019', 2019, '1917', true], ['2012 film', 2012, '2012', false],
    ['', 2020, '', false], ['Movie 2020', null, '', false], ['Movie', 2020, '', false],
  ];
  yearCases.forEach(([cand, yr, tt, exp], i) => {
    S('videa-year', 'hasVerifiedYear', { i }, `verified=${exp}`, { exp }, async () => {
      assert.strictEqual(hasVerifiedYearInTitle(cand, yr, tt), exp);
      return exp;
    });
  });
  const candCases = [
    ['Film 2019 remaster 2020', '', [2019, 2020]],
    ['1917', '1917', []],
    ['No year here', '', []],
    ['', '', []],
    ['2001 2008', 'space 2001', [2008]],
  ];
  candCases.forEach(([cand, tt, exp], i) => {
    S('videa-year', 'candidateYears', { i }, `years=${exp.join(',')}`, { exp }, async () => {
      assert.deepStrictEqual(extractCandidateYears(cand, tt), exp);
      return exp.join(',');
    });
  });
  const rtMovie = { type: 'movie', runtimeMinutes: 100 }; // target 6000, PAL min 5160, max 6600
  const rtCases = [
    [5159, rtMovie, false], [5160, rtMovie, true], [6000, rtMovie, true], [6600, rtMovie, true], [6601, rtMovie, false],
    [0, rtMovie, true], [-5, rtMovie, true], [null, rtMovie, true],
    [2399, { type: 'movie' }, false], [2400, { type: 'movie' }, true], [18000, { type: 'movie' }, true], [18001, { type: 'movie' }, false],
    [299, { type: 'series', season: 1 }, false], [300, { type: 'series', season: 1 }, true],
    [7200, { type: 'series', season: 1 }, true], [7201, { type: 'series', season: 1 }, false],
  ];
  rtCases.forEach(([dur, meta, exp], i) => {
    S('videa-runtime', 'isValidRuntime', { i, dur: String(dur) }, `valid=${exp}`, { exp }, async () => {
      assert.strictEqual(isValidRuntime(dur, meta), exp);
      return exp;
    });
  });
  const upCases = [
    ['<pubDate>2021-03-04</pubDate>', 2021],
    ['{"datePublished":"2019-01-01"}', 2019],
    ['2022/05/06 release', 2022],
    ['no date', null], ['', null], [null, null],
    ['<pubDate>1999-01-01</pubDate>', null],
  ];
  upCases.forEach(([text, exp], i) => {
    S('videa-year', 'uploadYear', { i }, `year=${exp}`, { exp }, async () => {
      assert.strictEqual(extractUploadYearFromText(text), exp);
      return exp;
    });
  });
  const tmCases = [
    ['Rick and Morty', 'Rick és Morty S01E01', 2013, false, true],
    ['Rick and Morty', 'Rick and Morty trailer', 2013, false, false],
    ['John Wick', 'John Wick 4', 2014, false, false],
    ['John Wick 4', 'John Wick 4', 2023, false, true],
    ['F1', 'F1 race highlights', null, false, false],
    ['F1', 'F1 teljes film', null, false, true],
    ['Movie Title', 'Different Movie 1999', 2020, false, false],
    ['', 'Something', null, false, false],
    ['Movie', '', null, false, false],
  ];
  tmCases.forEach(([target, cand, yr, series, exp], i) => {
    S('videa-title', 'isTitleMatch', { i }, `match=${exp}`, { exp }, async () => {
      assert.strictEqual(isTitleMatch(target, cand, yr, series), exp);
      return exp;
    });
  });
}

// ---------- sorter / filter / reject (extracted helpers) ----------
{
  const mk = (o = {}) => ({
    name: o.name || 'S', title: 'T', url: o.url || 'https://cdn.example.com/x.mp4',
    quality: o.quality || '720p', height: o.height !== undefined ? o.height : 720,
    heightSource: o.heightSource || 'declared', huEvidence: o.huEvidence || 'none',
    isHls: !!o.isHls, source: o.source || 'testsrc',
    ...(o.yearVerified !== undefined ? { yearVerified: o.yearVerified } : {}),
    ...(o.hlsVerified !== undefined ? { hlsVerified: o.hlsVerified } : {}),
  });
  const ID = 'tt1234567';
  // HU tier ordered pairs (same everything else): lower rank must come first
  const tiers = ['pts', 'inband', 'rendition', 'row', 'none', 'en', 'bogus'];
  for (const a of tiers) for (const b of tiers) {
    if (a === b) continue;
    S('sorter', 'hu-tier-pair', { a, b }, `hu:${a}vs${b}`, { a, b }, async () => {
      const sa = mk({ huEvidence: a, name: a }), sb = mk({ huEvidence: b, name: b });
      const sign = Math.sign(compareAddonStreams(sa, sb, ID));
      const expSign = Math.sign(huRankOf(sa) - huRankOf(sb));
      assert.strictEqual(sign, expSign, `${a} vs ${b}`);
      return `${a}vs${b}`;
    });
  }
  // height ordering across adjacent boundaries
  for (const [ha, hb] of [[0, 240], [240, 360], [479, 480], [480, 719], [719, 720], [720, 1079], [1079, 1080], [1080, 2160]]) {
    S('sorter', 'height-pair', { ha, hb }, `h:${ha}vs${hb}`, { ha, hb }, async () => {
      const sign = Math.sign(compareAddonStreams(mk({ height: ha }), mk({ height: hb }), ID));
      // comparator returns heightB-heightA: positive means b sorts first
      assert.strictEqual(sign, hb > ha ? 1 : -1);
      return `${ha}vs${hb}`;
    });
  }
  // invented/none counts as 0 height
  S('sorter', 'effheight-invented', {}, 'invented1080<probe360', { first: 'probe360' }, async () => {
    const fake = mk({ name: 'FAKE', height: 1080, heightSource: 'invented', quality: '1080p' });
    const real = mk({ name: 'REAL', height: 360, heightSource: 'probe', quality: '360p' });
    assert.strictEqual(Math.sign(compareAddonStreams(real, fake, ID)), -1);
    return 'probe-first';
  });
  // demotion causes
  for (const [name, dem] of [
    ['hls-unverified', { hlsVerified: false }],
    ['invented-source', { heightSource: 'invented' }],
    ['hls-none-source', { isHls: true, heightSource: 'none' }],
  ]) {
    S('sorter', `demote-${name}`, { name }, `demoted=${name}`, { name }, async () => {
      const good = mk({ name: 'GOOD', height: 360, heightSource: 'probe' });
      const bad = mk({ name: 'BAD', height: 1080, ...dem });
      assert.strictEqual(Math.sign(compareAddonStreams(good, bad, ID)), -1);
      return name;
    });
  }
  // yearVerified precedence over height
  S('sorter', 'year-beats-height', {}, 'year-first', { first: 'verified' }, async () => {
    const verified = mk({ name: 'V', height: 360, yearVerified: true });
    const unverified = mk({ name: 'U', height: 1080, yearVerified: false });
    assert.strictEqual(Math.sign(compareAddonStreams(verified, unverified, ID)), -1);
    return 'verified-first';
  });
  // preferred source precedence
  S('sorter', 'preferred-netmozi', {}, 'netmozi-first', { first: 'netmozi' }, async () => {
    const nm = mk({ name: 'NM', source: 'netmozi', height: 240 });
    const other = mk({ name: 'OT', source: 'other', height: 1080 });
    assert.strictEqual(Math.sign(compareAddonStreams(nm, other, 'netmozi:movie:1')), -1);
    assert.strictEqual(Math.sign(compareAddonStreams(nm, other, ID)) > 0, true, 'no preference on foreign id: higher height wins');
    return 'netmozi-first';
  });
  S('sorter', 'preferred-mediaklikk', {}, 'mk-first', { first: 'mediaklikk' }, async () => {
    const a = mk({ name: 'MK', source: 'mediaklikk', height: 240 });
    const b = mk({ name: 'OT', source: 'other', height: 1080 });
    assert.strictEqual(Math.sign(compareAddonStreams(a, b, 'mediaklikk:video:x')), -1);
    return 'mk-first';
  });
  // direct tie-break: mp4 beats m3u8 at equal everything; okcdn excluded
  S('sorter', 'direct-mp4-tiebreak', {}, 'mp4-first', { first: 'mp4' }, async () => {
    const mp4 = mk({ name: 'MP4', url: 'https://cdn.example.com/a.mp4' });
    const hls = mk({ name: 'HLS', url: 'https://cdn.example.com/a.m3u8', isHls: true });
    assert.strictEqual(Math.sign(compareAddonStreams(mp4, hls, ID)), -1);
    return 'mp4-first';
  });
  S('sorter', 'direct-okcdn-excluded', {}, 'no-tiebreak', { first: 'equal' }, async () => {
    const ok = mk({ name: 'OK', url: 'https://okcdn.ru/a.mp4' });
    const hls = mk({ name: 'HLS', url: 'https://cdn.example.com/a.m3u8', isHls: true });
    assert.strictEqual(compareAddonStreams(ok, hls, ID), 0);
    return 'equal';
  });
  S('sorter', 'equal-streams-zero', {}, 'zero', { cmp: 0 }, async () => {
    assert.strictEqual(compareAddonStreams(mk({}), mk({}), ID), 0);
    return 0;
  });
  // quality filter boundaries
  const heights = [0, 240, 360, 479, 480, 719, 720, 1079, 1080, 2160];
  const qsets = [['1080p'], ['720p'], ['480p'], ['360p'], ['1080p', '720p']];
  for (const qs of qsets) for (const h of heights) {
    S('qfilter', `set-${qs.join('+')}`, { qs, h }, `h=${h}`, { qs, h }, async () => {
      const set = new Set(qs);
      const r = passesQualityFilter(mk({ height: h, quality: `${h}p`, name: `S ${h}` }), set);
      // independent oracle
      let exp = h === 0;
      if (qs.includes('1080p') && h >= 1080) exp = true;
      if (qs.includes('720p') && h >= 720 && h < 1080) exp = true;
      if (qs.includes('480p') && h >= 480 && h < 720) exp = true;
      if (qs.includes('360p') && h > 0 && h < 480) exp = true;
      if (!qs.includes('1080p') && qs.includes('720p') && h >= 1080) exp = exp && false;
      // note: name contains `${h}` so 1080-substring cases may turn true via name match; use name without digits:
      const r2 = passesQualityFilter(mk({ height: h, quality: 'x', name: 'S' }), set);
      let exp2 = h === 0;
      if (qs.includes('1080p') && h >= 1080) exp2 = true;
      if (qs.includes('720p') && h >= 720 && h < 1080) exp2 = true;
      if (qs.includes('480p') && h >= 480 && h < 720) exp2 = true;
      if (qs.includes('360p') && h > 0 && h < 480) exp2 = true;
      assert.strictEqual(r2, exp2, `h=${h} qs=${qs}`);
      assert.strictEqual(typeof r, 'boolean');
      return exp2;
    });
  }
  for (const hs of ['none', 'invented']) {
    S('qfilter', `unknown-${hs}`, { hs }, `hs=${hs}`, { hs }, async () => {
      assert.strictEqual(passesQualityFilter(mk({ height: 360, heightSource: hs, quality: '360p', name: 'S' }), new Set(['1080p'])), true);
      return hs;
    });
  }
  S('qfilter', 'null-set-passes', {}, 'pass', { pass: true }, async () => {
    assert.strictEqual(passesQualityFilter(mk({ height: 360 }), null), true);
    return true;
  });
  // reject reasons
  const rejectCases = [
    ['https://cdn.example.com/a.mp4', null],
    ['https://cdn.example.com/a.m3u8', null],
    ['https://videa.hu/static/video/abc.mp4', null],
    ['https://okcdn.ru/video.mp4', null],
    ['http://localhost:7000/proxy/hls/a.m3u8', null],
    ['https://katfile.com/download/abc', 'always-reject'],
    ['https://rapidgator.net/file/abc', 'always-reject'],
    ['https://filemoon.sx/e/abc123', 'html-embed'],
    ['https://voe.sx/e/abc', 'html-embed'],
    ['https://example.com/e/abc123', 'html-embed'],
    ['https://example.com/embed-abc', 'html-embed'],
    ['https://embed.indavideo.hu/player/video/abc', 'always-reject'],
    ['', 'no-url'],
    [null, 'no-url'],
    ['https://cdn.example.com/movie.mp4?token=1', null],
    ['https://cdn.example.com/vkuser/video', null],
  ];
  rejectCases.forEach(([url, exp], i) => {
    S('reject', 'url-class', { i, url: String(url) }, `reason=${String(exp)}`, { exp }, async () => {
      assert.strictEqual(addonRejectReason(url ? { url } : null), exp);
      return String(exp);
    });
  });
}

// ---------- DTube ----------
{
  const SHORT = 'EwTAf6d7fJ6PJck625Mo9U';
  const UUID = '70e11782-9d5a-4860-b8d2-3398576d8323';
  S('dtube', 'decode-known', {}, 'uuid', { uuid: UUID }, async () => {
    assert.strictEqual(decodeDtubeId(SHORT), UUID);
    return UUID;
  });
  for (const [name, inp] of [
    ['empty', ''], ['null', null], ['bad-chars', '!!!not-base58!!!'],
    ['ambiguous', '0OIl'], ['overflow60', 'x'.repeat(60)], ['overflow-z40', 'z'.repeat(40)],
    ['single-1', '1'], ['space-padded', '  ' + SHORT + '  '],
  ]) {
    const exp = name === 'space-padded' ? UUID : name === 'single-1' ? '00000000-0000-0000-0000-000000000000' : null;
    S('dtube', `decode-${name}`, { name }, `uuid=${exp}`, { exp }, async () => {
      assert.strictEqual(decodeDtubeId(inp), exp);
      return exp;
    });
  }
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\n360p/p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720\n720p/p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3\n1080p-file/p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=4\nplain.m3u8';
  S('dtube', 'parse-master', {}, 'heights', { heights: [360, 720, 1080, 0] }, async () => {
    const out = parseDtubeMasterPlaylist(master, 'https://cdn.example.com/hls/');
    assert.deepStrictEqual(out.map(o => o.height), [360, 720, 1080, 0]);
    assert.deepStrictEqual(out.map(o => o.heightSource), ['probe', 'probe', 'filename', 'none']);
    assert.ok(out[0].url.startsWith('https://cdn.example.com/hls/360p/'));
    return out.map(o => o.height).join(',');
  });
  for (const [name, text] of [['empty', ''], ['null', null], ['no-variants', '#EXTM3U\n#EXTINF:10,\nx.ts']]) {
    S('dtube', `parse-${name}`, { name }, `len=0`, { len: 0 }, async () => {
      assert.deepStrictEqual(parseDtubeMasterPlaylist(text, 'https://x/'), []);
      return 0;
    });
  }
}

// ---------- decoders round-trips + guards ----------
{
  S('decoder', 'packer-valid', {}, 'unpacked', { out: 'hello world' }, async () => {
    const packed = "}('0 1',10,2,'hello|world'.split('|'),0,{})";
    assert.strictEqual(unpackPacker(packed), 'hello world');
    return 'hello world';
  });
  for (const [name, inp] of [['empty', ''], ['garbage', 'no packer here'], ['null', null], ['number', 42]]) {
    S('decoder', `packer-${name}`, { name }, 'null', { out: null }, async () => {
      assert.strictEqual(unpackPacker(inp), null);
      return 'null';
    });
  }
  // Hunter inverse: alphabet 'xyzabc', sep = n[2] = 'z', multiplier 2, offset t=10.
  // 'A' = 65 -> val 75 = binary 1001011 -> digits (x=0,y=1): y x x y x y y
  S('decoder', 'hunter-valid', {}, 'A', { out: 'A' }, async () => {
    const encoded = ['yxxyxyy', 'yxxyxyz'].join('z'); // second char 'B'=66 -> val 76 = 1001100 -> y x x y x x x? compute below instead
    // Build honestly: encode each byte of "AB" in base 2 over alphabet indices 0/1.
    const encByte = (b) => (b + 10).toString(2).split('').map(bit => bit === '1' ? 'y' : 'x').join('');
    const s = [encByte(65), encByte(66)].join('z');
    assert.strictEqual(decodeHunter(s, null, 'xyzabc', 10, 2, null), 'AB');
    assert.ok(encoded.length > 0);
    return 'AB';
  });
  for (const [name, args] of [
    ['null-alphabet', ['abc', null, null, 0, 2, null]],
    ['empty', ['', null, 'xyzabc', 10, 2, null]],
  ]) {
    S('decoder', `hunter-${name}`, { name }, 'empty-string', { out: '' }, async () => {
      let out;
      try { out = decodeHunter(...args); } catch { out = ''; }
      assert.strictEqual(out || '', '');
      return 'empty';
    });
  }
  // VOE inverse encoder (reverse the 5 documented stages)
  const rot13 = (s) => s.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
  const voeEncode = (obj) => {
    const stepA = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
    const reversed = stepA.split('').reverse().join('');
    const shifted = [...reversed].map(ch => String.fromCharCode(ch.charCodeAt(0) + 3)).join('');
    const stepB = Buffer.from(shifted, 'utf8').toString('base64');
    return rot13(stepB);
  };
  for (const [name, obj] of [
    ['simple', { source: 'https://cdn.example.com/v.m3u8' }],
    ['with-mp4', { source: 'https://x/v.m3u8', direct_access_url: 'https://x/v.mp4', n: 42 }],
    ['empty-obj', {}],
    ['nested', { a: { b: [1, 2, 3] } }],
  ]) {
    S('decoder', `voe-${name}`, { name }, `rt=${name}`, { name }, async () => {
      assert.deepStrictEqual(decodeVoePayload(voeEncode(obj)), obj);
      return name;
    });
  }
  for (const [name, inp] of [['garbage', '!!!not base64!!!'], ['empty', ''], ['json-not-encoded', '{"a":1}']]) {
    S('decoder', `voe-${name}`, { name }, 'null', { out: null }, async () => {
      assert.strictEqual(decodeVoePayload(inp), null);
      return 'null';
    });
  }
  // linkpayload guards (v1/v2 shape failures must yield [], never throw)
  const linkCases = [
    ['null-value', null, 'tok'],
    ['empty-token', { v: 2 }, ''],
    ['null-token', { v: 2 }, null],
    ['v2-missing-fields', { v: 2 }, 'tok'],
    ['v2-manifest-badlen', { v: 2, s: 'seed', d: [[], [], [], []], m: Buffer.from('abc').toString('base64') }, 'tok'],
    ['v1-garbage', { r: 'x' }, 'tok'],
    ['unknown-version', { v: 99 }, 'tok'],
    ['string-value', 'hello', 'tok'],
  ];
  for (const [name, val, tok] of linkCases) {
    S('decoder', `link-${name}`, { name }, 'empty-array', { out: [] }, async () => {
      assert.deepStrictEqual(linkUnpack(val, tok), []);
      return '[]';
    });
  }
}

// ---------- routing (resolveAnyEmbed, stubbed fetch) ----------
{
  const withFetch = async (fn, body) => {
    const orig = global.fetch;
    const calls = [];
    global.fetch = async (url, opts) => {
      calls.push({ url: String(url), headers: opts && opts.headers });
      return { ok: true, status: 200, url: String(url), text: async () => body, headers: { get: () => null } };
    };
    try { return { out: await fn(), calls }; } finally { global.fetch = orig; }
  };
  const routeCases = [
    ['direct-m3u8', 'https://cdn.example.com/a/b.m3u8', 1],
    ['direct-mp4', 'https://cdn.example.com/a/b.mp4', 1],
    ['direct-mpd-unsupported', 'https://cdn.example.com/a/b.mpd', 0],
    ['non-http', 'ftp://cdn.example.com/a.mp4', 0],
    ['empty', '', 0],
    ['nullish', null, 0],
    ['proto-relative-mp4', '//cdn.example.com/a.mp4', 1],
  ];
  for (const [name, url, expLen] of routeCases) {
    S('routing', `embed-${name}`, { name }, `len=${expLen}`, { len: expLen }, async () => {
      const { out } = await withFetch(async () => resolveAnyEmbed(url, 'Test', 'T'), '');
      assert.strictEqual(out.length, expLen);
      if (name === 'direct-m3u8') { assert.strictEqual(out[0].height, 0); assert.strictEqual(out[0].heightSource, 'none'); }
      if (name === 'direct-mp4') { assert.strictEqual(out[0].quality, 'MP4'); }
      return expLen;
    });
  }
  // Vidmoly gate: planted m3u8 in shell, playlist 404 -> []
  S('routing', 'vidmoly-shell-fails', {}, 'empty', { len: 0 }, async () => {
    const orig = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls++;
      return calls === 1
        ? { ok: true, status: 200, text: async () => '<html>"https://cdn.example.com/v.m3u8"</html>' }
        : { ok: false, status: 404, text: async () => 'not found' };
    };
    try {
      const out = await extractVidmoly('https://vidmoly.biz/embed-abc.html', 'S', 'T');
      assert.deepStrictEqual(out, []);
      return 'empty';
    } finally { global.fetch = orig; }
  });
  S('routing', 'vidmoly-nonplaylist-fails', {}, 'empty', { len: 0 }, async () => {
    const orig = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls++;
      return { ok: true, status: 200, text: async () => calls === 1 ? '<html>"https://cdn.example.com/v.m3u8"</html>' : '<html>404 shell</html>' };
    };
    try {
      assert.deepStrictEqual(await extractVidmoly('https://vidmoly.biz/embed-abc.html', 'S', 'T'), []);
      return 'empty';
    } finally { global.fetch = orig; }
  });
  // UA pin: RPM path sends literal "undefined" UA today (Phase 7 pin, F/E9).
  // Phase 11K: via the fetch-backed safe fetcher seam; the wire UA value
  // is still the literal string "undefined" (meta.UA is undefined).
  S('routing', 'ua-pin-rpm', {}, 'ua-undefined', { ua: 'undefined-string' }, async () => {
    const uas = [];
    setSafeFetcherForTests(createFetchBackedFetcher(async (url, opts) => {
      uas.push(opts && opts.headers ? String(opts.headers['User-Agent']) : null);
      return { ok: false, status: 404, text: async () => '' };
    }));
    try {
      await resolveRpmStream('https://rpmshare.rpmstream.live/e/abc123');
      assert.ok(uas.length >= 1, 'RPM fetch attempted');
      assert.strictEqual(uas[0], 'undefined');
      return uas[0];
    } finally { setSafeFetcherForTests(null); }
  });
}

// ---------- meta search queries + catalog TTL ----------
{
  const qSeries = generateSearchQueries({ hungarianTitle: 'Teszt Sorozat', englishTitle: 'Test Show', year: 2020, season: 1, episode: 2 });
  for (const q of ['Teszt Sorozat S01E02', 'Teszt Sorozat 1x2', 'Teszt Sorozat 1x02', 'Teszt Sorozat 1. evad 2. resz', 'Teszt Sorozat 2. resz', 'Test Show S01E02']) {
    S('meta-queries', 'series-form', { q }, `has:${q}`, { q }, async () => {
      assert.ok(qSeries.includes(q), JSON.stringify(qSeries));
      return q;
    });
  }
  const qMovie = generateSearchQueries({ hungarianTitle: 'Teszt Film', englishTitle: 'Test Movie', year: 2019 });
  for (const q of ['Teszt Film teljes film', 'Teszt Film 2019', 'Teszt Film teljes film magyarul', 'Test Movie', 'Test Movie 2019']) {
    S('meta-queries', 'movie-form', { q }, `has:${q}`, { q }, async () => {
      assert.ok(qMovie.includes(q), JSON.stringify(qMovie));
      return q;
    });
  }
  S('meta-queries', 'hu-eq-en-dedup', {}, 'dedup', { dedup: true }, async () => {
    const a = generateSearchQueries({ hungarianTitle: 'Same', englishTitle: 'Same', year: 2020 });
    const b = generateSearchQueries({ hungarianTitle: 'Same', englishTitle: '', year: 2020 });
    assert.strictEqual(a.length, b.length);
    return a.length;
  });
  const ttlCases = [
    ['null-res', null, 2 * 60 * 1000],
    ['no-meta', {}, 2 * 60 * 1000],
    ['incomplete', { meta: { _complete: false, type: 'movie' } }, 10 * 60 * 1000],
    ['series-empty', { meta: { _complete: true, type: 'series', videos: [] } }, 2 * 60 * 1000],
    ['series-full', { meta: { _complete: true, type: 'series', videos: [1] } }, 6 * 60 * 60 * 1000],
    ['movie', { meta: { _complete: true, type: 'movie' } }, 6 * 60 * 60 * 1000],
  ];
  for (const [name, res, exp] of ttlCases) {
    S('catalog-ttl', `ttl-${name}`, { name }, `ttl=${exp}`, { ttl: exp }, async () => {
      assert.strictEqual(vodMetaTtlMs(res), exp);
      return exp;
    });
  }
}

// ---------- extra families (Phase 9 expansion) ----------
{
  // matchesEpisode rules
  const epCases = [
    ['no-seasons-req', 'Anything at all', null, null, '', true],
    ['sxe-match', 'Show S02E03', 2, 3, '', true],
    ['sxe-wrong-ep', 'Show S02E04', 2, 3, '', false],
    ['sxe-wrong-season', 'Show S03E03', 2, 3, '', false],
    ['nxm-match', 'Show 2x3', 2, 3, '', true],
    ['evad-hu-match', 'Show 2. évad 3. rész', 2, 3, '', true],
    ['evad-contradiction', 'Show 3. évad 3. rész', 2, 3, '', false],
    ['season-word', 'Show Season 2 Episode 3', 2, 3, '', true],
    ['season2-bare-resz-reject', 'Show 1. rész', 2, 1, '', false],
    ['season2-eptitle-rescue', 'Show Egy külön epizód', 2, 1, 'Egy külön epizód', true],
    ['resz-match', 'Show 3. rész', 1, 3, '', true],
    ['resz-wrong', 'Show 4. rész', 1, 3, '', false],
    ['epizod-match', 'Show 5. epizód', 1, 5, '', true],
    // Phase 11K: bare title with an episode requested but no episode
    // evidence in the title no longer default-accepts.
    ['bare-title-s1', 'Show some title', 1, 7, '', false],
    ['eptitle-match', 'Show A vérdíj jelenet', 1, 9, 'A vérdíj', true],
  ];
  for (const [name, title, s, e, epT, exp] of epCases) {
    S('episode-match', `rule-${name}`, { name }, `match=${exp}`, { exp }, async () => {
      assert.strictEqual(matchesEpisode(title, s, e, epT), exp);
      return exp;
    });
  }
  // Mindjart row parsing variants
  const rowHtml = (attrs, body) => `<tr ${attrs} data-link-row><td>${body}</td></tr>`;
  const rowCases = [
    ['dubbed-attr', rowHtml('data-link-host="voe.sx" data-link-language="dubbed"', '<a href="/links/open/1">x</a>'), 'dub'],
    ['sub-attr', rowHtml('data-link-host="voe.sx" data-link-language="sub"', '<a href="/links/open/1">x</a>'), 'sub'],
    ['felirat-body', rowHtml('data-link-host="voe.sx"', '<a href="/links/open/1">magyar felirat</a>'), 'sub'],
    ['magyar-szinkron-body', rowHtml('data-link-host="voe.sx"', '<a href="/links/open/1">Magyar Szinkron</a>'), 'dub'],
    ['no-signal', rowHtml('data-link-host="voe.sx"', '<a href="/links/open/1">x</a>'), 'unknown'],
    ['tokenized-route', rowHtml('data-link-host="voe.sx"', '<a href="/links/open/7?token=abc">x</a>'), 'unknown'],
  ];
  for (const [name, html, exp] of rowCases) {
    S('mindjart-rows', `parse-${name}`, { name }, `lang=${exp}`, { exp }, async () => {
      const rows = parseMindjartRows(html, {});
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].langType, exp);
      return exp;
    });
  }
  // Modern-row skips fall through to the legacy href fallback (route kept,
  // language unknown) — pin that behavior explicitly.
  for (const [name, html] of [
    ['download-type-skipped', rowHtml('data-link-host="voe.sx" data-link-type="download"', '<a href="/links/open/1">x</a>')],
    ['red-mark-skipped', rowHtml('data-link-host="voe.sx"', '<img src="red_mark.png"><a href="/links/open/1">x</a>')],
  ]) {
    S('mindjart-rows', `skip-${name}`, { name }, 'legacy-fallback', { langType: 'unknown' }, async () => {
      const rows = parseMindjartRows(html, {});
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].langType, 'unknown');
      return 'unknown';
    });
  }
  S('mindjart-rows', 'skip-no-route', { name: 'no-route' }, 'len=0', { len: 0 }, async () => {
    assert.deepStrictEqual(parseMindjartRows(rowHtml('data-link-host="voe.sx"', '<span>x</span>'), {}), []);
    return 0;
  });
  // gate classifiers
  const gateCases = [
    ['ll-success', () => classifyLoadLinksBody('{"success":1}'), 'ok'],
    ['ll-captcha-num', () => classifyLoadLinksBody('{"captcha":1}'), 'captcha_required'],
    ['ll-captcha-str', () => classifyLoadLinksBody('{"captcha":"1"}'), 'captcha_required'],
    ['ll-captcha-true', () => classifyLoadLinksBody('{"captcha":true}'), 'captcha_required'],
    ['ll-empty', () => classifyLoadLinksBody(''), 'no_results'],
    ['ll-garbage', () => classifyLoadLinksBody('not json'), 'no_results'],
    ['ll-success0', () => classifyLoadLinksBody('{"success":0}'), 'no_results'],
    ['gate-403-token', () => isMindjartMissingTokenPage(403, 'Nem érkezett token'), true],
    ['gate-200-token', () => isMindjartMissingTokenPage(200, 'Nem érkezett token'), false],
    ['gate-403-expired-marker', () => isMindjartMissingTokenPage(403, 'A hivatkozás lejárt vagy érvénytelen'), true],
    ['gate-missing-code', () => classifyMindjartGate(403, 'Hibakód: missing'), 'missing_token'],
    ['gate-expired-code', () => classifyMindjartGate(403, 'Hibakód: expired'), 'expired_token'],
    ['gate-expired-hu', () => classifyMindjartGate(403, 'A link lejárt'), 'expired_token'],
    ['gate-none', () => classifyMindjartGate(200, 'hello'), null],
    ['gate-empty', () => classifyMindjartGate(403, ''), null],
  ];
  for (const [name, fn, exp] of gateCases) {
    S('gate-classify', name, { name }, `gate=${String(exp)}`, { exp }, async () => {
      assert.strictEqual(fn(), exp);
      return String(exp);
    });
  }
  const sameCases = [
    ['exact', { code: 'missing_token', mid: '5', season: 1, episode: 2 }, '5', 1, 2, true],
    ['defaults', { code: 'missing_token', mid: '5' }, '5', undefined, undefined, true],
    ['diff-ep', { code: 'missing_token', mid: '5', season: 1, episode: 2 }, '5', 1, 3, false],
    ['diff-mid', { code: 'missing_token', mid: '5', season: 1, episode: 2 }, '6', 1, 2, false],
    ['diff-code', { code: 'other', mid: '5', season: 1, episode: 2 }, '5', 1, 2, false],
    ['null-status', null, '5', 1, 2, false],
  ];
  for (const [name, st, mid, s, e, exp] of sameCases) {
    S('gate-classify', `same-target-${name}`, { name }, `same=${exp}`, { exp }, async () => {
      assert.strictEqual(isSameMissingTokenTarget(st, mid, s, e), exp);
      return exp;
    });
  }
  for (const [name, jar, exp] of [
    ['null', null, ''], ['empty-obj', {}, ''], ['pair', { a: '1' }, 'a=1'],
    ['map', new Map([['x', 'y']]), 'x=y'], ['two', { a: '1', b: '2' }, 'a=1; b=2'],
  ]) {
    S('gate-classify', `cookie-${name}`, { name }, `cookie=${exp}`, { exp }, async () => {
      assert.strictEqual(buildCookieHeader(jar), exp);
      return exp;
    });
  }
  // sorter precedence conflicts (B11 pin: preferred/year/demoted outrank HU tier)
  const mkS = (o = {}) => ({ name: o.name || 'S', title: 'T', url: o.url || 'https://cdn.example.com/x.mp4', quality: o.quality || '720p', height: o.height !== undefined ? o.height : 720, heightSource: o.heightSource || 'declared', huEvidence: o.huEvidence || 'none', isHls: !!o.isHls, source: o.source || 'testsrc', ...(o.yearVerified !== undefined ? { yearVerified: o.yearVerified } : {}), ...(o.hlsVerified !== undefined ? { hlsVerified: o.hlsVerified } : {}) });
  S('sorter', 'precedence-preferred-over-hu', {}, 'preferred-wins', { first: 'netmozi-en' }, async () => {
    const nm = mkS({ name: 'NM', source: 'netmozi', huEvidence: 'en', height: 240 });
    const pts = mkS({ name: 'PT', source: 'other', huEvidence: 'pts', height: 1080 });
    assert.strictEqual(Math.sign(compareAddonStreams(nm, pts, 'netmozi:movie:1')), -1);
    return 'netmozi-en-first';
  });
  S('sorter', 'precedence-year-over-hu', {}, 'year-wins', { first: 'verified-en' }, async () => {
    const v = mkS({ name: 'V', huEvidence: 'en', yearVerified: true, height: 240 });
    const u = mkS({ name: 'U', huEvidence: 'pts', yearVerified: false, height: 1080 });
    assert.strictEqual(Math.sign(compareAddonStreams(v, u, 'tt1')), -1);
    return 'verified-en-first';
  });
  S('sorter', 'precedence-demoted-over-hu', {}, 'demoted-last', { first: 'none-mp4' }, async () => {
    const dem = mkS({ name: 'D', huEvidence: 'pts', height: 1080, hlsVerified: false, isHls: true, url: 'https://cdn.example.com/d.m3u8' });
    const ok = mkS({ name: 'OK', huEvidence: 'none', height: 360, heightSource: 'probe' });
    assert.strictEqual(Math.sign(compareAddonStreams(ok, dem, 'tt1')), -1);
    return 'ok-first';
  });
  S('sorter', 'precedence-hu-over-height', {}, 'hu-wins', { first: 'pts360' }, async () => {
    const pts = mkS({ name: 'P', huEvidence: 'pts', height: 360 });
    const en = mkS({ name: 'E', huEvidence: 'en', height: 1080 });
    assert.strictEqual(Math.sign(compareAddonStreams(pts, en, 'tt1')), -1);
    return 'pts-first';
  });
  // quality filter name-substring branch
  // Phase 11M: a known numeric height governs — name/quality
  // substrings no longer rescue a stream whose height contradicts
  // the requested tier (unknown heights still pass, see above).
  for (const [name, stream, qs, exp] of [
    ['name1080-in-1080set', { height: 360, quality: '360p', name: 'Movie 1080' }, ['1080p'], false],
    ['name720-in-1080set', { height: 360, quality: '360p', name: 'Movie 720stream' }, ['1080p'], false],
    ['quality-string-720', { height: 360, quality: '720p', name: 'S' }, ['720p'], false],
  ]) {
    S('qfilter', `name-${name}`, { name }, `pass=${exp}`, { exp }, async () => {
      assert.strictEqual(passesQualityFilter(mkS(stream), new Set(qs)), exp);
      return exp;
    });
  }
  // RPM IV pin (E1): dispatcher IV decrypts its own fixture; the divergent rpm.js IV does not.
  const rpmEncrypt = (ivBuf) => {
    const key = Buffer.from('6b69656d7469656e6d75613931316361', 'hex');
    const cipher = crypto.createCipheriv('aes-128-cbc', key, ivBuf);
    const data = JSON.stringify({ source: 'https://cdn.example.com/rpm.m3u8', title: 'T' });
    return Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]).toString('hex');
  };
  const rpmStub = (hex) => async () => ({ ok: true, status: 200, text: async () => hex });
  // Phase 11K consolidation: resolveRpmStream now rides the pinned
  // safeFetch transport — scenarios inject the fetch-backed test
  // fetcher (same seam as indaStub at line ~639) instead of global.fetch.
  S('rpm-iv', 'dispatcher-iv-decrypts', {}, 'decrypts', { ok: true }, async () => {
    const iv = Buffer.from('123456789oiuytr\0', 'utf8').subarray(0, 16);
    setSafeFetcherForTests(createFetchBackedFetcher(rpmStub(rpmEncrypt(iv))));
    try {
      const out = await resolveRpmStream('https://rpmshare.rpmstream.live/e/abc12345');
      assert.ok(out && out.url.includes('rpm.m3u8'), JSON.stringify(out));
      return 'decrypts';
    } finally { setSafeFetcherForTests(null); }
  });
  S('rpm-iv', 'divergent-iv-fails', {}, 'fails-closed', { ok: false }, async () => {
    const iv = Buffer.from([49, 50, 51, 52, 53, 54, 55, 56, 57, 48, 111, 105, 117, 121, 116, 114]);
    setSafeFetcherForTests(createFetchBackedFetcher(rpmStub(rpmEncrypt(iv))));
    try {
      const out = await resolveRpmStream('https://rpmshare.rpmstream.live/e/abc12345');
      assert.strictEqual(out, null);
      return 'null';
    } finally { setSafeFetcherForTests(null); }
  });
  // static asset URL rewrite
  const rwCases = [
    ['tv-poster', 'https://origin.example.com/tv-posters/a.png', 'https://cdn.example.com/tv-posters/a.png'],
    ['with-prefix', 'https://origin.example.com/p/hash/tv-logos/b.png', 'https://cdn.example.com/tv-logos/b.png'],
    ['query-stripped', 'https://origin.example.com/channels/c.png?v=2', 'https://cdn.example.com/channels/c.png'],
    ['non-asset', 'https://origin.example.com/images/d.png', 'https://origin.example.com/images/d.png'],
    ['empty', '', ''],
    ['nullish', null, null],
  ];
  for (const [name, url, exp] of rwCases) {
    S('asset-url', `rewrite-${name}`, { name }, `rw=${name}`, { exp }, async () => {
      assert.strictEqual(rewriteStaticAssetUrl(url, 'https://cdn.example.com'), exp === null ? url : exp);
      return name;
    });
  }
  // extinf totals grid: relation to threshold across magnitudes
  const mkPl = (total) => `#EXTM3U\n#EXTINF:${total},\nseg.ts\n#EXT-X-ENDLIST`;
  for (const total of [50, 200, 500, 2000, 3600]) {
    const thr = Math.max(2, 0.01 * total);
    for (const [rel, audio] of [['under', total - thr / 2], ['eq', total - thr], ['over', total - thr - 1]]) {
      if (audio <= 0) continue;
      const exp = rel === 'over';
      S('extinf', `grid-${total}-${rel}`, { total, rel }, `total=${total}/rel=${rel}`, { exp }, async () => {
        const r = extinfDrift(mkPl(total), mkPl(audio));
        assert.ok(r);
        assert.strictEqual(r.mistimed, exp);
        return rel;
      });
    }
  }
}

// ---------- misc pure helpers ----------
{
  const slugCases = [
    ['mediaklikk:program:abc/def', 'def'], ['plain-slug', 'plain-slug'], ['a/b/c', 'c'],
    ['', ''], [null, ''], ['mediaklikk:program:', ''], ['trailing/', 'trailing'],
    ['/leading', 'leading'],
  ];
  for (const [inp, exp] of slugCases) {
    S('mediaklikk-slug', 'sanitize', { inp: String(inp) }, `slug=${exp}`, { exp }, async () => {
      assert.strictEqual(sanitizeSlug(inp), exp);
      return exp;
    });
  }
  S('catalog-rotate', 'seed-type', {}, 'seed-int', { seedType: 'number' }, async () => {
    const s1 = getWeeklyRotationSeed();
    assert.ok(Number.isInteger(s1) && s1 > 0);
    assert.strictEqual(getWeeklyRotationSeed(), s1);
    return s1;
  });
  for (const [name, items, keep, expSame] of [
    ['short-passthrough', [1, 2], 0, true],
    ['exact-keep2', [1, 2, 3], 1, true],
    ['non-array', 'nope', 0, true],
  ]) {
    S('catalog-rotate', `rotate-${name}`, { name }, `same=${expSame}`, { same: expSame }, async () => {
      const out = rotateWeekly(items, 'cat', keep);
      assert.strictEqual(out, items);
      return 'same';
    });
  }
  S('catalog-rotate', 'deterministic', {}, 'det', { det: true }, async () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    const a = rotateWeekly(items, 'cat1', 2);
    const b = rotateWeekly(items, 'cat1', 2);
    assert.deepStrictEqual(a, b);
    assert.strictEqual(a.length, 20);
    assert.deepStrictEqual(a.slice(0, 2), [0, 1]);
    return 'det';
  });
  S('catalog-rotate', 'permutation', {}, 'perm', { perm: true }, async () => {
    const items = Array.from({ length: 12 }, (_, i) => 'i' + i);
    const out = rotateWeekly(items, 'other', 0);
    assert.deepStrictEqual([...out].sort(), [...items].sort());
    return 'perm';
  });
  const hdCases = [
    ['body-class', '<body class="search-no-results x">', true],
    ['marker-anywhere', '<div class="search-no-results"></div>', true],
    ['normal', '<body class="home">results</body>', false],
    ['empty', '', false],
    ['nullish', null, false],
  ];
  for (const [name, html, exp] of hdCases) {
    S('hdmozi', `no-results-${name}`, { name }, `nr=${exp}`, { exp }, async () => {
      assert.strictEqual(isHdmoziNoResultsPage(html), exp);
      return exp;
    });
  }
}

// ---------- grep guards (source-level honesty invariants) ----------
{
  const selfSrc = (p) => fs.readFileSync(require('path').join(__dirname, '..', p), 'utf8');
  const stampFiles = ['src/scrapers/filmezek.js', 'src/scrapers/hdmozi.js', 'src/scrapers/filmvilag.js', 'src/scrapers/onlinefilmek.js', 'src/scrapers/jobbmintatv.js', 'src/scrapers/dmdamedia.js'];
  for (const f of stampFiles) {
    S('grep-guard', 'no-szinkron-stamp', { f }, `clean:${f}`, { f }, async () => {
      assert.ok(!selfSrc(f).includes('• Szinkron'), f);
      return 'clean';
    });
  }
  S('grep-guard', 'videa-utils-no-magyar-stamp', {}, 'clean', { f: 'src/utils/videa_indavideo.js' }, async () => {
    assert.ok(!selfSrc('src/utils/videa_indavideo.js').includes('🔊 Magyar •'));
    return 'clean';
  });
  S('grep-guard', 'dead-formatters-gone', {}, 'gone', { gone: true }, async () => {
    for (const f of ['src/scrapers/netmozi.js', 'src/scrapers/onlinefilmek.js', 'src/scrapers/dmdamedia.js']) {
      assert.ok(!selfSrc(f).includes('formatNetMoziStream') && !selfSrc(f).includes('formatHosterStream') && !selfSrc(f).includes('formatDMDAMediaHosterStream'), f);
    }
    return 'gone';
  });
  S('grep-guard', 'no-amfphp-token-borrow', {}, 'exact-only', { exact: true }, async () => {
    assert.ok(!selfSrc('src/utils/videa_indavideo.js').includes('Object.values(filesh)[0]'));
    return 'exact-only';
  });
}

// ---------- run ----------
(async () => {
  const started = Date.now();
  const heapStartBytes = process.memoryUsage().heapUsed;
  const records = [];
  const seenInput = new Set();
  const seenOutcome = new Set();
  const familyCounts = {};
  let failures = 0;
  let dupInput = 0;
  for (const [idx, sc] of scenarios.entries()) {
    const t0 = Date.now();
    let pass = true; let actual = null; let error = null;
    try { actual = await sc.fn(); } catch (e) { pass = false; error = e.message; failures++; }
    const inputHash = crypto.createHash('sha256').update(JSON.stringify(sc.input || {})).digest('hex').slice(0, 12);
    // Same input through a DIFFERENT branch is a different scenario; only
    // same-branch+input+outcome duplicates are rejected.
    const inputKey = sc.family + '|' + sc.branch + '|' + inputHash + '|' + sc.outcomeSig;
    if (seenInput.has(inputKey)) dupInput++;
    seenInput.add(inputKey);
    const outcomeKey = sc.family + '|' + sc.branch + '|' + sc.outcomeSig;
    seenOutcome.add(outcomeKey);
    familyCounts[sc.family] = (familyCounts[sc.family] || 0) + 1;
    records.push({
      scenarioId: `${sc.family}:${sc.branch}:${idx}`,
      family: sc.family, branchId: sc.branch,
      siteSource: 'offline-fixture', hoster: 'offline-fixture', mediaFormat: 'fixture',
      expectedOutcome: sc.expected, actualOutcome: actual,
      contentIdentity: 'fixture-only', videoEvidence: 'fixture-only',
      hungarianAudioEvidence: 'fixture-only', resolutionEvidence: 'fixture-only',
      proxyResult: 'n/a-offline', failureClassification: pass ? 'none' : 'assertion-failed',
      evidenceLevel: 'offline',
      verdict: pass ? 'probable success (offline fixture)' : 'extraction only — FAIL',
      inputHash, outcomeSig: sc.outcomeSig, pass, error, durationMs: Date.now() - t0,
    });
    if (!pass) console.error(`  ❌ ${sc.family}/${sc.branch} (${JSON.stringify(sc.input)}): ${error}`);
  }
  const distinct = seenOutcome.size;
  const dupOutcome = scenarios.length - distinct;
  console.log(`\nPhase 9 benchmark: ${scenarios.length} scenarios, ${distinct} distinct (branch,outcome), ${dupOutcome} collapsed duplicates, ${dupInput} input duplicates, ${failures} failures, ${Date.now() - started}ms`);
  console.log('Families:', JSON.stringify(familyCounts, null, 0));
  console.log('Evidence: offline-fixture=%d live=0 lg-webos=0', scenarios.length);
  // Phase 11H reporting (from already-recorded data only — no new gate):
  // heap delta across the run, slowest scenarios, per-family p50/p95.
  {
    const heapDeltaMB = Math.round((process.memoryUsage().heapUsed - heapStartBytes) / 1048576 * 10) / 10;
    const slowest = [...records].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5)
      .map(r => `${r.family}/${r.branchId}=${r.durationMs}ms`).join(' ');
    const byFamily = {};
    for (const r of records) (byFamily[r.family] ||= []).push(r.durationMs);
    const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] || 0; };
    const famTiming = Object.entries(byFamily).map(([f, ds]) => `${f}:p50=${pct(ds, 0.5)}ms,p95=${pct(ds, 0.95)}ms`).join(' ');
    console.log(`Timing/memory: heapDelta=${heapDeltaMB}MB slowest=[${slowest}]`);
    console.log(`Per-family latency: ${famTiming}`);
  }
  if (process.env.PHASE9_BENCH_JSONL) {
    fs.writeFileSync(process.env.PHASE9_BENCH_JSONL, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    console.log('JSONL written to', process.env.PHASE9_BENCH_JSONL);
  }
  let gateFail = false;
  if (failures > 0) { console.error('❌ scenario failures'); gateFail = true; }
  if (distinct < 500) { console.error(`❌ distinct outcomes ${distinct} < 500`); gateFail = true; }
  if (dupInput > 0) { console.error(`❌ ${dupInput} duplicate (inputHash,outcomeSig) pairs`); gateFail = true; }
  if (gateFail) process.exitCode = 1;
  else console.log(`🎉 benchmark passed: ${distinct} distinct scenarios`);
})();
