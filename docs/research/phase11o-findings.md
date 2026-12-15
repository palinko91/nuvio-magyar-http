# Phase 11O — Remaining Reliability Defects: Diagnostics, Dispatcher, Season 0 & Session Deduplication

**No commits/pushes/deploys/Docker rebuilds. All 11H–11N work preserved.
Live requests: 2 (one TMDB title resolution, below).**

Evidence levels: **Code-reviewed** · **Offline-tested** ·
**Live-tested** · **PC-player verified** (nothing reaches the last).

## 1. Starting and ending Git state

- Start (= end): `main` @ `8676c52` == `origin/main`; 48 tracked
  modified cumulative (11H–11N), `git diff --check` clean.
- Stage 0 verified all 14 Phase-11N fix markers present in code
  (bounded prune, meta epoch/inflight clearing, prefix-aware episode
  keys, HLS mint/fetch policy, TVMaze snapshot helper, MP4 prefix
  probe, packer-cap demotion, Sorozat.cc `mp4Verified`, flag strip,
  stable remint mode, rewrite dedupe, numeric `pickLoader`,
  MediaKlíkk S0, `complete` requires IMDb) and 11N suites green
  (11+11) before any edit. Nothing was missing.

## 2. Six agent findings (condensed)

- **A (diagnostics)**: every failure plane collapses to `[]`/`null`/
  `status:0`; the only typed distinction today is extra-dispatcher's
  `null` vs `[]` and addon's provider race sets. Proposed extending
  the existing ALS `scraper_status` channel with capped enum events
  (14 codes) — adopted.
- **B (packer)**: demonstrated live (stub transports) that packer
  success is terminal with zero usability inspection; BBB `.m3u8`
  bypassed the MP4-only BBB filter and suppressed MP4 probing;
  HTML-MP4 on streamwish died terminally; direct `.m3u8` on packer
  SLDs never reached passthrough. No loop risk in widening
  empty-only fallthrough; VOE-guess exclusion needed.
- **C (Season-0)**: exhaustive per-site table. Real substitution
  engine is in shared `matchesEpisode`/`matchesSeasonTitle`
  (falsy season → season ignored). Per-scraper gates/coercions
  catalogued; sorozatcc already safe; caches already S0/S1-distinct.
- **D (StreamRuby dedup)**: duplication is the norm — 60s partial TTL
  re-mints a session per re-list (~120/episode/2h), feeding cap-100
  churn. Safe reuse = post-prepare, same `mode`+`refUrl`, same object;
  skip-prepare verdict caching explicitly rejected.
- **E (integration/security)**: hard guardrails — no `{streams,
  errorCode}` across `scraper.fn` (addon drops non-arrays), no codes
  on cached stream objects, codes never from `err.message`; packer
  fallthrough needs terminal returns + VOE-guess exclusion; Season-0
  sweep unsafe without matcher fixes; dedup post-prepare only, raise
  sid entropy, bounded maps.
- **F (historical)**: all 11M/11N deferred items re-verified still
  real in code; two cheap stragglers found (`meta.js:567` S0
  coercion, stale "sole finisher" comment — comment left, noted).

## 3. Reproduced root causes (all failing tests first)

| # | Defect | Reproduction |
|---|---|---|
| 1 | Diagnostics collapse | ALS had no events; `settleEmpty` 14 sites → identical `{status:0}`; probe verdicts carried no reason |
| 2 | Packer BBB decoy terminal | Stub fixture: BBB `.m3u8` emitted, real MP4 suppressed, secondary never attempted |
| 3 | Packer-empty terminal (7 SLDs) | streamwish HTML-MP4 → dropped → `[]` terminal; direct `.m3u8` on streamwish SLD → `[]` |
| 4 | `matchesEpisode` S0→any-season | Executed: `S01E05` matched S0E5 request; bare `5. rész` matched S0 |
| 5 | Per-scraper S0 gates/coercions | `Boolean(meta.season)`/`season\|\|1`/`parseInt\|\|1` sites (Agent C table) |
| 6 | StreamRuby duplicate sessions | Sequential + concurrent extracts minted 5 distinct sids for one refUrl |
| 7 | Dedup stale-URL throttle burn (found during 11O) | Register-dedup returning old session made 11K concurrent-remint test fail deterministically (playlist remint consumed 30s throttle) → fixed by refreshing URL fields on reuse |

