/**
 * Regression tests for the Sorozat.cc provider and DTube resolver.
 * Pure unit tests with fixtures — no network access. Exit code 0 on success.
 */
const assert = require('node:assert');

const {
  extractDtube,
  extractVidmoly,
  extractVoe,
  decodeDtubeId,
  parseDtubeMasterPlaylist,
  resolveAnyEmbed
} = require('../src/utils/hosters');
const { extractVoeDirectStreams } = require('../src/utils/crypto_decoders');
// Phase 11G: migrated paths (Vidmoly, StreamRuby) now go through
// safeFetch; delegate its transport to this file's global-fetch stubs.
const { createFetchBackedFetcher, createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
setSafeFetcherForTests(createFetchBackedFetcher((...a) => globalThis.fetch(...a)));

const {
  normalizeLivewireSession,
  buildLivewireHeaders,
  buildTitleQueries,
  isSorozatCcSlug,
  parseSorozatCcId,
  parseDirectLinkTables,
  selectEpisodeLinks,
  normalizeSorozatCcStream,
  resolveSorozatCcEmbed,
  resolveSbotToVoeUrl,
  normalizeTitle,
  extractLivewireState,
  parseCookieHeader,
  buildLivewireBody,
  parseLivewireResponse,
  extractEmbedUrl,
  parseSeriesSearchResults,
  pickSeriesCandidate,
  extractImdbId,
  parseEpisodeRows,
  pickEpisode,
  parseLinkButtons
} = require('../src/scrapers/sorozatcc');

let passed = 0;
const asyncChecks = [];
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    console.error(`  ❌ ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}
function checkAsync(name, fn) {
  asyncChecks.push([name, fn]);
}

const S09E10_SHORT = 'EwTAf6d7fJ6PJck625Mo9U';
const S09E10_UUID = '70e11782-9d5a-4860-b8d2-3398576d8323';
const S09E10_MASTER = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360\n360p/playlist.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720\n720p/playlist.m3u8';
const S09E10_EMBED = `https://play.d.tube?v=${S09E10_SHORT}`;

console.log('DTube identifier decoding');
check('S09E10 vector decodes to the known UUID', () => {
  assert.strictEqual(decodeDtubeId(S09E10_SHORT), S09E10_UUID);
});
check('invalid identifiers are rejected without throwing', () => {
  assert.strictEqual(decodeDtubeId(''), null);
  assert.strictEqual(decodeDtubeId(null), null);
  assert.strictEqual(decodeDtubeId('!!!not-base58!!!'), null);
  assert.strictEqual(decodeDtubeId('0OIl'), null); // ambiguous chars excluded
  assert.strictEqual(decodeDtubeId('x'.repeat(60)), null); // overflow guard
});

console.log('DTube URL recognition');
checkAsync('non-DTube URLs yield no DTube streams', async () => {
  assert.deepStrictEqual(await extractDtube('https://voe.sx/e/abc123', 'S', 'T'), []);
  assert.deepStrictEqual(await extractDtube('https://example.com/x.mp4', 'S', 'T'), []);
  assert.deepStrictEqual(await extractDtube('', 'S', 'T'), []);
  assert.deepStrictEqual(await extractDtube('not a url', 'S', 'T'), []);
  assert.deepStrictEqual(await extractDtube('https://play.d.tube/', 'S', 'T'), []);
  assert.deepStrictEqual(await extractDtube('https://play.d.tube?v=!!!', 'S', 'T'), []);
});
checkAsync('resolveAnyEmbed routes play.d.tube to the DTube extractor', async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/master.m3u8')) {
      return { ok: true, text: async () => S09E10_MASTER };
    }
    if (String(url).includes('/captions')) {
      return { ok: true, json: async () => ({ captions: [{ lang: 'hu', file: 'x.vtt' }] }), text: async () => JSON.stringify({ captions: [{ lang: 'hu', file: 'x.vtt' }] }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const out = await resolveAnyEmbed(S09E10_EMBED, 'Sorozat.cc', 'Rick S09E10');
    assert.strictEqual(out.length, 2);
    assert.ok(out[0].url.includes('nas2.d.tube'), 'primary gateway first');
    assert.ok(out[0].title.includes('Magyar felirat'), 'hu subtitle advertised');
  } finally {
    global.fetch = origFetch;
  }
});

console.log('DTube master playlist handling');
check('variants parse with heights and absolute URLs', () => {
  const base = `https://nas2.d.tube/videos/${S09E10_UUID}/master.m3u8`;
  const variants = parseDtubeMasterPlaylist(S09E10_MASTER, base);
  assert.strictEqual(variants.length, 2);
  assert.deepStrictEqual(variants.map(v => v.height).sort(), [360, 720]);
  assert.ok(variants.every(v => v.url.startsWith('https://nas2.d.tube/videos/')));
});
check('malformed playlists parse to empty without throwing', () => {
  assert.deepStrictEqual(parseDtubeMasterPlaylist('', 'https://x/'), []);
  assert.deepStrictEqual(parseDtubeMasterPlaylist('#EXTM3U\n#EXT-X-VERSION:3\n', 'https://x/'), []);
  assert.deepStrictEqual(parseDtubeMasterPlaylist(null, null), []);
});
checkAsync('primary gateway success returns 720p first', async () => {
  const origFetch = global.fetch;
  const seen = [];
  global.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).includes('/master.m3u8')) return { ok: true, text: async () => S09E10_MASTER };
    return { ok: false };
  };
  try {
    const out = await extractDtube(S09E10_EMBED, 'Sorozat.cc', 'Rick S09E10');
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].height, 720);
    assert.ok(out[0].url.includes('720p/playlist.m3u8'));
    assert.strictEqual(out[1].height, 360);
    assert.ok(!seen.some(u => u.includes('nas1.d.tube')), 'fallback not needed');
    for (const s of out) {
      assert.strictEqual(s.isHls, true);
      assert.ok(s.url && s.name && s.title);
    }
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('primary failure falls back to the secondary gateway', async () => {
  const origFetch = global.fetch;
  const seen = [];
  global.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).startsWith('https://nas2.d.tube')) return { ok: false, status: 404, text: async () => '' };
    if (String(url).startsWith('https://nas1.d.tube')) return { ok: true, text: async () => S09E10_MASTER };
    return { ok: false };
  };
  try {
    const out = await extractDtube(S09E10_EMBED, 'Sorozat.cc', 'Rick S09E10');
    assert.strictEqual(out.length, 2);
    assert.ok(out[0].url.startsWith('https://nas1.d.tube/'), 'fallback gateway used');
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('total gateway failure yields no streams', async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 404, text: async () => '' });
  try {
    assert.deepStrictEqual(await extractDtube(S09E10_EMBED, 'Sorozat.cc', 'Rick'), []);
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('single-variant playlist still resolves', async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/master.m3u8')) {
      return { ok: true, text: async () => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n360p/playlist.m3u8' };
    }
    return { ok: false };
  };
  try {
    const out = await extractDtube(S09E10_EMBED, 'Sorozat.cc', 'Rick');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].height, 360);
  } finally {
    global.fetch = origFetch;
  }
});

