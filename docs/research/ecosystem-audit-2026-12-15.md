# Nuvio Ecosystem Audit — 2026-12-15 (Phase 0–2)

Multi-agent (A site scrapers · B existing hosters · C new hosters ·
D playback · E architecture · F tests), read-only research phase.
Companion files: [site-support-matrix.md](./site-support-matrix.md) ·
[hoster-support-matrix.md](./hoster-support-matrix.md) ·
[site-hoster-relationships.md](./site-hoster-relationships.md) ·
[hoster-findings.md](./hoster-findings.md) (research journal).

**Evidence discipline:** no live crawl was run in this phase; every status
below is code/test/journal evidence, re-spot-verified where load-bearing.
Extraction ≠ playback. HTTP 200 / playlist-fetch ≠ success. LG claims require
device evidence; otherwise *Automatically validated — LG playback unverified*.

## 1. Baseline (verified)

- Branch `main`, HEAD `837cdb0` (`837cdb00ac8…`), clean tree, synced with
  `origin/main` (`palinko91/nuvio-magyar-http`); `upstream` push disabled.
- 805 tracked files; `src/` 36 files (15 scrapers, hoster utils, addon/server).
- Dev machine: diag server `:7131` (pid 839951) and local Docker
  `nuvio-magyar-http` (healthy) — **untouched throughout**. Disk 60G free (76%).
- `ffprobe`/`ffmpeg` **absent** on this machine (verified); no production code
  uses them. Decode-based validation needs a tooling decision first (§5).
- Offline suites re-run by coordinator 2026-12-15: **159/159 checks pass**
  (`test-scraper-fixes` 69, `test-sorozatcc-dtube` 48,
  `test-sorozatcc-discovery` 18, `test-1923-regression` 9,
  `test-sorozatcc-timeout` 7, `test-vod-cache-generation` 8).
  `test-streamruby-production` (~21 checks) inspected, not executed (ephemeral
  loopback fixture server). `npm test` = `scripts/verify.js` is a **live**
  script with wall-clock asserts — not an offline gate, and CI
  (`.github/workflows/docker.yml`) runs only `node --check` + Docker smoke.

## 2. Headline findings (ranked)

### Correctness bugs (cheap, certain)
1. **Missing imports** — `dmdamedia.js:224`, `onlinefilmek.js:255` call
   unimported `isTitleMatch` (exported at `videa.js:737`); runtime
   `ReferenceError` swallowed by catches. `node --check` cannot catch this.
2. **`UA` undefined on utils paths** — `meta.js:1097-1101` exports no `UA`;
   `videa_indavideo.js:1`, `crypto_decoders.js:2`, `http.js:4` destructure it.
   Any fix changes wire identity → needs live re-verification (StreamRuby-grade hazard).
3. **Sorozat.cc normalizer drops `hlsVerified`** (`sorozatcc.js:845-895`) —
   VOE-HLS demotion (`addon.js:703-708`) never fires on that path; top-level
   `headers` also dropped (classic-VOE fallback loses required headers).

### False-positive ranking channels
4. Hardcoded `yearVerified:true` after unverified page checks (5 sites) +
   series paths skipping page checks (6 sites) + lenient shared matchers
   (`videa.js:392,463,587`). Wrong-year/wrong-episode streams rank first and
   suppress the slow tier.
5. **No HU-evidence sort key exists** (`addon.js:692-717`): a PTS-verified
   StreamRuby remux ties with an unverified fallback master (the documented
   black-video path) and loses on insertion order. NetMozi/Sorozat.cc HU-first
   row ranking is never exported as `langRank`, so cross-site a foreign 1080p
   beats a HU 720p dub.
6. Invented heights (Vidmoly 1080p, packer/RPM/direct guesses, VOE classic
   1080p) pollute the height sort and quality filter; "MP4-first" (837cdb0)
   applies only on the VOE payload path and breaks for extensionless URLs.

### Playback integrity
7. VOE CMAF probe checks only that a `RESOLUTION=` line exists — the actual
   defect (video EXTINF mistiming vs audio) is never measured. HLS-only VOE
   (no MP4 sibling) gets `hlsVerified:false`, height 0, and can be
   **quality-filtered out entirely**, contradicting "demoted, never dropped".
8. StreamRuby remux: second audio PID survives transplant; per-segment CC
   reset; `afc===2` PCR packets → mid-playback 502; playlist URI-rotation
   leaks signed segment URLs verbatim (EN audio + token leak). All
   offline-unit-testable today.
