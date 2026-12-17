# Phase 15 — General Hoster Extraction Coverage & Orchestration Repair (2026-12-17)

Baseline: `main@bd1edad` (Phase 13 release commit). No commit/push/deployment
in this phase (awaiting approval). Phase 14 established that the Sandman
S2E4 list is mostly genuinely dead links, that the locally inspectable
container was a stale pre-Phase-13 build (the Windows deployment is a
separate machine building from this repo — not inspectable from the dev
environment), and identified concrete false negatives. Phase 15 fixes those
generally; no title/host-specific logic was added.

## Root causes fixed

### 1. Waaw budget starvation (Phase 14 live trace)
The Waaw wrapper page's ad/tracker `.js` URLs were harvested as
extensionless candidates and probed (HLS+MP4, up to ~4.5 s each) before the
same-host player iframe was ever fetched; the nested fetch then aborted at
the aggregate deadline.
Fixes (`src/utils/playerExtract.js`):
- Obvious document assets (`.css`, images, fonts, `.map`, …) are never media
  candidates; `.js` assets are candidates only via structured keys and even
  then only in the deferred phase.
- Iframe tags are stripped before structured harvesting (an iframe `src` is
  a player *page*, chased as a document — never probed as media in the
  primary pass); direct-media iframe srcs on the same registrable domain
  are still collected as deferred candidates.
- Probing order is now: primary known-extension → same-registrable iframe
  chase (known-extension only) → **one** deferred extensionless pass over
  primary+iframe unknowns (primary first, deduped, probed once). The
  aggregate 12 s deadline is shared, so decoys in any one phase cannot
  starve the protected chase.

### 2. Probe semantics unification (MP4)
`probeMp4Signature` treated every non-200/206 as definite-invalid; the HLS
probe treats most statuses as inconclusive. Now aligned everywhere:
404/410 → invalid; 401/403 (blocked_or_auth), 408 (timeout), 429/5xx/other
(provider_request_failed) → **inconclusive** (kept demoted, never verified);
405/416 → one retry without Range (prefix-capped, caller Range stripped),
with a 410-on-retry treated as inconclusive (the token may have been burned
by our own Range request). Body rules unchanged (HTML/JSON/playlist/init
segment = invalid; ftyp = valid). Callers (VOE sibling ×2, direct
passthrough, MixDrop, builder) all propagate `mp4Verified` correctly;
aborted probes emit nothing (VOE siblings now also check abort after probe).
Phase 11M's 403 expectation updated to the corrected semantics.

### 3. Generic hostgate coverage (security boundary preserved)
Previously excluded before any fetch; now eligible **unless** the shape is
brand-smuggling: query-bearing embeds (query ≤512 chars, no decoded `://`,
no trusted-brand token in query), 4-char and hyphenated single-segment
codes, `.php` endpoints, VOE-mirror-word hosts (generic rescue now runs
after a VOE-candidate soft-fail instead of being excluded), second-level
suffixes (`co.in`, `com.cn`, … in shared `hostMatch.js`). Innocent
`ok`-suffix hosts (`bok.xyz`) no longer false-positive; brand-prefix SLDs
(`voeevil.*`), encoded query smuggles (`%73treamruby`), credentialed,
non-default-port, loopback and suffix hosts remain blocked (pinned by
attack tests). https-only, hosterGate, download-only and packer-family
exclusions unchanged.

