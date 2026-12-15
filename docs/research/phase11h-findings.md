# Phase 11H Findings — Overnight Security, Discovery & Reliability Research

> Six independent read-only research agents (A scraper security, B HTTP/DNS
> clients, C video discovery, D ad-link classification, E provider
> compatibility, F test/reliability engineering), consolidated 2026-12-15.
> Offline only: no live requests were sent for this document. Starting
> checkpoint: `main@8676c52` (already pushed; tree clean at phase start).

## 0. Executive summary

- The remaining SSRF surface is concentrated in (a) HTML/JSON-extracted page
  and manifest fetches in hdmozi, filmvilag, onlinefilmek, filmezek (OK.ru),
  and catalog-JobbMintATV; (b) the three custom clients, whose *initial* URL
  is never DNS-validated (`cfRequest` resolves via `tls.connect` directly,
  `httpRequest` accepts any host/port, `netmoziTlsRequest` validates nothing);
  (c) caller-IP XFF forwarding to attacker-chosen hosts (filmezek OK.ru,
  MédiaKlikk Mk7 unguarded, NetMozi Mindjart fetch leg sends session cookies
  to whatever host `item.route` names).
- `cfRequest` HTTPS and `httpRequest` can be DNS-pinned **in place**
  (validated IP as connect host, SNI/`Host:` unchanged) with zero
  ClientHello/fingerprint change — safe migrations. `netmoziTlsRequest`
  pinning is likewise behavior-neutral, but does **not** authenticate:
  `NETMOZI_TLS_VERIFY` stays OFF pending a controlled live check (pinning ≠
  TLS verification). Its redirect wrapper additionally needs hop validation.
- No global `fetch → safeFetch` swap: it would lose HTTP/2 + transparent
  decompression, break Upstash `Authorization`, non-default ports, POST
  redirect semantics, and destroy the TLS fingerprints `cfRequest` exists to
  provide. Migrations are per-path, with tests updated in the same change.
- Discovery detects packed/encoded players but never applies the decoders
  that already exist in `src/utils/` (packer, Hunter, VOE, linkpayload).
  Highest-value discovery work: a static, discovery-only player-analysis
  pipeline (tag-aware harvest + bounded decode layers + existing
  classification/redaction), plus fixing whole-URL extension checks to
  pathname-only and adding unsafe-reference detection to media validation.
- Link classification today is a first-match substring cascade over
  context-free URLs. Proposed fix (implemented as explainable signals):
  two-axis legitimacy/risk scoring with capped signal groups — no single
  keyword or hostname substring decides; media extension counts only in the
  pathname; nested URLs in query params never count as the link's host;
  shortener/IDN-lookalike/cohort signals recorded with reasons.
- Test gaps (grouped, not per-permutation): encoded-IP literals
  (`0x7f000001`, `2130706433`, `0177.0.0.1`, decimal metadata, mapped IPv6)
  untested end-to-end; single-hop rebinding not pinned as a contract;
  master/media playlist confusion untested; unsafe HLS/DASH refs pass
  silently; redirect-chain branches (protocol-relative, credentialed,
  303/307 semantics, `maxRedirects:0`) untested; trickle-timeout and
  cache/limiter race micro-tests missing.

## 1. Agent A — remaining scraper fetch paths (summary)

Full per-site inventory (file:line, URL origin, redirects, headers, caps,
signal) was produced for hdmozi (H1–H5), filmvilag (F1–F2), onlinefilmek
(O1–O5), indavideo (I1–I3), videakid (V1), mesefilm (M1–M2), filmezek
(E1–E6), onlinestream `resolveServerStream` (S1–S5), sorozatcc (C1–C8),
sorozatok_net (N1–N5), netmozi (T1–T11), dmdamedia (D1–D3), videa
(Vd1–Vd4+search), jobb mintatv (J1), mediaklikk (Mk1–Mk7), catalog
(Cb1–Cb2). Migration tiers:

- **Tier 1 — drop-in safeFetch (fixed host):** hdmozi H1–H5 (thread signal),
  onlinefilmek O1–O5, indavideo I1–I3, videakid V1, mesefilm M1–M2,
  filmezek E4–E6, videa Vd1–Vd4+search, jobb mintatv J1, mediaklikk
  Mk1/Mk2/Mk4/Mk6, catalog Cb1/Cb2, netmozi T10/T11 (TVMaze), sorozatcc C3
  (sitemap), sorozatok_net N3, filmvilag F1.
