#!/usr/bin/env node
/**
 * Regression suite for the Stranger Things S1E2 (tt4574334:1:2) investigation.
 * Offline fixtures only — no network, no session writes.
 *
 * Defects pinned here:
 *  1. episodeDiscovery: Hungarian "N. fejezet" (chapter) episode labels
 *     (Netflix HU naming, e.g. "1. évad 2. fejezet") were not recognised
 *     as episode evidence, so Videa uploads carrying that naming were
 *     rejected as no-episode-evidence.
 *  2. videa isTitleMatch: leet "@" in upload titles ("Str@nger Things")
 *     broke word matching despite explicit S01E02 evidence.
 *  3. scraper_status terminalReason: one hoster's embed-stage 403
 *     (blocked_or_auth) outranked the provider's own final
 *     extraction_failed summary, mislabelling a provider that had
 *     found the episode and tried eight dead embeds as auth-blocked.
 *  4. NetMozi: a superseded direct missing-token gate must not remain
 *     in the ALS events after loadLinks succeeds.
 *  5. HDMozi: unrelated search hits must never fall back to a guessed
 *     series slug; English/searchTitles aliases are tried in order.
 *  6. VOE mirror hop policy: live-verified established mirrors allowed
 *     (exact hosts only), unknown mirrors still blocked.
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
  // ---------- 1. fejezet episode evidence ----------
  const ed = require('../src/utils/episodeDiscovery');
  check('episodeDiscovery: "1. évad 2. fejezet" is labelled S1E2', () => {
    const ev = ed.parseEpisodeEvidence('Stranger Things 1. évad 2. fejezet (2016) - Magyar szinkronnal');
    assert.strictEqual(ev.season, 1);
    assert.strictEqual(ev.episode, 2);
    assert.strictEqual(ev.evidence, 'labelled');
    assert.strictEqual(ed.evaluateEpisodeMatch('Stranger Things 1. évad 2. fejezet (2016)', { season: 1, episode: 2 }).match, true);
  });
  check('episodeDiscovery: fejezet contradiction still rejects wrong episode', () => {
    assert.strictEqual(ed.evaluateEpisodeMatch('Stranger Things 1. évad 5. fejezet (2016)', { season: 1, episode: 2 }).match, false);
    assert.strictEqual(ed.evaluateEpisodeMatch('Stranger Things 1. évad 2. fejezet (2016)', { season: 1, episode: 5 }).match, false);
  });
  check('episodeDiscovery: unaccented "1 evad 2 fejezet" also labelled', () => {
    const ev = ed.parseEpisodeEvidence('Stranger Things 1 evad 2 fejezet');
    assert.strictEqual(ev.season, 1);
    assert.strictEqual(ev.episode, 2);
  });

  // ---------- 2. leet title matching (videa) ----------
  const { isTitleMatch } = require('../src/scrapers/videa');
  check('videa isTitleMatch: "Str@nger Things S01E02" matches "Stranger Things"', () => {
    assert.strictEqual(isTitleMatch('Stranger Things', 'Str@nger Things S01E02', '2016', true), true);
  });

  // ---------- 3. terminalReason ----------
  const status = require('../src/utils/scraper_status');
  const ev = (code, stage) => ({ code, stage });
  check('terminalReason: provider final extraction_failed outranks lone embed blocked_or_auth', () => {
    const events = [
      ev('unsupported_host', 'embed'), ev('extraction_failed', 'embed'),
      ev('invalid_media', 'media'), ev('invalid_media', 'media'), ev('invalid_media', 'media'),
      ev('blocked_or_auth', 'embed'), ev('extraction_failed', 'embed')
    ];
    assert.deepStrictEqual(status.terminalReason(events, null), { code: 'extraction_failed', stage: 'embed' });
  });
  check('terminalReason: lone embed blocked is minority, not terminal', () => {
    const events = [ev('extraction_failed', 'embed'), ev('blocked_or_auth', 'embed'), ev('invalid_media', 'media')];
    const term = status.terminalReason(events, null);
    assert.notStrictEqual(term.code, 'blocked_or_auth', JSON.stringify(term));
  });
  check('terminalReason: all embeds blocked stays blocked_or_auth', () => {
    const events = [ev('blocked_or_auth', 'embed'), ev('blocked_or_auth', 'embed'), ev('blocked_or_auth', 'embed')];
    assert.deepStrictEqual(status.terminalReason(events, null), { code: 'blocked_or_auth', stage: 'embed' });
  });
  check('terminalReason: site-stage block remains provider-level', () => {
    const events = [ev('blocked_or_auth', 'site')];
    assert.deepStrictEqual(status.terminalReason(events, null), { code: 'blocked_or_auth', stage: 'site' });
  });
  check('terminalReason: single extraction_failed unchanged (existing contract)', () => {
    assert.deepStrictEqual(status.terminalReason([ev('extraction_failed', 'embed')], 'no_links'), { code: 'extraction_failed', stage: 'embed' });
  });
  check('terminalReason: no events falls back', () => {
    assert.deepStrictEqual(status.terminalReason([], 'no_links'), { code: 'no_links', stage: 'embed' });
    assert.strictEqual(status.terminalReason([], null), null);
  });
  check('clearReasonEvents removes only the named codes', () => {
    status.runWithScraperStatus('netmozi', () => {
      status.noteReason('blocked_or_auth', 'site');
      status.noteReason('provider_request_failed', 'site');
      const ctx = status.getStatusContext();
      assert.strictEqual(status.clearReasonEvents(['blocked_or_auth', 'expired_token']), 1);
      assert.deepStrictEqual(ctx.events, [{ code: 'provider_request_failed', stage: 'site' }]);
    });
  });

  // ---------- 4. NetMozi supersede clears ALS gate events ----------
  const {
    setNetMoziStatus, getNetMoziStatus, supersedeNetMoziGate
  } = require('../src/scrapers/netmozi');
  await checkAsync('netmozi: loadLinks supersede clears blocked ALS events', async () => {
    await status.runWithScraperStatus('netmozi', async () => {
      const ctx = status.getStatusContext();
      setNetMoziStatus('missing_token', { mid: '5177', season: 1, episode: 2 });
      status.noteReason('blocked_or_auth', 'site');
      assert.strictEqual(supersedeNetMoziGate({ mid: '5177', season: 1, episode: 2 }), true);
      assert.strictEqual(getNetMoziStatus().code, 'ok');
      assert.ok(!ctx.events.some(e => e.code === 'blocked_or_auth'), JSON.stringify(ctx.events));
    });
  });

  // ---------- 5. HDMozi search behaviour (stubbed transport) ----------
  const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
  const hdmozi = require('../src/scrapers/hdmozi');
  const PUB = [{ address: '93.184.216.34', family: 4 }];
  const fakeResp = (statusCode, body) => ({
    status: statusCode, headers: {},
    stream: Readable.from([Buffer.from(String(body))]),
    destroy() { try { this.stream.destroy(); } catch {} }
  });
  const detailsBlock = (href, title, year) =>
    `<div class="details"><div class="title"><a href="${href}">${title}</a></div><span class="year">${year}</span></div></div>`;
  const noResultsPage = '<html><body class="search search-no-results"></body></html>';
  const requestedPaths = [];
  let routeBody = () => noResultsPage;
  const fetcher = createSafeFetcher({
    dnsLookup: async () => PUB,
    transport: async (args) => {
      requestedPaths.push(`${args.servername}${args.path}`);
      return fakeResp(200, routeBody(String(args.path || '')));
    }
  });
  setSafeFetcherForTests(fetcher);
  try {
    await checkAsync('hdmozi: explicit no-results page -> null + not_found, no guessed slug', async () => {
      requestedPaths.length = 0;
      routeBody = () => noResultsPage;
      hdmozi.resetHdmoziStatus();
      const url = await hdmozi.resolveHdmoziUrl({ title: 'Stranger Things', type: 'series', year: 2016 }, 1, 2, null);
      assert.strictEqual(url, null);
      assert.strictEqual(hdmozi.getHdmoziStatus().code, 'not_found');
      assert.strictEqual(requestedPaths.length, 1, 'only the search request, no detail fetch: ' + requestedPaths.join(','));
    });
    await checkAsync('hdmozi: unrelated hits (score<40) for a series -> null, never a guessed slug', async () => {
      routeBody = () => `<html><body class="search search-results">${detailsBlock('https://hdmozi.hu/movies/the-stranger/', 'The Stranger', 2024)}</body></html>`;
      hdmozi.resetHdmoziStatus();
      const url = await hdmozi.resolveHdmoziUrl({ title: 'Idegen Cim', type: 'series', year: 2016 }, 1, 2, null);
      assert.strictEqual(url, null);
      assert.strictEqual(hdmozi.getHdmoziStatus().code, 'not_found');
    });
    await checkAsync('hdmozi: EN alias tried after HU no-results, episode slug built from real hit', async () => {
      requestedPaths.length = 0;
      routeBody = (p) => {
        if (p.includes('/episodes/')) return '<html><body>episode page without player</body></html>';
        if (p.includes('Magyar')) return noResultsPage;
        return `<html><body class="search search-results">${detailsBlock('https://hdmozi.hu/tvshows/stranger-things/', 'Stranger Things', 2016)}</body></html>`;
      };
      const streams = await hdmozi.scrapeHDMozi({
        hungarianTitle: 'Magyar Cim', englishTitle: 'Stranger Things',
        searchTitles: ['Magyar Cim', 'Stranger Things'],
        type: 'series', year: '2016', season: 1, episode: 2
      });
      assert.deepStrictEqual(streams, []);
      assert.ok(requestedPaths.some(p => p.includes('Magyar')), 'HU alias searched: ' + requestedPaths.join(' | '));
      assert.ok(requestedPaths.some(p => p.includes('Stranger')), 'EN alias searched: ' + requestedPaths.join(' | '));
      assert.ok(requestedPaths.some(p => p.includes('/episodes/stranger-things-1x2')),
        'episode URL from the real series hit must be attempted: ' + requestedPaths.join(' | '));
    });
  } finally {
    setSafeFetcherForTests(null);
  }

  // ---------- 6. VOE mirror hop policy ----------
  const { voeHopAllowed } = require('../src/utils/hostMatch');
  check('voeHopAllowed: established mirrors allowed, unknown/lookalike blocked', () => {
    assert.strictEqual(voeHopAllowed('brittanytotalunder.com', 'voe.sx'), true);
    assert.strictEqual(voeHopAllowed('arianathankspecial.com', 'susanexpectcare.com'), true);
    assert.strictEqual(voeHopAllowed('susanexpectcare.com', 'voe.sx'), true);
    assert.strictEqual(voeHopAllowed('evil.example', 'voe.sx'), false);
    assert.strictEqual(voeHopAllowed('allisonargueworker.example', 'voe.sx'), false);
    assert.strictEqual(voeHopAllowed('brittanytotalunder.com.evil.com', 'voe.sx'), false);
    assert.strictEqual(voeHopAllowed('voe.sx', 'voe.sx'), true);
  });

  console.log(`\nstranger-things-s1e2-regression: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
})().catch(e => { console.error('FAIL - suite crashed:', e && e.stack || e); process.exitCode = 1; });
