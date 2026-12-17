# Site / Source Support Matrix

> **Maintained inventory — update this file, don't restart from scratch.**
> Sites = websites Nuvio *searches/scrapes* to discover content and links.
> Hosters (services that serve the actual media) are tracked separately in
> [hoster-support-matrix.md](./hoster-support-matrix.md); which site uses which
> hoster is in [site-hoster-relationships.md](./site-hoster-relationships.md).
>
> Baseline: `main@837cdb0` (2026-12-15 multi-agent audit, Agents A/C/E/F).
> Statuses are **code/test evidence only** unless stated — no live crawl was
> run for this revision. "Verified-from-code/tests" ≠ live-verified ≠ LG playback.
> Every Tier-3 playback claim must be labelled
> *Automatically validated — LG playback unverified* unless real LG evidence
> (model, webOS version, date, episode) is recorded.

Legend: Y = code path exists · URL = episode URL constructed from meta S/E
(no site-side season discovery) · – = none.

## VOD sources

| Site/source | Search | Movie | Series | Season disc. | Episode disc. | Link extraction | Pagination | Metadata quality | Completeness/caching | Reliability (code-evidence) | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **videa.hu** (`src/scrapers/videa.js`) | `/kereses/<term>`, ≤4 queries, ≤22 cand. (`:629-662`) | Y | Y | title S/E patterns | `matchesEpisode` (`:537-588`) | RC4 `_xt` XML → MP4 (`:165-341`), `f=` fallback (`:39-154,262-283`) | None (page 1) | title/year/runtime (`:675-706`); series skips page check | extract cache 15m/80, no negative cache (`:156-192`) | Strongest shared extractor; truncating candidate caps; no paging | **Partial** |
| **indavideo.hu** (`indavideo.js`) | `/search?…sort_mode=magic`, ≤3 terms × ≤6 (`:139-167`) | Y | Y | – (title patterns) | `matchesEpisode` (`:201-203`) | AMFPHP `getVideoData` + `filesh` token → MP4 (`:28-109`) | None | runtime/title/year (`:190-209`) | extract cache 15m/80, no negative (`:24-33`) | First-token-for-any-height fallback (`:81-84`); stale-token cache risk | **Unverified-live** |
| **jobbmintatv** (`jobbmintatv.js`) | `ajax.php?keres=` `.org`+`.pro`, iso-8859-2 (`:44-71`) | Y | Y | URL `/${s}_evad/${e}_resz/` (`:123-128`) | URL-constructed | iframe → Videa/Inda/OK.ru (`:147-208`) | None | score≥40, page-check movies only (`:89-145`) | global VOD cache only | Sequential domain×term loops vs 6s race; no series page check | **Unverified-live** |
| **hdmozi** (`hdmozi.js`) | WP `?s=`, scored + slug-guess fallback (`:106-201`) | Y | Y | URL `/episodes/<slug>-<S>x<E>/` (`:93-99`) | URL-constructed; year-strip retry (`:320-338`) | DooPlayer REST/AJAX → RPM id / Videa (`:203-375,414-476`) | None | movie year ±1 hard gate (`:157-177`); series unchecked | status tracking only | Slug-guessing retained; excluded on cloud (`addon.js:488`) | **Partial** |
| **filmvilag2** (`filmvilag.js`) | POST `katalog.estranky.cz` (`:34-59`) | Y | nominal | – | – none; series skips page check (`:91-94`) | iframes → Videa/Inda/OK.ru (`:95-158`) | None | title ≤4 cand. (`:73-80`) | none local | **No episode discrimination**; hardcoded `yearVerified:true` (`:115,140,154`) | **Unverified-live** |
| **MédiaKlikk VOD** (`mediaklikk.js`) | MTVA AJAX `get_results.php` pageSize 40 (`:1207-1234`) | Y | Y | `parseSeasonEpisode` roman/frac/évad (`:1020-1053`) | episode list (`:614-836`) | player token → `.m3u8` (`:1063-1100,1279-1320`) | **None — page 1 only** (`:656-662,1211-1219`) | weak title-contains (`:1246-1277`); XFF spoof (`:1287-1291`) | programs 24h, episodes 2h + 60s neg. (`:99-107`) | Biggest completeness gap = pagination; positional episode fallback (`:736-738`); title-specific query exceptions (`:1179-1205`) | **Partial** |
| **netmozi** (`netmozi.js`) | `/?search=` SSR + classic AJAX token flow (`:888-981,2072-2143`) | Y | Y | 3 markup parsers (`:2187-2218`) | loader `data-*` + `pickLoader` (`:1718-1760`) | detail→`loadLinks`→Mindjart→hosters (`:1516-1711`) | None (best cand. only) | scored HU/EN canonical (`:75-134`) | generation invalidation on verification; bounded maps 350 | Most hardened; **synthesized episodes unflagged** (`:2222-2303`, no `complete`) | **Verified-from-code/tests** (`test-scraper-fixes.js` 69, `test-vod-cache-generation.js` 8) |
| **filmezek** (`filmezek.js`) | JSON autocomplete `searchinput.php` (`:306-337`) | Y | Y | – | title season check only (`:329-331`); no ep. page selection | `data-url`/iframe → Videa + OK.ru locked HLS (`:359-400,28-237`) | None | IMDb-in-cover or title±1y (`:321-337`) | none local | Weakest series handling; shared OK.ru impl used by 5 sites | **Unverified-live** |
| **onlinefilmek** (`onlinefilmek.js`) | DooPlay JSON API → WP fallback (`:200-264`) | Y | Y | URL `/episodes/<slug>-<S>x<E>/` blind (`:266-274`) | URL-constructed | DooPlayer v2/AJAX → Videa/Inda/OK.ru/VOE/direct (`:134-179,299-367`) | None | score≥40 (`:21-82`); page-check movies only | none local | **Bug: unimported `isTitleMatch` at `:255`** throws `ReferenceError`, swallowed (`:370-372`); dead `formatHosterStream` (`:84-132`) | **Broken-suspected (fallback path)** |
| **dmdamedia** (`dmdamedia.js`) | POST `/search` (`:176-199`) | Y | Y | URL `/<slug>/<S>.evad/<E>.resz` (`:243-251`) | URL-constructed | **Only Videa/Inda implemented** (`:292-344`); server tabs ≤3 (`:262-281`) | None | score≥50 (`:208-241`) | none local | **Bug: unimported `isTitleMatch` at `:224`**; 9/11 claimed hosters silently dropped; slow tier only, cloud-excluded | **Broken-suspected** |
| **mesefilm / MeseKincstár** (`mesefilm.js`) | `mesekincstar.tv/mesekereso/` (`:17-43`) | Y | Y | – | `matchesEpisode` (`:79-81,121-123`) | detail → Videa/Inda (`:103-177`) | None | strict title/year/runtime (`:98-129`) | none local | Header claims 2 portals, only 1 searched; Inda link ep-check missing (`:152-156`) | **Unverified-live** |
| **videakid** (`videakid.js`) | `videakid.hu/kereses/` ≤3 queries (`:36-59`) | Y | Y | – | `matchesEpisode` (`:54`) | cards → Videa RC4 MP4 (`:63-96`) | None | title+episode+runtime (`:67-77`) | shared Videa cache | Brittle title/aria adjacency regex (`:46`) | **Unverified-live** |
| **sorozatoknet** (`sorozatok_net.js`) | index `api/search.json` 6h (`:24-40`), exact/norm match; series+S+E only (`:122`) | – | Y | – (single page) | last-two-numbers heuristic (`:177-195`) | `go.php` → Hunter → `videoplayback.php` → Location hoster (`:213-239`) | None | title-only, ±2y (`:137-149`) | index 6h, page 10m/15 | Loose match, no page/runtime validation; first 4 hosters only (`:230`) | **Unverified-live** |
| **sorozatcc** (`sorozatcc.js`) | Livewire search (`:427-445`); IMDb merge on page-linked tt (`:1099-1138`) | – | Y | nav + bounded probe ≤5 past max, stops at 404 (`:1140-1293`) | `getLinks(ep,epId,sid)` rows + fallback (`:601-667`) | snapshots + direct tables, max 4/ep, HU-first (`:673-784,1001-1064`) → `resolveAnyEmbed` (`:815-833`) | n/a (season page = full enum.) | exact-norm title + year≤2 (`:452-468`); IMDb x-check (`:985-988`) | search 6h/empty 2m; season page 10m/64; slug/title 24h; explicit `complete`/`failedSeasons` (`:1292-1311`) | Best completeness model in repo; internal 7s+7s budgets exceed 6s addon race (partial-cache retry is the safety net) | **Verified-from-code/tests** (`test-sorozatcc-discovery.js` 18, `test-sorozatcc-dtube.js` 48, `test-sorozatcc-timeout.js` 7, `test-1923-regression.js` 9) |

