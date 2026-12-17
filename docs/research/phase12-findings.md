# Phase 12 — General Episode Discovery Reliability (2026-12-17)

Baseline: `main@354d1eb` (clean tree, full `npm test` passing).
No commit/push was made (per instructions); work is uncommitted on `main`.

## Reproduction trace (tt1751634 S2E4, live, read-only)

| Stage | Evidence |
|---|---|
| Meta resolution | Cinemeta/TMDB → HU "Sandman: Az álmok fejedelme", EN "The Sandman", 2022, S2E4 correct |
| Sorozat.cc season page | HTTP 200, 12 episode rows; E4 explicit: `getLinks(4, 84066, 1229)` + `4. rész` label; page IMDb link = tt1751634 (matches) |
| getLinks(E4) | 14 direct hoster links for E4 (dub-first order), 0 iframe buttons |
| First-4 links | StreamRuby (resolves, 1080p), Vidmoly/Filemoon/Waaw/MxDrop (all fast-fail unsupported/dead live) |
| Direct scrape / addon (sorozatcc-only) | Works: 1 StreamRuby stream, ~1.9–3.9s warm/cold |
| Addon full fan-out (cold) | Works but close to budget: ~4.2–5.1s vs 6s fast race (5.2s Vercel); one transient run failed at the site stage (Livewire fetch) and succeeded on retry |

**Root cause (shared infrastructure, not Sorozat.cc parsing and not title-specific):**
episode *discovery* on Sorozat.cc was already correct. The fragility was
downstream/upstream of it:

1. **All-or-nothing link resolution vs the provider race.** The scraper
   resolved every one of the first 4 ranked links (in sequential batches)
   before returning. A slow/dead later batch could push the provider past
   the addon race budget and discard a stream already found; and links
   ranked after #4 were never attempted even when the first 4 were
   unsupported/dead (observed live: Vidmoly/Filemoon/Waaw/MxDrop fast-fail).
2. **Season-page cache poisoning.** Any HTTP 200 HTML was cached for 10
   minutes as a complete season, including marker-less partial renders;
   conversely a valid-but-marker-less page must not refetch forever.
3. **Divergent episode-numbering regexes** across title-pattern scrapers:
   resolution-shaped `NxM` (`1920x1080`) parsed as episode numbering,
   unaccented `resz/epizod/evad` labels missed, labelled-season
   contradictions hidden behind SxE tokens, season-only requests
   accepting arbitrary episode-specific titles.
4. **Abort→clean-`[]` seam.** A provider aborted mid-flight could settle
   as `ok(0)` and let the addon cache a partial aggregate at full TTL.

## Cross-site comparison (tt1751634:2:4, full fan-out, live)

| Site | Searched | Series/S/E identified | Result |
|---|---|---|---|
| sorozatcc | yes | yes / S2 / E4 explicit | 1 StreamRuby 1080p (when site fetch succeeds) |
| videa, indavideo, videakid, mesefilm | yes | no (no_links) | 0 |
| netmozi, mediaklikk, hdmozi, filmvilag2, filmezek, onlinefilmek, jobb mintatv, sorozatoknet | yes | no (no_links; netmozi sometimes timeout) | 0 |
| dmdamedia (slow tier) | yes (only when fast tier weak) | no | 0 |

No other supported site currently identifies this episode; Sorozat.cc is
the only rescuer, which is why its reliability matters. (Contrast:
tt2861424 S1E1 — Sorozat.cc extraction failed, Videa returned 6 streams.
Cross-site rescue works in the other direction through the shared matcher.)

## Changes (evidence-tied, no title/site special-casing)

- **`src/utils/episodeDiscovery.js` (new)** — shared episode-evidence model
  (`se` / `labelled` / `episode-only` / `season-only` / `none`) with
  confidence + machine-readable reasons; used by videa's `matchesEpisode`
  (consumed by videa/indavideo/mesefilm/videakid) and sorozatok.net's
  anchored parser. Resolution-shaped NxM rejected, labelled season
  contradiction beats SxE, Hungarian inflections (`évadban`, `részek`)
  and unaccented variants accepted, season-only requests reject
  episode-specific titles. Row normalizer: dedupe by site epId, conflicts
  surfaced, unknown never promoted to explicit.