9. Signed-URL expiry: 60-min VOD cache + edge `s-maxage=1800` serve URLs
   whose lifetimes may be minutes; no re-mint path (StreamRuby 410 is the
   only expiry signal). Generation roll is in-process only — edge caches
   defeat it (`server.js:692`).

### Orchestration (Agent E F1–F10)
10. Race timeouts don't cancel scrapers (no `AbortSignal`); ~13 scrapers fan
    out unbounded per request; meta resolution *before* the race can exceed
    the whole stream budget (>15s worst case sequential).
11. Fast-*failing* scrapers cached 1h as complete (only timeouts shorten TTL).
12. Duplicated decoders drift: RPM×2, NetMozi payload×2, packer×2, Videa
    RC4×3, Indavideo×2, OK.ru×2, VOE×2. No per-site/per-hoster observability
    on the real path (`stats.js` buckets by path only; extractors `catch{}`→`[]` silently).

### Coverage
13. Zero offline tests for: 11 of 15 scrapers, VOE/Videa-utils/Indavideo/
    OK.ru/RPM/Filemoon/Byse/packer/vTube/Lulu/MixDrop/Vidara extraction,
    pagination, expiry recovery, black-video/decode, Bigwarp assertion
    (rule exists, no test), VOE sort outcome, proxy failure/Range edges, LG.
    Live probe scripts assert nothing and treat HTTP 200 as "works".

## 3. New-hoster candidates (Agent C — probe before any implementation)

| # | Candidate | Evidence | First bounded probe (caps) | Stop conditions |
|---|---|---|---|---|
| 1 | **Sbot→VOE** (Sorozat.cc) | journal live ×5, in-band HU MP4; decoders in-tree | ≤12 req: fresh row → static Hunter decode → `videoplayback.php` → VOE payload → MP4 tkhd (`hun` enabled) + duration window + HEAD/Range-206 + bogus control | JS/human gate beyond static decode; payload shape differs |
| 2 | **Minochinos/Callistanise** | journal ×5, PNG-wrapped TS, HU demuxed (+E03 muxed) | ≤20 req: embed → master → seg0/mid sync-at-70 proof → PTS vs renditions → Range + +60s re-fetch + bogus ×2 | wrapper shape differs; no HU rendition in-band |
| 3 | **Filemoon/Byse shadowing** | 3 sites; which template does `filemoon.*` serve? | ≤10 req on 1 NetMozi/Mindjart target: packer-shape vs `/api/videos` AES-GCM shape + in-band HU check | algorithm mismatch; duration/audio fail |
| 4 | **Dood family** | 3 sites name it; code deprioritises as CF-challenged | ≤8 req: single static GET first | any challenge → reclassify rejected, never spoof |
| 5 | **StreamRuby clones** (`rubystream./rubyvidhub./sruby.`) | 2–3 sites; absent from dispatch, extractor domain-agnostic | ≤15 req: JWPlayer shape + (UA,Lang) one-variable test + PTS classify via existing logic | token binding differs; ambiguous PTS → fallback |

Universal probe rules: ≤2 episodes (1 real + 1 bogus), sequential, ≥2s spacing,
≤30 req/candidate, capture only shapes/status/playlist structure/seg0 checks —
**never store signed URLs/tokens/cookies**; stop permanently on CAPTCHA/JS
challenge/login/DRM, duration <50% declared (decoy), or JS-execution requirement.
Bigwarp player route, Vidmoly `.to` challenge, and download-only hosts stay
fail-closed (evidence in matrices).

## 4. Architecture recommendations (Agent E, phased — smallest first)

0. **Observability only:** per-scraper `{status,ms,count}` log line in addon
   race; non-enumerable `_hosterDiag` stripped before HTTP. No behaviour change.
1. **Honest verification propagation:** `yearVerified: pageCheck.verified` at
   5 call sites; carry `hlsVerified` through Sorozat.cc normalizer.
2. **Partial-on-error caching:** scraper `error`+0 streams → aggregate
   `partial` (60s TTL), not just timeouts.
3. **Missing-import fixes + no-undef gate** (coordinator's addition — do with §1
   above; add offline tests for dmdamedia/onlinefilmek search paths).