## Live-TV sources (separate category — not VOD discovery)

| Site/source | Search | Movie/Series/Season/Episode | Link extraction | Pagination | Metadata | Completeness/caching | Status |
|---|---|---|---|---|---|---|---|
| **MédiaKlikk-live** (MTVA, in `mediaklikk.js`) | static `LIVE_CHANNELS` ×7 (`:12-97`) | n/a | `player.php?video=<id>` → m3u8, reorder wrapper (`:854-1019`) | n/a | static poster/year | live URL cache 60m/200 (`:99-101`) | **Partial (code)** |
| **onlinestream** (`onlinestream.js`, 7061 L) | static `ALL_CHANNELS`, substring search (`:6593-6614`); doc drift 112 vs 162 channels | n/a | static servers → master/variant parse, GradeTV unwrap (`:6705-6845,6926-7053`); MTVA delegated first | n/a | hardcoded `VERIFIED_CHANNEL_HEIGHTS` (`:19-60`) | 30m static / 12m dynamic-token; no-cache on failure (`:13-17`) | **Partial (code)** |

## Catalog/search surface (distinct from stream search)

User catalog search merges TMDB + Cinemeta + JobbMintATV + NetMozi + Sorozat.cc
+ local MédiaKlikk index (`src/catalog.js:283-324`); cached 1h / empty 2m.
All other scrapers are **stream-only** (reachable only via a resolved
`tt/tmdb:` id fanned out by `src/addon.js`). Only `netmozi:`, `sorozatcc:`,
`mediaklikk:` have native catalog/meta episode structures.