## 4. Files changed

Production: `src/utils/scraper_status.js` (reason enum/events/
`diagFromErr`/`terminalReason`), `src/utils/hosters.js` (dispatcher
notes, BBB HLS filter, packer fallthrough + VOE-guess exclusion,
packer-cap default already 11N), `src/utils/netmozi_hosters.js`
(`settleEmpty(reason)` at all sites), `src/utils/streamruby.js`
(register dedup + field refresh, sid 12-byte entropy, prepare notes,
fbUrls cap), `src/utils/hlsSessionProxy.js` (urls cap),
`src/utils/crypto_decoders.js` (probe `reason` field incl.
timeout-vs-cancelled distinction), `src/utils/meta.js` (S0 type
inference, mediaklikk-program parse, TMDB ep-list S0 kept),
`src/cache.js` (no change in 11O — was 11N), `src/addon.js`
(runProvider ALS wrap + `[Stream] diag` log line),
`src/scrapers/videa.js` (matchers + gates), `filmvilag.js`,
`filmezek.js`, `jobbmintatv.js`, `dmdamedia.js`, `hdmozi.js`,
`mesefilm.js`, `videakid.js`, `indavideo.js`, `onlinefilmek.js`,
`sorozatok_net.js`, `netmozi.js`, `mediaklikk.js` (parser + export),
`src/catalog.js` (S0-preserving season coercion + modulo wrap),
`server.js` (`/api/test` S0 parse, provider-test additive
`reason`/`stage`), `package.json` (11O suites wired).

Tests: `scripts/test-phase11o-diagnostics-packer.js` (14),
`scripts/test-phase11o-season0-sessions.js` (15). No existing test
expectations were changed in 11O.

## 5. Diagnostics design (Batch A)

Closed 14-code enum `{no_episode, no_links, provider_request_failed,
blocked_or_auth, unsupported_host, extraction_failed, expired_token,
invalid_url_or_redirect, invalid_media, media_validation_timeout,
unsupported_playlist, proxy_session_failed, cancelled, timeout}` +
stage enum, carried **only** in the pre-existing ALS side-channel
(capped 8 events/request; no-op outside context). `diagFromErr`
reads only `e.code`/`e.cause.code`/abort state — never `err.message`.
`terminalReason` selects by fixed priority. Visibility: log-only
`[Stream] diag provider=… reason=… stage=…` in addon (never in
`cleanResult`/cache/public response) and additive `reason`/`stage`
fields on `/api/provider-test` (legacy `status` untouched).
`probeMp4Signature` gained additive `reason` (status bucket
403→blocked, 404/410→expired, own-deadline→media_validation_timeout,
caller-abort→cancelled). `OVERLOAD` deliberately stays out of the
enum (existing 503 path).

## 6. Packer dispatcher before/after (Batch B)

Before: non-empty packer terminal for all 9 SLDs with no usability
check; empty fallthrough only filemoon/luluvdo.
After: BBB filter also in HLS loop; empty packer falls through for
the whole family (filemoon→Byse, luluvdo→LuluVid via extra
dispatcher; others→direct passthrough); packer SLDs excluded from
VOE-guess (no duplicate fetch). Successful packer results keep
exactly the previous terminal behavior; no merging, no reordering.
Residual (documented, needs live template evidence): ftyp-valid ad
clips and decoy `.m3u8` strings still terminally shadow dedicated
extractors — a signature probe provably cannot separate them.

## 7. Season-0 audit outcome (Batch C)