console.log('Sorozat.cc fixtures');
const SEARCH_HTML = `<section aria-label="Sorozatok"><div class="search-mega-grid">
<a href="/sorozat/368/rick-es-morty" class="search-result-item">
<div class="search-result-cover"><img class="search-img rounded" src="https://sorozat.cc/storage/images/series/60625/abc.jpg?v=1" alt="Rick és Morty online"></div>
<div class="search-result-meta"><h6 class="mb-1">Rick és Morty</h6><p class="small mb-1">2013</p><small>9</small></div></a>
<a href="/sorozat/1699/rick-es-morty-anime" class="search-result-item">
<div class="search-result-cover"><img class="search-img rounded" src="https://sorozat.cc/storage/images/series/202282/xyz.jpg?v=1" alt="Rick és Morty: Anime online"></div>
<div class="search-result-meta"><h6 class="mb-1">Rick és Morty: Anime</h6><p class="small mb-1">2024</p><small>3.1</small></div></a>
</div></section>`;
const ROWS_HTML = `<tr id="episode-117011"><td><button wire:click="getLinks(10, 117011, 368)">Megnyitás</button></td></tr>
<tr id="episode-links-10"><td colspan="9"><table><thead><tr><th>#</th></tr></thead></table></td></tr>
<tr id="episode-111476"><td><button wire:click="getLinks(1, 111476, 368)">Megnyitás</button></td></tr>
<tr id="episode-111476-dup"><td><button wire:click="getLinks(1, 111476, 368)">dup</button></td></tr>`;
const LINKS_HTML = `<button wire:click="setIframeUrl(117011, 422652)">Lejátszás</button><button wire:click="setIframeUrl(117011, 422652)">dup</button>`;

check('series search results parse with ids, slugs and posters', () => {
  const out = parseSeriesSearchResults(SEARCH_HTML);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(out[0], {
    seriesId: '368',
    slug: 'rick-es-morty',
    title: 'Rick és Morty',
    year: '2013',
    poster: 'https://sorozat.cc/storage/images/series/60625/abc.jpg?v=1'
  });
  assert.strictEqual(out[1].seriesId, '1699');
});
check('anime spinoff never matches the bare series query', () => {
  const cands = parseSeriesSearchResults(SEARCH_HTML);
  const hit = pickSeriesCandidate(cands, [normalizeTitle('Rick és Morty'), normalizeTitle('Rick and Morty')]);
  assert.ok(hit);
  assert.strictEqual(hit.seriesId, '368');
  const animeHit = pickSeriesCandidate(cands, [normalizeTitle('Rick és Morty: Anime')]);
  assert.strictEqual(animeHit.seriesId, '1699');
  assert.strictEqual(pickSeriesCandidate(cands, [normalizeTitle('Breaking Bad')]), null);
  assert.strictEqual(pickSeriesCandidate([], [normalizeTitle('Rick')]), null);
});
check('episode rows parse and exact season/episode matching holds', () => {
  const rows = parseEpisodeRows(ROWS_HTML);
  // Nested expandable link tables must not break row identity or numbering.
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(pickEpisode(rows, 10), { ep: 10, epId: '117011', seriesId: '368' });
  assert.deepStrictEqual(pickEpisode(rows, 1), { ep: 1, epId: '111476', seriesId: '368' });
  assert.strictEqual(pickEpisode(rows, 9), null);
  assert.strictEqual(pickEpisode(rows, 'x'), null);
  assert.strictEqual(pickEpisode([], 1), null);
  assert.deepStrictEqual(parseEpisodeRows('<tr id="episode-5"><td>x</td></tr>'), []);
});
check('link buttons dedupe per episode', () => {
  assert.deepStrictEqual(parseLinkButtons(LINKS_HTML, '117011'), [{ epId: '117011', linkId: '422652' }]);
  assert.deepStrictEqual(parseLinkButtons(LINKS_HTML, '111476'), []);
});
check('IMDb cross-check extraction', () => {
  assert.strictEqual(extractImdbId('<a href="https://www.imdb.com/title/tt2861424/">x</a>'), 'tt2861424');
  assert.strictEqual(extractImdbId('<html>no link</html>'), null);
});
checkAsync('missing episode and source inputs fail closed', async () => {
  assert.deepStrictEqual(await resolveSorozatCcEmbed('', 'Ep', null), []);
  assert.deepStrictEqual(await resolveSorozatCcEmbed(null, 'Ep', null), []);
  assert.strictEqual(extractEmbedUrl(''), '');
  assert.strictEqual(extractEmbedUrl('not-json'), '');
});
checkAsync('non-DTube embeds reuse resolveAnyEmbed without network', async () => {
  const out = await resolveSorozatCcEmbed('https://cdn.example.com/ep10.mp4', 'Rick S09E10', null);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].url, 'https://cdn.example.com/ep10.mp4');
});

