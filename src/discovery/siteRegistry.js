'use strict';
/**
 * Phase 11 discovery: SITE registry (seed inventory only).
 * Sites = websites that index movies/series/episodes. A site is NEVER
 * "supported" from a homepage: proof requires a reproducible movie or
 * series example, site-side episode enumeration, extracted outbound
 * video links, and a bogus control (Agent B §6 / ecosystem-audit Tier-1).
 * Status here is code-evidence from site-support-matrix.md as audited
 * in the current working tree (matrix rows are partly stale — Agent B).
 */
const { canonicalHost } = require('./canonical');

function site(o) { return Object.assign({ aliases: [], hosterHints: [], proof: [], gaps: [], fingerprints: [], notes: '' }, o); }

const SITES = [
  site({ id: 'sorozatcc', name: 'Sorozat.cc', domains: ['sorozat.cc'], status: 'verified_from_code_tests',
    fingerprints: ['Livewire search', 'season nav + bounded probe to 404', 'getLinks episode rows', 'complete/failedSeasons contract'],
    proof: ['test-sorozatcc-discovery.js (18)', 'test-sorozatcc-dtube.js (48)'],
    evidence: [{ file: 'src/scrapers/sorozatcc.js', line: 18 }] }),
  site({ id: 'sorozatoknet', name: 'Sorozatok.net', domains: ['sorozatok.net'], status: 'unverified_live',
    fingerprints: ['api/search.json index', 'go.php -> Hunter -> videoplayback.php'],
    gaps: ['episode = last-two-numbers heuristic', 'first 4 hosters only', 'no page/runtime validation'],
    evidence: [{ file: 'src/scrapers/sorozatok_net.js', line: 28 }] }),
  site({ id: 'netmozi', name: 'NetMozi', domains: ['netmozi.com'], status: 'verified_from_code_tests',
    fingerprints: ['/?search= SSR', 'detail -> loadLinks -> Mindjart', '3 markup season parsers'],
    outbounds: ['mindjart.megnezed.com'],
    proof: ['test-scraper-fixes.js (69)', 'test-vod-cache-generation.js (8)'],
    gaps: ['synthesized/TVMaze episodes when stub <3 eps, no complete flag'],
    evidence: [{ file: 'src/scrapers/netmozi.js', line: 805 }] }),
  site({ id: 'mindjart', name: 'Mindjart (NetMozi outbound aggregator)', domains: ['mindjart.megnezed.com'], status: 'seed_only',
    fingerprints: ['/links/vv/<b64>[/<s>/<e>] route tables'],
    notes: 'Outbound aggregator seed, not a separate scraper. Relationship: netmozi -> mindjart -> hosters.',
    evidence: [{ file: 'src/scrapers/netmozi.js', line: 1034 }] }),
  site({ id: 'mediaklikk', name: 'Mediaklikk VOD', domains: ['mediaklikk.hu', 'mtva.hu'], status: 'partial_code',
    fingerprints: ['MTVA AJAX get_results.php pageSize 40', 'parseSeasonEpisode roman/frac/evad'],
    gaps: ['page 1 only (no pagination loop)', 'positional episode fallback [epNum-1]||[0]'],
    evidence: [{ file: 'src/scrapers/mediaklikk.js', line: 1207 }] }),
  site({ id: 'videa-site', name: 'Videa.hu (site role)', domains: ['videa.hu'], status: 'partial_code',
    fingerprints: ['/kereses/<term>', 'matchesEpisode title patterns'],
    dualRole: 'hoster:videa', gaps: ['no pagination', 'candidate caps'],
    evidence: [{ file: 'src/scrapers/videa.js', line: 634 }] }),
  site({ id: 'indavideo-site', name: 'Indavideo.hu (site role)', domains: ['indavideo.hu'], status: 'unverified_live',
    fingerprints: ['/search?sort_mode=magic', 'matchesEpisode'],
    dualRole: 'hoster:indavideo', gaps: ['no pagination'],
    evidence: [{ file: 'src/scrapers/indavideo.js', line: 143 }] }),
  site({ id: 'jobbmintatv', name: 'JobbMintATV', domains: ['jobbmintatv.org', 'jobbmintatv.pro'], status: 'unverified_live',
    fingerprints: ['ajax.php?keres= iso-8859-2', 'URL /<s>_evad/<e>_resz/ (blind)'],
    gaps: ['blind URL-constructed episodes', 'series skips page check'],
    evidence: [{ file: 'src/scrapers/jobbmintatv.js', line: 45 }] }),
  site({ id: 'hdmozi', name: 'HDMozi', domains: ['hdmozi.hu'], status: 'partial_code',
    fingerprints: ['WP ?s= scored + slug-guess fallback', 'DooPlayer REST/AJAX'],
    gaps: ['blind /episodes/<slug>-<S>x<E>/ URLs', 'slug guessing retained', 'cloud-excluded'],
    evidence: [{ file: 'src/scrapers/hdmozi.js', line: 13 }] }),
  site({ id: 'filmvilag2', name: 'Filmvilag2', domains: ['onlinefilmvilag2.eu'], status: 'unverified_live',
    fingerprints: ['POST katalog.estranky.cz catalog', 'iframe filters (3 hosters)'],
    gaps: ['P0: no episode discrimination (no matchesEpisode); series claim unsupported — movie-only honest claim'],
    evidence: [{ file: 'src/scrapers/filmvilag.js', line: 42 }] }),
  site({ id: 'filmezek', name: 'Filmezek', domains: ['filmezek.com'], status: 'unverified_live',
    fingerprints: ['searchinput.php autocomplete JSON', 'data-url/iframe embeds'],
    gaps: ['P0: series filter = title season-substring, no episode number'],
    evidence: [{ file: 'src/scrapers/filmezek.js', line: 309 }] }),
  site({ id: 'onlinefilmek', name: 'OnlineFilmek', domains: ['onlinefilmekingyen1.com'], status: 'unverified_live',
    fingerprints: ['DooPlay wp-json API + WP fallback', 'blind /episodes/<slug>-<S>x<E>/'],
    aliases: ['online-filmek.me (UI label, speculative mirror — unproven)'],
    gaps: ['VOE branch returns even when empty', 'blind episode URLs'],
    evidence: [{ file: 'src/scrapers/onlinefilmek.js', line: 88 }] }),
  site({ id: 'dmdamedia', name: 'DMDAmedia', domains: ['dmdamedia.hu'], status: 'unverified_live',
    fingerprints: ['POST /search', '?a= server tabs (filemoon/inda/videa...)'],
    gaps: ['tabs fetched but only Videa/Inda implemented; other tabs dropped', 'blind /<slug>/<S>.evad/<E>.resz URLs', 'cloud-excluded slow tier'],
    evidence: [{ file: 'src/scrapers/dmdamedia.js', line: 86 }] }),
  site({ id: 'mesefilm', name: 'MeseFilm / MeseKincstar', domains: ['mesekincstar.tv', 'mesefilmek.hu'], status: 'unverified_live',
    fingerprints: ['mesekereso/ search', 'matchesEpisode (Videa branch only)'],
    gaps: ['P0: Inda branch has NO episode check', 'mesefilmek.hu header-only, never fetched (speculative)'],
    evidence: [{ file: 'src/scrapers/mesefilm.js', line: 21 }] }),
  site({ id: 'videakid-site', name: 'VideoKid (site role)', domains: ['videakid.hu'], status: 'unverified_live',
    fingerprints: ['/kereses/ <=3 queries', 'card regex -> Videa RC4'],
    dualRole: 'hoster:videa (alias)', gaps: ['brittle title/aria adjacency regex'],
    evidence: [{ file: 'src/scrapers/videakid.js', line: 39 }] }),
  // --- Candidates (NOT integrated; proof required) ---
  site({ id: 'mafab', name: 'Mafab.hu (catalog candidate)', domains: ['mafab.hu'], status: 'candidate_speculative',
    fingerprints: ['/vod/top-streaming + /filmek/listak/... lists (catalogs.js)'],
    notes: 'Catalog/ranking only in repo; Turnstile bail. Value = outbound links to provider pages. NOT a proven stream site. Probe: does a title page link to a playable provider?',
    evidence: [{ file: 'src/catalogs.js', line: 255 }] }),
  site({ id: 'mesefilmek-hu', name: 'MeseFilmek.hu (speculative)', domains: ['mesefilmek.hu'], status: 'candidate_speculative',
    notes: 'Header mention only (mesefilm.js:3); zero fetch code. Probe <=3 req: resolve/redirect -> alias or drop.',
    evidence: [{ file: 'src/scrapers/mesefilm.js', line: 3 }] }),
  site({ id: 'online-filmek-me', name: 'Online-Filmek.me (speculative mirror)', domains: ['online-filmek.me'], status: 'candidate_speculative',
    notes: 'UI label only; real code domain onlinefilmekingyen1.com. Probe: redirect + DooPlay nonce parity.',
    evidence: [{ file: 'public/index.html', line: 2260 }] }),
];

