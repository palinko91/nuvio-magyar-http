# Phase 11M — End-to-End Reliability Hardening: Findings

**No commits, pushes, deploys, Docker rebuilds, Compose or networking
changes were made. All 11H–11L work is preserved (see §2). No live
provider requests were made; no playback success is claimed anywhere
in this report.**

Evidence levels used strictly:

| Level | Meaning |
|---|---|
| Implemented | Code changed |
| Offline tested | Synthetic/local tests pass |
| Live verified | Real provider request succeeded |
| PC-player verified | Actual Windows-side player played the stream |

Everything below is at most **Offline tested**. Nothing is Live
verified or PC-player verified by this phase.

## 1. Starting and ending Git state

- Start: branch `main`, HEAD `8676c52` == `origin/main`; 46 tracked
  files modified (+2379/−605 vs HEAD, spanning 11H–11K), 11 untracked
  entries.
- **The 11L audit file on disk is truncated**: 7,141 bytes ending
  mid-sentence inside §2 ("…dispatcher copy log"). Verified by
  `wc`/hash. 11M therefore treated the audit brief plus direct code
  verification as the source of truth and re-verified every
  load-bearing claim in the working tree before editing.
- End: still `main` @ `8676c52`, no commit. Working tree additionally
  contains the 11M changes listed in §6 (4 new test suites, 1 new
  production module, edits to 16 existing files, `package.json` test
  chain). `git diff --check` clean.

## 2. Preservation

- No reset/stash/discard/destructive Git commands; no commit/push.
- All 11H–11K modifications remain; 11M edits are additive/surgical
  on top of them. Pre-existing modified test files were only touched
  where their pinned expectation encoded the exact defect being
  fixed (documented per-case in §5): `test-scraper-fixes.js` (1
  assertion), `test-benchmark-phase9.js` (2 qfilter expectations),
  `test-streamruby-production.js` (fallback delivery contract),
  `test-phase11i-fallback-hostgate.js` (stub now serves a valid ftyp
  body for `.mp4` probes).

## 3. Agents used and findings

Six read-only subagents (single-writer discipline; only the main
agent edited production code), each verified against production code
by the coordinator before implementation:

- **A — Metadata/identity**: `resolvePlainTitleViaTmdb` blind
  `results[0]`; guessed titles cached 6h as complete; NetMozi TVMaze
  `search[0]` **deleting** the site's own parse (`netmozi.js:2404`
  pre-fix), ≥10 fabricated episodes/season, S1E1 stub; MediaKlíkk
  `sList[epNum-1] || sList[0]` episode-1 substitution; TMDB
  synthesized episode lists cached 6h with no completeness flag.
- **B — Site discovery**: `checkPageMetadata` gates `!isSeries` in
  filmvilag/filmezek/jobbMintATV/dmdamedia. Inside the function the
  IMDb branch is series-safe; the year branch is movie-only, so
  ungating adds exactly an IMDb-mismatch reject. Sorozat.cc already
  validates series correctly (first-`tt` semantics). Season-0
  falsy-season traps route specials to movie/S1 paths in most
  scrapers. NetMozi `pickLoader` fell back to `loaders[0]` and posted
  the *requested* S/E against its token. Sorozatok.net ignored its
  own `anchored:false` flag.
- **C — Hoster sessions**: StreamRuby fallback delivered the direct
  signed master plus client `proxyHeaders` including
  `Accept-Language: *` — standard players cannot reproduce it, and
  there was no renewal. Verified modes already had single-flight
  in-place remint. Five remint hazards (first-caller signal coupling,
  throttle stamped pre-attempt, field-by-field mutation, eviction
  during remint, exception paths skipping remint). Filemoon/LuluVid
  dedicated extractors run only when packer returns empty.
- **D — Proxy/Referer**: `/proxy/hls` is a pure 302 redirector that
  never reads `ref` (server.js:795/815); a 302 physically cannot
  inject a Referer. The `&ref=` emitted by NetMozi finalization was
  a dead parameter. `/proxy-ruby` is the safe pattern to copy
  (server-side session, fixed headers, pinned safeFetch).
- **E — Media evidence**: `pts` has exactly one real producer
  (StreamRuby); `inband`/`rendition` are phantom tiers (consumers
  only); `row` is an honest site claim. 🇭🇺 flag is hardcoded
  branding ungated by evidence. VOE MP4 borrowed its HLS sibling's
  probed height. Legacy Indavideo invented 360 + borrowed tokens;
  OnlineFilmek invented 720. No MP4 byte validation existed anywhere
  in production. Quality filter could be satisfied by name substring
  contradicting a known height.