console.log('Livewire protocol helpers');
const SNAP_FIXTURE = JSON.stringify({
  data: { iframeVideo: S09E10_EMBED, embedUrl: '', links: [] },
  memo: { id: 'abc123', name: 'series.episode-links', path: 'sorozat/368/rick-es-morty/evad/9', method: 'GET', locale: 'hu' },
  checksum: 'deadbeef'
});
check('snapshot extraction finds the episode-links component', () => {
  const esc = SNAP_FIXTURE.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const html = `<div><div wire:snapshot="${esc}" wire:effects="[]"></div>` +
    `<meta name="csrf-token" content="tok123"></div>`;
  const st = extractLivewireState(html, 'series.episode-links');
  assert.ok(st);
  assert.strictEqual(st.csrf, 'tok123');
  assert.ok(st.snapshot.includes('series.episode-links'));
  assert.strictEqual(extractLivewireState(html, 'search'), null);
  assert.strictEqual(extractLivewireState('no snapshot here', 'series.episode-links'), null);
});
check('request body and response parsing round-trip', () => {
  const body = buildLivewireBody(SNAP_FIXTURE, { method: 'getLinks', params: [10, 117011, 368] });
  const parsed = JSON.parse(body);
  assert.strictEqual(parsed.components.length, 1);
  assert.strictEqual(parsed.components[0].snapshot, SNAP_FIXTURE);
  assert.deepStrictEqual(parsed.components[0].calls, [{ path: '', method: 'getLinks', params: [10, 117011, 368] }]);
  const resp = JSON.stringify({ components: [{ snapshot: SNAP_FIXTURE, effects: { html: '<button>Lejátszás</button>', returns: [null] } }] });
  const back = parseLivewireResponse(resp);
  assert.strictEqual(back.snapshot, SNAP_FIXTURE);
  assert.ok(back.html.includes('Lejátszás'));
  assert.strictEqual(parseLivewireResponse('garbage'), null);
  assert.strictEqual(parseLivewireResponse(JSON.stringify({ components: [] })), null);
});
check('embed URL prefers iframeVideo, falls back to embedUrl', () => {
  assert.strictEqual(extractEmbedUrl(SNAP_FIXTURE), S09E10_EMBED);
  assert.strictEqual(extractEmbedUrl(JSON.stringify({ data: { iframeVideo: '', embedUrl: 'https://videa.hu/x' } })), 'https://videa.hu/x');
  assert.strictEqual(extractEmbedUrl(JSON.stringify({ data: {} })), '');
});
check('cookie parsing keeps pairs and decodes the XSRF token', () => {
  const { cookie, xsrf } = parseCookieHeader('XSRF-TOKEN=TESTXSRFTOKENVALUE%3D; expires=1; Path=/; sorozatcc_session=abc123; Path=/; HttpOnly');
  assert.ok(cookie.includes('XSRF-TOKEN='));
  assert.ok(cookie.includes('sorozatcc_session=abc123'));
  assert.ok(!cookie.includes('expires') && !cookie.includes('Path'));
  assert.strictEqual(xsrf, 'TESTXSRFTOKENVALUE=');
  assert.deepStrictEqual(parseCookieHeader(''), { cookie: '', xsrf: '' });
});

console.log('Livewire session handoff (BLOCKER regression)');
const SESSION_FIXTURE = {
  snapshot: SNAP_FIXTURE,
  cookie: 'XSRF-TOKEN=abc; sorozatcc_session=def',
  xsrf: 'decoded-xsrf',
  csrf: 'csrf-123',
  pageUrl: 'https://sorozat.cc/sorozat/368/rick-es-morty/evad/9'
};
check('complete session objects are normalized and reusable', () => {
  const norm = normalizeLivewireSession(SESSION_FIXTURE);
  assert.ok(norm);
  assert.strictEqual(norm.snapshot, SNAP_FIXTURE);
  assert.strictEqual(norm.cookie, SESSION_FIXTURE.cookie);
  assert.strictEqual(norm.xsrf, 'decoded-xsrf');
  assert.strictEqual(norm.csrf, 'csrf-123');
  assert.notStrictEqual(norm, SESSION_FIXTURE, 'must be a copy, never the live object');
});
check('raw snapshot strings are rejected (old string/object mismatch)', () => {
  // The previous contract passed linksRes.snapshot (a string) where an
  // object was expected, producing snapshot-less payloads. A bare string
  // must now fail closed into a fresh-page retry instead.
  assert.strictEqual(normalizeLivewireSession(SNAP_FIXTURE), null);
  assert.strictEqual(normalizeLivewireSession(''), null);
  assert.strictEqual(normalizeLivewireSession(null), null);
  assert.strictEqual(normalizeLivewireSession([]), null);
  assert.strictEqual(normalizeLivewireSession({}), null);
  assert.strictEqual(normalizeLivewireSession({ snapshot: '' }), null);
  assert.strictEqual(normalizeLivewireSession({ snapshot: 'not-json' }), null);
});
check('session objects are never mutated (concurrent-safe sharing)', () => {
  const frozen = Object.freeze({ ...SESSION_FIXTURE });
  const a = normalizeLivewireSession(frozen);
  const b = normalizeLivewireSession(frozen);
  assert.deepStrictEqual(a, b);
  assert.strictEqual(frozen.snapshot, SNAP_FIXTURE);
  const bodyA = buildLivewireBody(a.snapshot, { method: 'setIframeUrl', params: [117011, 422652] });
  const bodyB = buildLivewireBody(b.snapshot, { method: 'setIframeUrl', params: [117011, 422653] });
  const parsedA = JSON.parse(bodyA).components[0];
  const parsedB = JSON.parse(bodyB).components[0];
  assert.strictEqual(JSON.parse(parsedA.snapshot).memo.name, 'series.episode-links');
  assert.deepStrictEqual(parsedA.calls, [{ path: '', method: 'setIframeUrl', params: [117011, 422652] }]);
  assert.deepStrictEqual(parsedB.calls, [{ path: '', method: 'setIframeUrl', params: [117011, 422653] }]);
});
check('headers carry the full session context', () => {
  const h = buildLivewireHeaders(normalizeLivewireSession(SESSION_FIXTURE), 'https://sorozat.cc/fallback');
  assert.strictEqual(h['X-CSRF-TOKEN'], 'csrf-123');
  assert.strictEqual(h['X-XSRF-TOKEN'], 'decoded-xsrf');
  assert.strictEqual(h.Cookie, SESSION_FIXTURE.cookie);
  assert.strictEqual(h.Referer, SESSION_FIXTURE.pageUrl);
  assert.strictEqual(h.Origin, 'https://sorozat.cc');
  assert.strictEqual(h['X-Livewire'], 'true');
  const bare = buildLivewireHeaders(null, 'https://sorozat.cc/p');
  assert.strictEqual(bare.Referer, 'https://sorozat.cc/p');
  assert.ok(!('Cookie' in bare) && !('X-XSRF-TOKEN' in bare) && !('X-CSRF-TOKEN' in bare));
});
check('snapshot extraction decodes numeric HTML entities', () => {
  const numEsc = SNAP_FIXTURE.replace(/"/g, '&#34;');
  const html = `<div wire:snapshot="${numEsc}" wire:effects="[]"><meta name="csrf-token" content="t"></div>`;
  const st = extractLivewireState(html, 'series.episode-links');
  assert.ok(st, 'numeric-entity snapshot must parse');
  assert.strictEqual(JSON.parse(st.snapshot).memo.name, 'series.episode-links');
});
check('imageless search results are kept with empty poster', () => {
  const html = `<section aria-label="Sorozatok"><a href="/sorozat/368/rick-es-morty"><div class="search-result-meta"><h6>Rick és Morty</h6><p>2013</p></div></a></section>`;
  const out = parseSeriesSearchResults(html);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].seriesId, '368');
  assert.strictEqual(out[0].poster, '');
});