4. **Deadline propagation:** per-invocation `AbortSignal` threaded races→
   scrapers→fetch (`AbortSignal.any`); meta phase raced ~2.5s with id-only
   fallback. Hosters first, scrapers file-by-file.
5. **Language rank end-to-end:** `langRank` from NetMozi/Sorozat.cc row
   metadata + `huEvidence`/`heightSource` fields (Agent D design: PTS/in-band >
   rendition > none > en; invented heights sort as 0); one sorter tier.
   Labels: probable → "Magyar?", unknown → **no Magyar claim**.
6. **Honest heights per hoster** (one at a time): direct-m3u8 → packer →
   Vidmoly → RPM → NetMozi `inferHeight`; probed height or `0`+`hlsVerified:false`.
7. **Edge-cache alignment:** generation-aware stream `Cache-Control`.
8. **Decoder dedup by delegation:** `linkpayload`↔`crypto_decoders`,
   `rpm.js` adapter over `resolveRpmStream`; then shared HLS master parser
   and `matching.js` extraction. No generic scraper framework.

Each phase independently shippable/revertible, gated by existing offline
suites + a new regression test in the same style. **None implemented yet.**

## 5. Reliability benchmarks — design (Agent F/D), not yet built

Three separate tiers, never merged:
- **Tier 1 Site:** fixture discovery only — exact episode set, `complete`
  flag, ID round-trip. Non-empty ≠ pass.
- **Tier 2 Hoster:** extraction + media validation — expected kind, video
  track present, honest height, audio evidence matches truth, decoys → `[]`.
- **Tier 3 End-to-end:** Tier1+2 → bounded decode window (video non-black:
  luminance/variance; HU audio evidence) → correct playback path + Range
  contract. Pass ⇒ generate label *Automatically validated — LG playback
  unverified* (machine-emitted).

Verdict taxonomy (13 classes incl. `FAIL_BLACK_VIDEO`, `FAIL_AUDIO_UNVERIFIED`,
`FAIL_FALSE_POSITIVE`, `FAIL_HEIGHT_MISMATCH`, `FAIL_EXPIRED_URL`,
`SKIP_NO_DECODER` downgrade — never silent pass). Since ffprobe is absent,
Tier-3 decode starts as pure-JS TS/MP4 structure checks (segment-0+mid,
≤256KiB Range reads, ≤3 segments, ≤8MB, ≤4s/candidate); ffprobe tier activates
only if the binary exists on the host. **Tooling decision needed** (install
ffmpeg on dev machine vs Docker-only vs JS-only) before Tier-3 decode claims.

500-independent-scenario generation: seeded RNG (master seed committed),
stratified dimension catalogue (site-layout × content-kind × season-mode ×
defects × slug-shape × identity × hosters × URL-format × media-shape ×
audio-truth × failure-injection × cache-state × pagination), independence
enforced by tuple-uniqueness + template-family caps (≤5%, ≥40 families) +
fixture-hash novelty + ≥3-flip min distance + coverage floors. Replaying one
fixture 500× is explicitly not independence. Fixtures sanitised on capture
(no cookies/tokens/signed URLs committed; shape-preserving `REDACTED`).
Live subset: manual/nightly only, ≤25 scenarios, ≤2 concurrent, ≥2s spacing,
stop-on-403/CAPTCHA, results never merged into offline counts.
CI lite: offline suites + bench replay as PR gate; `npm test` redefined to
offline gate, live `verify.js` → `test:live`.

**Current honest counts:** offline asserted checks ≈180 (159 re-run green);
independent live scenarios run in this phase: **0**. The 500-target is
unmet everywhere and must not be claimed until the generator exists.

## 6. Implementation report

### Phase 0–2 (docs) — done
- 4 new docs under `docs/research/` (this file + 3 matrices). No code change.

### Phase 3 (safe code fixes, user-approved) — implemented in working tree, uncommitted
- `src/scrapers/dmdamedia.js`, `src/scrapers/onlinefilmek.js`: added missing
  `isTitleMatch` import from `./videa` (was a swallowed `ReferenceError`).
- `filmvilag.js`, `filmezek.js`, `jobbmintatv.js`, `dmdamedia.js`,
  `onlinefilmek.js`: streams now carry `yearVerified: pageVerified`
  (`pageCheck.verified === true`) instead of hardcoded `true`/absent; series
  paths (no page check) honestly report `false` (demoted + ⚠️ label, still listed).