- **`src/scrapers/sorozatcc.js`**
  - Batched link attempts (`resolveLinkTargetsInBatches`): stop only when
    a *finalized* stream has strong HU evidence (pts/inband/rendition/row)
    at acceptable height; otherwise keep trying up to 10 attempts. Direct
    bigwarp links dropped before consuming attempts. Dedupe keeps the
    best-evidence instance per URL. Abort mid-batch keeps settled siblings.
  - Abort propagates as a throw so the addon marks the aggregate partial
    (short TTL) instead of caching a timed-out provider as complete.
  - Season-page cache: evidence-carrying pages 10 min; marker-less 200s
    evict prior snapshots and cache only 60s.
  - One bounded fresh refetch when the parsed page lacks the requested
    episode (covers truncated renders, not just zero-row pages).
  - Crawl emits one catalog entry per episode number; unaccented fallback
    labels (`4 resz`) parse.
  - Stage diagnostics via the closed `scraper_status` allowlist
    (`no_episode`/`no_links`/`provider_request_failed`/`extraction_failed`/
    `unsupported_host`/`timeout` at `site`/`embed`/`provider_race`), with
    search-failure distinguished from no-match. Search now receives the
    request signal.
  - Injectable test seams (`__testSeams`) used only by offline tests.
- **`src/scrapers/videa.js` / `sorozatok_net.js`** — delegate to the shared
  parser (public shapes unchanged).
- **`scripts/test-phase12-episode-discovery.js`** — 56 offline checks over
  three synthetic site structures + integration seams.
- **`package.json`** — Phase 12 suite added to `npm test`.

Site/hoster support status is unchanged: no hoster gained/lost support on
this evidence (Vidmoly/Filemoon/Waaw/MxDrop failing for the traced E4 links
is recorded here, not as a matrix change). See site-support-matrix.md
Phase 12 note.

## Verification

- Baseline and final: full `npm test` exit 0 (incl. Phase 12 suite and soak).
- Live (bounded, fresh processes): Sandman S2E4 ✅ 1× StreamRuby 1080p
  (~5.1s cold full fan-out); Rick & Morty S1E1 ✅ via Videa (6 streams,
  Sorozat.cc extraction failed — cross-site rescue); Dune: Part Two movie
  ✅ 7 streams (no movie-path regression). One transient Sorozat.cc
  site-stage failure was observed and succeeded on retry — site fetch
  flakiness remains (see limitations).
- Adversarial review: 5 independent read-only agents (identity, site
  parsing, fan-out/cache, hoster boundary, tests). Material findings
  (evidence-blind early stop, abort→complete caching, labelled-season
  contradiction, cache completeness, anchored-form regressions) were
  fixed and pinned by tests before finalizing.

## Known limitations / residual risk

- Multi-part ranges (`S01E01-E02`) match only the first episode token;
  absolute numbering has no mapping (both pinned as reject). No live
  evidence justified implementing either in Phase 12.
- A truncated page that *contains* the requested episode still caches at
  full TTL for that episode; completeness of a whole season cannot be
  proven from one page. The refetch-on-missing-target bounds the harmful
  case.
- Batch siblings are awaited together unless the abort signal fires;
  signal-ignoring resolvers can still hold a limiter slot until
  force-release (pre-existing addon behaviour).
- Diagnostic event cap (8) can be filled by per-attempt hoster events
  before a later higher-priority reason (pre-existing).
- LG playback is unverified for all of this (offline + live HTTP evidence
  only), as throughout prior phases.

## Phase 12A hardening addendum (2026-12-17, same commit baseline)