console.log('Direct outbound-link tables');
const TABLE_FIXTURE = `
<tr id="episode-links-1" class=""><td colspan="9"><div class="table-responsive"><table class="table"><thead><tr><th>#</th><th>Megnyitás</th><th>Tárhely</th><th>Minőség</th><th>Nyelv</th><th>Jelentés</th></tr></thead><tbody>
<tr><th scope="row">1</th><td class="align-middle text-start"><a target="_blank" rel="noopener nofollow" href="https://sbot.cf/?k=MjIyMDkwMw">Megnyitás</a></td><td>sbot.cf</td><td>DVD</td><td>Magyar szinkron</td><td><button>Jelentés</button></td></tr>
<tr><th scope="row">2</th><td class="align-middle text-start"><a target="_blank" rel="noopener nofollow" href="https://vidmoly.net/embed-iuexx1v2utpb.html">Megnyitás</a></td><td>vidmoly.net</td><td>DVD</td><td>Magyar szinkron</td><td><button>Jelentés</button></td></tr>
<tr><th scope="row">3</th><td class="align-middle text-start"><a target="_blank" rel="noopener nofollow" href="https://bigwarp.pro/uu2vewdq9o7s">Megnyitás</a></td><td>bigwarp.pro</td><td>DVD</td><td>Magyar szinkron</td><td><button>Jelentés</button></td></tr>
<tr><th scope="row">4</th><td class="align-middle text-start"><a target="_blank" rel="noopener nofollow" href="https://streamruby.com/9fg3m0iuu1mx.html">Megnyitás</a></td><td>streamruby.com</td><td>DVD</td><td>Magyar szinkron</td><td><button>Jelentés</button></td></tr>
</tbody></table></div></td></tr>
<tr id="episode-links-2" class=""><td colspan="9"><div><table><tbody>
<tr><th scope="row">1</th><td><a target="_blank" href="https://example.com/other-s2e1.mp4">Megnyitás</a></td><td>example.com</td><td>HD</td><td>Feliratos</td><td><button>x</button></td></tr>
</tbody></table></div></td></tr>`;
check('direct-link tables parse rows with host, quality and language', () => {
  const out = parseDirectLinkTables(TABLE_FIXTURE);
  assert.strictEqual(out.length, 5);
  const ep1 = out.filter(r => r.ep === 1);
  assert.strictEqual(ep1.length, 4);
  assert.deepStrictEqual(ep1[1], { ep: 1, url: 'https://vidmoly.net/embed-iuexx1v2utpb.html', host: 'vidmoly.net', quality: 'DVD', lang: 'Magyar szinkron' });
  assert.strictEqual(ep1[0].host, 'sbot.cf');
  const ep2 = out.filter(r => r.ep === 2);
  assert.strictEqual(ep2.length, 1);
  assert.strictEqual(ep2[0].lang, 'Feliratos');
});
check('malformed table HTML yields nothing without throwing', () => {
  assert.deepStrictEqual(parseDirectLinkTables(''), []);
  assert.deepStrictEqual(parseDirectLinkTables(null), []);
  assert.deepStrictEqual(parseDirectLinkTables('<tr id="episode-links-x"><td>nope</td></tr>'), []);
  assert.deepStrictEqual(parseDirectLinkTables('<tr id="episode-links-1"><td><a>no href</a></td></tr>'), []);
});
check('mixed iframe and table links merge with HU-dub priority and caps', () => {
  const iframe = [{ epId: '90598', linkId: '422652' }, { epId: '90598', linkId: '422652' }];
  const table = parseDirectLinkTables(TABLE_FIXTURE);
  const merged = selectEpisodeLinks(iframe, table, 1, 10);
  // 2 iframe (1 unique) + 4 table = 5, dubbed table rows first
  assert.deepStrictEqual(merged.map(m => m.kind), ['direct', 'direct', 'direct', 'direct', 'iframe']);
  assert.strictEqual(merged.filter(m => m.kind === 'direct').length, 4);
  // cap applies across both formats
  assert.strictEqual(selectEpisodeLinks(iframe, table, 1, 2).length, 2);
  // wrong-episode tables are never mixed in
  assert.ok(!selectEpisodeLinks(iframe, table, 1, 10).some(m => m.kind === 'direct' && m.url.includes('example.com')));
  assert.strictEqual(selectEpisodeLinks(iframe, table, 2, 10).filter(m => m.kind === 'direct').length, 1);
});
check('unknown-language links are kept, foreign ones sort last', () => {
  const table = [
    { ep: 1, url: 'https://a.example.com/x.mp4', host: 'a.example.com', quality: '', lang: 'English' },
    { ep: 1, url: 'https://b.example.com/y.mp4', host: 'b.example.com', quality: '', lang: '' },
    { ep: 1, url: 'https://c.example.com/z.mp4', host: 'c.example.com', quality: 'HD', lang: 'Magyar szinkron' }
  ];
  const out = selectEpisodeLinks([], table, 1, 10);
  assert.deepStrictEqual(out.map(o => o.url), ['https://c.example.com/z.mp4', 'https://b.example.com/y.mp4', 'https://a.example.com/x.mp4']);
  const capped = selectEpisodeLinks([], table, 1, 2);
  assert.deepStrictEqual(capped.map(o => o.url), ['https://c.example.com/z.mp4', 'https://b.example.com/y.mp4']);
  const dupes = selectEpisodeLinks([], [...table, table[0]], 1, 10);
  assert.strictEqual(dupes.length, 3);
});
checkAsync('bigwarp short-circuits without any network (decoy)', async () => {
  const origFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls++; throw new Error('must not fetch'); };
  try {
    // bigwarp watch pages expose only a ~1MB ad clip as `sources`
    // (verified live) while the real episode duration is declared
    // elsewhere — it may never yield a stream or trigger fetches.
    assert.deepStrictEqual(await resolveSorozatCcEmbed('https://bigwarp.pro/uu2vewdq9o7s', 'Ep', null), []);
    assert.strictEqual(calls, 0, 'bigwarp must not trigger fetches');
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('sbot chain: row -> landing -> Hunter decode -> videoplayback -> VOE slug (Phase 11B live-verified shape)', async () => {
  // Hunter fixture encoding (inverse of decodeHunter): base-10, sep = alphabet[10] = 'A'.
  const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const encodeHunter = (s) => [...Buffer.from(s, 'utf8')].map(b => String(b).padStart(3, '0')).join('A');
  const vpUrl = 'https://streambot.click/videoplayback.php?hash=TESTHASH123456';
  const landingHtml = `<html><body><h1>27. Évad 1. Epizód</h1><script>(function(r){return decodeURIComponent(escape(r))}("${encodeHunter(vpUrl)}",0,"${ALPHABET}",0,10,0))</script></body></html>`;
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    calls.push(String(url));
    const hdrs = (obj) => ({ get: (k) => (k.toLowerCase() === 'location' ? (obj.location || null) : null) });
    if (String(url).startsWith('https://sbot.cf/')) return { status: 302, headers: hdrs({ location: 'https://streambot.click/?k=MjIyMDkwMw' }), text: async () => '' };
    if (String(url).startsWith('https://streambot.click/?k=')) return { status: 200, headers: hdrs({}), text: async () => landingHtml };
    if (String(url).startsWith('https://streambot.click/videoplayback.php')) return { status: 302, headers: hdrs({ location: 'https://voe.sx/e/testslug1234' }), text: async () => '' };
    return { status: 404, headers: hdrs({}), text: async () => 'not found' };
  };
  try {
    const voeUrl = await resolveSbotToVoeUrl('https://sbot.cf/?k=MjIyMDkwMw');
    assert.strictEqual(voeUrl, 'https://voe.sx/e/testslug1234');
    assert.strictEqual(calls.length, 3, 'chain must use exactly 3 fetches (row, landing, videoplayback)');
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('sbot chain fails closed on challenge landing and on missing hunter payload', async () => {
  const origFetch = global.fetch;
  try {
    global.fetch = async (url) => {
      const hdrs = (obj) => ({ get: (k) => (k.toLowerCase() === 'location' ? (obj.location || null) : null) });
      if (String(url).startsWith('https://sbot.cf/')) return { status: 302, headers: hdrs({ location: 'https://streambot.click/?k=x' }), text: async () => '' };
      return { status: 200, headers: hdrs({}), text: async () => '<html><body>Just a moment... captcha turnstile</body></html>' };
    };
    assert.strictEqual(await resolveSbotToVoeUrl('https://sbot.cf/?k=x'), null);
    global.fetch = async (url) => {
      const hdrs = (obj) => ({ get: (k) => (k.toLowerCase() === 'location' ? (obj.location || null) : null) });
      if (String(url).startsWith('https://sbot.cf/')) return { status: 200, headers: hdrs({}), text: async () => '<html><body><h1>no hunter here</h1></body></html>' };
      return { status: 404, headers: hdrs({}), text: async () => '' };
    };
    assert.strictEqual(await resolveSbotToVoeUrl('https://sbot.cf/?k=x'), null);
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('sbot hardening (11C): private/evil redirect hops and episode mismatch fail closed before fetching', async () => {
  const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const encodeHunter = (s) => [...Buffer.from(s, 'utf8')].map(b => String(b).padStart(3, '0')).join('A');
  const landingWith = (vpUrl, h1 = '27. Évad 1. Epizód') => `<html><body><h1>${h1}</h1><script>(function(r){return decodeURIComponent(escape(r))}("${encodeHunter(vpUrl)}",0,"${ALPHABET}",0,10,0))</script></body></html>`;
  const hdrs = (obj) => ({ get: (k) => (k.toLowerCase() === 'location' ? (obj.location || null) : null) });
  const origFetch = global.fetch;
  const calls = [];
  const stub = (handler) => async (url) => { calls.push(String(url)); return handler(String(url)); };
  try {
    // 1) row redirects to a link-local metadata IP -> must not fetch it
    calls.length = 0;
    global.fetch = stub((url) => url.startsWith('https://sbot.cf/')
      ? { status: 302, headers: hdrs({ location: 'https://169.254.169.254/latest/meta-data/' }), text: async () => '' }
      : { status: 200, headers: hdrs({}), text: async () => 'SHOULD-NOT-BE-FETCHED' });
    assert.strictEqual(await resolveSbotToVoeUrl('https://sbot.cf/?k=x'), null);
    assert.ok(!calls.some(u => u.includes('169.254')), 'private-IP landing must never be fetched: ' + calls.join(','));

    // 2) landing on an unexpected host -> null, no further fetches
    calls.length = 0;
    global.fetch = stub((url) => url.startsWith('https://sbot.cf/')
      ? { status: 302, headers: hdrs({ location: 'https://evil.example/landing' }), text: async () => '' }
      : { status: 200, headers: hdrs({}), text: async () => landingWith('https://evil.example/videoplayback.php?hash=ABC123') });
    assert.strictEqual(await resolveSbotToVoeUrl('https://sbot.cf/?k=x'), null);
    assert.strictEqual(calls.length, 1, 'evil landing must not be fetched');

    // 3) Hunter-decoded videoplayback on a different host -> never fetched
    calls.length = 0;
    global.fetch = stub((url) => {
      if (url.startsWith('https://sbot.cf/')) return { status: 302, headers: hdrs({ location: 'https://streambot.click/?k=x' }), text: async () => '' };
      if (url.startsWith('https://streambot.click/?k=')) return { status: 200, headers: hdrs({}), text: async () => landingWith('https://evil.example/videoplayback.php?hash=ABC123') };
      return { status: 200, headers: hdrs({}), text: async () => 'SHOULD-NOT-BE-FETCHED' };
    });
    assert.strictEqual(await resolveSbotToVoeUrl('https://sbot.cf/?k=x', null, 'South Park S27E1'), null);
    assert.ok(!calls.some(u => u.includes('evil.example')), 'cross-host videoplayback must never be fetched');

    // 4) videoplayback redirects to a non-VOE host -> null (handoff rejected)
    calls.length = 0;
    global.fetch = stub((url) => {
      if (url.startsWith('https://sbot.cf/')) return { status: 302, headers: hdrs({ location: 'https://streambot.click/?k=x' }), text: async () => '' };
      if (url.startsWith('https://streambot.click/?k=')) return { status: 200, headers: hdrs({}), text: async () => landingWith('https://streambot.click/videoplayback.php?hash=ABC123') };
      if (url.startsWith('https://streambot.click/videoplayback.php')) return { status: 302, headers: hdrs({ location: 'https://evil.example/e/abc12345' }), text: async () => '' };
      return { status: 200, headers: hdrs({}), text: async () => '' };
    });
    assert.strictEqual(await resolveSbotToVoeUrl('https://sbot.cf/?k=x', null, 'South Park S27E1'), null);

    // 5) episode mismatch: requested S27E2, landing h1 says S27E1 -> null before videoplayback fetch
    calls.length = 0;
    global.fetch = stub((url) => {
      if (url.startsWith('https://sbot.cf/')) return { status: 302, headers: hdrs({ location: 'https://streambot.click/?k=x' }), text: async () => '' };
      if (url.startsWith('https://streambot.click/?k=')) return { status: 200, headers: hdrs({}), text: async () => landingWith('https://streambot.click/videoplayback.php?hash=ABC123') };
      return { status: 200, headers: hdrs({}), text: async () => 'SHOULD-NOT-BE-FETCHED' };
    });
    assert.strictEqual(await resolveSbotToVoeUrl('https://sbot.cf/?k=x', null, 'South Park S27E2'), null);
    assert.ok(!calls.some(u => u.includes('videoplayback')), 'mismatched episode must fail before videoplayback fetch');

    // 6) http (non-https) entry URL -> null without fetching
    calls.length = 0;
    global.fetch = stub(() => ({ status: 200, headers: hdrs({}), text: async () => 'SHOULD-NOT-BE-FETCHED' }));
    assert.strictEqual(await resolveSbotToVoeUrl('http://sbot.cf/?k=x'), null);
    assert.strictEqual(calls.length, 0);
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('VOE 11E: no fabricated/forwarded IP-identity headers; legit headers and classic extraction intact', async () => {
  const hlsB64 = Buffer.from('https://cdn.example.com/x.m3u8').toString('base64');
  const classicPage = '<html><body>' + '<!--' + 'p'.repeat(2100) + '-->' + `<script>var c={"hls":"${hlsB64}"};</script></body></html>`;
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), headers: opts.headers || {} });
    if (opts.signal && opts.signal.aborted) throw new Error('aborted');
    return {
      status: 200, ok: true,
      headers: { get: () => null },
      body: { cancel: async () => {} },
      text: async () => classicPage,
    };
  };
  try {
    const out = await extractVoe('https://voe.sx/e/abc12345', 'VOE', 'T', '203.0.113.9');
    assert.strictEqual(out.length, 1, 'classic hls fallback must still emit');
    assert.strictEqual(out[0].isHls, true);
    assert.strictEqual(out[0].huEvidence, 'none');
    assert.strictEqual(out[0].url, 'https://cdn.example.com/x.m3u8');
    assert.strictEqual(calls.length, 1, 'padded page must not trigger mirror fetch');
    const hdrs = calls[0].headers;
    for (const k of Object.keys(hdrs)) {
      assert.ok(!/forwarded|client-ip|x-real-ip/i.test(k), `IP-identity header must not be sent: ${k}`);
    }
    assert.strictEqual(hdrs['Referer'], 'https://voe.sx/');
    assert.ok(String(hdrs['User-Agent'] || '').startsWith('Mozilla/'), 'legit UA header intact');

    // Pre-aborted signal: fail closed, no stream, no hang.
    const ac = new AbortController(); ac.abort();
    const out2 = await extractVoe('https://voe.sx/e/abc12345', 'VOE', 'T', null, ac.signal);
    assert.deepStrictEqual(out2, []);
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('VOE 11E mirror policy: JS/HTTP redirect escapes blocked before fetching, same-host JS redirect allowed', async () => {
  const hlsB64 = Buffer.from('https://cdn.example.com/x.m3u8').toString('base64');
  const classicPage = '<html><body>' + '<!--' + 'p'.repeat(2100) + '-->' + `<script>var c={"hls":"${hlsB64}"};</script></body></html>`;
  const pad = '<!--' + 'p'.repeat(2100) + '-->';
  const resp = (status, text, location = null) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => (k.toLowerCase() === 'location' ? location : null) },
    body: { cancel: async () => {} },
    text: async () => text,
  });
  const origFetch = global.fetch;
  const calls = [];
  try {
    // JS redirect to an untrusted host (Phase 11D allisonargueworker shape): never fetched.
    calls.length = 0;
    global.fetch = async (url) => {
      calls.push(String(url));
      return resp(200, `<html><body>${pad}<script>window.location.href='https://allisonargueworker.example/e/abc12345';</script></body></html>`);
    };
    assert.deepStrictEqual(await extractVoe('https://voe.sx/e/abc12345', 'VOE', 'T'), []);
    assert.ok(!calls.some(u => u.includes('allisonargueworker')), 'untrusted JS-redirect host must not be fetched: ' + calls.join(','));

    // HTTP redirect to link-local metadata IP: never fetched (mirror path may still succeed).
    calls.length = 0;
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).startsWith('https://voe.sx/')) return resp(302, '', 'https://169.254.169.254/latest/meta-data/');
      if (String(url).startsWith('https://susanexpectcare.com/')) return resp(200, classicPage);
      return resp(404, '');
    };
    const outR = await extractVoe('https://voe.sx/e/abc12345', 'VOE', 'T');
    assert.ok(!calls.some(u => u.includes('169.254')), 'private redirect hop must not be fetched');
    assert.strictEqual(outR.length, 1, 'established mirror fallback still works after blocked redirect');

    // Same-host JS redirect: allowed, second fetch returns classic page.
    calls.length = 0;
    let n = 0;
    global.fetch = async (url) => {
      calls.push(String(url)); n++;
      if (n === 1) return resp(200, `<html><body>${pad}<script>window.location.href='https://voe.sx/e/other9999';</script></body></html>`);
      return resp(200, classicPage);
    };
    const outS = await extractVoe('https://voe.sx/e/abc12345', 'VOE', 'T');
    assert.strictEqual(outS.length, 1, 'same-host JS redirect must still resolve');
    assert.strictEqual(calls.length, 2);

    // Direct impl (crypto_decoders): JS-redirect escape blocked before fetching.
    calls.length = 0;
    global.fetch = async (url) => {
      calls.push(String(url));
      return resp(200, `<html><body><script>window.location.href='https://evil.example/e/abc12345';</script></body></html>`);
    };
    assert.deepStrictEqual(await extractVoeDirectStreams('https://voe.sx/e/abc12345', 'P', 'T', 'src'), []);
    assert.ok(!calls.some(u => u.includes('evil.example')), 'direct impl must not follow untrusted JS redirect');
  } finally {
    global.fetch = origFetch;
  }
});
check('Hungarian-dub labels come only from site metadata', () => {
  const base = { url: 'https://cdn.example.com/x.mp4' };
  const tagged = normalizeSorozatCcStream(base, 'Ep 1', 'Magyar szinkron');
  assert.ok(tagged.title.includes('Magyar szinkron'), 'site-provided HU label is preserved');
  const plain = normalizeSorozatCcStream(base, 'Ep 1', '');
  assert.ok(!/magyar|szinkron/i.test(plain.title), 'no HU claim invented from a bare embed');
  const already = normalizeSorozatCcStream({ ...base, title: 'T • 🔊 Magyar • X' }, 'Ep 1', 'Magyar szinkron');
  assert.strictEqual((already.title.match(/magyar/gi) || []).length, 1, 'no duplicated HU tags');
});

console.log('Bigwarp decoy (fail-closed regression)');
const BIGWARP_DECOY_PAGE = '<html><head><title>Watch South Park S27E01 720p AMZN WEB DDP5 264 HUN ENG pcroland</title></head><body>'
  + '<script>jwplayer("vplayer").setup({sources: [{file:"https://bigwarp.pro/player/321b.mp4",label:"HD"}],'
  + 'image: "https://fs63.bigwarp.io/i/01/02201/uu2vewdq9o7s.jpg", duration: "1345.05"});</script>'
  + '</body></html>';
checkAsync('bigwarp decoy pages never yield the ad clip as a stream', async () => {
  // Genuine live page shape: episode title, episode poster/subs and a
  // 1345s episode duration — yet the sole `sources` MP4 is a ~1MB ad clip
  // (verified live: byte-identical across bare/Referer/cookie contexts).
  // The dispatcher must fail closed WITHOUT fetching, so the ad can never
  // be selected even though the page looks like a real episode.
  const origFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls++; return { ok: true, text: async () => BIGWARP_DECOY_PAGE }; };
  try {
    assert.deepStrictEqual(await resolveAnyEmbed('https://bigwarp.pro/uu2vewdq9o7s', 'Sorozat.cc', 'Ep 1'), []);
    assert.deepStrictEqual(await resolveSorozatCcEmbed('https://bigwarp.pro/uu2vewdq9o7s', 'Ep 1', null), []);
    assert.strictEqual(calls, 0, 'bigwarp must fail closed without any fetch');
  } finally {
    global.fetch = origFetch;
  }
});

console.log('Vidmoly resolver');
const VIDMOLY_DEAD_SHELL = '<html><head></head><body><h2>Sorry</h2><span>This video not found!</span></body></html>';
const VIDMOLY_LIVE_FIXTURE = '<html><body>'
  + '<script>jwplayer("v").setup({sources:[{file:"https://cdn.example.com/hls/abc123/master.m3u8"}]});</script>'
  + '</body></html>';
checkAsync('vidmoly /w/ watch urls normalize to the canonical embed host', async () => {
  const origFetch = global.fetch;
  const fetchedUrls = [];
  let calls = 0;
  global.fetch = async (url) => {
    fetchedUrls.push(String(url));
    calls++;
    // Phase 9 (E4): second fetch is the playlist verification.
    const text = calls === 1 ? VIDMOLY_LIVE_FIXTURE : '#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv.m3u8';
    return { ok: true, text: async () => text };
  };
  try {
    const out = await extractVidmoly('https://vidmoly.net/w/iuexx1v2utpb', 'Sorozat.cc', 'Ep 1');
    assert.strictEqual(fetchedUrls[0], 'https://vidmoly.biz/embed-iuexx1v2utpb.html');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].hoster, 'Vidmoly');
    assert.strictEqual(out[0].isHls, true);
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('vidmoly not-found shells fail closed without inventing streams', async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 404, text: async () => VIDMOLY_DEAD_SHELL });
  try {
    assert.deepStrictEqual(await extractVidmoly('https://vidmoly.biz/embed-dead123.html', 'S', 'T'), []);
  } finally {
    global.fetch = origFetch;
  }
  global.fetch = async () => ({ ok: true, text: async () => VIDMOLY_DEAD_SHELL });
  try {
    // A 200 shell with no media markers must still yield nothing.
    assert.deepStrictEqual(await extractVidmoly('https://vidmoly.biz/embed-dead123.html', 'S', 'T'), []);
  } finally {
    global.fetch = origFetch;
  }
});