## Separate site reliability scores (never combined into one number)

Scores below are **code-evidence grades**, not live success rates. Live
benchmarks (Tier 1, see audit report) have not been run yet.

| Dimension | NetMozi | Sorozat.cc | Videa | MédiaKlikk VOD | Others (unverified-live) |
|---|---|---|---|---|---|
| Discovery reliability (code) | High | High | Medium | Medium (no pagination) | Unknown |
| Link-extraction reliability (code) | High (many hosters) | Medium (4-cap, unsupported-host waste) | High (own MP4) | Medium | Unknown / low where dead formatters |
| Completeness handling | Medium (synthesized eps unflagged) | High (`complete` contract) | Low (caps, no paging) | Low (page-1 only) | Low/none local |

## Known code-level defects (2026-12-15, independently re-verified)

> **Update 2026-12-15 (audit Phase 3, working tree, uncommitted):** items 1–2
> below are fixed (missing imports added; `yearVerified` now propagates
> `pageCheck.verified` in filmvilag/hdmozi/filmezek/jobbmintatv/dmdamedia/
> onlinefilmek). Items 3–5 remain open. See ecosystem-audit §6.
>
> **Phase 4–8 update (same day, uncommitted):** deadline signals now flow
> `addon -> meta.signal -> scrapers/resolvers` in the sites listed in
> ecosystem-audit §8; Sorozat.cc/NetMozi finalizers compose `huEvidence`
> (see hoster matrix). No site's discovery semantics changed this phase.
> Live probe: sorozat.cc S27/S28 season pages returned 200 (1 request each,
> budget stop before episode resolution — see audit §8).

1. `dmdamedia.js:224` and `onlinefilmek.js:255` call `isTitleMatch` without
   importing it (`videa.js:737` exports it). `node --check` passes; runtime
   throws and is swallowed by per-term catches.
2. Hardcoded `yearVerified:true` after unverified page checks in
   filmvilag/hdmozi/filmezek/jobbmintatv/dmdamedia — defeats verified-first
   sort (`addon.js:700-702`) and slow-tier trigger (`addon.js:583-585`).
3. Series paths skip `checkPageMetadata` in 6 scrapers; shared matchers are
   lenient by default (`videa.js:392,463,587`).