- **F — Integration/cache**: verification rolls did not clear
  `metaCache`/`seriesEpisodesCache` (D1); guessed titles complete
  (D2); `tmdb:` episode cache key mismatch — read under `'tmdb'`,
  written under full id (D3); VOD cache key omitted `hostUrl` while
  streams embed absolute proxy URLs (D4); signed-URL aggregates rode
  the 60-min TTL (D5); creator-abort deleted inflight entries under
  live joiners (D7); failure collapse to `[]` (D10, partially
  deferred — see §10).

## 4. Implemented fixes (root cause → previous → new)

### Batch 1 — Content identity

1. **TMDB plain-title identity** (`src/utils/meta.js`:
   `pickTmdbPlainTitleCandidate`, `resolvePlainTitleViaTmdb`).
   Root cause: popularity `results[0]` adopted unconditionally,
   overwriting both titles and propagating a foreign IMDb id.
   New: candidate adopted only when its HU or original title
   normalized-matches (case/diacritic/punctuation/article-folded,
   token-set fallback, media-type respected on multi search).
   Unconfirmed → caller title authoritative, `imdbId = id`,
   `complete:false`, `searchTitles` preserved, fabricated
   `episodeTitle: "${eNum}. Rész"` removed.
   *Offline tested* (`test-phase11m-identity.js`, 27 checks).
   Limitation: same-title remakes with no year supplied remain
   first-match-wins among exact title matches (callers carry no year).
2. **Guess caching** (`isCompleteMediaMeta` honors
   `result.complete === false`; `MédiaKlikk Videó` placeholder added;
   `fetchTmdbSeriesEpisodes` flags synthesized seasons
   `complete:false`, cached at 10-min partial TTL).
3. **Series IMDb validation** (`checkPageMetadata` + 4 scrapers):
   filmvilag/filmezek/jobbMintATV/dmdamedia now run the check for
   series too (IMDb-mismatch reject; unverified still accepted).
   `checkPageMetadata`/`isValidRuntime` Season-0 fix
   (`season != null` semantics). Sorozatok.net: exact-title loop
   gained the ±2yr guard; anchored episode forms preferred,
   unanchored-heuristic streams demoted (`episodeIdentityAnchored:
   false`, `yearVerified: false`).
4. **Fabricated episodes** (NetMozi `getNetMoziSeriesEpisodes`):
   parsed structure never deleted; TVMaze supplements only missing
   seasons and only on normalized name + (±1yr premiere) match;
   placeholder-title search removed; global-max synthesis and S1E1
   stub deleted; result carries `complete` provenance.
   NetMozi `pickLoader` fails closed on unmatched requested S/E
   (caller in `startNetMoziVerification` likewise fails closed).
5. **MediaKlíkk positional fallbacks**: exact season + exact episode
   only in both fast paths; Season/Episode 0 no longer coerces to
   null/S1. Miss → fall through / `[]`, never episode 1.

### Batch 2 — Backend-owned sessions & Referer

6. **StreamRuby fallback sessions** (`src/utils/streamruby.js`,
   `src/utils/netmozi_hosters.js`, `server.js` route
   `/proxy-ruby-fb/:sid/:n`). Fallback decisions now register a
   backend session and return `/proxy-ruby/<sid>.m3u8` with empty
   client headers; master + nested playlists + `URI="…"` attributes
   are rewritten to indexed backend URLs fetched server-side with
   the exact mint pair. Direct-master delivery remains only when no
   proxy base resolves. Remint generalized: fallback sessions adopt
   fallback verdicts (or verified upgrades), verified sessions never
   downgrade; shared remint is signal-free with throttle stamped on
   settle; prune never evicts a session with a remint in flight.
   *Offline tested* (`test-phase11m-sessions.js`: mint-pair enforced
   upstream, hostile client headers not forwarded, nested rewrite,
   Range/HEAD/416, 5 concurrent stale segments → exactly 1 embed
   re-fetch, same-sid recovery).
7. **Referer propagation** (new `src/utils/hlsSessionProxy.js`;
   NetMozi mint in `finalizeNetMoziStream`; routes
   `/proxy-hls/:sid.m3u8`, `/proxy-hls-seg/:sid/:n`). Target +
   Referer are validated once at mint (public http/https, no
   credentials, no loopback/.local/prohibited-IP literals; Referer
   CR/LF-stripped, capped, fragment-dropped) and stored server-side;
   handler ignores client `url`/`ref` params and never forwards
   client headers. Legacy `/proxy/hls` 302 unchanged (documented as
   ref-ignoring); MP4 proxied case keeps the legacy path (buffered
   proxying is HLS-only).

### Batch 3 — Media validation & evidence honesty