Five adversarial agents reviewed this work; material findings were fixed
and pinned by `scripts/test-phase12a-hardening.js` (36 checks). The
Phase 12 text above is superseded where it conflicts with this section
(in particular: the limiter force-release it describes was replaced in
12A, and "10 min with episode evidence" now means *complete* pages only).

### Season completeness model (Sorozat.cc season pages)
`classifySeasonPageHtml` returns `complete | partial | empty | invalid`
(plus `failed`/`aborted` at the fetch layer):
- **complete**: episode evidence in real markup (comments/scripts
  stripped before counting) + closed document + balanced tables + no
  pagination/load-more controls. Cached 10 min.
- **partial**: episode evidence without document closure/balance, or a
  paginated slice. Cached 60 s; usable by the current request, never
  reported complete. Crawl records the season in `failedSeasons`
  (`reason:'partial'`) while still emitting its rows, so catalog/meta
  `complete` (and its 6h TTL) stays honest.
- **empty**: closed document, no episode evidence. Cached 60 s.
- **invalid**: anti-bot interstitial without episode evidence, or a
  structurally unusable fragment. Never cached; scrape refuses to parse
  episodes from invalid pages.
- **failed/aborted**: never cached as results. Cache writes are
  write-order guarded (a slow earlier fetch cannot overwrite a newer
  entry) and never downgrade a fresh complete snapshot; fetches are
  coalesced per series+slug+season on a caller-signal-free shared fetch
  (each caller races its own signal, so one abort cannot poison
  joiners; sync-throwing fetch fns cannot poison the inflight map).
Sorozat.cc remains the only provider with this season-snapshot cache;
no other provider was migrated (their discovery is search/detail based,
not season-snapshot based). NetMozi/MédiaKlikk keep their own models.

### Resolver cancellation and limiter behavior
Provider slot (addon) is held until the underlying invocation settles —
resolve or reject, both handled (no unhandled rejections, late results
discarded by the race). The caller settles promptly via the race and
the VOD scrape slot frees with the raced aggregate. Liveness backstop:
a 60 s-past-race grace timer recycles the slot exactly once for a
resolver that never settles (signal-dropping scrapers such as
sorozatok.net legitimately settle at 40–70 s; the grace bounds detached
work to at most cap-per-window rather than forever-bricking the
provider). `server.js` provider-test now uses a timeout-combined
signal and releases its shared-limiter slot on underlying settle.
Sorozat.cc detached hoster resolutions (abandoned siblings) are counted
process-wide (cap 8) and new batches refuse to start above it.

### Hoster deadline resilience
Batches evaluate the stop predicate on **every sibling settle** (a
strong stream no longer waits for a slow sibling). Settling now
requires media-proven HU evidence (pts/inband/rendition) at a *known*
height ≥ 720: a site `row` hint alone, unknown/invented height, weak
none/en evidence, or malformed (blank-URL) media never settles the
search — weak streams are retained as fallback and returned if nothing
stronger appears within the bounded attempts. URL dedupe keeps the
best-evidence (then tallest) instance. Verified live: Sandman S2E4
still returns its StreamRuby row stream after exhausting stronger
candidates (~5.4 s cold, within the 6 s fast race; on slower networks
the abort path preserves the settled row stream at batcher level).

### Matcher corrections from differential review
Glued `2024S02E04` matches again (HEAD parity); full labelled pairs win
over NxM fragments while bare NxM beats episode-only labels;
season-only requests no longer accept SxE/episode-specific titles;
sorozatok.net demotes dual-numbering titles instead of anchoring them
and no longer blocks its demoted fallback behind episode-only evidence.

### Known limitations (residual)
Completeness is document-level retrieval evidence, not a semantic
proof that every episode of a season is listed (a closed, balanced,
paginated-looking shell without pagination controls can still read
complete). `normalizeEpisodeRows`/`findExplicitEpisodeRow` remain
utility-only (sorozatcc inlines equivalent dedupe). StreamRuby session
and LG playback evidence is unchanged from Phase 12 (offline + live
HTTP only). Live cancellation behaviour was verified only with
synthetic stubs, not against real hosters.
