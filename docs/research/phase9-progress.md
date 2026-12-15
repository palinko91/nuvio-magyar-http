# Phase 9 — Long-Running Reliability, Coverage and Endurance Campaign

Resumable journal. Update at end of every major stage with: tests run,
changed files, remaining tasks, benchmark counts, resource usage, cleanup.

## Stage 0 — Baseline and protection (2026-12-15)

### Git state (verified, matches brief — no discrepancies)

- Branch: `main`
- HEAD: `837cdb00ac8cd6d61c28338440b5cade23ab8845` (`837cdb0`)
- Staged: **nothing**
- Modified (unstaged, 26 files, +633/−386):
  `.github/workflows/docker.yml`, `README.md`, `package.json`,
  `scripts/test-sorozatcc-dtube.js`, `server.js`, `src/addon.js`,
  `src/scrapers/{dmdamedia,filmezek,filmvilag,hdmozi,indavideo,jobbmintatv,mediaklikk,mesefilm,netmozi,onlinefilmek,sorozatcc,videa,videakid}.js`,
  `src/utils/{crypto_decoders,hosters,http,linkpayload,meta,netmozi_hosters,streamruby}.js`
- Untracked (11 files):
  `docs/research/{ecosystem-audit-2026-12-15,hoster-support-matrix,site-hoster-relationships,site-support-matrix}.md`,
  `scripts/{check-fixture-secrets,test-audit-phase0-3,test-audit-phase4-deadline,test-audit-phase7,test-hu-evidence,test-media-honesty}.js`,
  `src/utils/deadline.js`
- Up to date with `origin/main`. No reset/checkout/clean/stash performed.

### Baseline offline gate

`npm test` (before any Phase 9 change) — **exit 0, 219 checks passed**:

| Suite | Checks |
|---|---|
| check-fixture-secrets | clean (12 files) |
| test-scraper-fixes | 69 |
| test-sorozatcc-dtube | 48 |
| test-sorozatcc-discovery | 18 |
| test-1923-regression | 9 |
| test-sorozatcc-timeout | 7 |
| test-vod-cache-generation | 8 |
| test-audit-phase0-3 | 6 |
| test-streamruby-production | 21 |
| test-audit-phase4-deadline | 7 |
| test-hu-evidence | 10 |
| test-media-honesty | 9 |
| test-audit-phase7 | 7 |
| **Total** | **219** |

Matches the brief's "219 offline checks passed". Runtime ~4 s, fully offline.

### Phase 4–8 changes read (summary)

- Phase 4: `src/utils/deadline.js` (`combineSignal`, `remainingMs`),
  abort propagation in `http.js`/`meta.js`/`addon.js`.
- Phase 5: `huEvidence` hierarchy (`pts>inband>rendition>row>none>en`)
  in `netmozi_hosters.buildStreamObject`, Sorozat.cc/NetMozi finalizers,
  sorter in `addon.js`; `heightSource` honesty (`declared/probe/none/invented`).
- Phase 6: no invented heights in hosters; `parseHlsHeight`, `sumExtinf`,
  `extinfDrift` in `crypto_decoders.js` (detector NOT wired to demotion —
  thresholds uncalibrated); verified-MP4 > unverified-HLS ordering.
- Phase 7: bounded caches, `UA` pinned undefined on utils paths
  (test asserts current behaviour; fix gated on live re-verification),
  `httpRequest` body cap + abort, StreamRuby LRU touch.
- Phase 8: CI gate in `.github/workflows/docker.yml` + fixture-secrets scan.
- Known limitations carried in: Tier-3 decode (no ffprobe), no live/LG
  verification in offline gate, Sbot/Minochinos unimplemented.

### Environment notes

- `ffmpeg`/`ffprobe`: **absent** (`which` finds only node/npm) — Tier-3
  decode limitation stands; no simulated decoder claims anywhere.