- `hdmozi.js`: page-verification propagated via out-parameter
  (`extractRpmIdFromHdmozi(…, verifiedOut)`, recursive call preserved).
- `sorozatcc.js`: `normalizeSorozatCcStream` now preserves `hlsVerified`
  (VOE-HLS demotion fires on the Sorozat.cc path again).
- `src/addon.js` (Phases 0+2): per-provider outcome log line
  (`[Stream] providers … fast=id:ok(n),id2:error(0)`, ids/counts only);
  throwing providers join timeouts in marking the aggregate `partial`
  (60s TTL) instead of hiding a transient outage for 1h.
- New tests: `scripts/test-audit-phase0-3.js` — **6/6 pass** (import guard,
  no-hardcoded-`yearVerified` guard, `hlsVerified` passthrough, functional
  error→partial, clean→not-partial, error-only re-scrape).
- Full offline regression: **165/165 pass** (159 pre-existing + 6 new);
  `node --check` over `server.js src/**` clean (CI-equivalent).
- **Live requests made: none.** No servers/browsers/Docker started.
- **Remaining known failures:** §2 items not in Phases 0–3 (UA export,
  invented heights/labels, remux PID/CC issues, expiry/re-mint, deadline
  propagation, `langRank`, decoder dedup, edge-cache alignment) + matrices.
  Nothing marked refined; no integration meets the 500-scenario bar.
  Behaviour note: unverified-page streams from the 6 scrapers now sort below
  verified ones and show the existing ⚠️ warning — intended, streams retained.

## 7. Cleanup report

- Files created: this report + `site-support-matrix.md`,
  `hoster-support-matrix.md`, `site-hoster-relationships.md` (docs only).
- Temp artifacts: one `mktemp -d` test-log dir, removed (`rm -rf`, verified).
  (`/tmp/opencode` is root-owned/read-only here — left untouched.)
- Processes started by the investigation: **none** (offline `node` test
  invocations exited; no servers, browsers, crawlers, or containers).
- Processes untouched: diag `:7131` (pid 839951), Docker `nuvio-magyar-http`,
  all pre-existing services. Disk: 60G free before and after (76% used).
- Git: no commit, no push, no deploy. Working tree: 4 new docs + Phase-3
  code/test files listed in §6 (all uncommitted, for review).

## 8. Phase 4–8 continuation (2026-12-15, user-approved)

Implemented in working tree (still **uncommitted**, no push/deploy):

- **Phase 4 deadlines:** new `src/utils/deadline.js` (`combineSignal` with
  `AbortSignal.any` feature-detect + manual fallback for Node 18, `remainingMs`).
  `addon.js` accounts an overall deadline (meta 4.5s + fast + slow budgets),
  races providers against remaining time, passes per-provider
  `{...meta, signal, deadlineAt}` copies (signal never written to cached meta),
  clears race timers on settle; deadline-aborts classify as `timeout`.
  `meta.js` threads `opts.signal` through 12 fetch sites (fallback order,
  caches and shape preserved; `getSeriesEpisodes` untouched).
  StreamRuby proxy fetches gained the existing 8s timeout alongside
  client-close abort; `prepareStreamRuby`/`rubyFetch*` accept a signal.
  `cfRequest` honours `options.signal` (TLS socket destroy + HTTP combine)
  and both it and `netmozi_hosters.httpRequest` cap bodies at 4 MiB.
  ~26 scraper fetch sites across 12 files now combine `meta.signal`
  (filmezek/hdmozi/videa/onlinefilmek/indavideo/filmvilag/jobbmtv/mesefilm/
  videakid/mediaklikk/netmozi/dmdamedia + documented helpers without meta).
  Not converted (accept-and-document): NetMozi private TLS internals,
  catalog/live-TV routes, sorozatcc sitemap 25s fetch, helper extractors
  without meta in scope. Tests: `test-audit-phase4-deadline.js` 7/7.
- **Phase 5 HU evidence:** additive `huEvidence` field
  (`pts|inband|rendition|row|none|en`, absent≡none) + sorter tier between
  `hlsVerified` and height. Set today only where evidence exists: StreamRuby
  proxied modes `pts`, fallback/no-proxy `none` (no longer labelled Magyar);
  NetMozi/Sorozat.cc finalizers compose resolver-media > row-dub(`row`) >
  sub/foreign(`en`) > `none`, stripping builder Magyar stamps on none/en.
  `hosters.js`/`crypto_decoders` VOE builders emit `none` +
  "Nyelv ismeretlen". Aggregator-wrapper `• Szinkron` stamps deferred
  (absent field ranks them `none` honestly). StreamRuby internals untouched.
  Tests: `test-hu-evidence.js` 10/10.
