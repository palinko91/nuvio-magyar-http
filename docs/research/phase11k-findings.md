# Phase 11K — Discovery, Hoster Extraction & Playback Reliability

Offline-first phase. **No live provider requests were made.** Evidence
levels: **Code verified** (static read of the working tree) and
**Offline fixture verified** (`scripts/test-phase11k-reliability.js`,
16 checks, loopback/synthetic fixtures only). No External TLS,
Provider compatibility, or PC-player playback verification was
obtained; no stream is claimed playable on the actual player.

Architecture premise (unchanged): Docker on the Windows PC does
discovery/extraction/delivery; the LG TV is only an HDMI display.
Nothing here targets webOS/TV decoders.

Starting state: HEAD `8676c52` == `origin/main`; 11H/11I/11J tree
intact (44 tracked modified +1722/−493, 9 untracked entries).
Baseline `npm test` failed once this session at
`test-phase10-runtime` D1 (overload timing, 2640 ms) while five
audit agents launched in parallel, and passed in isolation and in
the 11J final run — recorded as a load-sensitive timing flake, not
a code change (no production code was touched before that run).

## Investigation (5 read-only agents)

A discovery, B hoster extraction, C media validation/HU evidence,
D playback delivery, E diagnostics/coverage. Consensus: detection
logic is often good; it dies at reporting boundaries (`[]` for every
failure cause), and two validation systems (rigorous offline
`src/discovery/media.js`, pathname-only production promotion) never
meet. Implemented fixes below are the subset that is general,
evidence-backed, and offline-validatable; the rest is listed as
remaining weaknesses with reasons deferred.

## Implemented (with root causes)

### Discovery identity (priority 1)
- `matchesEpisode` (shared by videa/indavideo/videakid/mesefilm):
  default-`true` when an episode was requested but the title carried
  no episode evidence → now requires positive evidence (SxEx/NxM,
  rész/epizód both directions, `Episode N`, normalized episode-title
  match). Episode-title comparison is now diacritic-insensitive
  (was raw `includes`, asymmetric). One benchmark vector
  (`bare-title-s1`) deliberately flipped to `false` with comment.
- TMDB `search/multi` title guessing (`resolveHungarianTitle`): when
  the caller knows the expected year, only a ±1-year result is
  accepted; no agreement falls through to Wikipedia/Wikidata
  instead of poisoning all scrapers with a wrong guessed HU title
  cached as "complete" for 6 h. Year threaded from the three
  call sites that have it.
- NetMozi search type filter: a filtered-empty result no longer
  falls back to the unfiltered (wrong-type) candidate list.

### Hoster extraction safety (priority 2)
- Packer unpackers bounded: page-controlled `c` was unbounded and
  `a=0/1` recursed forever in all three copies
  (`unpackPacker`, `generalUnpack`, `unpackPackerAll`). All now
  require `a>=2`, `0<c<=10000`. Packer hoster prefers the bounded
  multi-block `unpackPackerAll` (quote variants), legacy copy as
  fallback. Pure functions — zero wire change.

### Media honesty (priority 3)
- VOE `hlsVerified` no longer means merely "master readable and
  declares a height". New `probeHlsMaster` also fetches the top
  variant + its AUDIO-group rendition and runs the existing strict
  `extinfDrift`; a proven CMAF mistiming (the documented 1923
  audio-only/black defect) strips `hlsVerified` (emits
  `hlsDriftMistimed:true`) so the MP4 sibling ranks first.
  Unknown (no separate rendition/live/fetch failure) stays
  `driftMistimed:null` — never treated as proven-good. Probe still
  gated on the MP4-sibling case to bound added fetches.
- StreamRuby candidate identity: renditions are keyed on the
  `LANGUAGE` attribute only (a `NAME="magyar"` rendition without
  LANGUAGE can no longer invert HU/EN candidates before PTS runs
  and mint a false `pts` label); the top variant's `AUDIO` group
  is captured and group-matching renditions are preferred.

### Playback delivery (priority 6, two P0s from Agent D)
- Ruby proxy sessions are re-mintable: sessions store `refUrl`; on
  upstream 403/expiry at playlist or segment fetch the proxy
  re-runs `prepareStreamRuby` once per 30 s/session and continues
  under the same sid (previously a 410/502 dead end, compounded by
  the 60-min VOD cache pinning the dead sid — proxied aggregates
  now also cache at the partial TTL).