- **Tier 2 — safeFetch without allowlist (pinned DNS only):** filmvilag F2
  articles, filmezek E2/E3 OK.ru manifests (hosts not enumerable offline;
  `#EXTM3U` content check stays the gate), onlinestream S1–S5.
- **Tier 3 — cannot migrate without weakening/extending safeFetch:**
  Location-without-following probes (C7, N5, T3, T4); session-cookie
  transports (sorozatcc Livewire C1/C2/C4/C8, netmozi jar T1/T2/T5/T6/T8/T9,
  dmdamedia D1); clientIp XFF geo-unlock (E1–E3, Mk3/Mk5/Mk7 — stripping is
  the security fix but needs live verification); multi-allowlist chains
  (sbot C5–C7). Interim for Tier 3: `validateUrlAndDns` preflight +
  documented TOCTOU residual, or cfRequest-family pinning.
- Cross-cutting: thread `meta.signal` into signal-less functions; fix T4b
  cookie-to-any-host (`netmozi.js:1332`); remove Mk7 unguarded XFF
  (`mediaklikk.js:1308`); fix dmdamedia D2 signal source (`:54` uses fn-arg
  signal, not `options.signal`).

## 2. Agent B — HTTP clients & DNS pinning (summary)

Census: 112 `fetch(` in `src/`, 0 in `server.js`. Every real server call
carries a signal; almost none cap bytes (undici decompression unbounded).
Per-client verdicts:

| Client | Verdict |
|---|---|
| `safeFetch` pinned transport | Already migrated; keep. (Minor gap: caller signal not wired into connect-phase abort in `defaultTransport`.) |
| `cfRequest` HTTPS (`tls.connect`) | **Migrate in place**: `host: <validatedIP>`, `servername` unchanged — ClientHello byte-identical. Never via `https.request`. |
| `cfRequest` HTTP (`fetch`) | Migrate-with-caveat: per-hop DNS validation; pinned `http.request` would lose undici decompression — interim is preflight validation per hop (documented TOCTOU), preserving any-port/body-resend semantics. |
| `httpRequest` (`netmozi_hosters.js`) | **Migrate in place**: pinned-IP + `servername` + explicit `Host:`; do not reuse `validateSafeUrl` port/http bans blindly. Also: abort listener never removed on settle (leak) and timeout is socket-inactivity only. |
| `netmoziTlsRequest` | Pin in place is behavior-neutral, but `NETMOZI_TLS_VERIFY` stays OFF pending controlled live check (`netmozi.js:192-198`); wrapper `netmoziFetchWithRedirects` needs hop validation + cross-host cookie/XFF stripping before it can be called safe. |
| StreamRuby muxed streaming `fetch` | Keep unmigrated+why (streaming/Range/CDN-redirect semantics); preflight `validateUrlAndDns` only. |
| Upstash `fetch` (`stats.js`) | Keep unmigrated: safeFetch strips its `Authorization`; bespoke pinned transport would be needed. |
| Fixed-host API `fetch` (TMDB/Cinemeta/TVMaze/port.hu/subtitles) | Migrate-with-caveat per file (pattern proven in-tree). |
| Scraper/embed/HLS bulk `fetch` | Keep unmigrated as a blanket; per-file Tier-1/Tier-2 migrations only (Agent A). |

## 3. Agent C — video discovery (summary)

- Discovery extractor (`analyze.js`) is one generic regex set: iframe src,
  any `href/src/data-url/data-link-loader/data-href`, inline media URLs,
  player-config literals. No tag distinction, no `<video>/<source>`
  semantics, no generic `data-*`, no JSON script-block parsing, no decode
  layers. `analyzePlayerPage` detects patterns but applies no decoder and
  has no crawler caller.
- Production extractors are hoster-specific; decoders exist (packer ×2
  divergent copies, Hunter, VOE 5-stage, linkpayload v1/v2, base58 DTube,
  AES RPM/Byse) but are locked in `src/utils/`; discovery never imports them.
- Media layer (`media.js`) is rigorous offline (master vs media, fMP4 MAP,
  DASH, MP4 signature, TS sync) but unwired in production and crawler.
- Plan (implemented this phase, discovery-only): new static pipeline —
  tag-aware harvest incl. generic `data-*` and JSON script blocks; re-run
  harvest on existing decoders' output + bounded generic transforms
  (b64/b64url/hex/URI/`\u`/`\x`/literal-concat), depth ≤2, candidates only
  accepted if they parse as http(s) URL or media-bearing JSON; provenance
  tags; classification/redaction via existing registries. No JS execution,
  no external JS fetch, no production extractor changes. DASH production
  handler deferred (LG playback unknown).