- `/tmp/opencode` is root-owned and not writable by this user; Phase 9
  temp files go to `/tmp/phase9-*` and are removed at cleanup.
- Port 7131 diagnostic server untouched; Docker untouched.

### Multi-agent investigation (Stage 1)

Six read-only agents launched (A benchmark, B HU audio, C media/HLS,
D endurance/runtime, E hoster/scraper, F CI/UA). All returned.

## Stage 1 — Consolidated findings (ranked, evidence-backed)

Fix-first (offline, high confidence):
1. **B1/E6** Wrapper scrapers + `videa_indavideo.js` stamp `• Szinkron`/
   `🔊 Magyar` with no `huEvidence` (sorts as unknown; label≠sorter).
   `videa_indavideo` also invents 480/360 heights, no `signal` param.
2. **B2** NetMozi modern no-signal rows default `foreign` → composed as
   proven `en` (Phase 5 fixed legacy rows only). Verified by execution.
3. **B3** Sorozat.cc: any `magyar|szinkron` substring in hint → `row`
   dub claim (`Magyar felirat`, `Nem magyar szinkron` included).
4. **B4/A-F3** `inband`/`rendition` sorter tiers dropped by both
   finalizers; `buildStreamObject` labels them unknown (label/sort clash).
5. **B5** NetMozi `bingeGroup` built from raw row lang, contradicts
   composed `pts`/`en` evidence.
6. **B10** StreamRuby parser misses `LANGUAGE="hun"/"eng"`.
7. **C-F1** `extinfDrift` unwired and unsafe as-is (per-segment FN,
   tail-trim/malformed FP — reproduced). Harden strictly, do NOT wire
   demotion without live calibration.
8. **C-F2/E7/B9** Legacy/dead builders invent trusted 720/1080
   (`heightSource:'invented'` is consumed but never produced);
   `netmozi.js` finalizer `||720` fallback; three dead formatters.
9. **C-F4** StreamRuby seg0 failure can lose stream vs fallback.
10. **E4** Vidmoly emitted on first-`.m3u8`-regex only (journal: dead).
11. **D6** User `timeoutMs` unbounded in `parseConfig`.
12. **A-F1** Sorter/filter/reject inline-only in `getStreams` — extract
    verbatim to pure exports for the benchmark.

Probe-gated / no-change decisions:
- **UA (E9/F/C-F7 consensus): DO NOT CHANGE.** `"undefined"` verifiably
  sent on `cfRequest`/RPM/Videa-utils paths; one destructure flips 3
  consumers (CF sessions, RPM, Videa/Inda + player headers). Pin per
  consumer in benchmark; live A/B per host required before any change.
- **RPM (E1):** two impls, different AES IVs (`crypto_decoders` vs
  `rpm.js`) — at most one decrypts; `rpm.js` token never sent. No
  fixture in-repo decides the survivor → do not merge blind; pin both
  IVs in benchmark, record as unresolved.
- **Sbot→VOE (E2), Minochinos (E3):** journal evidence strong but stale
  (2026-12-14); no fresh bounded probe run in this session → NOT
  implemented. Gate: fresh row → extraction → in-band media → bogus
  control; streams stay `huEvidence:'none'` until a tkhd parser exists.
- **D1/D2/D3/D4** (semaphore, disconnect propagation, signal threading
  in TLS/meta helpers, meta race): real but larger/riskier — soak
  harness documents them as expected-fail phases; fix only the
  low-risk subset (D6 clamp, videa_indavideo signal) this stage.

Benchmark plan (A): ~746 generated → dedup by `(branchId,outcomeSig)`
→ ≥500 retained; families in `scripts/test-benchmark-phase9.js`.
Soak plan (D): loopback ephemeral port via `require('../server')`,
stub scrapers via `ALL_SCRAPERS`, phases incl. expected-fail D2/D3/D9.

## Stage 2–8 — Implementation (2026-12-15)

### Implemented fixes (offline-tested, fallbacks preserved)