- **Phase 6 honest heights:** additive `heightSource`
  (`probe|declared|xml|filename|invented|none`); direct-m3u8/packer/
  Vidmoly/classic-VOE/RPM-dispatcher/direct-mp4 builders and the VOE-MP4
  `||720` fallbacks now emit height 0/`none` with digit-free labels;
  OK.ru qMap heights tagged `declared`; DTube tagged probe/filename/none;
  `netmozi_hosters` uses `inferHeightWithSource` (fallback → 0/`none`, no
  more `0p`). Sorter uses effective height (invented/none = 0) inside the
  existing demote-never-drop tier; quality filter exempts unknown heights
  (known heights still strictly filtered); Sorozat.cc normalizer cannot
  resurrect heights from legacy digits when evidence says none.
  Pure `sumExtinf`/`extinfDrift` detector added offline-only (not wired to
  demotion; thresholds uncalibrated). Tests: `test-media-honesty.js` 9/9.
- **Phase 7 cache/decoders:** meta shallow-copy per request (P1 cross-request
  `clientIp` race fixed); edge generation-awareness (private header for
  30 min after a generation roll, P2); StreamRuby touch-refresh eviction
  order (P3); `httpRequest`/`cfRequest` 4 MiB caps (P4); dead NetMozi
  payload copy deleted from `crypto_decoders.js` (grep-proven zero callers;
  `linkpayload.js` is the live copy) + two unused constants removed.
  **UA left `undefined` deliberately** — any value is a wire-identity change
  requiring live re-verification; pinned by test instead. RPM/other decoder
  dedup deferred (live divergence incl. differing RPM IVs — fixture first).
  Tests: `test-audit-phase7.js` 7/7.
- **Phase 8 CI:** `npm test` redefined to the offline gate (fixture-secret
  scan + 12 suites, 219 checks, ~4s local); `test:live` preserves the old
  live `verify.js`. `docker.yml` gains `timeout-minutes: 10`, `npm ci`, and
  the offline step before the Docker build (`publish` inherits via `needs`).
  New stdlib-only `scripts/check-fixture-secrets.js` (clean on tree,
  negative-tested); README `npm test` references updated. YAML parse-verified.
- **Totals:** `npm test` = **219 checks pass** (was 165 at Phase 0–3 baseline;
  StreamRuby suite now included). No live-network tests in the gate.

### Limited live probes (2026-12-15, budget-capped)

Rules honoured: ≤3 requests/candidate, ≥2s spacing, no retries, no tokens/
signed URLs printed or stored, temp script deleted after.

- **Minochinos:** 1 request used — sorozat.cc S28 season page
  `GET /sorozat/79/south-park/evad/28` → **200, 214,760 bytes**. Probe then
  stopped on its own challenge-marker check (incidental page text matched;
  response was a real page, not a block page). Landing/playlist **not**
  fetched; no new HU/media evidence obtained this run.
- **Sbot:** 1 request used — S27 season page → **200, 209,150 bytes**, same
  stop. Landing/Hunter decode **not** attempted this run.
- Viability therefore remains exactly as journalled 2026-12-14 (Sbot→VOE
  chain CONFIRMED ×5 diag-side; Minochinos structure CONFIRMED ×5 incl.
  PNG-wrapped TS). A follow-up probe needs fresh budget approval and a
  stricter interstitial marker (status/title based, not keyword-in-page).

### Media tooling limitation (unchanged)

No ffprobe/ffmpeg on host or in the app container (checked), no cv2.
Tier-3 decode remains unimplemented by design; `extinfDrift` is pure-JS
structure checking only. No system installs were made.

### Still open

Phase 4 remainder (NetMozi TLS/catalog/live routes), wrapper `• Szinkron`
relabels, OK.ru/Videa/Inda heightSource pass-through completion, EXTINF
demotion wiring (needs calibrated live fixtures), RPM/decoder dedup
(fixture-first), UA value fix (live-gated), 500-scenario benchmark
generator, Sbot/Minochinos implementation (probe-gated above),
commit/push/deploy authorization.
