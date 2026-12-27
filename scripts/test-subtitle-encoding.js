#!/usr/bin/env node
/**
 * Regression tests for subtitle mojibake (elvégre → elvĂ©gre family).
 *
 * Root cause (live-verified 2026-12-27): OpenSubtitles v3 Hungarian
 * entries declare the SOURCE encoding (CP1250) while their subs5
 * `/subencoding-stremio-utf8/` URLs already serve transcoded UTF-8
 * bytes (`charset=utf-8`, valid UTF-8, correct Hungarian accents).
 * Passing CP1250 through as SubEncoding makes clients that honor the
 * declaration decode UTF-8 bytes as Windows-1250 → mojibake. The
 * subtitle file itself is NOT corrupted upstream.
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
  const { getSubtitles, resolveWireSubEncoding } = require('../src/subtitles');

  const TRANSCODED = 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1955270406?senc=cp1250';
  const TRANSCODED_NO_SENC = 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1952318347';
  const PLAIN = 'https://example.com/subs/movie.srt';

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
      assert.strictEqual(out.length, 3, JSON.stringify(out));
      assert.strictEqual(out[0].id, '6690420');
      assert.strictEqual(out[0].lang, 'hun');
      assert.strictEqual(out[0].SubEncoding, 'UTF-8');
      assert.strictEqual(out[0].url, TRANSCODED);
      assert.strictEqual(out[0].movieReleaseName, 'Stranger.Things.S01E02.WEBRip');
      assert.strictEqual(out[1].SubEncoding, 'UTF-8');
      assert.strictEqual(out[2].SubEncoding, 'CP1250', 'non-transcoded URL must keep its declared encoding');
      assert.ok(out.every(s => s.lang === 'hun'));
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
