# Phase 11L — Comprehensive End-to-End Nuvio Architecture & Reliability Audit

**Audit-only phase. No production code, tests, or configuration were
modified. No external requests were made. The only new file is this
report.**

Architecture premise: the backend runs in Docker on a Windows PC;
discovery, extraction, proxying and playback happen on the PC; the
LG TV is an HDMI display only. Nothing below targets webOS/TV
codecs, and historical LG-TV playback evidence is **not** counted as
PC-player evidence anywhere in this report.

Evidence labels, used strictly:

- **Code verified** — read in the current working tree with file:line.
- **Offline fixture verified** — proven by an offline suite in `npm test`.
- **Live provider verified** — direct in-tree journal evidence of a
  live provider interaction succeeding (dated; may predate hardening).
- **Actual PC-player playback verified** — **nothing in this tree
  carries this evidence. No site, hoster, or delivery method is
  awarded level 5.**
- **Hypothesis** — reasoned from code; incidence unmeasured.

Support levels (§8 of the brief): 0 not implemented · 1 registered/
recognized · 2 extractor connected to production · 3 offline
regression tested · 4 live provider verified · 5 actual PC-player
playback verified.

## 1. Starting Git state

- HEAD `8676c526f80b29841d…` (8676c52) == `origin/main`, branch `main`.
  Verified at audit start and unchanged at audit end (no commit/push).
- Working tree at start: 46 tracked modified (+2379/−605 cumulative
  vs HEAD, spanning uncommitted 11H/11I/11J/11K), 11 untracked
  entries (`docs/research/phase11h-findings.md`, `phase11j-tls-architecture.md`,
  `phase11k-findings.md`, `scripts/fixtures/`, three phase test
  suites + `test-phase11k-reliability.js`, `src/discovery/linkScore.js`,
  `src/discovery/player.js`, `src/utils/hostMatch.js`).
- Phase ownership: 11H = adversarial hardening + discovery scoring
  (`linkScore.js`, `player.js`); 11I = ordered fallback, host gating
  (`hostMatch.js`), migrations; 11J = TLS architecture (`safeFetch`
  seams, cert fail-fast, ordered fallback in `http.js`/
  `netmozi_hosters.js`); 11K = identity/extraction/media/playback
  reliability + consolidation (drift probe, remint, packer bounds,
  Undici migrations, diagnostics). All preserved untouched.

## 2. Complete production architecture map

```
PC player ──HTTP──► server.js (Express; stream/meta/catalog/live routes,
 │                    /proxy/hls redirector, /proxy-ruby proxy, provider-test diag)
 │                   │
 │                   ├─► src/addon.js getStreams (VOD fan-out, dedup, sort, VOD cache)
 │                   ├─► src/catalog.js / catalogs.js (search, meta, shelves)
 │                   └─► src/utils/meta.js getMediaMeta (identity for stream requests)
 │
 ├─► Metadata: meta.js — tt→Cinemeta+TMDB-find; tmdb:/tvdb:/kitsu:/title: dereference;
 │     PRELOADED_TITLES; single-flight + 6h metaCache
 ├─► Sites: 14 real scrapers (ALL_SCRAPERS, addon.js:45-63) in fast tier + dmdamedia slow
 │     ├─ pinned safeFetch sites (most)        ├─ cfRequest sites (sorozatcc, sorozatoknet)
 │     ├─ netmoziTlsRequest site (netmozi, dmda primary)   └─ raw-fetch legs (mediaklikk player, onlinestream)
 ├─► Hosters: resolveAnyEmbed dispatcher (hosters.js:595) → 13 branches;
 │     resolveExtraNetMoziHoster (netmozi_hosters.js:503) → 6 extractors;
 │     bypass extractors (extractVoeDirectStreams, rpm.js, filmezek OK.ru)
 ├─► Media: pathname/declared-height labelling in production;
 │     probeHlsMaster drift (VOE only, MP4-sibling-gated);
 │     StreamRuby PTS/remux (only real in-band validation)
 ├─► Ranking: addon.js compareAddonStreams (source pref → yearVerified →
 │     demotion → HU tier → effHeight → direct tiebreak)
 └─► Delivery: direct URL (player→CDN) | /proxy/hls 302 | /api/live rewrite |
       Ruby session proxy (muxed/remux) | Ruby fallback direct
```

