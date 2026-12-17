# Phase 13 — General Hoster Extraction Coverage and Reliability (2026-12-17)

Baseline: `main@3ed6a01` (clean tree, full `npm test` passing before changes).
No commit/push (per instructions); work is uncommitted on `main`.
Upstream remote is fetch-only (`DO-NOT-PUSH`); origin is
`palinko91/nuvio-magyar-http`.

## Baseline

- HEAD `3ed6a010ae3e246467cb17371476021f8021f24b` on `main`, tracking
  `origin/main`, working tree clean.
- Full `npm test` exit 0 at baseline (incl. soak).

## Live inventory — Sandman S2E4 (diagnostic sample only)

14 direct table links from Sorozat.cc `getLinks(4, 84066, 1229)` (all
labelled HU dub; 0 iframe buttons). Traced pre-change with the production
resolver per link, plus bounded static probes (status/content-type/size/
markers only; no signed URLs or cookies recorded).

| # | Hoster (shape) | Adapter (pre) | Embed fetched | Media found | Validated | Stream | Failure stage / category |
|---|---|---|---|---|---|---|---|
| 1 | streamruby.com `/<id>.html` | StreamRuby | yes | master | yes (prepare) | **1 HLS 1080p** | `success` |
| 2 | vidmoly.to `/embed-<id>.html` | Vidmoly (→vidmoly.biz) | 404 shell | none | — | 0 | `media_url_missing` (server-side dead; real=bogus shells, journal-confirmed) |
| 3 | filemoon.to `/d/<id>/<file>.mp4` | Packer, then Byse fallthrough | 200 SPA shell (2.9 KB) | none | — | 0 | `player_config_missing` / `javascript_required` (SPA loads config via JS/API; Byse `/api/videos/<code>` on this origin returns 404 — filemoon.to is **not** the Byse template) |
| 4 | waaw.to `/f/<id>` | **none** | never tried pre-change | — | — | 0 | `unknown_hoster` (pre-change). Live probe: 200 wrapper page whose relative iframe `/e/<id>` carries a player config + one signed CDN `.m3u8` candidate |
| 5 | mxdrop.to `/f/<id>` | MixDrop | challenge page (redirect to mxdrop.st) | none | — | 0 | `anti_bot` (captcha/cloudflare markers; no MDCore source) |
| 6 | streamruby.com `/<id>` (bare) | StreamRuby (+`/embed-<code>.html` retry) | 200 page, no master on either form | none | — | 0 | `player_config_missing` (dead link form) |
| 7 | bigwarp.io `/<id>` | fail-closed prefilter | never fetched | — | — | 0 | intentionally unsupported (ad decoy, journal-confirmed) |
| 8 | savefiles.com `/<id>` | download-only reject | ~110 ms reject | none | — | 0 | intentionally unsupported (download host) |
| 9 | streamtape.com `/v/<id>/<file>.mp4` | direct-.mp4 passthrough probe | 404 | — | probe invalid | 0 | `http_error` (dead link; correctly dropped) |
| 10 | streamruby.com `/d/<id>` | StreamRuby | 200 download page, no master | none | — | 0 | `player_config_missing` (download form, not a player page) |
| 11 | voe.sx `/<id>` | VOE | 404 page (identical size ×2) | none | — | 0 | `http_error` (dead slug) |
| 12 | voe.sx `/<id>` | VOE | 404 page | none | — | 0 | `http_error` (dead slug) |
| 13 | bigwarp.io `/<id>` | fail-closed prefilter | never fetched | — | — | 0 | intentionally unsupported |
| 14 | katfile.com `/<id>` | download-only reject | instant reject | none | — | 0 | intentionally unsupported (download host) |

Post-change re-trace (same links, production resolver per link):

- #1 unchanged success (1 HLS, probed height 1080).
- #4 waaw: now **attempted** (892 ms vs 0 ms): generic fetch → nested
  iframe chase → candidate found → probe rejects the expired signed CDN
  URL (`media_validation_failed`). Honest failure at the correct stage.
- #8/#14 download-only direct links are now pre-filtered before the
  attempt budget (like bigwarp), so ranks after them are always attempted.
- All other links: same outcome, now with correct stage classification
  instead of a collapsed `no_links`.

## Confirmed pre-change defects (Phase 2 audit, 4 independent agents + live trace)