4. ≥9 divergent copies of `normalize()` across scrapers.
5. Dead formatters: `dmdamedia.js:29`, `onlinefilmek.js:84`,
   `netmozi.js:765` (triplicated hoster tables, zero callers).

## Candidate new sites

None found in code beyond already-handled mirrors (`jobbmintatv.pro`,
`mesekincstar.tv`). Any future candidate requires the bounded live plan in
the audit report (≤12 req/site, bogus-id control, stop-on-challenge) and
proof of usable media links before integration. **No new site is recommended
on current evidence.**

## Phase 11B live batch (2026-12-15) — first bounded live discovery

17 requests total (incl. 3 robots.txt): sorozat.cc 12 pages (cap reached),
netmozi.com 1, dmdamedia.hu 1. Journal: `data/phase11b-journal.jsonl`
(gitignored data dir; shapes only, no bodies/signed URLs).

| Site | Live evidence | Structure observed | Outbound hosters (static GET) | Status update |
|---|---|---|---|---|
| sorozat.cc | S27+S28 season pages + homepage 200 | season nav (`/evad/<n>`), 111–159 same-site links, IMDb tt0121955 link present | **none in static HTML** — episode hoster links are Livewire `getLinks` (session POST), not plain anchors; 9 of 12 requests wasted on CSS/favicon (crawler asset-skip fixed after) | Live-confirmed structure; static-crawl hoster extraction = none (by design, matches scraper architecture) |
| netmozi.com | homepage **403** on plain fetch | — (fingerprint-gated; prod uses custom TLS + cookies) | — | STOPPED, no retry/evasion. Tier recorded as fingerprint-gated |
| dmdamedia.hu | homepage 200, analyzer flags `login-wall` | 193 same-site links, evad-resz-dot pattern present | none followed (challenge-conservative stop) | STOPPED per rules; possible analyzer false-positive (nav login text) — needs human review before any follow-up |

No site is claimed supported from this batch alone. Offline evidence and
live HTTP evidence are recorded separately in phase11-progress.md.

> **Phase 11F security note (2026-12-15):** per-site outbound-request
> safety (redirects, caps, payload fetches, XFF) is inventoried in
> [scraper-security-matrix.md](./scraper-security-matrix.md). No site
> behavior/support status changed in 11F; discovery crawler transport
> migrated to the pinned safeFetch boundary.

## Phase 11H security update (2026-12-15, offline-first)

No site support status changed in 11H (no live verification performed;
offline tests only). Outbound-request safety migrations landed for:
hdmozi (search/detail/DooPlayer API, hdmozi.hu-pinned), filmvilag
(search host-pinned; article fetches pinned without allowlist),
onlinefilmek (all five fetch sites, site-host allowlisted), filmezek
(search/detail + Videa fallback; OK.ru see hoster matrix), videakid,
indavideo, mesefilm, jobb mintatv (search + candidates), catalog
JobbMintATV (search + candidates — closes the §4 blind-GET), sorozat.cc
sitemap only (Livewire/session paths unchanged by design), sorozatok.net
episode page only (go.php/Hunter legs unchanged). Details and residual
tiers: [scraper-security-matrix.md](./scraper-security-matrix.md) Phase
11H section + [phase11h-findings.md](./phase11h-findings.md). Tradeoffs
accepted offline: off-allowlist mirror/API hosts on migrated sites now
fail closed (e.g. third JobbMintATV mirrors, off-host DooPlayer APIs,
http:// player APIs); may need live re-verification before any support
claim changes.

## Phase 12 update (2026-12-17, offline + bounded live)

No site/hoster support status changed. General episode-discovery
reliability work only (see [phase12-findings.md](./phase12-findings.md)):
shared episode-evidence parser now backs videa/indavideo/mesefilm/
videakid (`matchesEpisode`) and sorozatok.net anchored parsing;
sorozatcc link attempts stop on strong final HU evidence (bounded at 10
attempts, bigwarp directs not counted), season-page cache is
completeness-classified (complete 10 min; partial/empty 60 s), and
crawl emits one entry per episode number. Bounded live checks:
Sandman S2E4 via sorozatcc (StreamRuby 1080p), Rick & Morty S1E1 via
videa (sorozatcc extraction failed there), Dune: Part Two movie path
(7 streams). LG playback remains unverified.