8. **Bounded MP4 signature probe** (`probeMp4Signature` in
   `src/utils/crypto_decoders.js`): Range first-64KiB via pinned
   `safeFetchBytes`, top-level box scan for `ftyp` (free-box-first
   files valid). Verdicts: valid / invalid (HTTP error, HTML or
   playlist body, `styp`/`moof` init-fragment) / unverified
   (timeout — kept, demoted). Wired into: direct-`.mp4` passthrough
   (sole-evidence: invalid dropped), packer MP4 matches (≤3 probes),
   MixDrop, and both VOE copies (invalid drops only the MP4 sibling).
   Signature ≠ decode-verified; labelled `mp4Verified` only.
9. **Honest height**: VOE MP4 sibling height is now `declared`
   (borrowed from sibling HLS declaration), never `probe`. Sorter
   gained a height-source sub-tier (probe > declared/filename at
   equal height) and demotes `mp4Verified === false`. Quality filter:
   known numeric height governs; name/quality substrings cannot
   rescue a contradicting height (unknown heights still pass).
10. **HU evidence**: sorter comment marks `inband`/`rendition` as
    reserved tiers without producers (grep-pinned by test). 🇭🇺/`[HU]`
    stripped centrally in addon output mapping
    (`stripUnevidencedHuFlag`) unless evidence ∈
    {pts, inband, rendition, row}. Sorozat.cc row label aligned to
    NetMozi's `Magyar szinkron (forrás szerint)`. Legacy Indavideo
    aligned to the fixed utils copy (0/`none`, height-exact tokens);
    OnlineFilmek invented 720 removed (extension kind only).
    *Offline tested* (`test-phase11m-evidence.js`, 17 checks).

### Batch 4 — Integration/cache/diagnostics

11. **Verification roll clears identity caches**
    (`meta.clearMetaCaches()` called from
    `invalidateCatalogCaches`).
12. **Episode cache keys** (`seriesEpisodesCacheKey`): `tmdb:<id>`
    keys on the numeric id for both inflight and cache read/write;
    `tt` keys on the bare id.
13. **VOD key proxy scoping**: key now includes
    `resolveProxyBase(hostUrl)` — a second host never reuses the
    first host's session URLs.
14. **Signed-URL partial TTL**: aggregates containing `/proxy-ruby/`,
    `/proxy-hls/`, or `expires|exp|expiry|x-expires=` URLs cache at
    the 60s partial TTL.
15. **Creator-abort dedup (D7/D2 synthesis)**: entry finishes when
    refs reach zero (in `detach`), not when any single caller
    leaves; `scrapePromise.then(finish)` remains the settle
    backstop. Creator abort with live joiners no longer deletes
    inflight state (no duplicate scrape); full disconnect still
    drains promptly (phase10 D2 contract preserved).
    *Offline tested* (`test-phase11m-integration.js`, 4 checks;
    phase10-runtime 15/15).

## 5. Files changed (11M only; all preserve prior 11H–K work)

Production: `src/utils/meta.js`, `src/utils/streamruby.js`,
`src/utils/hlsSessionProxy.js` (new), `src/utils/netmozi_hosters.js`,
`src/utils/hosters.js`, `src/utils/crypto_decoders.js`,
`src/addon.js`, `src/catalog.js`, `server.js`,
`src/scrapers/videa.js`, `filmvilag.js`, `filmezek.js`,
`jobbmintatv.js`, `dmdamedia.js`, `mediaklikk.js`, `netmozi.js`,
`sorozatok_net.js`, `indavideo.js`, `onlinefilmek.js`, `sorozatcc.js`
(label only).

Intentional test-contract updates (each pinned the defect fixed):
`scripts/test-scraper-fixes.js` (pickLoader fallback → null),
`scripts/test-benchmark-phase9.js` (2 qfilter substring expectations
→ false), `scripts/test-streamruby-production.js` (fallback now
session-proxied), `scripts/test-phase11i-fallback-hostgate.js`
(stub serves ftyp body for `.mp4` probes).

New tests: `scripts/test-phase11m-identity.js` (27),
`test-phase11m-sessions.js` (12), `test-phase11m-evidence.js` (17),
`test-phase11m-integration.js` (4) — all wired into `npm test`.

## 6. Full test results

`npm test` exit 0 (single sequential run; host loaded with 63 node
processes, so wall-clock timings are not representative — see §7).
Counts: scraper-fixes 69, sorozatcc-dtube 53, sorozatcc-discovery 18,
1923-regression 9, sorozatcc-timeout 7, vod-cache-generation 8,
audit-phase0-3 6, streamruby-production 21, audit-phase4-deadline 7,
hu-evidence 10, media-honesty 9, audit-phase7 7, benchmark-phase9
668 scenarios / 0 failures, phase9-fixes 5, phase10-runtime 15,
phase11-discovery 73, phase11f-safefetch 40, phase11h-adversarial 50,
phase11i-fallback-hostgate 37, phase11j-tls 43, phase11k-reliability
26, **11m-identity 27, 11m-sessions 12, 11m-evidence 17,
11m-integration 4**, phase9-soak passed. `git diff --check` clean.

