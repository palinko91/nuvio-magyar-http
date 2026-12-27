#!/usr/bin/env node
/**
 * Regression tests for subtitle mojibake (elvégre → elvĂ©gre family).
 *
 * Root causes (live-verified 2026-12-27/28):
 *  1. OpenSubtitles v3 Hungarian entries declare the SOURCE encoding
 *     (CP1250) while their subs5 `/subencoding-stremio-utf8/` URLs
 *     already serve transcoded UTF-8 bytes. Passing CP1250 through as
 *     SubEncoding makes clients that honor the declaration decode
 *     UTF-8 bytes as Windows-1250 → mojibake (S1E2 shape).
 *  2. When a transcoded URL has NO `senc` parameter, the subs5
 *     transcoder guesses the source encoding and mis-detects UTF-8
 *     sources as cp1252, serving double-encoded mojibake TEXT
 *     ("GyerÃ¼nk mÃ¡r!") that no declaration can repair (S4E7 shape,
 *     tt4574334:4:7 id 9109253). Appending `senc=<declared>` makes the
 *     transcoder serve clean UTF-8 ("Gyerünk már!", verified live).
 *
 * Offline only: stubbed safeFetch transport, no network.
 */
'use strict';
const assert = require('node:assert');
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

(async () => {
  const { getSubtitles, resolveWireSubEncoding, withSourceEncodingParam } = require('../src/subtitles');

  const TRANSCODED = 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1955270406?senc=cp1250';
  const TRANSCODED_NO_SENC = 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1952318347';
  const PLAIN = 'https://example.com/subs/movie.srt';
  // Live S4E7 shape: declared UTF-8, transcoding segment, NO senc.
  const S4E7 = 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1957679566';

  check('resolveWireSubEncoding: transcoded CP1250 source declares UTF-8 (the bug)', () => {
    assert.strictEqual(resolveWireSubEncoding(TRANSCODED, 'CP1250'), 'UTF-8');
  });
  check('resolveWireSubEncoding: transcoded Unknown/CP1252 sources also declare UTF-8', () => {
    assert.strictEqual(resolveWireSubEncoding(TRANSCODED_NO_SENC, 'Unknown'), 'UTF-8');
    assert.strictEqual(resolveWireSubEncoding(TRANSCODED_NO_SENC, 'CP1252'), 'UTF-8');
    assert.strictEqual(resolveWireSubEncoding(TRANSCODED_NO_SENC, 'UTF-8'), 'UTF-8');
    assert.strictEqual(resolveWireSubEncoding(TRANSCODED_NO_SENC, undefined), 'UTF-8');
  });
  check('resolveWireSubEncoding: non-transcoded URLs pass the declaration through', () => {
    assert.strictEqual(resolveWireSubEncoding(PLAIN, 'CP1252'), 'CP1252');
    assert.strictEqual(resolveWireSubEncoding(PLAIN, 'windows-1250'), 'windows-1250');
    assert.strictEqual(resolveWireSubEncoding(PLAIN, 'UTF-8'), 'UTF-8');
  });
  check('resolveWireSubEncoding: missing/Unknown/garbage falls back to UTF-8, never throws', () => {
    assert.strictEqual(resolveWireSubEncoding(PLAIN, undefined), 'UTF-8');
    assert.strictEqual(resolveWireSubEncoding(PLAIN, ''), 'UTF-8');
    assert.strictEqual(resolveWireSubEncoding(PLAIN, 'unknown'), 'UTF-8');
    assert.strictEqual(resolveWireSubEncoding('not a url', 'CP1250'), 'CP1250');
    assert.strictEqual(resolveWireSubEncoding(null, null), 'UTF-8');
  });
  // ---------- withSourceEncodingParam (senc URL correction) ----------
  check('withSourceEncodingParam: S4E7 shape (UTF-8 declared, no senc) appends senc=utf-8', () => {
    assert.strictEqual(withSourceEncodingParam(S4E7, 'UTF-8'), `${S4E7}?senc=utf-8`);
  });
  check('withSourceEncodingParam: S1E2 shape (senc=cp1250 present) stays byte-identical', () => {
    assert.strictEqual(withSourceEncodingParam(TRANSCODED, 'CP1250'), TRANSCODED);
    assert.strictEqual(withSourceEncodingParam(TRANSCODED, 'UTF-8'), TRANSCODED);
  });
  check('withSourceEncodingParam: existing query params and fragment preserved', () => {
    assert.strictEqual(
      withSourceEncodingParam(`${TRANSCODED_NO_SENC}?foo=bar&x=1`, 'UTF-8'),
      `${TRANSCODED_NO_SENC}?foo=bar&x=1&senc=utf-8`);
    assert.strictEqual(
      withSourceEncodingParam(`${TRANSCODED_NO_SENC}?foo=bar#frag`, 'UTF-8'),
      `${TRANSCODED_NO_SENC}?foo=bar&senc=utf-8#frag`);
  });
  check('withSourceEncodingParam: never duplicates an existing senc (even empty)', () => {
    const empty = `${TRANSCODED_NO_SENC}?senc=`;
    assert.strictEqual(withSourceEncodingParam(empty, 'UTF-8'), empty);
    const once = withSourceEncodingParam(S4E7, 'UTF-8');
    assert.strictEqual(withSourceEncodingParam(once, 'UTF-8'), once);
  });
  check('withSourceEncodingParam: windows-1250/1252 aliases normalize to cp1250/cp1252', () => {
    assert.strictEqual(withSourceEncodingParam(TRANSCODED_NO_SENC, 'Windows-1250'), `${TRANSCODED_NO_SENC}?senc=cp1250`);
    assert.strictEqual(withSourceEncodingParam(TRANSCODED_NO_SENC, 'CP1250'), `${TRANSCODED_NO_SENC}?senc=cp1250`);
    assert.strictEqual(withSourceEncodingParam(TRANSCODED_NO_SENC, 'windows-1252'), `${TRANSCODED_NO_SENC}?senc=cp1252`);
    assert.strictEqual(withSourceEncodingParam(TRANSCODED_NO_SENC, 'CP1252'), `${TRANSCODED_NO_SENC}?senc=cp1252`);
    assert.strictEqual(withSourceEncodingParam(TRANSCODED_NO_SENC, 'utf8'), `${TRANSCODED_NO_SENC}?senc=utf-8`);
  });
  check('withSourceEncodingParam: Unknown/missing declarations leave URL unchanged', () => {
    assert.strictEqual(withSourceEncodingParam(S4E7, 'Unknown'), S4E7);
    assert.strictEqual(withSourceEncodingParam(S4E7, undefined), S4E7);
    assert.strictEqual(withSourceEncodingParam(S4E7, ''), S4E7);
    assert.strictEqual(withSourceEncodingParam(S4E7, 'KOI8-R'), S4E7);
  });
  check('withSourceEncodingParam: non-transcoded URLs unchanged', () => {
    assert.strictEqual(withSourceEncodingParam(PLAIN, 'UTF-8'), PLAIN);
    assert.strictEqual(withSourceEncodingParam(PLAIN, 'CP1250'), PLAIN);
  });
  check('withSourceEncodingParam: only genuine subs*.strem.io https hosts are rewritten', () => {
    const seg = '/subencoding-stremio-utf8/src-api/file/1';
    // Evil / lookalike hosts with the segment: untouched.
    assert.strictEqual(withSourceEncodingParam(`https://evil.example${seg}`, 'UTF-8'), `https://evil.example${seg}`);
    assert.strictEqual(withSourceEncodingParam(`https://subs5.strem.io.evil.example${seg}`, 'UTF-8'), `https://subs5.strem.io.evil.example${seg}`);
    assert.strictEqual(withSourceEncodingParam(`https://strem.io${seg}`, 'UTF-8'), `https://strem.io${seg}`);
    // Plaintext http on the genuine host: untouched.
    assert.strictEqual(withSourceEncodingParam(`http://subs5.strem.io${seg}`, 'UTF-8'), `http://subs5.strem.io${seg}`);
    // Trailing-dot hostname fails closed (unchanged).
    assert.strictEqual(withSourceEncodingParam(`https://subs5.strem.io.${seg}`, 'UTF-8'), `https://subs5.strem.io.${seg}`);
    // Genuine host variants still work, port preserved.
    assert.strictEqual(withSourceEncodingParam(`https://subs.strem.io${seg}`, 'UTF-8'), `https://subs.strem.io${seg}?senc=utf-8`);
    assert.strictEqual(withSourceEncodingParam(`https://subs12.strem.io:8443${seg}`, 'UTF-8'), `https://subs12.strem.io:8443${seg}?senc=utf-8`);
    // Encoded-slash path smuggling: segment not present as a real path -> untouched.
    const enc = 'https://subs5.strem.io/en%2fdownload%2fsubencoding-stremio-utf8%2ffile/1';
    assert.strictEqual(withSourceEncodingParam(enc, 'UTF-8'), enc);
  });
  check('withSourceEncodingParam: uppercase SENC= key is never duplicated', () => {
    const u = `${S4E7}?SENC=utf-8`;
    assert.strictEqual(withSourceEncodingParam(u, 'CP1250'), u);
  });
  check('resolveWireSubEncoding: non-subs5 segment URLs keep their declaration (no forced UTF-8)', () => {
    const seg = '/subencoding-stremio-utf8/src-api/file/1';
    assert.strictEqual(resolveWireSubEncoding(`https://evil.example${seg}`, 'CP1250'), 'CP1250');
    assert.strictEqual(resolveWireSubEncoding(`http://subs5.strem.io${seg}`, 'CP1250'), 'CP1250');
    assert.strictEqual(resolveWireSubEncoding(`https://subs5.strem.io${seg}`, 'CP1250'), 'UTF-8');
  });
  check('withSourceEncodingParam: malformed inputs never throw and pass through', () => {
    assert.strictEqual(withSourceEncodingParam('not a url', 'UTF-8'), 'not a url');
    assert.strictEqual(withSourceEncodingParam(null, 'UTF-8'), null);
    assert.strictEqual(withSourceEncodingParam(S4E7, null), S4E7);
  });
  check('mechanism pin: UTF-8 bytes decoded as windows-1250 mojibake, as UTF-8 clean', () => {
    const bytes = new TextEncoder().encode('elvégre, szűz');
    assert.strictEqual(new TextDecoder('utf-8').decode(bytes), 'elvégre, szűz');
    const mojibake = new TextDecoder('windows-1250').decode(bytes);
    assert.ok(mojibake.includes('Ă'), `expected Ă©-family mojibake, got ${mojibake}`);
    assert.notStrictEqual(mojibake, 'elvégre, szűz');
  });

  // ---------- getSubtitles integration (stubbed transport) ----------
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  const PUB = [{ address: '93.184.216.34', family: 4 }];
  const fakeResp = (statusCode, body) => ({
    status: statusCode, headers: {},
    stream: Readable.from([Buffer.from(String(body))]),
    destroy() { try { this.stream.destroy(); } catch {} }
  });
  const fixture = {
    subtitles: [
      { id: '6690420', lang: 'hun', url: TRANSCODED, SubEncoding: 'CP1250', movieReleaseName: 'Stranger.Things.S01E02.WEBRip' },
      { id: '2', lang: 'hu', url: TRANSCODED_NO_SENC, SubEncoding: 'Unknown' },
      { id: '9109253', lang: 'hun', url: S4E7, SubEncoding: 'UTF-8', movieReleaseName: 'Stranger.Things.S04.PART1.720p.NF.WEBRip.x264-GalaxyTV' },
      { id: '3', lang: 'hun', url: PLAIN, SubEncoding: 'CP1250', movieReleaseName: 'Plain.SRT' },
      { id: '4', lang: 'eng', url: TRANSCODED_NO_SENC, SubEncoding: 'CP1252' },
      { id: '5', lang: 'hun', url: TRANSCODED, SubEncoding: 'CP1250' }, // dup url -> dropped
      { id: '6', lang: 'hun', SubEncoding: 'CP1250' } // no url -> dropped
    ]
  };
  const fetcher = createSafeFetcher({
    dnsLookup: async () => PUB,
    transport: async () => fakeResp(200, JSON.stringify(fixture))
  });
  setSafeFetcherForTests(fetcher);
  try {
    await checkAsync('getSubtitles: transcoded hun entries declare UTF-8, plain URL keeps CP1250, fields preserved', async () => {
      const out = await getSubtitles('series', 'tt4574334:1:2');
      assert.strictEqual(out.length, 4, JSON.stringify(out));
      assert.strictEqual(out[0].id, '6690420');
      assert.strictEqual(out[0].lang, 'hun');
      assert.strictEqual(out[0].SubEncoding, 'UTF-8');
      assert.strictEqual(out[0].url, TRANSCODED, 'S1E2 URL with senc=cp1250 must stay byte-identical');
      assert.strictEqual(out[0].movieReleaseName, 'Stranger.Things.S01E02.WEBRip');
      assert.strictEqual(out[1].SubEncoding, 'UTF-8');
      assert.strictEqual(out[1].url, TRANSCODED_NO_SENC, 'Unknown declaration must not gain a senc');
      assert.strictEqual(out[3].SubEncoding, 'CP1250', 'non-transcoded URL must keep its declared encoding');
      assert.strictEqual(out[3].url, PLAIN);
      assert.ok(out.every(s => s.lang === 'hun'));
    });
    await checkAsync('getSubtitles: S4E7 shape gains senc=utf-8 and keeps UTF-8 wire declaration', async () => {
      const out = await getSubtitles('series', 'tt4574334:1:2');
      const s4 = out.find(s => s.id === '9109253');
      assert.ok(s4, JSON.stringify(out));
      assert.strictEqual(s4.url, `${S4E7}?senc=utf-8`);
      assert.strictEqual(s4.SubEncoding, 'UTF-8');
      assert.strictEqual(s4.lang, 'hun');
    });
    await checkAsync('getSubtitles: cached result keeps corrected declaration', async () => {
      const out = await getSubtitles('series', 'tt4574334:1:2');
      assert.strictEqual(out[0].SubEncoding, 'UTF-8');
    });
  } finally {
    setSafeFetcherForTests(null);
  }

  console.log(`\nsubtitle-encoding: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
})().catch(e => { console.error('FAIL - suite crashed:', e && e.stack || e); process.exitCode = 1; });