- Proxy playlist rewrite is by **position**, not exact-string match
  against the prepare-time snapshot (rotated signed segment URIs
  previously leaked verbatim to the client with wrong headers);
  the fetched playlist refreshes the segment snapshot. All tag
  `URI="…"` attributes are blanked (was MAP/KEY only), fail-closed.
- NetMozi Mindjart path passes `opts.hostUrl` to `resolveAnyEmbed`
  (was literal `null`, silently downgrading StreamRuby verified
  modes to the unverified direct master).
- MédiaKlikk master rewrite resolves URIs with `new URL()` (handles
  `../`, `/abs`, `//host`, pre-queried URIs; master query inherited
  only when the URI has none) and emits
  `#EXT-X-INDEPENDENT-SEGMENTS` in the header block.
- Remux Range parser: malformed ranges (`bytes=-`, `bytes=`) no
  longer produce `Content-Range: bytes NaN-…`; header ignored → 200.

### Diagnostics (priority 7)
- Addon chokepoint logs a bucketed error code per provider
  (`provider:error(0):CODE`) — code/name only, never `err.message`.
- `server.js`: whole-`Error` dumps and `err.message` passthroughs on
  upstream-facing endpoints replaced by a sanitized `errDiag()`
  bucket; provider-test timeout race now reports `status:'timeout'`
  instead of generic `error`. Operator-authenticated stats/import
  messages unchanged.
- Diagnostics ride existing channels only (no new subsystem, no
  user-facing verbosity change, no URLs/tokens/cookies logged).

## Tests (offline)
New `scripts/test-phase11k-reliability.js` (16 checks): matchesEpisode
matrix; packer bounds incl. hostile `c=999999999`, `a=0/1`;
`probeHlsMaster` mistimed/aligned/no-audio-rendition;
LANGUAGE-only StreamRuby candidates + AUDIO-group capture;
MediaKlikk rewrite shapes; Ruby proxy token-rotation re-mint +
position rewrite + URI blanking + Range edges — all against a
loopback fixture server with synthetic TS. Wired into `npm test`.
All pre-existing focused suites for touched modules pass
(benchmark 530 distinct/0 failures, streamruby-production,
1923-regression, media-honesty, scraper-fixes, phase10-runtime,
sorozatcc-dtube/discovery).

## Remaining weaknesses (deliberately deferred, with reasons)
- **NetMozi TLS verification flip** — still off by default; needs
  the controlled live chain check (unchanged from 11J).
- **Undici auto-follow + uncapped reads** (RPM dispatcher copy, VOE
  direct copy, Mindjart listing): migration to pinned/manual
  transports needs per-caller wire-identity care (VOE mirror
  allowlist, RPM modes) beyond this phase's safe scope.
- **`matchesEpisode` default change is title-level only** — sites
  that never check episode (filmezek) and weak heuristics
  (sorozatok_net last-two-integers, mediaklikk positional
  numbering) still need per-site evidence patterns; not blindly
  rewritten here.