- **B2** NetMozi modern no-signal rows: `foreign` → `unknown`/`Nyelv
  ismeretlen` (`parseMindjartRows`). No-signal rows no longer compose
  to proven `en` or get rank-deprioritised as foreign.
- **B3** Sorozat.cc `classifyLangHint`: token-wise dub/sub/en/none.
  `Magyar felirat`, `Nem magyar szinkron`, `Szinkron nélkül` no longer
  promote to a dub `row` claim; used by finalizer + `selectEpisodeLinks`.
- **B4** Both finalizers + `buildStreamObject` preserve/label
  `inband`/`rendition` as Hungarian media evidence (were collapsed to
  `none` while sorting at tiers 1/2).
- **B5** NetMozi `bingeGroup` token now derives from composed evidence.
- **B6** NetMozi `row` label tiered (`Magyar Szinkron (forrás szerint)`
  vs proven `Magyar Szinkron`); Sorozat.cc repairs stale
  `Nyelv ismeretlen` stamps on `pts` streams.
- **B10** StreamRuby parser accepts `LANGUAGE="hun"/"eng"`.
- **B1/E6** `videa_indavideo.js`: `huEvidence:'none'` +
  `Nyelv ismeretlen` (was unconditional `🔊 Magyar`), heights only
  from attr/name/filename (`declared`) else `0/'none'` (was invented
  480/360), expired `exp` URLs dropped, Inda tokens height-exact only,
  `signal` threaded via `combineSignal`, `parseVideaXmlToStreams`
  exported. Wrapper scrapers (filmezek/hdmozi/filmvilag/onlinefilmek/
  jobb-/dmdamedia): `• Szinkron` stamps → `• 🔊 Nyelv ismeretlen`.
- **C-F1** `extinfDrift` hardened (strict `#EXTM3U`, malformed EXTINF →
  null, EXTINF/URI count equality, equal MEDIA-SEQUENCE gate); still
  NOT wired to demotion (total-sum blind to per-segment mistiming,
  thresholds uncalibrated — wiring needs live VOE fixtures).
- **C-F7** `parseHlsHeight`: only `#EXT-X-STREAM-INF` lines (I-frame
  thumbnails no longer inflate height).
- **C-F2** `netmozi.js` finalizer `||720` → `||0`;
  `buildStreamObject` no longer invents 720 for `declared` w/o height;
  MédiaKlikk VOD probes master (bounded) for real height/`probe`
  instead of hardcoded 1080p FHD.
- **C-F4** StreamRuby seg0 failure → master fallback (was `null`,
  stream lost); aborted external signal still returns `null`.
- **E4** Vidmoly requires playlist fetch returning `#EXTM3U` before
  emitting (dead-server shells with planted `.m3u8` now fail closed).
- **E7/B9** Deleted three dead formatters (`formatNetMoziStream`,
  `formatHosterStream`, `formatDMDAMediaHosterStream`; zero callers,
  invented heights + Szinkron stamps) + corrected dmdamedia header.
- **D6** `timeoutMs` clamped [250,15000] at parse (query/pipe/base64).
- **A-F1** Sorter/filter/reject extracted verbatim from `getStreams`
  into pure exports (`compareAddonStreams`, `passesQualityFilter`,
  `addonRejectReason`, `huRankOf`, `effHeightOf`); existing order
  tests pass unchanged.
- **Soak-found** StreamRuby session prune off-by-one (101 → cap 100).

### Benchmark (Stage 2)

`scripts/test-benchmark-phase9.js`: 668 scenarios, **530 distinct**
(branch,outcome) pairs, 0 failures, ~0.2s. Dedup by
`(branchId,outcomeSig)` with same-branch input-duplicate rejection.
Families: config/deadline/cache/HLS/EXTINF/PTS/sorter/filter/reject/
routing/decoders/HU composition/title matching/gates… Evidence:
offline-fixture=668, live=0, LG/webOS=0 (reported separately, never
conflated). `PHASE9_BENCH_JSONL` writes per-scenario records with
scenarioId/family/expected/actual/evidence/verdict fields.

