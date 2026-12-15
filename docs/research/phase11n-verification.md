# Phase 11N — Independent Adversarial Verification & Real Playback Validation

**Verification phase. No deployment, Docker rebuild, commit, or push.
No CAPTCHA/auth/TLS bypass. Live requests: 5 total, bounded (below).**

Evidence levels (never promoted):

- **Code-reviewed** — implementation inspected line-by-line.
- **Offline-tested** — synthetic/local tests pass.
- **Live-tested** — actual provider interaction succeeded.
- **PC-player verified** — actual playback on the Windows PC player.
  **Nothing in this phase reaches this level** (see §7).

## 1. Starting and ending Git state

- Start (= end): branch `main`, HEAD `8676c52` == `origin/main`
  (`8676c526…` both). 48 tracked files modified cumulative
  (+2970/−715 across 11H–11M), `git diff --check` clean at start.
- Untracked at start included 11H–11L docs/tests, `src/utils/
  hostMatch.js`, `src/discovery/linkScore.js|player.js`, and 11M's
  `docs/research/phase11m-findings.md` (17,629 B, complete),
  4×`test-phase11m-*.js`, `src/utils/hlsSessionProxy.js`.
- **11L truncation confirmed genuine**: `phase11l-comprehensive-
  audit.md` is 7,141 B / 106 lines, sha256 `b342cafb…499`, ending
  mid-sentence in §2 bullet 4 (`OK.ru ×2 (dispatcher copy log`)
  followed by a literal in-file line `...[truncated 33211 chars]`.
  Present: title/preamble+evidence labels (§1–27), §1 Git state,
  §2 architecture map + 11-row stage table + 3.5 dead-code bullets.
  Missing (known only via surviving cross-refs §5/§7/§9/§11/§15/§16
  pointers at lines 24/81/83/84/86/88): all findings after §2 —
  per-hoster extraction, failure collapse, HU labels, delivery,
  error visibility, test coverage, any awards/conclusions.
  §§3,4,6,10,12,13,14 have zero surviving references; existence and
  content are **unknown and were not reconstructed**.

## 2. Files changed in 11N and why

Production (each maps to a reproduced defect in §4):

- `src/utils/streamruby.js` — prune termination, rewrite dedupe +
  scheme filter, remint adoption restricted (no mode switch), pm
  `#EXTM3U` validation.
- `src/utils/hlsSessionProxy.js` — mint policy = fetch policy
  (HTTPS + default port), rewrite dedupe + scheme filter.
- `src/utils/crypto_decoders.js` — `probeMp4Signature` true-prefix
  read with manually followed, re-validated redirects.
- `src/utils/meta.js` — picker token-set loop removed, `complete`
  requires resolved IMDb, episode-key prefix collision fix,
  meta/series epoch + inflight clearing (`clearMetaCaches`).
- `src/cache.js` — `clear()` also drops inflight registrations.
- `src/scrapers/netmozi.js` — `pickLoader` numeric compare,
  `supplementSeasonsFromTvMaze` extracted helper (snapshot seasons,
  S0 kept).
- `src/scrapers/mediaklikk.js` — program-branch S0 coercion removed.
- `src/scrapers/sorozatcc.js` — label suffixes swapped to correct
  branches; `mp4Verified`/`hlsDriftMistimed` preserved.
- `src/addon.js` — strip `[HU]` from titles; strip applied on live
  and MédiaKlíkk-direct returns.
- `src/utils/hosters.js` — packer matches beyond probe cap default
  `mp4Verified:false`.
- `server.js` — `/api/provider-test` output flag-stripped.
- `package.json` — 11N suites wired into `npm test`.
- New tests: `scripts/test-phase11n-identity-cache.js` (11),
  `scripts/test-phase11n-proxy-evidence.js` (11). All 22 checks
  **failed pre-fix and pass post-fix** (reproduced first, per Stage 6).

## 3. Six agent findings (summary; full text in session record)

- **A (identity)**: TVMaze loop bug (only 1st ep per supplemented
  season), `pickLoader` "01"≠1, token-set permutation FP, whole-page
  `tt` scan both-directions risk, W5 complete-without-IMDb, W3
  MediaKlíkk program S0, H4 same-title remake hole (no year in ids).
- **B (StreamRuby)**: prune all-remint **infinite loop** (HIGH),
  remint verified-upgrade strands held fb indices, `fbUrls` clear
  re-points indices, unbounded `fbUrls`, HTTP-200 error-body served
  as playlist, arbitrary-public-host GET proxy via playlist URIs
  (partially mitigated now by scheme filter; host restriction still
  absent — safeFetch blocks private/non-HTTPS).
- **C (HLS proxy)**: mint/fetch policy mismatch (http/non-default
  port mints then 502s forever), in-process sessions vs
  `EXTERNAL_PROXY_URL` host precondition, Referer re-sent cross-host
  on redirects/segments, unbounded `sess.urls`, 48-bit sid.