## 4. Agent D — ad/deceptive-link classification (summary)

Weaknesses W1–W12: fake download buttons classified media-endpoint by
extension alone; cascade order puts media/hoster before advertisement;
no shortener/redirector class; tracking check never inspects query (its
own hint is dead code); flat extraction discards anchor text/attrs/
ancestors; whole-URL substring checks in discovery *and* weaker copies in
production (`hosters.js` dispatcher, `addon.js` final guard `.mp4`
bypass); no IDN/punycode handling anywhere; three drifting download-only
lists. Fix implemented this phase (offline, explainable):

- Parsed-parts checks only: download-only and media-extension evaluated on
  hostname/pathname, never whole href (`.mp4` in query ≠ MP4).
- Two-axis scoring (`linkScore`): legitimacy (exact registry host+pattern,
  proper media pathname, player context, coherence, cohort sanity) vs risk
  (known-bad registrable, redirector/shortener/nested-URL, download-lure
  context, promo-filename/query-extension, hidden-iframe/ad-slot/
  flood cohort, IDN-lookalike/punycode, tracking params) — capped groups,
  every point carries a signal id + evidence; `missingEvidence` lists what
  could not be computed. No single signal promotes to hoster/media.
- Context capture widened in extraction (tag, anchor text, attrs) within
  existing regex approach; production dispatcher substring routing is
  **not** rewritten this phase (documented residual; final guard unchanged
  except where tests pin it).

## 5. Agent E — provider compatibility (summary)

- Exception-requiring (cookie/session/XFF/fingerprint): NetMozi+Mindjart,
  DMDAmedia, Sorozat.cc Livewire, MédiaKlikk player fetches, StreamRuby
  muxed passthrough. HTTP/port/IP-literal exceptions: OnlineStream probes,
  RPM IP-literal master probe. Allowlist-design migrations: hdmozi,
  filmvilag, onlinefilmek, catalog-JobbMintATV, OK.ru manifests.
- `allowHttp:true` is used nowhere in `src/` today; every new exception is
  explicit per call.
- Hungarian-audio evidence: only StreamRuby `pts` is in-band production
  evidence; `row` is a site-table claim; no production `inband`/`rendition`
  producer exists (discovery rendition tier must not be promoted silently).
- Must-not-change list for migrations: pinned `undefined` UA on cfRequest/
  utils paths; Bigwarp zero-fetch; VOE no-XFF + mirror policy; Sbot per-hop
  allowlists + h1 identity + http fail-closed; StreamRuby mint pair + PTS
  thresholds + seg0-failure fallback; NetMozi verified-session gating +
  cookie jar; Sorozat.cc Livewire cookie/CSRF replay + `complete`
  contract; `huEvidence` honesty; test-only safeFetch seams never default.
- Doc/registry drift found (stale main-table rows in security/hoster
  matrices, Sbot status ×3 answers, check-count drift, missing
  MédiaKlikk-live/OnlineStream registry entries) — matrices updated in
  Part 7 of this phase where safe, flagged where not.

## 6. Agent F — tests & reliability (summary)

Golden pattern: injected DNS + fake transport with `calls.length` counters
(`test-phase11f-safefetch.js`) — new tests reuse it. Priority additions
(implemented this phase as grouped checks in a new
`scripts/test-phase11h-adversarial.js`):

1. Encoded-IP literal group at fetcher + `/proxy/hls` (0x/decimal/octal/
   short/mapped forms), DNS fixture returning public IP so rejections
   cannot be explained by DNS failure.
2. Single-hop rebinding counter (resolver called once; pinned IP used).
3. `validateUrlAndDns` TOCTOU pin (preflight passes, pinned fetch rejects).
4. Redirect-chain branches: late-evil hop 3, protocol-relative, credentialed
   Location, 302-without-Location, `maxRedirects:0`, 303/307 method/body.
5. Media: master/media confusion verdict, per-variant URI-less flag,
   unsafe HLS refs (MEDIA/MAP/KEY/variant), unsafe DASH refs (BaseURL/
   SegmentTemplate), fake-MP4 boundaries — classification only, no fetch.
6. Trickle timeout (timeoutMs alone bounds a trickling body), never-settle
   transport bounded by timeoutMs.