### 4. Harvesting gaps
- Bare-regex boundaries now include `:`, `>`, `` ` ``, `;`, `,`, `{`, `[`
  (colon-after-key, template literals, text nodes, entities).
- New structured keys (`manifest`, `hlsUrl`, `playbackUrl`, `mp4Url`,
  `m3u8Url`, `streamUrl`, `sourceUrl`, `fileUrl`, snake_case variants) and
  an unquoted-value pass (with trailing-punctuation trim and glued-key
  guard on the correct string).
- Scheme-less (`cdn.example.com/x.m3u8`) and extensionless-relative
  (`stream/abc`, `/stream/abc?sig=…`) references resolve against the page
  base; scheme-less prepend requires a multi-dot host or a media
  extension (dotted relative dirs are not hijacked).
- Query cap 512→2048 chars (long signed URLs preserved intact); path cap
  1024. Unpacked config is placed **first** in the harvest text so the
  3 MiB slice cannot cut it off.
- Prioritized caps: known-extension structured/tag/meta (64) separate from
  extensionless structured (32, deferred after tags/meta) and bare (48) —
  decoy floods in any one class cannot evict genuine config in another.
  Meta harvesting rewritten as a linear per-tag scan (the previous pattern
  was quadratic on dense `<meta` floods, ~29 s at 2.25 MB).

### 5. Adapter fallback / shadowing
- Recognized-but-empty secondary adapters (vTube, StreamRuby clones, …)
  no longer block generic rescue (`extraRecognizedEmpty`).
- Unverified-only packer results are held as fallback instead of shadowing
  verified secondaries (Byse/LuluVid); explicitly-unverified secondary
  results (e.g. a 403-kept MixDrop) are likewise held — verified results
  always win, held fallbacks return only if nothing better appears, and
  never after caller abort.
- Unverified-only generic results are held so the VOE-guess payload path
  can still win; VOE-guess is now blocked by `voeAttempted` (already tried
  the VOE extractor) rather than by generic having run, and excludes
  Vidmoly (already attempted dedicatedly).
- StreamRuby-family hosts are excluded from generic rescue: their media
  requires the fixed (UA, Accept-Language) mint pair + session re-mint,
  which generic harvesting cannot reproduce.
- Passthrough definite-invalid no longer terminates the search (held
  fallbacks and generic rescue survive it).

### 6. Orchestration (bounded, evidence-aware)
- Per-wave soft deadline (1200 ms at the Sorozat.cc call site) in
  `resolveLinkTargetsInBatches`: a slow sibling no longer stalls later
  waves until the provider signal fires; settled siblings are kept, and a
  short grace (≤200 ms) retains children settling just past the deadline.
  Default-off in the batcher API (Phase 12/12A semantics unchanged unless
  opted in).
- Detached-work accounting now covers the whole per-target work including
  the `setIframeUrl` Livewire phase, with 30 s slot leases so
  signal-ignoring resolvers cannot hold slots forever.
- Detached-counter refusal at any wave now emits an explicit
  `provider_request_failed` diagnostic (previously silent `ok(0)` when it
  happened after wave 1); wave-timeout exhaustion emits `timeout` at
  `provider_race`. (Note: these are diagnostics — the addon's partial-TTL
  behavior is driven by its race sets, unchanged.)
- Attempt cap (16) vs waves (batch 4) verified consistent.

### 7. Minor
- `savefiles` added to the shared download-only list (confirmed file host;
  pre-filtered at Sorozat.cc, excluded from generic/passthrough).

## Live verification (bounded, post-fix code, sequential resolver)

| Sample | Discovered | Attempted | Streams (verified / unverified) | Notes |
|---|---|---|---|---|
| Sandman S2E4 | 14 | 10 (4 pre-filtered: bigwarp×2, katfile, savefiles) | 2 (StreamRuby fallback-class, Waaw unverified) | Waaw now reaches its candidate and emits demoted-unverified (was 0); Streamtape varies run-to-run (404-invalid vs timeout-unverified) |
| South Park S28E3 | 3 | 3 | 2 (Minochinos **verified** acek-cdn HLS, StreamRuby) | TikTok-CDN candidate PNG-rejected, acek-cdn candidate sync-valid |
| Rick & Morty S1E1 | 5 | 5 (upfiles + vk now attempted post-hostgate) | 0 | dead VOE slug, Dood 403, Sbot→VOE payload missing — all precise stages |
| Dune: Part Two (movie) | — | addon fan-out | 4 (unchanged Videa paths) | no regression |

No playback claimed anywhere (extraction + probe evidence only; LG
playback unverified as throughout).

## Before/after (Sandman, for scale — not a target)
Phase 13 sequential trace: 11 attempted, 1–2 streams (StreamRuby ± demoted
Streamtape). Phase 15: 10 attempted (savefiles pre-filtered), 2 streams
(StreamRuby + Waaw unverified). The remaining Sandman links are genuinely
dead/unsupported as itemized in Phase 14; the gains are in *attempt
correctness* (Waaw reaches its player; ad decoys no longer starve it) and
in other episodes/hosts (Minochinos verified, hostgate shapes) rather than
in this episode's count.

## Tests
- New `scripts/test-phase15-orchestration-repair.js`: 32 checks (Waaw
  starvation, iframe rules, MP4/HLS semantics incl. Range-retry, hostgate
  accepted+rejected shapes and attack URLs, harvesting boundaries/caps/
  long queries, recognized-empty rescue, packer/Byse shadowing, VOE-guess
  interplay, wave deadline/grace, refusal flag, abort, SSRF, savefiles).
- Phase 11M 403 expectation updated to unified semantics (only change to
  existing tests, per Phase 15 spec).
- Full `npm test`: exit 0. `git diff --check`: clean (pre-report).

## Adversarial review
Five agents (harvesting, probing, hostgate, fallback, concurrency).
Material findings fixed and pinned: deferred-unknown variable overwrite
losing primary extensionless sources; iframe-page unknowns probing
immediately and double-probing; unquoted-pass index bug on the wrong
string; structured-junk cap eviction; root-relative/query extensionless
gaps; direct-media iframe loss; meta regex quadratic; MP4 Range-retry
untested + single-use-token burn; segment-fetch Range retry; extra-adapter
unverified shadowing; passthrough-invalid discarding held fallbacks;
generic-unverified shadowing VOE-guess; fallback-after-abort; wave-late-settle
loss; detached-slot leaks; silent refusal. Hostgate agent returned no text
twice; the attacks were instead verified directly with executable checks
(brand-prefix, encoded-query smuggle, credentials, ports, loopback,
suffix hosts — all non-contact, pinned in the suite).

## Remaining limitations
- Filemoon.to SPA (bundle unreachable from dev egress; needs JS session) and
  Waaw signed-CDN per-link expiry remain hoster-side realities, now with
  correct stage classification.
- Minochinos playback needs a segment-strip proxy decision (unchanged).
- Generic hostgate still excludes query-bearing brand-smuggles by design,
  cross-registrable **document** iframe chasing (cross-host media-extension
  srcs still harvest via bare pass), and http-only candidates (emit gate).
- Dedicated terminal adapters (Videa/DTube/RPM/OK.ru) still return empty
  without generic rescue (audited; their pages are API/XML-driven, generic
  harvesting would not recover them — unchanged by design).
- Wave deadline math under the 4.5–6 s fast race still bounds how many
  slow waves can start; detached soft-cap overshoot ≤ batch size remains.
- Deployment (Windows PC) is out of scope and was not touched; repo compose
  still points at the upstream GHCR image (see Phase 14 report) — building
  `:local` from this tree via the parent compose is the supported path.

## Verification
- New suite 32/32; full `npm test` exit 0; `git diff --check` clean.
- Not committed / not pushed / not deployed (awaiting approval).

## Phase 15 security repair addendum (F1–F6, post-FAIL review)

The independent Agent C review of the Phase 15 diff returned **FAIL** with
executed bypasses F1–F4. All were repaired generally (no host-specific
logic), regression-tested, and re-verified by the same reviewer:

- **F1 (fixed):** VOE payload URLs (`source` + `direct_access_url`) in both
  `extractVoe` and `extractVoeDirectStreams` now pass the shared strict
  gate `isEmittablePayloadUrl` (hostMatch.js: http/https, no credentials,
  default port only, no loopback/private literals) **before** any probe
  fetch. Loopback/credentialed/link-local/non-default-port payloads are
  never contacted or emitted. Equivalent found on re-review and also fixed:
  `*.localhost` passthrough emission (passthrough gate lacked the suffix
  check) and ungated DTube playlist variants — both now gated.
- **F2 (fixed):** punycode/IDN hostnames are never generic- or VOE-guess-
  eligible (fail-closed; no confusable folding as a trust basis). Cyrillic
  homoglyphs `vоe.sx` / `strеamruby.xyz` produce zero network contact.
- **F3 (fixed):** multi-tenant suffixes (github.io, vercel.app, …) yield
  tenant-scoped registrables in `sameRegistrable`; cross-tenant iframe
  documents are never fetched, ordinary subdomains still match. (Narrow
  explicit multi-tenant list, not a general PSL claim.)
- **F3b (fixed):** `voeHostAllowed` regex replaced with registrable-based
  `voeFamilyHost`/`voeHopAllowed` shared helpers; slug extraction is
  pathname-based (no whole-URL substring matching, no mirror fetch on
  lookalike hosts); JS-redirect targets are pre-gated before fetch.
- **F4 (fixed):** query trusted-token check decodes twice (bounded);
  double-encoded brand smuggles are rejected, legitimate duplicate token
  parameters still work.
- **F5 (fixed):** suspicious-host computation hoisted and applied to both
  generic and VOE-guess; speculative VOE guessing is unreachable for
  suspicious, punycode, or IP-literal hosts.
- **F6 (fixed):** both VOE fetch paths migrated from raw global `fetch`
  to the pinned safeFetch transport — DNS answers validated (incl.
  IPv4-mapped forms) before connect, connection uses the validated
  address with SNI/Host preserved, every redirect hop revalidated, and
  final-host policy discards deceptive redirect content. DNS-rebinding
  fixtures (private/loopback/mapped answers) never reach transport.

Re-review verdicts: first re-review — "F1, F2, F3, F3b, F4, F5, F6 are all
FIXED" with one narrow equivalent bypass (`*.localhost` passthrough +
DTube variants); after those one-line gates: **PASS WITH DOCUMENTED
NON-MATERIAL RESIDUALS** (payload gate allows public http/cross-port
emission unverified; HTTP-redirect contact-before-discard on public pinned
hosts; triple-encoded query evasion of the bounded decode; documented
StreamRuby muxed-fetch TOCTOU and netmozi any-port/http semantics —
unchanged, pre-existing).

Tests: Phase 15 suite 43 checks (incl. F1–F6 regression + F1-equivalent
localhost/DTube checks); Phase 11I hostgate 37 (VOE leg assertion updated
to pinned transport); Phase 11K VOE-direct tests updated to pinned
transport semantics; full `npm test` exit 0. Not committed/pushed/deployed.