1. **No generic player extraction in production.** Unknown hosts (Waaw,
   Minochinos, Dood…) reached only a bare absolute-URL regex (packer
   family), direct `.mp4/.m3u8` passthrough, or the narrow VOE-guess.
   Structured configs (`sources:[{file:…}]`), media tags, relative and
   escaped URLs, nested iframes, and packed configs on non-packer hosts
   were invisible. (Discovery-side `src/discovery/player.js` had most of
   this logic but was never wired into production.)
2. **Packer HLS emitted unverified and shadowed MP4 siblings.** Any
   `.m3u8` string (even decoy/dead) suppressed MP4 probing; no playlist
   fetch validated it (`hlsVerified:false` at best).
3. **Escaped/relative/entity URLs invisible or corrupted.** Regexes
   required literal `https://`; `https:\/\/…` truncated, `&amp;` signed
   queries emitted corrupted, relative/ protocol-relative missed.
4. **Dispatcher ordering:** direct `.m3u8` passthrough ran *before*
   specific adapters (StreamRuby/Byse URL ending `.m3u8` bypassed
   session/AES extraction); recognized-but-failed secondaries terminated
   the search for `.m3u8` shapes.
5. **Coverage gaps:** StreamRuby clone SLDs (`rubystream`, `rubyvidhub`,
   `sruby`) unrouted; `vidara.com` unrouted (`.to` only); `vtbe.*`
   mirrors unrouted; Byse bare-code links (`/<code>`) unresolvable and
   terminal; Vidara accepted only `streaming_url` and labelled it HLS
   unconditionally; MixDrop searched unpacked text only and passed
   relative `wurl` values to the probe raw.
6. **Orchestration:** attempt cap 10 silently discarded ranks 11–14 of
   14-link episodes; batch size 2; download-only direct links burned
   attempt slots without any resolution attempt.
7. **Honesty escapes (pre-existing, partially addressed):** vTube/
   LuluVid/Vidara heights inferred from page titles escaped the sorter
   demotion (no `hlsVerified` flag when a height was "declared").

## Changes

- **`src/utils/playerExtract.js` (new)** — shared static harvesting:
  structured player-config keys (`file/source/src/url/hls/mp4/stream/…`
  incl. JWPlayer `sources[]`), `<video>/<source>` tags, `og:video` meta,
  bare absolute/escaped (`https:\/\/`, `\u0026`)/protocol-relative/
  relative media URLs (entity-decoded, resolved against the page URL),
  BBB-decoy and emit-gate filtering (credentials/private literals
  rejected), one-level nested-iframe chase (depth 1, ≤2 fetches, parent
  Referer), strong challenge detection, and probe-gated emission:
  HLS must fetch as a playlist (`#EXTM3U` + EXTINF/STREAM-INF; height
  from RESOLUTION only), MP4 via the existing ftyp signature probe;
  definite-invalid drops without shadowing siblings; extensionless
  candidates emit only on a *valid* probe; unverified known-extension
  candidates stay but demoted (`hlsVerified/mp4Verified:false`).
  No JavaScript is executed; packed text comes from the existing bounded
  static unpackers.
- **`src/utils/hosters.js`**
  - `extractPackerHoster` rebuilt on the shared harvester (packed text +
    structured/relative/escaped + iframe chase; HLS probed; dead-HLS no
    longer shadows MP4).
  - Direct `.m3u8` passthrough moved **after** secondary adapters and
    probe-gated (invalid dropped; unverified demoted; probed height).
  - Recognized-but-failed secondaries fall through to passthroughs
    instead of terminating (`.mp4` precedent extended to `.m3u8`).
  - **Generic fallback** for adapter-less hosts behind a Phase 11I-style
    hostgate: https + hosterGate, embed-shaped paths only (prefix/code
    shapes), no query string, no trusted-brand smuggling in host labels
    (prefix labels or suffixed SLDs) or dotted path segments, excluding
    already-attempted families (packer/secondary-recognized/VOE/Vidmoly/
    sbot), bigwarp and download-only hosts. Smuggled URLs
    (`evil.example/voe.sx/…`, `voe.sx.attacker.example/…`, `notvidea.hu`,
    query/fragment smuggles) are never contacted (pinned by tests).
  - VOE payload HLS + classic fallback now pass the emit gate
    (credentialed/private-literal `source` values no longer emitted).