7. Cache rejection-sharing/retry + limiter queue-abort storm counters.
8. Benchmark/soak reporting: per-family percentiles + heap delta + slowest
   scenarios from already-recorded data; soak event-loop p95 gate and
   per-phase deltas. No scenario-count inflation (benchmark harness
   collapses same-branch duplicates and fails input duplicates).

Already covered (not duplicated): mixed public/private DNS rejection,
hop-level rebinding, loops, downgrade, metadata literal, oversize stream
destroy, abort during DNS/stream, abort-ignoring provider (soak), limiter
FIFO/queue_full/queue_timeout, VOD join/refcount.

## 7. Implementation plan (Part 2–4 of the phase brief)

1. Pin `cfRequest` HTTPS in place; per-hop DNS preflight on its HTTP branch.
   Pin `httpRequest` in place (+ detach abort listener on settle).
   NetMozi: keep `NETMOZI_TLS_VERIFY` default OFF (documented obstacle);
   fix `netmoziFetchWithRedirects` hop validation + T4b cookie-to-any-host.
2. Tier-1/2 scraper migrations per Agent A (hdmozi, filmvilag, onlinefilmek,
   filmezek incl. OK.ru manifests, catalog-JobbMintATV; plus videakid,
   indavideo, mesefilm, videa, jobb mintatv search, mediaklikk Mk4/master,
   sorozatcc sitemap, sorozatok_net N3 where drop-in). Each with its test
   seam updated in the same change. Sites that cannot migrate stay and are
   documented (§1 Tier 3), never by weakening safeFetch.
3. Discovery: static player pipeline (new `player.js`), tag/context-aware
   harvest, parsed-parts classification fixes + two-axis link score,
   media.js unsafe-ref/mixed-playlist detection. No production dispatch
   changes; evidence levels stay separate (found ≠ reachable ≠ parsed ≠
   validated ≠ HU ≠ LG).
4. Adversarial test file + benchmark/soak reporting upgrades; full
   `npm test` + benchmark + soak at the end; bounded soak only if healthy.
5. Docs: this file, scraper-security-matrix, site/hoster matrices,
   site/hoster relationships, phase11-progress. No live-verification
   claims anywhere in Phase 11H.

## 8. Implementation outcome (2026-12-15, offline-first; see external-request accounting below)

Implemented per §7, with two evidence-driven additions:

- **Validated-address fallback (soak-proven):** first soak runs against
  the pinned clients showed cold-path tail spikes (p95 ≈3.3s) vs the
  `8676c52` baseline (≈0.8s). Root cause: dialing only `addrs[0]`
  removed the resolver's Happy-Eyeballs fallback when the first route
  stalls. `netmoziTlsRequest` and `cfRequest` now try validated
  addresses in order (IPv4 first, 3s connect-attempt timeout, identical
  ClientHello per attempt); `httpRequest` and the `cfRequest` http
  branch use IPv4-first ordering (full retry remains a documented
  residual there, as in safeFetch core). Soak cold p95 returned to
  ≈0.33s and the full soak passes.
- **safeFetch body deadline:** `readBodyCapped` now runs under
  `combineSignal(signal, timeoutMs)` and `defaultTransport` wires the
  combined signal into the socket, so `timeoutMs` alone bounds a
  trickling body (previously only a caller signal did).
- Migrations landed: hdmozi, filmvilag, onlinefilmek, filmezek
  (OK.ru embed + manifests; caller-IP XFF forwarding deleted),
  catalog-JobbMintATV, videakid, indavideo, mesefilm, jobb mintatv
  search, mediaklikk master fetch + Mk7 XFF guard, sorozatcc sitemap,
  sorozatok_net episode page; cfRequest/httpRequest/netmoziTlsRequest
  DNS pinning in place; netmozi redirect-wrapper hop validation +
  T4 cookie-to-any-host fix. NetMozi TLS verification stays OFF by
  default (`NETMOZI_TLS_VERIFY=1` seam unchanged) — obstacle unchanged:
  chain compatibility through the custom stack needs a controlled live
  check, forbidden this phase. Pinning ≠ authentication.
- Discovery: `linkScore.js` two-axis scoring + demotions in
  `analyze.classifyLink`, parsed-parts registry checks, media.js
  mixed/unsafe-ref detection + DASH HU pairing fix, static
  `player.js` deep analysis (packer/b64/hex/JSON/concat layers).
  Production dispatch unchanged; no support status upgraded.