const EXCLUDED_NOT_SITES = [
  { domain: 'port.hu', reason: 'EPG/metadata only (src/epg.js)' },
  { domain: 'api.themoviedb.org', reason: 'metadata API' },
  { domain: 'api.tvmaze.com', reason: 'metadata API' },
  { domain: 'onlinestream.live', reason: 'static live-TV list, not VOD discovery' },
  { domain: 'cdn.mediaklikk.org', reason: 'dead CDN reference in old scripts' },
];

function classifySiteDomain(raw) {
  let host;
  try { host = canonicalHost(new URL(raw.startsWith('//') ? 'https:' + raw : raw).href); }
  catch { host = canonicalHost(raw); }
  if (!host) return null;
  for (const s of SITES) {
    if (s.domains.some(d => host === d || host.endsWith('.' + d))) return s;
  }
  return null;
}

function getSite(id) { return SITES.find(s => s.id === id) || null; }

/** Prioritized bounded-crawl seeds (Agent B §5): order = yield priority. Live use still requires explicit operator opt-in. */
const SEED_PRIORITY = ['sorozatcc', 'netmozi', 'mindjart', 'dmdamedia', 'hdmozi', 'onlinefilmek', 'jobbmintatv', 'filmezek', 'filmvilag2', 'sorozatoknet', 'videa-site', 'indavideo-site', 'videakid-site', 'mesefilm', 'mediaklikk', 'mafab'];

module.exports = { SITES, EXCLUDED_NOT_SITES, classifySiteDomain, getSite, SEED_PRIORITY };
