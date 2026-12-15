# Phase 11P — Phase 11O Adversarial Review & Deployment Readiness

**Verification phase. No commits/pushes/deploys/Docker rebuilds.
Live requests: 2 (one TMDB title resolution).**

Evidence levels (never promoted): **Code-reviewed** ·
**Offline-tested** · **Live-tested** · **PC-player verified**
(nothing reaches the last level).

## 1. Starting and ending Git state

- Start (= end): `main` @ `8676c52` == `origin/main`; 49 tracked
  modified cumulative (11H–11O), `git diff --check` clean throughout.
- Stage 0 verified every 11O change present in code (enum/ALS,
  settleEmpty reasons ×10, BBB filter, packer fallthrough comment,
  VOE-guess exclusion, S0 matcher, dedup + 12-byte sid, probe
  reasons) and 11O suites green (14+15) before any edit.

## 2. Six agent findings (condensed)

- **A (dedup identity)**: `(mode, refUrl)` is a correct *address*
  identity (query-selected embeds distinguished; cookie convergence
  impossible — no cookies ever sent; origin/case/port variants are
  miss-only). Load-bearing defect: verified-mode refresh-on-hit
  wholesale-swaps positional segment arrays under held player
  indices (probe-proven wrong-segment serving after re-segmentation;
  pre-existing class via remint, widened by dedup). Also found
  prepare's second-fetch derivation dropping the query (distinct
  `?id=1/?id=2` embeds collapsed before dedup ever runs).