- **`src/utils/netmozi_hosters.js`**
  - vTube/LuluVid: shared harvesting + probe-gated emission, honest
    heights (title inference removed), `hlsVerified` flags set.
  - MixDrop: raw-text `wurl` fallback, relative/protocol-relative
    resolution against the page URL, emit gate before probing.
  - Vidara: alternate response keys (`source/file/url/hls`), probe
    decides HLS vs MP4 (no unconditional HLS label), emit gate.
  - Byse: bare-code links resolve; top-2 sources emitted (was best-only);
    media type by pathname/mime, not substring; emit gate per source.
  - Routing: StreamRuby clone SLDs added (`rubystream`, `rubyvidhub`,
    `sruby` → same domain-agnostic `prepareStreamRuby`); `vidara.com`
    routed alongside `vidara.to` (exact registrables).
  - Test seam `__setHttpRequestForTests` for the extractors' page fetches
    (mirrors the existing safeFetch test seam; production default is the
    DNS-pinned `httpRequest`, unchanged).
- **`src/scrapers/sorozatcc.js`** — attempt cap 10→16, batch size 2→4
  (4 waves, no worse than the old 5); download-only direct links pre-filtered
  before the attempt budget (shared fail-closed list, like bigwarp).
  Phase 12A evidence-aware early stop unchanged.
- **Tests:** `scripts/test-phase13-hoster-extraction.js` (43 offline
  checks: candidate harvesting incl. escaped/relative/structured/meta/
  iframe/challenge, probe verdicts, generic wrapper→iframe success,
  HTML-as-media rejection, expired-candidate sibling fallback,
  extensionless gating, anti-bot no-bypass, referer presence, abort,
  packed config, www variant, direct-passthrough probing + clone
  ordering, StreamRuby clone routing fixture, Byse bare/prefixed/top-2,
  Vidara keys/HLS-vs-MP4, MixDrop relative wurl, vTube decoy skip,
  LuluVid, rank-14 batching, katfile prefilter integration, hostgate
  smuggle non-contact, diagnostic-code hygiene).
  Fixture updates in Phase 11O/11P/media-honesty/11N: media-probe paths
  now serve real playlists/ftyp (the old fixtures served embed HTML for
  every path — exactly the decoy the probes reject); the 11N source pin
  moved to `playerExtract.js` where MP4 emission now lives.

## Live verification (bounded, Phase 8)