- **Catalog partial-result TTLs + generation scoping for
  meta/catalog caches** (Agent A #4/#5): needs cache-shape changes
  with broader test surface; the 2-min negative tiers bound harm.
- **No production `inband`/`rendition` HU producer** except
  StreamRuby `pts` (MP4 box parse not added); `row` labels still
  collapse with `pts` in sorozatcc display strings (cosmetic,
  sorter tiers remain honest).
- **Dispatcher shadowing** (filemoon→packer terminal, luluvdo→packer):
  de-shadowing needs live template evidence to avoid double-fetch
  regressions; packer now covers more shapes via `unpackPackerAll`.
- **Muxed-HU passthrough** still uses validate-then-fetch with an
  8 s total deadline incl. body streaming (slow segments can abort);
  needs an idle-timeout streaming design.
- **Discovery `media.js` remains unwired in production** (pathname
  promotion persists for direct `.m3u8`/`.mp4` passthrough);
  wiring it as a promotion gate needs the Agent C hardening first
  (AUDIO-group join, CODECS video requirement, KEY/BYTERANGE notes).
- PC-player behaviour (proxyHeaders honoured? Range across 302?
  CC-reset tolerance?) is unevidenced in-tree; nothing here claims
  actual playback.

## Evidence summary
Implemented: items above. Offline tested: 11K suite (16) + all
focused/existing suites. Live provider verified: **none**.
Actual PC-player playback verified: **none**.

## Consolidation addendum (verification + remaining-issue resolution)

The implementation above was re-verified against current code, and
the deferred high-priority items were investigated; confirmed
defects were fixed (all offline-tested in the extended 11K suite,
now 26 checks):

- **A. Stream delivery deadline — CONFIRMED defect, fixed.**
  Muxed-HU passthrough passed `combineSignal(ctrl, 8000)` to
  `fetch()`, i.e. a total-lifetime abort 8 s after fetch start
  regardless of streaming progress. Now connect+headers budget
  (cleared on response) is separated from a stall watchdog
  (FETCH_TIMEOUT_MS of silence destroys the stream). Deterministic
  fixture test: trickling segment (≈960 ms total, 400 ms budget)
  completes; stalled segment is cut.
- **B. Session lifecycle — dedupe added.** Concurrent segment
  requests on an expired token previously raced independent
  re-mints (or failed fast on the rate limiter while one ran).
  `tryRemintRubySession` now shares one in-flight promise per
  session (30 s interval applies to starting new mints). Fixture
  test: 5 concurrent expired-token segment fetches → exactly 1
  embed re-mint, all 200. Sliding 2 h session TTL + partial-TTL
  aggregates (60 s) already in place; session loss on restart
  remains (in-memory only, by design).
- **C. Undici residuals — all three migrated (concrete gaps).**
  RPM dispatcher: plain fetch auto-follow ≤20 hops + uncapped body
  → pinned `safeFetchText`, fixed-host allowlist (3 constants),
  1 MiB cap, wire UA preserved (benchmark scenarios re-pointed to
  the fetch-backed seam, assertions unchanged). VOE-direct:
  auto-follow + uncapped `text()` → manual redirects applying the
  existing mirror policy to HTTP hops + 2 MiB reader cap.
  Mindjart listing: auto-follow carrying the session Cookie to
  arbitrary hosts + uncapped read → manual exact-host
  (mindjart.megnezed.com) redirects + 2 MiB reader cap, exported
  helper with gate-classification behavior preserved.
- **D. Cache correctness — fixed where stale/incorrect.** Catalog
  search: per-source failure now flags `_partialSearch` →
  short (2 min) TTL instead of hiding a dead source for 1 h.
  Generation scoping: `invalidateVodCacheOnVerification` also
  clears catalog meta/search caches; bounded-cache `clear()` +
  epoch guard prevents in-flight pre-clear loads from
  repopulating. Shelves cache (catalogs.js, 24 h) deliberately
  not generation-scoped — deferred, bounded by shelf semantics.
- **E. Episode heuristics — evidence-based partial fixes.**
  Filmezek: substring season test `includes('1.')` provably
  matched "11." → anchored `matchesSeasonTitle` (évad/Season/SxE
  only). Sorozatok.net: anchored SxE/NxM/évad+rész patterns now
  win; last-two-integers kept only as fallback. MediaKlikk
  positional numbering: **deferred** — API order is site-curated
  and no fixture evidence shows it wrong; rewriting it blind
  risks breaking a working series path.
- **F. Dispatcher shadowing — confirmed, conservative fix.**
  Packer branch was terminal for filemoon/luluvdo, making
  Byse/LuluVid unreachable via `resolveAnyEmbed`. Packer-empty
  now falls through to the extra dispatcher for those two SLDs
  only; packer-success and all other packer hosts unchanged.
  No live template evidence was gathered (per constraints).

Verification of the original 11K claims (all confirmed in code):
matchesEpisode normalization/patterns/no-default-accept; TMDB
year guard; NetMozi type filter; packer bounds in all three
copies (no other `while(c--)` sites exist); VOE drift wired to
production ranking (`hlsVerified` consumed by the addon sorter
demotion); StreamRuby LANGUAGE-only + AUDIO-group preference;
refUrl storage, rate-limited re-mint (now deduped), position
rewrite + snapshot refresh, fail-closed URI blanking, partial
TTL, Mindjart hostUrl, MediaKlikk `new URL()` rewrite, Range
NaN guard; bucketed diag codes, sanitized `errDiag`, provider-test
timeout status. Remaining `err.message` passthroughs are confined
to operator-authenticated stats endpoints (local validation text).

Still deferred (unchanged reasons): NetMozi TLS verification flip
(needs controlled live evidence + authorization); discovery
`media.js` production wiring (needs Agent-C hardening first);
catalogs-shelf generation scoping; PC-player behavior unknowns.