Stage-by-stage (entry · deps · caches · timeouts · errors · tests):

| Stage | Entry (Code verified) | Caches | Timeout/retry | Error visibility | Tests |
|---|---|---|---|---|---|
| Metadata | `meta.js:getMediaMeta` | metaCache 6h/120; seriesEpisodes 6h/80 | Cinemeta 4.5s; overall addon race | warn lines only; id-as-title fallback | benchmark meta-queries, scraper-fixes |
| Catalog search | `catalog.js:executeMultiSourceSearch` | search 60m/empty+partial 2m | per-source (fetch 1.5–3.5s) | source failures → `_partialSearch` (post-11K) | benchmark catalog-ttl family (thin) |
| Shelves | `catalogs.js:fetchCatalogItems` | 24h/100; imdb map 7d/null 15m | TMDB fetch 2.5–3s | catch→{} | scrapeWorld-ish stubs in benchmark |
| Site search | per-scraper `scrape*` | sorozatcc search 6h/empty 2m; global VOD cache covers results | provider race (fast ≤6s, slow ≤15s) | mostly `[]` (see §15) | per-site thin (see §16) |
| Episode discovery | sorozatcc crawl; netmozi/mediaklikk meta builders | season page 10m/64; meta 6h/10m incomplete | crawl budget; probe ≤5 seasons | sorozatcc `failedSeasons` (best in tree) | sorozatcc-discovery/dtube/timeout suites |
| Hoster dispatch | `hosters.js:resolveAnyEmbed` | — | per-extractor | `[]` collapse (§7) | dtube suite, 11i hostgate, media-honesty |
| Extraction | per-hoster (see §5) | videa/inda extract 15m | 4–8.5s per fetch | collapsed | uneven (§16) |
| Media validation | probeHlsMaster (VOE), StreamRuby PTS/remux-validate; pathname elsewhere | — | probe 2.5s×≤3 fetches | `hlsVerified/hlsDriftMistimed` fields | 11K drift units; streamruby-production |
| HU evidence | tiers pts/inband/rendition/row/none/en (sorter) | — | — | label strings (§9) | hu-evidence suite |
| Ranking | `addon.js:compareAddonStreams` | VOD cache 60m/5m/60s | — | log line with bucketed codes (11K) | media-honesty, benchmark sorter |
| Delivery | direct / 302 / /api/live / ruby proxy (§11) | ruby sessions 2h sliding/100; StreamRuby partial TTL | connect 8s, stall 8s (muxed); remux total 8s+16MiB | 410/502 text; empty-list 200 | streamruby-production, 11K suite |

**Dead / unwired / duplicated (Code verified):**
- `src/discovery/*` (media, player, crawler, analyze, hosterRegistry,
  linkScore, canonical, journal, report, score) — **zero production
  importers** (`discovery/index.js:2-6` states it; grep confirms).
  The entire offline classifier + bounded player-extraction design
  is research tooling only.
- `probeHlsHeight` (`crypto_decoders.js:253`) — imported by
  `hosters.js:2`, **never called in production** (superseded by
  `probeHlsMaster`); used by tests only.
- `extinfDrift` comment "Still NOT wired to demotion" is stale —
  VOE callers consume it since 11K.
- Duplicate pairs with proven divergence: VOE ×2, RPM ×2 (IV
  mismatch pinned by test), packer unpackers ×3, Videa extractors
  ×3 (utils/scraper/wrapper), Indavideo ×2 (scraper copy reintroduces
  invented-360 + token-borrowing the utils copy guards against),
  OK.ru ×2 (dispatcher copy log
...[truncated 33211 chars]