### Endurance (Stage 3)

`scripts/test-phase9-soak.js` (loopback ephemeral via `require('../server')`,
stub scrapers, fetch guard): short smoke ~28s — cold 120 req p50=193ms,
warm p50=10ms, hang-isolation p95=1598ms w/ streams intact, cache
bounded at 100, inflight drains, heap +3MB after GC. Informational
known-issues documented in-harness: D3 signal-ignoring retention
(provider lived 2500ms vs ~1.2s response), D2 client-disconnect not
propagated (inflight stays 8 after abort). Long stage
(`PHASE9_SOAK_MINUTES=5`, request cap 20000, heap cap +60MB w/ GC
before check): **20000 requests completed** (cap reached before the
5-min timer; total run ~60s), p50=9ms p95=11ms p99=12ms max=16ms,
heap +7MB after GC, handles 1→17, 0 external fetches. The first
attempt false-triggered the heap safeguard on uncollected garbage
(2800 req, post-GC +6MB) — harness fixed to GC before cap check.
15/30-minute stages not run; same env knob, caps unchanged.

### CI (Stage 8)

`npm test` chain appended: benchmark + phase9-fixes + soak
(`--expose-gc`). CI syntax glob fixed `test_*.js` → `test-*.js`.
Gate remains offline-only; publish ordering unchanged.

### Explicitly NOT changed (evidence-gated)

- **UA**: unchanged (undefined pinned per-consumer in benchmark).
- **RPM**: divergent IVs pinned by fixture (dispatcher IV decrypts,
  `rpm.js` IV fails closed); no blind merge — needs live fixture.
- **Sbot→VOE / Minochinos**: not implemented; no fresh probe this
  session. Gate documented in Stage 1. Streams would stay
  `huEvidence:'none'` until an in-band/tkhd parser exists.
- **extinfDrift demotion**: detector hardened but not wired.

## Remaining tasks

- [x] Stage 1: consolidate A–F findings, rank by severity/confidence
- [x] Stage 2: 500-scenario offline benchmark
- [x] Stage 3: bounded endurance/soak tests (short + 5-min stages)
- [x] Stage 4: Hungarian-audio evidence fixes + tests
- [x] Stage 5: extinfDrift hardening (demotion NOT wired — documented)
- [x] Stage 6: hoster/scraper reliability fixes (evidence-backed subset)
- [x] Stage 7: UA investigation conclusion (no change, pinned)
- [x] Stage 8: full `npm test` re-run + final report (§11)

## Final verification (2026-12-15)

- Full `npm test`: **exit 0** — 219 legacy checks (69+48+18+9+7+8+6+21+
  7+10+9+7) + benchmark (668 scenarios / 530 distinct) + phase9-fixes
  (5) + soak smoke (passed). ~36s wall.
- Secrets scan: clean (15 files).
- Git: branch `main`, HEAD `837cdb0` (unchanged), nothing staged,
  27 modified + 15 untracked (42 porcelain lines). No commit/push/
  deploy/Docker action taken.
- Cleanup: no soak/node Phase-9 processes remain; port 7131 diag
  server untouched (PID 839951, up since Dec 14); /tmp phase9-*
  logs removed; ephemeral soak ports closed by harness.

## Log

- 2026-12-15 Stage 0 done: baseline verified, `npm test` green (219).
- 2026-12-15 Stage 1 done: A–F consolidated (see Stage 1 section).
- 2026-12-15 Stages 2–8 done: fixes + benchmark + soak + CI wiring;
  full gate green. Next action if continuing: D1/D2/D3/D4 runtime
  hardening (semaphore, disconnect propagation, TLS/meta signal
  threading) with soak phases 4/5 as regression gates; live probes
  for Sbot/Minochinos/RPM-survivor/UA per documented gates.