console.log('StreamRuby resolver');
// Live-verified 2026-12-09: the embed page's first m3u8 is the episode's
// multivariant master (code-matching urlset, VOD, H.264/AAC; HU audio is an
// EXT-X-MEDIA default rendition, EN alternate). Media needs no special
// headers (bare UA 200s on fresh tokens); tokens are per-page-load (each
// load mints a new URL, older ones 403), so clients must open the URL
// promptly. Variant/audio selection is the player's job — webOS issues
// with demuxed alternate-audio HLS are client-side, not URL-selectable
// (all variants share the same AUDIO group).
checkAsync('streamruby urls route to the ruby extractor and yield HLS', async () => {
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    const media = `http://127.0.0.1:${server.address().port}/hls/test/master.m3u8`;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<html><head><title>Watch Test 720p</title></head><body>`
      + `<script>jwplayer("vplayer").setup({sources: [{file:"${media}"}]});</script></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // Phase 11G: this fixture is a real loopback HTTP server, so use the
  // loopback-seam fetcher (real transport) for its duration.
  setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));
  try {
    // Localhost URL carrying the streamruby host marker exercises the real
    // dispatcher routing plus the plain-GET m3u8 extraction; no external
    // network is touched (the fixture page is served locally).
    const { resolveExtraNetMoziHoster } = require('../src/utils/netmozi_hosters');
    const target = `http://127.0.0.1:${port}/streamruby./embed-abc123`;
    const out = await resolveExtraNetMoziHoster(target, 'Sorozat.cc', 'Ep 1');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].hoster, 'StreamRuby');
    assert.strictEqual(out[0].isHls, true);
    assert.ok(out[0].url.includes('/master.m3u8'), 'resolves the fixture playlist');
    const viaAny = await resolveAnyEmbed(target, 'Sorozat.cc', 'Ep 1');
    assert.strictEqual(viaAny.length, 1);
    assert.strictEqual(viaAny[0].hoster, 'StreamRuby');
  } finally {
    setSafeFetcherForTests(createFetchBackedFetcher((...a) => globalThis.fetch(...a)));
    server.close();
  }
});
check('title queries dedupe and preserve order', () => {
  assert.deepStrictEqual(buildTitleQueries('Rick és Morty', 'Rick and Morty'), ['Rick és Morty', 'Rick and Morty']);
  assert.deepStrictEqual(buildTitleQueries('Rick és Morty', 'Rick és Morty  '), ['Rick és Morty']);
  assert.deepStrictEqual(buildTitleQueries('', ''), []);
  assert.deepStrictEqual(buildTitleQueries('  ', null), []);
});
check('oversized base58 ids are rejected explicitly', () => {
  assert.strictEqual(decodeDtubeId('z'.repeat(40)), null);
  assert.strictEqual(decodeDtubeId(S09E10_SHORT), S09E10_UUID);
});

