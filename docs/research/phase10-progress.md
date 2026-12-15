# Phase 10 — Runtime Hardening and Concurrency Safety

Resumable journal. Baseline first, then D2 → D3 → D4 → D1 → endurance,
per brief §9 (any reordering justified here before implementation).

## Stage 0 — Baseline (2026-12-15)

- Branch `main`, HEAD `837cdb0`, nothing staged. 27 modified + 15
  untracked (42 porcelain lines) — exactly the Phase 9 end state.
  No reset/stash/clean performed.
- `npm test` baseline: **exit 0** — 219 legacy checks, benchmark
  668 scenarios / 530 distinct, phase9-fixes 5, soak smoke passed,
  secrets clean (15 files). ~38s wall.
- Agents launched (read-only): D2 disconnect lifecycle, D3+D4
  provider/meta races, D1 admission design. Implementation order
  confirmed after consolidation (expected: D2 → D3 → D4 → D1).

## Stage 1 — Consolidated design (D2/D3/D4/D1 agents)

Order confirmed: **D2 → D3 → D4 → D1** (brief order). Structural note:
the inflight entry restructure (D2 refcount, entry-owned
`overallCtrl`) is shared infrastructure for D3 (provider limiter
inside the same scrape closure) and D1 (global slot acquired inside
the inflight promise, joiners free). D4 meta single-flight lands
after D3's hard meta race so late-loader writes can be
completeness-gated.

Key decisions:
- Disconnect signal: `res.once('close')` + `!res.writableEnded`
  guard, detached on `finish` (server.js middleware mints
  `req.clientSignal`; `finish` alone never fires on disconnect;
  `req.on('aborted')` deprecated, dropped).
- Shared work: refcounted inflight entry — abort only at refs==0;
  cache-write guard `!entry.cancelled`. Catalog/meta `getOrLoad`
  layers: check-before-send only this phase (own refcount = follow-up).
- D3: per-provider limiter held until underlying settle (slot NOT
  freed at race loss) + force-release grace; saturated = skip +
  `overload` classification → partial TTL. Hard meta race +
  `try/finally` overallTimer. Cheap signal plumbing first incident:
  `scrapeNetMozi` signal, `netmoziTlsRequest` honor signal, `dmdaRequest`.
- D4: `getMediaMeta` per-key single-flight with loader-owned signal,
  completeness-gated writes (partial never overwrites complete;
  placeholders get short TTL), `getSeriesEpisodes` signal param +
  single-flight, `getOrLoad` identity-checked delete, fabricated
  catalog metas get `_complete=false`.
- D1: new `src/utils/limiter.js`; global VOD scrape slot (4/16/5s,
  Vercel 2) acquired inside inflight promise after cache check;
  per-provider 2/0 reject-fast; catalog/meta/subtitles/diag/live
  limiters inside loaders/handlers; overload shapes 503 (stream/
  live/diag) vs 200-degrade (catalog/meta/subtitles); env-tunable +
  `ADMISSION_DISABLED` kill-switch. Defaults from fan-out math
  (~50 peak sockets/cold scrape × 4 ≈ 200 < 220MB heap budget).

## Stage 2 — Implementation (2026-12-15)

New `src/utils/limiter.js` (FIFO semaphore, bounded queue,
deadline-aware rejection, per-call wait override, idempotent
release, stats, env parsing + `ADMISSION_DISABLED`, singleton
limiters + lazy per-provider limiters).

- **D2**: `server.js` mints `req.clientSignal` at middleware top
  (`res.once('close')` + `!writableEnded`, detached on `finish`);
  stamped into stream/test configs; addon inflight entries are
  refcounted (`VOD_INFLIGHT_ENTRIES`, attach/detach, abort only at
  refs==0, cache-write guard `!entry.cancelled`); joiners race their
  own signal and return promptly; subtitles thread the signal
  directly (no dedup there); live/direct-MédiaKlikk pass signal +
  check between stages; StreamRuby `sendText` write-after-close
  guards + passthrough destroy-on-close. Catalog/meta sends are
  `isClientGone`-guarded (their `getOrLoad` layers stay check-only).
- **D3**: per-provider limiter slot held until underlying settle
  (force-release at race+grace 5s, logged); queueing acquire bounded
  by remaining race budget (reject-fast was measured to starve
  scrapes when global concurrency > provider cap — fixed, see
  journal bug note below); saturated → `overload` classification →
  partial TTL; hard meta race in addon + `try/finally` overallTimer;
  late results dropped (race semantics preserved, cache unchanged —
  tested); `netmoziTlsRequest` honors signal + 25s absolute cap;
  `scrapeNetMozi`/`dmdaRequest`/`searchAndScrape` thread signal;
  `cfRequest` abort listener detached on settle.