- Tests: new `scripts/test-phase11h-adversarial.js` (45 grouped
  checks); benchmark reporting (heap delta, slowest-5, per-family
  p50/p95 from existing records); soak event-loop p95 gate (<50ms).
  External-request accounting: the new Phase 11H tests make zero
  external requests by construction (injected DNS/transport + loopback
  fixtures). The pre-existing soak suite's meta-loading path
  (`getNetMoziMovieMeta` over raw TLS to netmozi.com) is unchanged in
  kind from baseline and can make real TLS requests when the host has
  egress — observed indirectly via the first-address stall tails; its
  fetch-counting guard only wraps `fetch()`. No new live-crawl,
  verification, or provider-check requests were sent in this phase.

## 9. Phase 11I outcome (2026-12-15, offline-first)

Phase 11I implemented the §7 residuals that evidence supported:
safeFetch ordered-address fallback under one total deadline (2A,
Agent A design; cert errors non-retryable, POST connect-phase only);
NetMozi caller-header isolation + wrapper initial-host restriction
with TLS verification still OFF by default (2B, Agent B — controlled
≤4-call live plan written, not executed); Batch A/B fetch migrations
plus meta/subtitles/epg fixed-host sweeps (2C, Agent C map;
onlinestream probes and catalog/catalogs sweep deferred with stated
evidence-based reasons); `getOrLoad` deferred-registration +
AsyncLocalStorage re-entrancy guard with updated characterization
tests (2D, Agent D); parsed-hostname embed dispatch via shared
`hostMatch.js` across dispatcher/extra-hosters/addon-reject/
onlinefilmek/sorozatcc/discovery-registry (2E, Agent E matrix).
New suite `scripts/test-phase11i-fallback-hostgate.js` (37 checks,
zero external contact by construction). One deliberate fixture
adaptation: StreamRuby loopback test routing retained via a narrow
loopback-only branch in `resolveExtraNetMoziHoster` (production
safeFetch still rejects loopback destinations fail-closed).

## 10. Phase 11J outcome (2026-12-15, offline-first)

Full report: `docs/research/phase11j-tls-architecture.md`. Five
read-only agents (A transport inventory T1–T10, B cert/infra rotation,
C NetMozi compatibility, D shared-transport design, E regression gaps).
Headline corrections to earlier assumptions: there is **no TLS
library** in the repo (hand-rolled Node `tls` only), and NetMozi
verification is separable from its ClientHello at zero fingerprint
cost — the blocker is solely the unproven live chain.

Implemented (all offline-validatable, wire behavior preserved):

- Explicit `rejectUnauthorized: true` + `ca`-only test seam on the
  three verified transports (`safeFetch`, `cfRequest`, `httpRequest`);
  production passes no `ca`, so trust remains the Node runtime store.
- Cert-error fail-fast aligned across `cfRequest` and
  `netmoziTlsRequest`(verify-ON): no retry to next address, never
  retry with weaker verification. `safeFetch` behavior unchanged.
- Ordered multi-address fallback for the two first-address-only
  transports (`cfRequest` HTTP branch, `httpRequest`) under the T1
  retry policy (cert-never; POST connect-phase-only).
- NetMozi: warn-once while verification is off. **Default unchanged**
  (still off). No path may be labeled TLS-authenticated while off.
- `resolveValidated` seam refinement: an explicitly injected resolver
  is honored for loopback hosts (real-TLS fixtures); default resolver
  behavior byte-identical. Production default still fails closed on
  any prohibited answer.

New suite `scripts/test-phase11j-tls-rotation.js` (43 checks, real
local TLS servers, throwaway EC fixture PKI in
`scripts/fixtures/tls/`, loopback only): leaf renewal, intermediate
replacement, expired/wrong-host/untrusted/missing-intermediate
rejection (exactly one attempt), DNS rotation, IPv4/IPv6 fallback,
SNI/Host under pinning, redirect re-resolution, handshake abort,
deadline across fallback, no unvalidated attempts, no insecure
retry, NetMozi verify-off-default pinning + verify-on behavior,
cookie continuity. Evidence: **Offline fixture verified** only — no
live provider or playback claims. Deferred with documented reasons:
NetMozi verification flip (needs controlled live check), Undici
residual migration, XFF/`clientIp` validation, total deadlines for
T2/T3/T4, `NODE_TLS_REJECT_UNAUTHORIZED` startup guard.