- **B (packer)**: core 11O mechanics verified correct with stub
  counters (valid terminal, BBB→MP4, empty fallthrough ×7 SLDs with
  exactly one fetch, no duplicates). Found: page-derived
  credentialed/loopback/private media URLs emitted verbatim past
  both probe and `addonRejectReason`; direct `.mp4` passthrough dead
  on filemoon/luluvdo (extra dispatcher's terminal `[]` precedes it);
  BBB filter case-sensitive; secondary *success* unreachable offline
  (httpRequest seam never forwarded).
- **C (Season-0)**: explicit-form matching verified both directions;
  found 11O-introduced `/api/test` regression (`firstFinite`:
  `Number(null)===0` finite → default season silently became S0),
  epTitle-rescue overriding explicit wrong episode numbers
  (pre-existing), MediaKlíkk `isSeries` null-conflation surviving,
  `mergeSorozatCcEpisodes` inventing S0 from null/empty seasons.
- **D (diagnostics)**: ALS isolation and attribution **pass** under
  concurrent providers (executed probes); no leaks into public JSON
  or cache. Found: AbortSignal listeners don't propagate ALS
  (`cancelled` dead in httpRequest), silent terminal extractors
  (videa/indavideo/ok.ru/dtube/RPM/VOE-copy/sorozatcc gates) still
  collapsing to `no_links`/`unsupported_host`, success-with-reason
  leaking failure codes onto successes, provider-test catch path
  lacking reason fields, `addonRejectReason` result discarded,
  `media_validation_timeout` missing from priority list.
- **E (integration)**: dedup-refresh cannot tear in-flight fetches
  (snapshots + synchronous writers, execution-probed) — residual is
  positional semantics shared with remint. Flagged my 11N probe
  rewrite as MEDIUM: manual `fetch` after `validateUrlAndDns` is a
  DNS-TOCTOU SSRF-boundary bypass vs the pinned transport, with
  uncleaned headers — strictly worse than the muxed-HU precedent it
  cited, and unnecessary thanks to `res.stream`.
- **F (test quality)**: core regressions genuinely behavioral;
  flagged vacuous spots (concurrent-dedup Set collapse,
  malformed-packer dead disjunct, sorozatcc slice pin inspecting the
  wrong window, 11N prune test silently degraded by dedup itself),
  unproven seams (remux dedup-refresh, Byse/LuluVid success, ALS
  concurrency, S0 via scraper entries, real-extractor diagnostics).

## 3. StreamRuby dedup identity decision

`(mode, refUrl)` **stands** as the identity (refUrl is the full
post-redirect final URL — origin included; substituting extracted
embed codes would be strictly worse). Two guards added in 11P:

1. **Segment-signature guard** (verified modes): reuse only when
   existing and incoming segment sequence signatures match
   (`segmentSequenceNumber` lists for variant+hu); mismatch mints a
   new sid instead of swapping positional arrays under held player
   indices. Token-only rotation (same signature) still refreshes —
   preserving the 11O throttle-burn fix.
2. **Prepare query preservation**: canonical second-fetch URL now
   keeps the original query, so `?id=1` vs `?id=2` embeds keep
   distinct identities end-to-end (loopback-proven).

Residual (documented): provider-side content rotation/convergence
under one final URL (time-based rotation, non-sticky LB) remains
indistinguishable by construction; fallback mode is index-stable
under refresh (URL-deduped append-only) but not across remint-clear
(pre-existing).

## 4. Packer fallback behavior and affected hosters

Fixes: decoded media URLs now pass a basic emittability gate (no
credentials, no loopback/private literal hosts) in both HLS and MP4
loops — credentialed/loopback fixtures that previously emitted
verbatim are dropped with `invalid_url_or_redirect`; MP4s whose
probe reason is `invalid_url_or_redirect` are dropped instead of
kept demoted; BBB filter is case-insensitive; extra-dispatcher
empty no longer blocks direct `.mp4` passthrough (filemoon/luluvdo
`.mp4` URLs now reach it). Verified unchanged: valid packer results
terminal with exactly one fetch; empty fallthrough for all 9 SLDs
with no VOE re-fetch and no duplicates. Residual: non-BBB decoy
`.m3u8` and ftyp-valid ad clips still terminally shadow secondaries
(needs live template evidence); Byse/LuluVid *success* through
`resolveAnyEmbed` remains offline-unreachable (httpRequest seam not
forwarded — attempt proven, success not).

## 5. Season-0 coverage

Fixed: `/api/test` `firstFinite` null-skip (11O regression),
epTitle-vs-explicit-episode-number precedence (explicit number
contradiction now wins; epTitle-only rescue retained as documented
residual), MediaKlíkk `isSeries` null-conflation, `mergeSorozatCcEpisodes`
null/empty-season invention, mediaklikk `:808` latent coercion, meta
episodeTitle enrichment gates. Verified by executed probes:
S0E01/E02/E10, S1E01/E02 both directions, string `"0"`, missing
season unchanged, S1 bare-episode acceptance preserved, S2 bare
rejection preserved. Caches verified isolated (no S0/S1 collision
found). Remaining: filmvilag has no episode discrimination at all
(pre-existing), epTitle season-blind rescue for bare titles.

## 6. Diagnostic reason-code coverage

Now preserved at: dispatcher gates/terminals (incl. videa/indavideo/
dtube/RPM/ok.ru empty-terminal notes, VOE-candidate empty,
guarded final `unsupported_host`), packer fetch/probe exits,
httpRequest `settleEmpty` (incl. ALS-captured abort listeners via
entry-captured context — `cancelled` now actually recorded),
prepareStreamRuby exits + outer catch, probe `reason` field,
MixDrop/VOE-sibling probe drops, sorozatcc embed gates, addon
filter-loop capture (`invalid_url_or_redirect/stage=addon_filter`),
early-return diag lines, success suppression (no failure reason on
non-empty outcomes, addon + provider-test), provider-test catch-path
reason fields, `media_validation_timeout` added to priority.
Executed concurrent-provider probes (Agent D) pass attribution;
leak checks pass (enums only, never message/URL/body).

## 7. New tests and reproduction evidence

`scripts/test-phase11p-adversarial.js` **12/12** — 11 failing
pre-fix, all reproducing through production entry points
(`registerRubySession`, `prepareStreamRuby`, `resolveAnyEmbed`,
`matchesEpisode`, `mergeSorozatCcEpisodes`, `httpRequest` under
ALS, `getStreams`). Probe transport restored to pinned
`safeFetchBytes` via new `prefixBytes` mode in `safeFetch.js`
(read ≤64KiB then destroy, pinned DNS/TLS/redirects/headers) —
the manual-fetch TOCTOU path is gone. Test repairs: 11N prune test
(distinct refUrls + size assert), 11O concurrent-dedup non-vacuous
assert, sorozatcc slice pin deleted (behavioral merge test in 11P
suite covers it), 11O packer fixture updated for pinned probe
transport. No existing expectations weakened.

## 8. Full test and soak results

`npm test` **exit 0** on final run. First full run hit only the
known load-dependent phase10 D1 timing flake (3288ms > 2600ms
bound; passes isolated 15/15, present since 11M). Benchmark: 668
scenarios, 0 failures, 286ms (loaded host; latency not
representative). Soak passed in-chain. `git diff --check` clean;
syntax checks pass on all 25 touched files.

## 9. Live results

One bounded check: production TMDB picker path after token-set
removal — `title:A vad robot` → `tt29623480`, `complete:true`
(**Live-tested**, 2 requests). Packer-secondary, Season-0-live and
session-reuse-live cases: **not performed** — no known-good embed
fixtures in-repo and NetMozi edge-blocks this host (403, 11N);
recorded unavailable, not passed. PC-player verification: **not
performed** (no access to the Windows deployment; rebuilding was
prohibited). Nothing is claimed at PC-player level.

## 10. Remaining risks

- Verified-mode positional addressing under provider re-segmentation
  (mitigated by signature guard; remint path shares the class).
- Provider content rotation under one embed URL (indistinguishable
  by construction).
- Packer decoy/ad-clip terminal shadowing (needs live templates).
- Byse/LuluVid secondary *success* unprovable offline (seam not
  forwarded through httpRequest callers).
- Per-scraper `no_episode` vs `no_links` distinction for the 12
  scrapers without status writes (defaults to `no_links`).
- HLS proxy 16MiB hard-502; MP4 legacy-302 Referer loss; HLS sid
  still 48-bit (ruby now 96-bit); whole-page `tt` scan semantics;
  same-title remake hole; meta-abort id-fallback contract.

## 11. Deployment readiness decision

**Ready for deployment decision.** Every reproduced 11P defect is
fixed minimally and regression-pinned; no 11O/11N/11K regression
remains (one 11P regression — probe transport change breaking the
11O packer fixture expectation — was a fixture update, justified by
restoring the pinned transport). Evidence: Code-reviewed +
Offline-tested across dedup, packer, Season-0, diagnostics;
Live-tested only for the TMDB picker; PC-player verification still
the outstanding gate.

**Exact next action:** owner-controlled Docker rebuild/deploy of
this tree, then the five-scenario PC-player plan (11N §7) — first
scenario remains StreamRuby fallback token expiry mid-playback,
now additionally verifying dedup reuse under real re-list churn
and segment-signature protection.