- **D4**: `getMediaMeta` per-key single-flight (`META_LOADER_INFLIGHT`,
  loader-owned 25s signal, caller abort → id-fallback object without
  cancelling shared load); completeness classification (placeholder/
  id-as-title titles incomplete) → partial entries get 10-min TTL and
  never downgrade a complete entry; `getSeriesEpisodes` signal param
  + single-flight wrapper; NetMozi meta loaders accept `{signal}`;
  `getOrLoad` identity-checked in-flight delete; fabricated catalog
  metas (MédiaKlikk 1-video fallback, NetMozi placeholder) get
  `_complete=false` → short TTL.
- **D1**: global VOD slot (4 conc / 16 queue / 5s wait; Vercel 2)
  acquired inside the inflight promise after cache check (joiners &
  cache hits free; overload never cached); per-provider 2 conc /
  8 queue, wait = remaining race budget; catalog limiter inside
  search loader, meta limiter inside catalog `getMeta` loaders,
  subtitles limiter inside `getSubtitles` (post-cache-check), diag
  limiter + shared per-provider cap on `/api/provider-test`, live
  limiter on addon live branch + `/api/live`. Overload shapes:
  stream 503+Retry-After+no-store, live 503 EXTM3U, diag 503 JSON,
  catalog/meta/subtitles 200-degrade + Retry-After + no-store.
  All env-tunable (`ADMISSION_*`), defaults documented in limiter.js.

Bug found by soak during implementation: reject-fast per-provider
caps (initial D3 design) caused synchronized-wave starvation
(cold 44/120 streams in debug repro). Fixed to deadline-aware
queueing acquire; cold+warm back to 120/120. Phase 4 test updated
for D4 loader-owned-signal semantics (fallback contract kept,
direct fetch-abort observation removed).

Tests: `scripts/test-phase10-runtime.js` (15 checks: limiter units,
D2 solo/pair/both/pre-aborted, D3 saturation + late-drop, D4
single-flight/completeness/caller-abort, HTTP raw-socket disconnect,
HTTP diag overload). Wired into `npm test`. Soak phases 4/5
converted from `info()` known-issues to `record()` gates
(peak≤2 bounded + providerActive==0; disconnect drains <3s).

## Checklist

- [x] Consolidate agent findings; decide order (justify deviations)
- [x] D2: disconnect propagation + deterministic tests
- [x] D3: bounded outstanding provider work + tests; soak phase 4 gate
- [x] D4: meta single-flight + completeness guards + tests
- [x] D1: admission limits + overload responses + tests
- [x] Endurance: full npm test; 20k benchmark; 5-min, 15-min and
      30-min soaks (all stable)
- [x] Final report (§10); cleanup verification

## Endurance results

- Full `npm test`: exit 0 (219 legacy + benchmark 530 distinct +
  phase9-fixes 5 + phase10-runtime 15 + soak smoke). One legacy
  Phase-4 test updated for D4 loader-owned-signal semantics
  (fallback contract preserved).
- 20,000-request stage: passed, p50=20ms p95=23ms p99=24ms,
  heap +5MB post-GC, handles 3→13.
- 5-minute stage (time-bound, cap 1M): **111,100 requests**,
  p50=20ms p95=23ms p99=24ms max=27ms, heap +7MB post-GC,
  handles 1→11, 0 external fetches, wall 343s. One gate assertion
  was wrong (total invocations vs outstanding peak — slots recycle
  legitimately); corrected to assert peak≤2 + active==0 and
  re-verified on the short soak.
- 15-minute stage: **333,100 requests**, p50=20ms p95=23ms p99=24ms
  max=32ms, heap +8MB post-GC, handles 1→11, all 16 phases passed,
  wall 947s. Growth flat across 20k (+5MB) → 111k (+7MB) → 333k
  (+8MB): no leak trend.
- 30-minute stage: **665,900 requests**, p50=20ms p95=23ms p99=24ms
  max=29ms, heap +11MB post-GC, handles 1→11, all 16 phases passed,
  wall 1843s. Flat growth confirmed at every scale.

Final verification: full `npm test` exit 0 before endurance runs
(soak re-verified after the gate-assertion fix); no Phase-10
processes remain; port 7131 diag server untouched (PID 839951);
/tmp phase10-* removed. Git: `main` @ `837cdb0`, nothing staged,
30 modified + 18 untracked (48 porcelain lines). No commit/push/
deploy/Docker action.

## Log

- 2026-12-15 Stage 0 done. Next: consolidation, then D2 slice.
- 2026-12-15 Stages 1–2 done: D2/D3/D4/D1 implemented + tested;
  endurance 20k + 5-min passed; 15-min running.
- 2026-12-15 Stage 3 done: 15-min (333,100 req) and 30-min
  (665,900 req) soaks passed, heap flat. Phase 10 complete.
  Next step if continuing: catalog/meta `getOrLoad` refcount
  threading (currently check-before-send only), remaining
  signal-blind scraper-local extractors, live probes from
  Phase 9 gates.