| Sample | Result |
|---|---|
| Sandman S2E4 (14 links) | 1 success (#1 StreamRuby, unchanged); #4 Waaw now attempted → candidate found → validation failed (expired signed CDN); rest unchanged with precise categories (table above) |
| South Park S28E3 (3 links) | **Minochinos now extracts** (was 100% silent loss): generic fetch follows the 302 to callistanise, statically unpacks the JWPlayer config, candidates found. Post-review segment-sync probing: the first-segment prefix fetch was inconclusive from this egress, so the stream emits **unverified/demoted** (`hlsVerified:false`); when the prefix fetch succeeds, the journal-documented 70-byte PNG wrap is definite-invalid and dropped (fixture-pinned). Playability needs a strip proxy (separate decision). StreamRuby success unchanged; Vidmoly dead as before |
| Rick & Morty S1E1 via Sorozat.cc (5 links) | All fail with precise stages: VOE dead slug, Dood generic attempt finds no static config (`javascript_required`), Sbot chain fails at/after VOE policy, upfiles shape-excluded by hostgate, vk iframe shape-excluded. (Phase 12 evidence: Videa rescues this episode cross-site; movie/series paths unchanged) |
| Dune: Part Two (movie, addon) | 4 streams via unchanged Videa-based providers — no movie-path regression |

Extraction is **not** claimed playable from playlist validation alone
(Minochinos segment caveat above; LG playback unverified everywhere in
this phase, as throughout prior phases).

## Latency / concurrency notes

- Per-link work for generic/packer links is bounded by an aggregate
  12 s deadline (`totalBudgetMs`, combined with the caller signal):
  embed fetch + ≤2 same-registrable iframe chases + ≤4 HLS probes
  (each playlist + variant + segment-prefix reads) all draw from it;
  aborted work emits nothing further. Settled siblings are preserved
  under the provider race (Phase 12A batcher semantics unchanged).
- Measured live (this egress): Sandman per-link times unchanged except
  Waaw 0 ms → ~0.9 s (now attempted); Minochinos ~1.9 s.
- Attempt budget: 16 attempts at batch 4 = 4 waves (old 10@2 was 5);
  the 6 s fast race still bounds wall time, detached cap (8) unchanged.

## Remaining unsupported / unverified (with reasons)

- **Filemoon proper (`filemoon.to` SPA)**: config requires JS/API
  discovery not present server-side; Byse template does not apply to
  this origin (API 404). `player_config_missing`.
- **Minochinos segments**: PNG-wrapped TS (journal) — extraction and
  playlist validation succeed live; the segment-sync probe rejects
  PNG-wrapped prefixes when the prefix fetch succeeds (fail-closed)
  and emits demoted-unverified when inconclusive. Playback needs a
  segment-strip proxy (separate design decision, not implemented).
- **Waaw**: nested player found; signed candidate expired at probe
  time on this sample. Adapter-less generic path now exists for the
  class; per-link token validity is the hoster's.
- **MxDrop**: anti-bot challenge on this sample — fail-closed, no bypass.
- **Streamtape**: link 404 on this sample (no adapter; direct-probe
  correctly drops). A live Streamtape embed-form link would need its
  own bounded probe before any adapter work.
- **Dood**: no static config (JS player/challenge) — deliberately not
  enabled on recognition alone (prior phases' posture kept).
- **VOE links in samples**: dead slugs (404) — hoster accessible,
  links expired; not a matcher defect.
- **StreamRuby clones**: routed + fixture-tested offline; no live
  example was available to probe (status: extraction-tested-offline).
- Pre-existing residuals unchanged: VOE raw-fetch transport (11F note),
  cookie-jar absence in safeFetch, IPC/reader demotion escapes in
  untouched extractors (OK.ru/Videa MP4 flags), RPM divergent copies.

## Evidence levels after Phase 13

- Generic extraction (unknown-host class incl. Waaw/Minochinos):
  **extracted live** (Minochinos — unverified/demoted after
  segment-sync probing), candidate-found but validation-failed live
  (Waaw sample).
- StreamRuby clones: **adapter exists, extraction tested (offline fixture)**.
- Vidara `.com` / vtbe variants / Byse bare-code: **adapter exists,
  extraction tested (offline)**.
- Everything else: unchanged from the hoster matrix.

## Verification

- New suite: 43 checks passed.
- Full `npm test`: exit 0 (all suites incl. soak).
- `git diff --check`: clean.
- Adversarial review (Phase 9): five independent read-only agents
  (dispatch, extraction, network, media validation, orchestration);
  material findings resolved before finalizing (see addendum below).
- Not committed / not pushed (awaiting approval).

### Phase 13 adversarial addendum

Five independent read-only agents reviewed the Phase 13 diff
(dispatch/hostname, extraction strategies, network safety, media
validation, orchestration). All material findings were fixed before
finalizing and pinned by tests:

- **Media validation (D)**: Byse sources now probe-gated with verified
  flags (were unprobed/undemoted); HLS probe requires a real URI line
  and performs a first-segment sync check (TS sync / fMP4 box;
  PNG-wrapped or HTML segments are definite-invalid) so the
  Minochinos-class family cannot pass as "verified"; height parsed
  only from anchored `#EXT-X-STREAM-INF` lines (comment-spoof-proof)
  and clamped ≤4320; aborted probes never emit; candidates past the
  probe budget are never emitted unprobed; unverified HLS no longer
  shadows valid MP4 siblings; all-invalid pages still chase iframes;
  MP4 probe treats JSON prefixes as invalid.
- **Extraction (B)**: bare-URL regex bounded (delimiter boundary +
  768-char token cap — a measured 11 s quadratic payload now takes
  ~2 ms); packer dictionary substitution uses literal function
  replacers in all three unpackers (`$'`, `$&`, `$$` can no longer
  expand output) with 4 MiB output caps; segment-spoof prefixes are
  inconclusive, not valid; decoy/sample filter expanded
  (BigBuckBunny variants, elephants-dream, sintel, tears-of-steel,
  for-bigger-*, bipbop, samplevideo) on the pathname only; HTML
  comments stripped before harvesting; `data-src`-style glued keys
  skipped; `<track>` no longer harvested; candidate list capped at
  64; `*.localhost` rejected by the emit gate.
- **Network (C)**: aggregate 12 s deadline per embed extraction bounds
  doc+iframe+probe work; Referer values are query-stripped; iframe
  chase restricted to the same registrable domain (multi-tenant
  suffixes like github.io/vercel.app treated as registrables);
  generic→VOE-guess double-fetch eliminated for generic-attempted and
  secondary-recognized hosts; emit gate is https/default-port only;
  `__setHttpRequestForTests` is inert unless
  `PHASE13_ALLOW_TEST_SEAMS=1`; `fetchedShapes` carry host+path only.
- **Dispatch (A)**: hostgate strengthened (brand-prefix SLDs,
  suffixed/prefixed forms, expanded trusted list, unicode-decoded
  host labels, trusted words in any path segment); second-level
  suffix list extended (`co.in`, `com.cn`, …) in shared `hostMatch.js`
  so segIs routing works on those registrables; vtbe/vidara routing
  reverted to exact registrables (`vtbe.to`, `vidara.to/.com`) after
  any-TLD expansion was flagged; StreamRuby clones kept segIs (family
  pattern, PTS-gated inside `prepareStreamRuby`); direct passthroughs
  emit-gated (private literals/credentials/non-default
  ports/download-only hosts blocked even when the probe is merely
  unverified; loopback fixtures exempt only under a loopback-allowing
  test fetcher); Byse bare codes tightened (≥8 chars, extension
  stripped, `[-_]` allowed).
- **Orchestration (E)**: wave-count claim corrected (16@4 = 4 waves);
  per-link latency bounded by the aggregate extraction deadline in
  addition to the caller signal. Residuals accepted and noted:
  detached-counter overshoot by ≤ batch size (pre-existing advisory
  bound), packer→Byse→passthrough serial fallthrough latency for
  `filemoon.*` (signal-bounded), exact-URL-only dedupe across targets
  (pre-existing), `🇭🇺` name flag stripped centrally by the addon
  (pre-existing convention).

One mid-course regression was also caught by the existing Phase 11I
suite before the agents ran: the first generic-fallback draft
contacted brand-smuggled hosts; the embed-shape/no-query/suspicious-host
hostgate (now strengthened per A) restored the contract, pinned by
tests in both suites.


### Pre-commit integrity review addendum (2026-12-17)

Probe-semantics audit found and fixed four demonstrable defects
(no scope expansion, no new adapters):

- **Abort-after-probe emission**: a verdict obtained while the caller
  signal aborted mid-probe could be pushed as unverified. The builder
  now re-checks `aborted()` after every probe (HLS, MP4, extensionless)
  before pushing anything; pinned by a mid-probe-abort test.
- **HTTP-status conflation**: `probeHlsCandidate` treated every
  non-2xx as definite-invalid. Now 404/410 are definite-invalid and
  401/403/429/5xx are inconclusive (`unverified`, kept demoted where
  the candidate is otherwise emittable) — hotlink-gated CDNs are no
  longer dropped as "dead" on status alone.
- **JPEG/GIF disguised segments** now classify `bad` (definite-invalid)
  in the segment-sync check, alongside PNG/HTML.
- **Unpacker quadratic scan**: repeated unterminated packer prefixes
  cost ~1.3 s at 580 KB in `unpackPackerAll`/`generalUnpack`
  (synchronous, uninterruptible by signal). The function-body span in
  both regexes is now bounded to 8192 chars (~0.4 s worst-case
  pathological input at the 2 MiB cap; legitimate packer bodies are
  far smaller, fixtures still unpack).

Segment-validation edge cases verified: exactly-188-byte and
multi-packet TS (sync-aligned), sub-packet crafted prefixes are
inconclusive (not valid), fMP4 box-size sanity required, BOM/whitespace
playlist prefixes tolerated, anchored tag parsing only.

**Filemoon investigation** (bounded, static only, no execution):
the `/d/<id>/<file>.mp4` URL serves a 200 SPA shell; its JS bundle
assets are unreachable from this egress via both raw fetch and the
pinned transport (transport errors), and the Byse API shape returns
404 on this origin. No supported static extraction path exists from
here; the SPA requires a JS-capable session. Classification stands:
`player_config_missing`. No adapter added (would be speculative).

**Waaw investigation** (bounded, normal public flow): wrapper →
same-host iframe → freshly harvested signed CDN candidate, all within
one flow; the candidate still fails probing from this egress
(transport-level failure against the signed CDN host; production
safeFetch probe classifies it invalid/unverified and it is not
emitted as valid). No refresh mechanism exists beyond the normal
per-page mint already implemented, and no bypass was attempted.
Classification stands: `media_validation_failed`.