console.log('Provider ID scheme');
check('slugs validate strictly; titles never pass as slugs', () => {
  assert.strictEqual(isSorozatCcSlug('rick-es-morty'), true);
  assert.strictEqual(isSorozatCcSlug('a'), true);
  assert.strictEqual(isSorozatCcSlug('Rick és Morty'), false);
  assert.strictEqual(isSorozatCcSlug('Rick%20%C3%A9s%20Morty'), false);
  assert.strictEqual(isSorozatCcSlug(''), false);
  assert.strictEqual(isSorozatCcSlug(null), false);
  assert.strictEqual(isSorozatCcSlug('rick_es_morty'), false);
  assert.strictEqual(isSorozatCcSlug('rick--es'), false);
});
check('canonical series and episode ids parse with slug at a fixed position', () => {
  assert.deepStrictEqual(parseSorozatCcId('sorozatcc:series:368:rick-es-morty'), {
    seriesId: '368', slug: 'rick-es-morty', season: null, episode: null, title: ''
  });
  assert.deepStrictEqual(parseSorozatCcId('sorozatcc:series:368:rick-es-morty:9:10'), {
    seriesId: '368', slug: 'rick-es-morty', season: 9, episode: 10, title: ''
  });
  assert.deepStrictEqual(parseSorozatCcId('sorozatcc:series:368:rick-es-morty:9:10:Rick%20%C3%A9s%20Morty'), {
    seriesId: '368', slug: 'rick-es-morty', season: 9, episode: 10, title: 'Rick és Morty'
  });
});
check('legacy ids stay backward compatible; titles never become slugs', () => {
  assert.deepStrictEqual(parseSorozatCcId('sorozatcc:series:368'), {
    seriesId: '368', slug: '', season: null, episode: null, title: ''
  });
  const legacy = parseSorozatCcId('sorozatcc:series:368:9:10:Rick%20%C3%A9s%20Morty');
  assert.deepStrictEqual(legacy, {
    seriesId: '368', slug: '', season: 9, episode: 10, title: 'Rick és Morty'
  });
  const legacySeasonOnly = parseSorozatCcId('sorozatcc:series:368:9');
  assert.deepStrictEqual([legacySeasonOnly.seriesId, legacySeasonOnly.season, legacySeasonOnly.episode], ['368', 9, null]);
});
check('malformed ids fail closed', () => {
  assert.strictEqual(parseSorozatCcId(''), null);
  assert.strictEqual(parseSorozatCcId(null), null);
  assert.strictEqual(parseSorozatCcId('sorozatcc:movie:1:x'), null);
  assert.strictEqual(parseSorozatCcId('tt2861424'), null);
  assert.strictEqual(parseSorozatCcId('sorozatcc:series:'), null);
  assert.strictEqual(parseSorozatCcId('sorozatcc:series:368:Rick és Morty'), null);
  assert.strictEqual(parseSorozatCcId('sorozatcc:series:368:rick-es-morty:x:10'), null);
  assert.strictEqual(parseSorozatCcId('sorozatcc:series:368:rick-es-morty:9:x'), null);
});
check('S09E10 id round-trips through the metadata parser', () => {
  const { getMediaMeta } = require('../src/utils/meta.js');
  return (async () => {
    const m = await getMediaMeta('series', 'sorozatcc:series:368:rick-es-morty:9:10:Rick%20%C3%A9s%20Morty');
    assert.strictEqual(m.season, 9);
    assert.strictEqual(m.episode, 10);
    assert.strictEqual(m.hungarianTitle, 'Rick és Morty');
    assert.ok(String(m.imdbId).startsWith('sorozatcc:series:368:rick-es-morty:9:10:'));
    const legacy = await getMediaMeta('series', 'sorozatcc:series:368:9:10:Rick%20%C3%A9s%20Morty');
    assert.strictEqual(legacy.season, 9);
    assert.strictEqual(legacy.episode, 10);
    assert.strictEqual(legacy.hungarianTitle, 'Rick és Morty');
  })();
});
checkAsync('cached slugs resolve without network', async () => {
  const { sorozatccSlugCache, resolveSeriesSlug } = require('../src/scrapers/sorozatcc.js');
  sorozatccSlugCache.set('4242', 'cached-slug');
  const origFetch = global.fetch;
  global.fetch = async () => { throw new Error('must not fetch'); };
  try {
    assert.strictEqual(await resolveSeriesSlug('4242', ''), 'cached-slug');
    assert.strictEqual(await resolveSeriesSlug('', ''), '');
  } finally {
    global.fetch = origFetch;
    sorozatccSlugCache.delete('4242');
  }
});
checkAsync('variant-less masters resolve honestly without resolution claims', async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/master.m3u8')) {
      return { ok: true, text: async () => '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\nsegment0.ts\n' };
    }
    return { ok: false };
  };
  try {
    const out = await extractDtube(S09E10_EMBED, 'Sorozat.cc', 'Rick');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].height, 0);
    assert.strictEqual(out[0].quality, 'HLS');
    assert.ok(!out[0].name.includes('720p') && !out[0].title.includes('720p'), 'must not claim 720p');
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('subtitle probe runs concurrently and never blocks streams', async () => {
  const origFetch = global.fetch;
  const started = [];
  let releaseCaps;
  const capsGate = new Promise(resolve => { releaseCaps = resolve; });
  global.fetch = async (url) => {
    started.push(String(url));
    if (String(url).includes('/master.m3u8')) return { ok: true, text: async () => S09E10_MASTER };
    if (String(url).includes('/captions')) {
      await capsGate;
      return { ok: true, json: async () => ({ captions: [{ lang: 'hu', file: 'x.vtt' }] }), text: async () => JSON.stringify({ captions: [{ lang: 'hu', file: 'x.vtt' }] }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const p = extractDtube(S09E10_EMBED, 'Sorozat.cc', 'Rick S09E10');
    for (let i = 0; i < 200 && !started.some(u => u.includes('/captions')); i++) {
      await new Promise(r => setImmediate(r));
    }
    assert.ok(started.some(u => u.includes('/captions')), 'captions probe must start before the master resolves');
    releaseCaps();
    const out = await p;
    assert.strictEqual(out.length, 2);
    assert.ok(out[0].title.includes('Magyar felirat'));
  } finally {
    global.fetch = origFetch;
  }
});
checkAsync('captions failure still yields streams', async () => {
  const origFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/master.m3u8')) return { ok: true, text: async () => S09E10_MASTER };
    throw new Error('captions down');
  };
  try {
    const out = await extractDtube(S09E10_EMBED, 'Sorozat.cc', 'Rick S09E10');
    assert.strictEqual(out.length, 2);
    assert.ok(!out[0].title.includes('Magyar felirat'));
  } finally {
    global.fetch = origFetch;
  }
});

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (e) {
      console.error(`  ❌ ${name}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
})();