Two transient timing flakes were observed and re-verified passing on
rerun (phase10 D1 overload 3326ms under load) — not related to 11M
changes; no new flaky tests introduced (new suites are deterministic
loopback/unit).

## 7. Performance

No optimization claims. Benchmark suite: 668 scenarios, 286ms total
in-suite time on a loaded host (63 node processes); per-family
p50/p95 mostly 0–1ms, slowest single scenario `routing/
vidmoly-shell-fails=112ms`. Consistent with the 11L variance warning
— treat as measurement artifact, not a regression signal. The MP4
signature probe adds ≤1 bounded Range fetch (≤2.5s worst case,
typically one RTT) on direct/packer/MixDrop/VOE-MP4 paths only.

## 8. Live provider verification

**None performed** (not authorized in this phase; offline-first per
brief). Every fix above is Implemented + Offline tested only.

## 9. PC-player verification

**None performed.** No Docker rebuild/deployment was made, per the
restrictions. Manual test plan for the Windows/Docker/Nuvio setup,
in order:

1. StreamRuby fallback title (one known fallback-decision embed):
   stream plays with no client headers; let the token expire
   mid-playback (long title) and confirm playback continues.
2. NetMozi IP-locked HLS title via external proxy (EXTERNAL_PROXY_URL
   set): master, variant, audio rendition and segments all play;
   confirm `🔒 Proxy` tag and no direct CDN URLs in client logs.
3. Magyar-not-verified titles: no 🇭🇺 flag on `none`/`en` streams;
   `row` streams show `(forrás szerint)`.
4. A wrong-episode-prone series (MediaKlíkk classic S02): requesting
   an unlisted episode returns no stream instead of S01E01.
5. Direct `.mp4` hoster (packer/Filemoon): HTML-error resolutions no
   longer appear; valid MP4s play at declared (not probed) height.

## 10. Remaining weaknesses (documented, not hidden)

- **Hoster failure codes (F-D10)** only partially addressed: provider
  layer logs bucketed codes; extractor-level network/parse/empty
  still collapse to `[]` in most hosters. A `{streams, errorCode}`
  refactor was judged too invasive for this phase.
- **Meta-abort fallback (F-D8)** unchanged: pinned contract in
  phase10 tests; nondeterministic id-as-title degradation bounded by
  the 4.5s race timer.
- **Same-title remakes** in plain-title TMDB resolution remain
  first-exact-match when no year is supplied by the caller.
- **Packer shadowing** (Agent C §5): dedicated Filemoon/LuluVid
  extractors still run only when the packer returns empty; packer
  success (any non-BBB MP4) shadows them. No live evidence to judge
  which is more correct per host — deferred.
- **Cross-session StreamRuby dedup by refUrl** not implemented
  (Agent F D6 partial): re-lists mint new sids; old sessions idle out
  at 2h/cap-100. In-place remint exists, so correctness holds.
- **HLS session proxy buffers segments** (16MiB cap) — very large
  segments/hosts served via it may 502; MP4 IP-locked case still uses
  the legacy 302 (no Referer). MTV/MediaKlikk flagship paths
  unaffected.
- **Season-0 in other scrapers** (filmvilag/filmezek isSeries
  definitions, NetMozi `season || 1`): core S0 routing traps in
  `checkPageMetadata`/MediaKlíkk fixed; per-scraper URL builders
  still coerce S0 in places. Sorozat.cc remains the S0-safe model.
- **11L audit file truncated on disk** (§1) — regenerate or restore
  from journal if the full text is needed.

## 11. Recommended next phase (11N)

1. **Live verification (bounded, authorized)**: one StreamRuby
   fallback embed end-to-end on the PC player (mint → proxy →
   expire → remint during playback); one NetMozi IP-locked HLS via
   `/proxy-hls` session; record results at Live/PC-player levels
   honestly, including failures.
2. **PC-player pass** per §9 plan; only then claim playback evidence.
3. **Extractor error-code plumbing** (F-D10) behind the existing
   bucketed provider logs, with the session/evidence fields already
   in place as the vehicle.
4. **Packer-vs-dedicated decision** for Filemoon/LuluVid using live
   evidence (which output is the real episode media), not guesses.
5. **Season-0 sweep** across remaining scraper URL builders using
   `season != null` semantics, pinned by unit tests per scraper.