- **D (evidence)**: flag-strip bypassed on live-TV, MédiaKlíkk-
  direct, provider-test; probe `invalid` unreachable for
  Range-ignoring hosts; packer-cap emits undemoted; Sorozat.cc
  drops `mp4Verified`; my 11M Sorozat.cc label edit hit the PTS
  branch, not row; sorter source-tier precedes height (doc said
  "at equal height" — code matches Agent E's original design).
- **E (concurrency/cache)**: `clearMetaCaches` epoch claim wrong —
  inflight loaders repopulate and post-roll callers join stale
  loads (empirically reproduced); `seriesEpisodesCacheKey` fallback
  collapsed all prefixed ids into one concurrent loader (HIGH,
  Batch-4 regression); refs-zero drain verified safe for cache
  writes, duplicate-scrape overlap bounded by limiters.
- **F (historical)**: truncation inventory (§1); all 11M §10
  deferred items verified still-true in code (error collapse,
  packer shadowing, S0 sweep broader than listed, no refUrl dedup,
  16MiB hard-502, MP4 legacy 302); §6 suite counts match chain.

## 4. Phase 11L → 11M issue-by-issue verification (Stage 2 table)

| Finding | Status | Evidence | Severity |
|---|---|---|---|
| Identity matching | **Partially fixed; defects fixed in 11N** | Picker/no-blind-top-hit Code-reviewed+Offline-tested; loop/W5/pickLoader/token-set defects reproduced and fixed in 11N. Same-title remake hole remains (no year in ids) — documented. Whole-page `tt` scan risk pre-existing for movies, now also series; not changed (offline evidence insufficient to alter semantics safely). | High (residual) |
| StreamRuby fallback | **Fixed in 11N after defects found** | Happy path Offline-tested; prune hang, upgrade-breakage, unbounded lists, HTML-200 misclassification reproduced + fixed. Client `Accept-Language: *` genuinely removed when proxy base resolves (code-verified); no-proxy-base degradation intact. | High → Medium |
| HLS Referer | **Fixed in 11N (mint policy)** | Session proxy Code-reviewed+Offline-tested; http mint mismatch fixed. Cross-host Referer reuse on redirects remains (safeFetch design, documented; no credentials involved). Legacy 302 + MP4 case still lose Referer by design. In-process session precondition on `EXTERNAL_PROXY_URL` hosting undocumented — deployment note. | Medium |
| MP4 validation | **Fixed in 11N (prefix read)** | Probe verdicts Offline-tested incl. Range-ignoring oversize + redirect hops. ftyp-only ad clips still pass signature (hostname blocklist is the only defence — accepted, documented in 11M). Videa/OK.ru/Vidara/OnlineFilmek-direct MP4s remain unprobed (sorter-neutral). | Medium |
| HU audio evidence | **Partially fixed; bypasses fixed in 11N** | Strip now on main/live/MédiaKlíkk-direct/provider-test paths Offline-tested (unit + pins). `pts` sole media producer unchanged; `row` honestly labelled. Live-TV `[HU]` now stripped like VOD (channel names unaffected). | Medium |
| Cache/concurrency | **Fixed in 11N** | Epoch+inflight clearing, episode-key collision, catalog join-through reproduced + fixed, Offline-tested. Refs-zero drain verified: no orphan cache writes (empirical, Agent E); duplicate-scrape overlap bounded by limiters, accepted. | High → Low |
| Extractor diagnostics | **Still open (deferred, verified)** | `httpRequest settleEmpty` collapse confirmed (F). Provider-layer bucketed logs exist. No change in 11N (no reproduced user defect; refactor judged disproportionate). | Medium |
| Packer shadowing | **Still open (verified)** | Packer success shadows Filemoon/LuluVid dedicated extractors (`hosters.js:685`); empty-only fallthrough. No live evidence to decide correct precedence — deferred pending Stage-4-style live comparison on real embeds. | Medium |
| Season-0 handling | **Partially fixed** | `checkPageMetadata`, MediaKlíkk (both branches now), parser-level fixes in. Sweep remains: filmvilag/filmezek/jobbMintATV/dmdamedia `isSeries` defs, NetMozi `season\|\|1` URL builders, sorozatok_net hard reject, TMDB ep-list S0 drop. Enumerated by Agent F; each needs per-site live-safe change, not done blind. | Medium |

## 5. Offline regression results

- New 11N suites: **22/22 pass** (identity-cache 11, proxy-evidence
  11), each first run failing pre-fix (21 reproduced failures + 1
  behavior pin).
- Full `npm test`: **exit 0**. Includes 11H (50), 11I (37), 11J (43),
  11K (26), 11M (27+12+17+4), benchmark 668 scenarios / 0 failures
  (291ms in-suite, loaded host — timing not representative), phase10
  (15), vod-generation (8), soak passed.
- `git diff --check` clean; syntax checks pass on all touched files.
- Scenario coverage vs Stage-3 list: 1 ✓ (picker wrong-popular),
  2 ✓ (same-title documented + completeness), 3 ✓ (HU/EN equivalence),
  4 ✓ (MediaKlíkk exact-only; upstream positional numbering remains
  a documented residual — numbers assigned positionally in
  `getMediaKlikkSeriesEpisodes` can still mislead exact match),
  5 ✓ (no fabricated complete season; helper tests),
  6–8 ✓ (concurrent remint single-flight, nested relative, malformed
  schemes/HTML-200), 9–11 ✓ (Referer preserved, tamper inert,
  Range/HEAD/416; redirect-to-private blocked by safeFetch per-hop —
  code-reviewed, hop-level tests exist in 11F/11H suites),
  12–15 ✓ (HTML disguised as .mp4 incl. oversize, bounded probe,
  declared-vs-probe tier, flag gating), 16 ✓ (creator abort),
  17 ✓ (roll during inflight, epoch), 18 ✓ (partial ≠ complete:
  meta partial TTL + VOD partial flag tests).

## 6. Live provider results (bounded: 5 requests, no retries)

| Test | Result | Level |
|---|---|---|
| `https://netmozi.com` HEAD | **403** (edge/datacenter block) | Live-tested (blocked) |
| `https://sorozat.cc` HEAD | 200 (Cloudflare front only; no extraction attempted) | Live-tested (reachability) |
| TMDB plain-title path via production `getMediaMeta('movie','title:A vad robot')` | Resolved `A vad robot` / `The Wild Robot` / 2024 / `tt29623480`, `complete:true` | **Live-tested** |
| TMDB nonsense title via same path | Raw title preserved, no foreign IMDb, `complete:false` | **Live-tested** |
| Extraction (NetMozi/Sorozat.cc/StreamRuby/VOE/Referer-HLS/direct MP4) | **Not attempted live**: no known-good embed fixtures in-repo; NetMozi edge-blocks this host; broader attempts would exceed the bounded budget. Recorded as unavailable, not passed. | — |

## 7. Actual Windows PC-player results

**Pending — not performed.** This environment has no access to the
Windows/Docker deployment, and rebuilding/redeploying was prohibited.
Current deployed code (whatever it is) predates these local changes;
testing it would verify old code, not 11M/11N. Manual plan (unchanged
from 11M §9, still the required gate before any playback claim):
StreamRuby fallback incl. mid-playback token expiry; NetMozi
IP-locked HLS via `/proxy-hls` session; valid direct MP4; HU-evidence
stream; MediaKlíkk S02 unlisted-episode negative. Record start /
video / audio / seek per stream.

## 8. Deferred issues and exact reasons

- Extractor error codes: verified open; needs a deliberate
  `{streams,errorCode}` design + per-extractor wiring (11N scope
  excluded speculative refactors).
- Packer shadowing: needs live embed comparisons to decide.
- Season-0 sweep: per-site URL-builder changes enumerated by Agent F;
  needs site-specific verification, not blind edits.
- Whole-page `tt` scan semantics + same-title remakes: synthetic
  reproductions exist, but changing scan/year semantics without live
  page evidence risks false negatives; documented, left for a
  live-evidence phase.
- Arbitrary-public-host segment fetch via playlist URIs (B/C):
  scheme-filtered now; host allowlisting to master origin would
  break legitimate cross-host CDNs — accepted documented residual
  (GET-only, bounded, no credentials forwarded).
- `EXTERNAL_PROXY_URL` on a different process than the minting
  backend breaks session sids (410): deployment precondition to
  document in ops notes; single-process Docker deployment unaffected.

## 9. Remaining risks

11M defects found by verification were concentrated in edge paths
the happy-path suites didn't reach (prune rotation, epoch/inflight
semantics, probe oversize, supplement loop) — all now pinned by
tests written from the defects. Residual risks are the §8 items plus:
loaded-host timing flakes (observed once in 11M, rerun-pass), and
five unreviewed-by-design areas (catalog `LIVE_META_CACHE` not
rolled — Agent E L5, cosmetic).

## 10. Readiness assessment

**Ready for a deployment decision, not yet deployment-verified.**
Code-reviewed + Offline-tested across identity, sessions, Referer
proxy, media evidence, and cache/concurrency, with every reproduced
11N defect fixed and regression-pinned. Live evidence covers only the
TMDB picker path; all extraction/playback paths await the §7 manual
PC-player gate on a deployment containing this code.

**Exact next recommended action:** deploy the current tree to the
existing Docker setup through the normal owner-controlled rebuild
(not done here), then execute the §7 five-scenario PC-player plan,
recording per-stream start/video/audio/seek — starting with the
StreamRuby fallback token-expiry scenario, which is the single
highest-value unverified behaviour change in 11M+11N.