Fixed: shared matchers (`matchesEpisode` S0 semantics incl. bare-
episode rejection for S0/`sNum!==1`, `matchesSeasonTitle` null-guard),
`generateSearchQueries` paired gate, meta type-inference (4 sites),
mediaklikk-program parse (meta.js + scraper), TMDB ep-list keeps S0,
catalog `Math.max(1,…)` coercions (4 sites) + modulo wraps,
`/api/test` diagnostic S0, and per-scraper gates in videa (658),
filmvilag, filmezek (×3), jobbMintATV (×2), dmdamedia (×2), hdmozi
(×4), mesefilm, videakid (×2), indavideo (×2), onlinefilmek (×5),
sorozatok_net, netmozi (entry/targetSeason, `??` builders, paired
gates incl. verification/submit postBodies, episode-builder finite
checks now admitting S0). Sorozatcc verified already-safe (guard
tests). Caches were already S0/S1-distinct (verified, no change).
Regular-season behavior preserved by construction (null/undefined
paths unchanged); pinned by existing suites + new S0 matrix.
Remaining provider-limited: sites may simply not serve `/s0/…`
routes — now they fail closed instead of silently serving S1.

## 8. StreamRuby deduplication decision (Batch D)

Implemented Tier-1 only (Agent E guardrail over D's optional Tier-2):
`registerRubySession` reuses a live session when `mode`+`refUrl`
(verbatim post-prepare `finalUrl`) match and age ≤2h — lookup before
prune, same object returned (remint single-flight identity intact),
URL fields refreshed from the just-prepared decision, LRU touched
without refreshing `created`. Sid entropy raised 6→12 bytes.
Prepare still runs per call (no verdict caching). Concurrent
extracts for one refUrl converge to one sid (synchronous register).
Tests: unit (mode/refUrl/expiry/no-refUrl), sequential extract
(same sid, prepare ran twice), concurrent ×5 (one sid), end-to-end
fallback serving after reuse. One 11O-introduced regression
(throttle burn, §3 #7) found by 11K suite and fixed same-phase.

## 9. New regression tests and results

`test-phase11o-diagnostics-packer.js` **14/14**,
`test-phase11o-season0-sessions.js` **15/15** — all failing
pre-fix (21 distinct defect checks reproduced; counts include
guard pins). Offline-tested.

## 10. Full test / benchmark / soak results

`npm test` **exit 0** (second run; first run hit only the known
load-dependent phase10 D1 timing flake at 3288ms vs 2600ms bound —
isolated reruns pass 15/15, pre-existing since 11M). Benchmark:
668 scenarios, 0 failures, 405ms in-suite on a loaded host (63 node
processes at 11M baseline; treat latency as variance, not signal).
Soak passed within the chain. `git diff --check` clean.

## 11. Live verification

One bounded check: production `getMediaMeta('movie','title:A vad
robot')` → `A vad robot / The Wild Robot / 2024 / tt29623480 /
complete:true` — **Live-tested** (picker path after token-set
removal). Packer-secondary, Season-0-live, and session-reuse-live
cases: **not performed** — no known-good embed fixtures in-repo,
NetMozi edge-blocks this host (403 in 11N), budgets kept at ≤2
requests. No extraction or playback success is claimed.

## 12. Remaining known issues

- Extractor-internal reasons beyond dispatcher/probe/httpRequest
  seams (per-scraper `no_episode` vs `no_links` for the 12 scrapers
  without status writes — defaulted to `no_links`).
- Packer ftyp-valid ad-clip shadowing (needs live template probe).
- HLS proxy 16MiB segment hard-502; MP4 legacy-302 Referer loss.
- Whole-page `tt` scan semantics; same-title remake hole (no year
  in ids); meta-abort id-fallback contract (pinned).
- Unprobed MP4 families (Videa/OK.ru/Vidara/OnlineFilmek-direct).
- StreamRuby concurrent duplicate *prepares* still occur (Tier-2
  single-flight rejected on Agent E guardrails; register dedup
  converges sessions).
- `EXTERNAL_PROXY_URL` on a different process breaks session sids
  (pre-existing precondition, documented 11N).

## 13. Readiness

**Ready for a deployment decision.** All four areas implemented
only where reproduced, regression-pinned, full suite green, no 11N
regression (one 11O-self-inflicted regression caught by 11K suite
and fixed). Evidence: Code-reviewed + Offline-tested throughout;
Live-tested only for the TMDB picker path; PC-player verification
still pending.

**Exact next action:** owner-controlled Docker rebuild/deploy, then
the 11N §7 five-scenario PC-player plan — first scenario (StreamRuby
fallback token expiry mid-playback) now also exercises register
dedup under real re-list churn; record start/video/audio/seek.
