# Phase 11 — Autonomous Site Discovery, Hoster Discovery and Video Extraction Research Engine

Resumable journal. Sites and hosters are separate entities throughout.
No commit, push, deployment or Docker rebuild (not authorized).

## Stage 0 — Baseline and protection (2026-12-15)

### Git state (verified, matches brief)

- Branch: `main`, HEAD `837cdb00ac8cd6d61c28338440b5cade23ab8845` (`837cdb0`)
- Nothing staged. 30 modified + 18 untracked = 48 porcelain lines
  (Phase 4–10 work, exactly the Phase 10 end state).
- Modified includes `server.js`, `src/addon.js`, all scrapers,
  `src/utils/{crypto_decoders,hosters,http,linkpayload,meta,netmozi_hosters,streamruby,videa_indavideo}.js`,
  `package.json`, `README.md`, CI workflow.
- Untracked includes Phase 9/10 journals, the three matrices,
  ecosystem audit, phase test scripts, `src/utils/{deadline,limiter}.js`.
- No reset/stash/clean/checkout performed.

### Baseline offline gate

`npm test` — **exit 0** (~58s): legacy suites + benchmark +
phase9-fixes + phase10-runtime + phase9-soak smoke
(phase10 reported 15 checks; soak 15 phases, failures=0).

### Read before designing

- `phase9-progress.md`, `phase10-progress.md` (D2/D3/D4/D1 done;
  665,900 req / 30 min soak, p99 ~24ms, heap +11MB post-GC).
- `site-support-matrix.md`, `hoster-support-matrix.md`,
  `site-hoster-relationships.md`, `hoster-findings.md` (Sbot/Minochinos
  journal evidence, evidence/redaction/access-boundary rules).
- `src/utils/http.js` (`cfRequest`: custom TLS, 4MB body cap,
  UA `undefined` pin — DO NOT reuse blindly for discovery identity),
  `deadline.js` (`combineSignal`), `hosters.js:510-672` dispatcher
  (packer branch before extra dispatch = Filemoon/LuluVid shadowing),
  `crypto_decoders.js` exports (`parseHlsHeight`, `sumExtinf`,
  `extinfDrift`, `parseMediaPlaylistStrict`, `unpackPacker`,
  `decodeHunter`) — reused, not duplicated.
- Environment: node v26.12.1; `ffmpeg`/`ffprobe` **absent** (Stage-3
  decode validation impossible here; reported, not simulated).

### Multi-agent research (Stage 1)

Agents A (site architecture), B (site audit/candidates),
C (hoster canonicalization), D (extraction methods),
E (media/HU validation), F (crawler/test/security) launched
read-only. Findings consolidated below before implementation.

## Stage 1 — Consolidated architecture (decision before code)

Discovery lives in `src/discovery/` + `scripts/discover-phase11.js`,
**never required by `server.js`/`addon.js`/scrapers**, manually started,
bounded, resumable via an append-only JSONL journal. No daemon, no new
port, no production behavior change.

Modules (smallest useful, reusing existing helpers):

- `canonical.js` — URL/domain canonicalization, redaction of signed
  query values (journal never stores signed URLs), registrable domain.
- `hosterRegistry.js` — canonical hoster identity model seeded from the
  existing dispatcher (`hosters.js`/`netmozi_hosters.js`) and matrix:
  domains/aliases, URL-pattern hints, method class A–E, production
  status, shadowing notes. Similar player software ≠ merged hoster.
- `siteRegistry.js` — known sites (seeds) with structural fingerprints;
  a site is never "supported" from a homepage alone.
- `media.js` — pure Stage 1–3 validation (HLS master/media incl.
  TS vs fMP4 detection, DASH MPD shape, MP4 ftyp signature, HU audio
  vs subtitle distinction, expiry-from-URL shape). Stage 4/5 recorded
  as *not tested* unless real evidence exists; ffmpeg limitation stated.
- `analyze.js` — HTML link extraction, domain classification
  (site/hoster/CDN/media-endpoint/download/unrelated/unknown),
  site-signal analysis, player-page analysis producing *extraction
  candidates* (patterns A–E), never guessed extractors.
- `score.js` — three separate explainable scores (site / hoster /
  relationship) with missing-evidence lists; never one combined score.
- `journal.js` — JSONL evidence store + resume (seen-set rebuild).
- `crawler.js` — bounded BFS: explicit seeds + domain allowlist,
  max depth/pages-per-domain/total requests, per-domain interval,
  sequential (concurrency 1/domain), AbortSignal, response-size cap,
  content-type restriction, redirect cap, robots.txt, dedupe.
  Fetch function injectable for offline tests.
- `report.js` — separate site matrix / hoster matrix / relationship
  matrix + candidate report; maturity ladder per candidate
  (discovered → analyzed → extraction understood → extractor
  implemented → media validated → HU verified → LG verified).

Extraction-spec format: object produced by `analyze.extractSpecFor()`
(input URL shape, canonical hoster, steps, methods, headers, redirects,
token behavior, output, expiry, content-type/format, failure cases,
required evidence, fixtures) — spec only; implementation requires a
reproducible public example (existing production extractors already
satisfy this for their hosters and are referenced, not rewritten).

Execution constraints honored: no port 7131 interference, no Docker,
no NetMozi session data, no system installs, no large downloads
(manifests/headers/small samples only), live probes separate from
offline tests and never counted as live verification when simulated.

### Consolidated agent findings (all six returned)

- **A (site architecture):** pagination absent everywhere (page-1 per
  term; only Sorozat.cc season-crawl and Sorozatok.net full index
  enumerate completely). S/E tiers: real enumeration (Sorozat.cc/
  NetMozi/MédiaKlikk) > blind URL-template (Jobb/HDMozi/Online/DMDA) >
  title-pattern (Videa/Inda/Mese/VideoKid) > none (Filmvilag).
  Analyzer fingerprints + ≤12 req/site, bogus-control pipeline adopted.
- **B (site audit):** P0 gaps — filmvilag2 (no episode discrimination),
  filmezek (season-substring only), mesefilm Inda branch (no ep check).
  Matrix "broken-suspected" rows stale (imports fixed). Candidates from
  repo evidence only: mafab.hu (catalog, speculative stream site),
  mesefilmek.hu (header-only), online-filmek.me (UI-label mirror).
  Seed priority adopted in `siteRegistry.SEED_PRIORITY`.
- **C (hoster canonicalization):** dispatcher order + shadowing traps
  (packer before Byse/LuluVid; VOE substrings match anywhere in URL;
  download-only check only inside extra dispatch). Registry model
  (id != softwareFamily != extractor kind; conflict entries) adopted
  verbatim in `hosterRegistry.js`.
- **D (extraction):** methods A/B/D/E implemented per hoster; C (DASH)
  absent everywhere; HQQ/Streamtape/Dood/Waaw absent-or-guessed;
  Sbot + Minochinos evidence-rich in journal, absent in prod.
  Extraction-spec schema adopted in `analyze.extractionSpec()`.
- **E (media/HU):** offline ceiling = playlist text + TS bytes;
  `rendition` tier has no production producer (engine bridges
  LANGUAGE-hu AUDIO renditions -> rendition, subtitles/name-only
  never count); no EXT-X-MAP/fMP4, MP4-signature, or MPD code existed
  — all three built in `media.js`. Stage 5 LG impossible offline.
- **F (crawler/security):** no robots handling, no interval primitive,
  no JSONL precedent existed — all built new in `crawler.js`/
  `journal.js` fitted to `deadline.js`/`limiter.js` shapes; explicit
  discovery UA (never touch the pinned `undefined` UA); SSRF literal
  guard; journal strips query values by construction. Test list §11
  mapped into `test-phase11-discovery.js`.

## Stage 2–4 — Implementation and offline validation (2026-12-15)

New files (production paths untouched; nothing in `server.js`/
`addon.js` imports `src/discovery/` — test-asserted):

- `src/discovery/canonical.js` — dedupe canonicalization (scheme+port
  preserved), registrable domain (IPv4-safe), signed-value redaction,
  expiry-shape (names/epoch only), body hash.
- `src/discovery/hosterRegistry.js` — 31 canonical hosters (packer
  family per-domain, never merged) + download-only/IP-locked lists;
  hostname-anchored `classifyHosterUrl` reporting production-order
  shadowing (`filemoon.*` -> filemoon with byse shadowed, etc.).
- `src/discovery/siteRegistry.js` — 15 known sites/seeds + Mindjart
  aggregator + 3 speculative candidates + excluded non-sites.
- `src/discovery/media.js` — Stages 1–3: HLS master/media (strict,
  TS vs fMP4 via EXT-X-MAP/segment ext), DASH MPD shape, MP4 ftyp,
  TS sync, PNG-wrapped-TS (Minochinos) detection; HU audio vs
  subtitle vs name-only distinction; Stage 4/5 always `not-tested`.
- `src/discovery/analyze.js` — link extraction/classification
  (site/hoster/CDN/media/download/unknown), site-signal verdicts
  (homepage alone = insufficient; challenge = stop), player-page
  pattern candidates A–E, extraction-spec builder.
- `src/discovery/score.js` — three separate explainable scores +
  maturity ladder; missing evidence always listed.
- `src/discovery/journal.js` — JSONL append journal (fsync batches,
  torn-tail tolerant), resume state (done/skip terminal, fail<3 retries).
- `src/discovery/crawler.js` — bounded BFS: explicit seeds/allowlist,
  sequential, per-host interval, robots (404=allow, 5xx=skip host),
  size/content-type gates, redirect cap, SSRF literal guard,
  AbortSignal, external links recorded-not-fetched unless allowlisted.
- `src/discovery/report.js` — separate site/hoster/relationship
  matrices + prioritized candidates + limitations.
- `scripts/discover-phase11.js` — manual CLI: offline report by
  default (0 network); `--live` requires explicit `--seeds`, defaults
  20 requests / 5 per domain / depth 1 / 2s interval, SIGINT-safe.
- `scripts/test-phase11-discovery.js` — **72 offline checks, all pass**:
  canonicalization, hoster identity/shadowing/duplicates, site proof
  gaps, HLS-TS/fMP4/DASH/MP4/TS/PNG-wrap media, HU tiers, site/player
  analysis, scores, robots, journal redaction/resume, injected-fetcher
  crawler (bounds, abort=0 fetches, robots, oversize, external-not-
  fetched), loopback integration with the default fetcher, production
  isolation. Live requests: **0** (loopback only).
- `docs/research/phase11-candidate-report.md` — generated report.
- `package.json` test chain: phase11 suite added before soak.

Bugs found by the new tests and fixed in-module: `redactUrl` dropped
scheme/port (broke http loopback seeds); `canonicalUrl` forced https;
crawler iterated a non-existent `analysis.links` (now rescans via
`analyzeLinks`); VOE `voe.` wildcard missing; Byse conflict domains.

Validation against known integrations is fixture/loopback-based
(known sorozatcc-shaped page, VOE/Videa/StreamRuby-shaped URLs,
existing StreamRuby/DTube test evidence referenced). No live crawl was
run this stage; live Tier-1/2 probes are the documented next step and
must not be inferred from these fixtures.

## Checklist

- [x] Stage 0: baseline verified, `npm test` green, journals/matrices read
- [x] Stage 1: consolidate A–F findings
- [x] Stage 2: discovery modules (canonical/registries/media/analyze/score/journal/crawler/report)
- [x] Stage 3: offline tests (fixtures from known integrations + crawler resume/cancel/caps)
- [x] Stage 4: validate engine against known sites/hosters (loopback fixtures; live=0)
- [x] Stage 5: candidate report + prioritized implementation list
- [x] Stage 5b: full `npm test` re-run + cleanup + git state (below)

## Final verification (2026-12-15)

- Full `npm test`: **exit 0** — all legacy suites + benchmark +
  phase9-fixes + phase10-runtime + **phase11-discovery (72 checks)** +
  soak smoke (15 phases, failures=0). One intermediate full run hit a
  soak `ladder-c16` timing flake under load (p95 garbage value); soak
  re-run alone passed, and the final clean full run passed end-to-end.
  Discovery code is not in any production path (test-asserted), so the
  flake is unrelated timing sensitivity, recorded here honestly.
- Secret scan: clean (17 files, incl. new phase11 test).
- Live requests this phase: **0** (loopback ephemeral only). No live
  crawl run; `--live` mode exists but requires explicit seeds/opt-in.
- Cleanup: no discovery/soak processes remain; /tmp phase11-* logs and
  journals removed; port 7131 untouched; Docker untouched.
- Git: branch `main`, HEAD `837cdb0` (unchanged), nothing staged.
  Phase 11 additions are new untracked files
  (`src/discovery/`, `scripts/discover-phase11.js`,
  `scripts/test-phase11-discovery.js`,
  `docs/research/phase11-progress.md`,
  `docs/research/phase11-candidate-report.md`) plus the one-line
  `package.json` test-chain edit. No commit/push/deploy/Docker action.

## Phase 11B — First bounded live discovery (2026-12-15)

Protection: branch `main` @ `837cdb0`, 53 porcelain lines (Phase 4–11
work preserved). Pre-live `npm test` exit 0 (phase11 72 checks, soak
passed) **before any live request**.

### Site batch (existing CLI/crawler, depth 1, ≤12/site, ≤36 total,
### 2s per-domain spacing, sequential)

Seeds: sorozat.cc S27+S28 season pages (documented South Park rows),
netmozi.com/, dmdamedia.hu/. **Consumed: 17 requests** (incl. 3
robots.txt): sorozat.cc 12 (cap), netmozi.com 1, dmdamedia.hu 1.
Journal: `data/phase11b-journal.jsonl` (shapes only).

| Site | Result | Evidence (live HTTP) |
|---|---|---|
| sorozat.cc | S27/S28/homepage 200, no challenge | Season nav + IMDb tt0121955 link; 111–159 internal links; **zero hoster links in static HTML** (Livewire `getLinks` session flow required — matches prod scraper architecture). 9/12 requests wasted on CSS/favicon → crawler asset-skip fix landed (`crawler.js`, +test) |
| netmozi.com | homepage **403** plain fetch | Fingerprint-gated tier (prod uses custom TLS/cookies). STOPPED — no retry, no evasion |
| dmdamedia.hu | homepage 200, `login-wall` flag | Analyzer conservative stop (possible FP from nav login text; 193 internal links seen, none followed). STOPPED per rules |

No site claimed supported from this batch.

### Hoster candidates (≤3 requests each; offline evidence first)

| # | Candidate | Live requests | Outcome |
|---|---|---|---|
| A | Sbot→VOE | **3** | Fresh chain reproduced: 302 row→landing (h1 identity match) → Hunter decode (1 match) → 302 → `voe.sx/e/<slug>`. Gate §4 met → **implemented** in `sorozatcc.js` (`resolveSbotToVoeUrl`, max 2 fetches + existing VOE extractor; challenge fail-closed; hash never persisted; `huEvidence:'none'`). Offline fixture tests added (sorozatcc suite 48→50 checks). End-to-end media via new branch NOT verified this batch (probe stopped at VOE redirect) |
| B | Minochinos | 0 | No concrete URL in fixtures (journal structure only). Blocked on fresh example + PNG-strip proxy decision |
| C | Filemoon/Byse | 0 | Fixture IDs synthetic only. No proven routing fix; shadowing documented, unchanged |
| D | StreamRuby clones | 0 | No clone URL example anywhere. No probe possible without guessing |
| E | Dood | 0 | No URL example. Dead-suspected stands |
| F | RPM | 0 | Synthetic fixture IDs; HDMozi not in approved seeds. Two-impl divergence pinned offline |

**Total live requests Phase 11B: 20** (17 site batch + 3 Sbot probe),
within the 36 + 3/candidate budgets. Stopped probes: netmozi (403),
dmdamedia (challenge-flag). Evidence tiers (offline / live HTTP /
extracted media / decode / LG) are separated in all three matrices;
decode and LG evidence this batch: **none** (no media fetched).

### Next prioritized decisions

1. End-to-end live verification of the new Sbot prod branch (1 episode,
   ≤3 requests: sbot chain → VOE payload shape only, no media download).
2. Sorozat.cc Livewire-aware discovery tier (session flow like prod
   scraper) if hoster harvesting from sorozat.cc is wanted — static
   tier harvests zero hoster URLs.
3. Fresh Minochinos/Filemoon/RPM example URLs harvested via a future
   approved site batch (hdmozi/dmdamedia detail pages), then re-gate.
4. DMDAmedia login-wall false-positive review (manual look at homepage
   login text) before any follow-up crawl of that domain.

## Phase 11C — Sbot→VOE live integration verification (2026-12-15)

Offline inspection of the Phase 11B branch found and fixed, BEFORE any
live request:
1. **No hop validation (SSRF surface):** redirect `Location`, the
   Hunter-decoded `videoplayback.php` URL, and the final VOE `Location`
   were all fetched/returned unchecked. Fixed: https-only, no
   credentials, no non-default ports, private/loopback/link-local host
   denial, per-hop allowlists (entry `sbot.cf`/`streambot.click`;
   landing `streambot.click`; videoplayback same-host as landing;
   final VOE-like host incl. distinctive mirrors). DNS rebinding is a
   documented residual risk (not solvable at this layer).
2. **Loose entry gate:** `host.includes('sbot')` replaced by exact/
   subdomain entry-host matching.
3. **No episode-identity check:** landing `<h1>` («n. Évad m. Epizód»)
   now compared against the requested S/E from `epLabel` when both
   parse; mismatch fails closed before the videoplayback fetch.
   Unparseable h1 keeps the getLinks epId-chain identity.
4. Redirect bodies now cancelled before the next hop.

Verified clean in inspection: Hunter decoding static (`decodeHunter`
string math, no eval/JS execution in this path); rotating hash only in
a local variable, never persisted/logged; challenge/malformed/oversize
fail closed; `hosters.js` VOE extraction untouched; bigwarp still
zero-fetch (test-pinned), Vidmoly untouched; `huEvidence` from the VOE
path stays `none` (any site-row label is the pre-existing Sorozat.cc
finalizer tier, not media evidence). Regression tests added: sorozatcc
suite 50→51 checks (private-IP/evil-host/cross-host/non-VOE-final/
episode-mismatch/http-entry all fail closed *before* fetching the bad
hop). Full offline gate exit 0 pre-live (phase11 73 checks, soak passed).

### Live check (integrated production resolver, hard cap 3 sent)

`resolveSorozatCcEmbed(sbot row, 'South Park S27E1')` with a counting
fetch harness (≥2s spacing, sequential; 4th+ fetches refused by the
harness, never sent):

| # | Request (sent) | Result |
|---|---|---|
| 1 | `sbot.cf/?k=…` | 302 → `streambot.click/` |
| 2 | `streambot.click/` landing | 200 (episode-identity check passed: chain proceeded) |
| 3 | `streambot.click/videoplayback.php` | 302 → `voe.sx/e/<slug>` |
| blocked | `extractVoe` → `voe.sx/e/<slug>` (+ mirror retry) | NOT SENT (budget guard) |

**Integrated Sbot branch reached the VOE handoff: YES.** VOE payload
shape/media: **not inspected** (existing VOE extractor needs a 4th
request; cap respected, limitation reported). Streams returned: 0,
solely because the harness blocked the VOE fetch. No XFF spoofing, no
challenge encountered, no retries. Phase 11 live total now **23**
requests (17 + 3 + 3).

Evidence levels (kept separate): offline/code ✓ hardened+tested ·
live HTTP chain ✓ (11B probe + 11C integrated) · extracted stream —
(not this batch) · media/container/audio — · LG playback — (journal
diag 1 ep, Dec, diag path only).

Unresolved: (a) end-to-end live media via the new branch unverified;
(b) VOE-final allowlist excludes prod's generic-word mirrors
(wolf/timely/…) — fail-safe direction is no-stream, noted tradeoff;
(c) DNS-rebinding residual; (d) `huEvidence` remains `none` until an
in-band (tkhd) parser exists. Working tree uncommitted on `main`
@ `837cdb0`; nothing deployed.

## Phase 11D — Bounded Sbot→VOE extraction verification (2026-12-15)

Offline review (pre-live full gate exit 0): 11C allowlists/identity/
body-cancel intact; static Hunter decode only; no token/hash in logs,
fixtures, or journals (harness prints domain+shape only, IDs redacted);
`hosters.js` VOE path unchanged by 11C/11D. One pre-existing concern
confirmed by reading `extractVoe`: prod VOE fetches send XFF-family
headers by default (journal-flagged Dec). Per brief, prod VOE code was
NOT changed this phase; the live harness stripped XFF-family headers
on the wire (3 headers on the VOE page fetch) and this discrepancy is
recorded as unresolved for a future authorized VOE change.

### Live extraction attempt (integrated prod resolver, budget 5)

Harness rules: sequential, ≥2s spacing, domain allowlist =
{sbot.cf, streambot.click, learned VOE host}, max 1 VOE page request,
no mirrors/retries/media/playlist fetches; over-budget or off-allowlist
fetches are refused by the harness (never sent).

| # | Sent request | Result |
|---|---|---|
| 1 | `sbot.cf/?k=…` | 302 → streambot.click |
| 2 | streambot.click landing | 200, identity passed |
| 3 | streambot.click/videoplayback.php | 302 → `voe.sx/e/<slug>` |
| 4 | `voe.sx/e/<slug>` (the single allowed VOE page request) | **200**, but body is a JS-redirect shell (`window.location` → `allisonargueworker.com/e/…`), no JSON payload in this HTML |

Blocked attempts (never sent): `susanexpectcare.com` mirror fallback
×2 (extractVoe mirror path + dispatcher retry), JS-redirect target
`allisonargueworker.com` ×1, second VOE page fetch ×1 (dispatcher
path-shape retry of extractVoe). The playlist-height probe
(`probeHlsHeight`) was never reached (no payload decoded), so no
playlist/media fetch was even attempted.

**Valid stream object returned: NO (0 streams).** Exact blocker: from
this egress the VOE slug page does not carry the payload directly — it
JS-redirects to a mirror domain, and following mirrors / a second VOE
page was explicitly out of budget in 11D. This does **not** prove the
prod extractor broken (unrestricted, it would follow the JS redirect;
journal diag proved VOE payload→signed HLS+MP4 ×5 in Dec via that
shape), but under 11D constraints extraction could not complete and
was not forced. Requests sent: **4/5**. Cumulative Phase 11 live: **27**.

Evidence levels: live redirect chain ✓ · VOE page extraction —
(200 shell only, payload not reached) · stream URL discovery — ·
playlist/container — · audio-language — · LG playback —.

Remaining decisions (none taken this phase): authorize a follow-up
budget that explicitly allows (a) the JS-redirect mirror domain as a
learned VOE-final host and (b) a second VOE/mirror page fetch, or
accept handoff-level evidence only. XFF behavior in prod `extractVoe`
needs its own authorized change (journal: do not spoof; consistent
identity) with live re-verification.

## Phase 11E — VOE header + mirror security audit (2026-12-15, NO live requests)

### XFF inventory (all production locations found by grep)

| Location | Behavior | Disposition |
|---|---|---|
| `hosters.js` `extractVoe` (3 fetch sites) | `X-Forwarded-For/Client-IP/X-Real-IP: clientIp \|\| '185.112.156.1'` (fabricated default) | **REMOVED** (this phase). `clientIp` param retained for caller compat, never used for identity headers. Caller-supplied forwarding cannot inject (headers constructed internally) |
| `crypto_decoders.js` `extractVoeDirectStreams` | No XFF-family headers (UA+Referer only) | Already clean; mirror-hop validation added (below) |
| `hosters.js:190` `extractVidmoly` | Same fabricated-default pattern | **Unchanged** — unrelated provider (dead-suspected, fail-closed); flagged as follow-up candidate with identical rationale |
| `netmozi.js` TLS transport (~:219) | Adds XFF trio `clientIp \|\| '185.112.156.1'` unless caller set XFF | Unchanged (NetMozi site transport, not the VOE extractor path); flagged follow-up |
| `mediaklikk.js` (×3) | XFF trio only when `isPublicIp(clientIp)` | Unchanged (caller IP, public-checked, not fabricated) |
| `filmezek.js` OK.ru | XFF+X-Real-IP only when `mediaMeta.clientIp` present | Unchanged (caller IP only) |
| sorozatcc Sbot leg (`resolveSbotToVoeUrl`) | No XFF-family headers | Clean (11C) |

### VOE mirror/redirect architecture (traced)

`extractVoe`: slug regex → fetch page → (short/DDoS page ⇒ hardcoded
`susanexpectcare.com/<slug>` mirror fetch) → JS `window.location`
redirect follow (single, conditional) → JSON payload decode →
`probeHlsHeight` fetch of payload `source` (only if MP4 sibling) →
classic `hls:` fallback. `resolveAnyEmbed` adds a path-shape VOE-guess
retry (second `extractVoe` cycle on empty). `extractVoeDirectStreams`:
≤3-hop loop following JS redirects, then payload + probe.

**Escapes found:** JS-redirect targets were fetched with no
scheme/host validation (any host — the 11D `allisonargueworker.com`
case); HTTP redirects were auto-followed by undici with no validation
(≤20 hops, any host incl. link-local); payload `source` was probed
without scheme/host checks.

### Trust findings + implemented policy

- `susanexpectcare.com`: established in-tree mirror (hardcoded since
  long before Phase 11; in slug regex + dispatcher candidate list).
  Kept as the single exact-host established mirror.
- `allisonargueworker.com` (11D JS-redirect target): **zero in-tree
  evidence** → explicitly untrusted, blocked by policy. Establishing
  trust would need future authorized evidence (payload-shape + slug
  continuity on that domain); guessing/allowlisting now rejected.
- Implemented (`hosters.js` + parity in `crypto_decoders.js`): every
  VOE page fetch goes through validated manual redirects (max 3):
  HTTPS only, no credentials, port 443/empty, private/loopback/
  link-local denied; redirect hops + JS targets only same-host /
  `voe.*` / `voe-*` / `susanexpectcare.com`. Initial hop keeps the
  site-supplied host model (https/no-private still enforced). Probe
  fetches only public https payload URLs. No JS executed anywhere.
- Tradeoff recorded: initial `http://` VOE embeds now fail closed
  (policy is HTTPS-only); generic-word VOE mirrors
  (wolf/timely/…) remain valid initial hosts but cannot be redirect
  *targets* unless same-host.

### Tests (offline only; live requests this phase: 0)

sorozatcc-dtube suite 51→**53 checks**: (1) no
forwarded/client-ip/x-real-ip keys on VOE fetches even with caller
`clientIp='203.0.113.9'`, Referer/UA intact, classic extraction still
emits, pre-aborted signal fails closed; (2) untrusted JS-redirect host
never fetched, HTTP redirect to 169.254.169.254 never fetched
(established mirror fallback still works), same-host JS redirect still
resolves, direct-impl JS escape blocked. Full `npm test` green (below).

Residuals: DNS rebinding (undetectable at this layer); dispatcher
VOE-guess retry doubles extraction attempts on failure (bounded,
pre-existing); Vidmoly/NetMozi-transport XFF patterns unchanged
per scope — same journal rationale applies if a future phase touches
them. Working tree uncommitted on `main` @ `837cdb0`; nothing deployed.

## Phase 11F — Nuvio-wide scraping security + safe discovery architecture (2026-12-15, NO live requests)

Three read-only inventory agents (scrapers / hosters+utils / server+
proxy) + grep verification produced `docs/research/scraper-security-matrix.md`
(full per-path inventory: URL source, client, redirects, DNS checks,
timeout/size, abort, method, page-driven fetches, header forwarding).
Headlines: no JS execution anywhere in `src/`; no scraper fetches
poster/subtitle files; most paths are plain `fetch` with auto-redirects
and unbounded reads; payload-URL fetches (StreamRuby seg0, Vidmoly/
MédiaKlikk probes, OK.ru manifests, JobbMintATV/catalog hrefs, TVDB
dereferrer) have no host/IP validation; `cfRequest` decompresses after
its cap; `netmoziTlsRequest` disables TLS verification and fabricates
XFF; `/proxy/hls` was an unvalidated open redirector.

**Safe boundary implemented** (`src/utils/safeFetch.js`): canonical
URL validation (https-default, no creds/ports, IDN/trailing-dot
normalization, literal-IP prohibition incl. IPv4-mapped IPv6 + NAT64),
all A/AAAA answers validated (any prohibited ⇒ reject), **connection
pinning** — socket opened to the validated IP with SNI/Host preserved
for certificate verification, no independent re-resolution — manual
redirects revalidated per hop (downgrade rejected), streamed byte cap,
content-type gate, deadline+abort (incl. during DNS and streaming),
caller Authorization/Cookie/XFF/Host stripped. Fail-closed throughout.

**Migrations (small, proven):** discovery crawler default transport
now uses safeFetch (loopback seam is test-only); `/proxy/hls` rejects
private/loopback/link-local/credentialed literal targets (400) while
public targets still 302. Everything else is documented per-path in
the matrix with migration priorities — no big-bang rewrite, because
prod paths depend on global-fetch stub fixtures, redirect quirks, and
TLS fingerprinting that must be migrated per-path with tests.

**Ad isolation:** discovery classifier now labels
advertisement/tracking/navigation with reasons; unknown links are
never auto-fetched; hoster-looking URLs still pass safeFetch. Prod
scrapers already parse static HTML only (documented per file).

**Docker egress:** documented only (no changes) — unrestricted bridge
egress today; RFC1918/metadata deny or allowlist-proxy sidecar
recommended as a separately authorized step.

Tests: `test-phase11f-safefetch.js` **35 checks** (DNS private/mixed/
changing, mapped-IPv6, redirect escapes/loops/downgrade, oversize,
abort in DNS+streaming, header stripping, pinning capture, 3,000-ad-link
classification, fake download buttons, JS-only player, /proxy/hls
loopback). Full `npm test` green. Live requests this phase: **0**.

## Phase 11G — Migrate high-risk probes to safeFetch (2026-12-15, NO live requests)

Migrated production functions (semantics preserved, tests green):
StreamRuby resolution fetches (`rubyFetchText`/`rubyFetchSeg0` —
master/renditions/seg0, caps 4 MiB/16 MiB; PTS classification and
remux decisions untouched, 21-check suite green incl. mint-pair) and
proxy playlist/remux fetches; muxed-HU streaming passthrough keeps
`fetch` streaming with shared-fetcher pre-validation (documented
residual). Vidmoly page+probe (XFF trio gone with the boundary).
MédiaKlikk `probeMediaKlikkHeight`. Videa error-page fetches in both
copies (allowlisted videa.hu/videakid.hu). JobbMintATV candidate page
fetch (allowlisted jobb hosts; off-host candidates fail closed).
TVDB dereferrer Location fetch (allowlisted thetvdb.com).

Shared clients: `cfRequest` HTTP branch now honors redirectCount with
manual validated hops + cross-host stripping (was undici ≤20 ignoring
count); HTTPS branch rejects downgrade/credentialed/private hops and
strips sensitive headers cross-host; decompressed body capped
(`maxOutputLength` + post-check). `httpRequest` redirect hops
validated + cross-host stripping. `netmoziTlsRequest`:
`rejectUnauthorized` env-gated (`NETMOZI_TLS_VERIFY=1`), default OFF
unchanged — exact obstacle: chain compatibility through the custom
TLS stack cannot be proven offline and live checks were forbidden
this phase; prescribed follow-up is a one-request live check behind
the flag. Its fabricated XFF likewise unchanged pending live proof.

safeFetch gained: response `body` Buffer, fetcher defaults, shared
instance + test setter, text/bytes adapters, `validateUrlAndDns`
pre-flight, and a test-only fetch-backed fetcher used to keep
existing stub suites working (production paths keep the pinned
transport). Tests: p11f suite 35→40 checks (provider never-contacted
cases: Vidmoly private-DNS, cfRequest/httpRequest redirect-to-private
on loopback fixtures); sorozatcc 53, streamruby 21, full `npm test`
exit 0. Tradeoffs: migrated probes are HTTPS-only (http playlist
URLs fail safe to no-stream/height-0); JobbMintATV third-mirror
candidates would be skipped. Live requests this phase: **0**.

## Log

- 2026-12-15 Stage 0 done. Agents A–F launched. Next: consolidation, then implementation.
- 2026-12-15 Stages 1–4 done: A–F consolidated; engine implemented;
  72/72 phase11 checks pass (live=0). Report generated.
  Next: full gate + cleanup verification.
- 2026-12-15 Phase 11B done: pre-live gate green; bounded live batch
  (17 req) + Sbot probe (3 req, chain reproduced); Sbot prod branch
  implemented + tested; matrices/progress/report updated. No commit.
- 2026-12-15 Phase 11H (overnight security/discovery/reliability):
  starting checkpoint `8676c52` was already committed+pushed and the
  tree clean, so no checkpoint commit was needed. Six read-only agents
  (A scrapers, B clients/DNS, C discovery, D ad classification, E
  provider compat, F tests) consolidated in phase11h-findings.md.
  Implemented: cfRequest/httpRequest/netmoziTlsRequest in-place DNS
  pinning with ordered-address fallback (soak-proven first-route stall
  fix); netmozi redirect-wrapper hop validation + T4 cookie-host fix;
  safeFetch body-phase timeoutMs deadline; Tier-1/2 safeFetch
  migrations (hdmozi, filmvilag, onlinefilmek, filmezek incl. OK.ru
  manifests + XFF deletion, catalog-JobbMintATV, videakid, indavideo,
  mesefilm, jobb mintatv search, mediaklikk master + Mk7 XFF guard,
  sorozatcc sitemap, sorozatok_net episode page); discovery linkScore
  two-axis scoring + demotions, parsed-parts registry checks, media.js
  mixed/unsafe-ref detection + DASH HU pairing fix, static player.js
  pipeline (packer/b64/hex/JSON/concat, no JS execution). Tests: new
  phase11h-adversarial (45 checks), benchmark reporting (heapDelta,
  slowest-5, per-family p50/p95; 530 distinct), soak event-loop-p95
  gate; full `npm test` green incl. soak. NetMozi TLS verification
  remains OFF by default (live check required; pinning ≠ auth). No
  production support status upgraded; no commits/pushes/deployments
  in 11H. External-request accounting: new tests = 0 external by
  construction; pre-existing soak meta path (raw TLS to netmozi.com)
  unchanged in kind from baseline.
- 2026-12-15 Phase 11I (focused security closure): baseline verified
  (HEAD 8676c52 == origin, 11H tree intact, full suite green) before
  any change. Five read-only agents (A safeFetch fallback, B NetMozi
  TLS/XFF, C remaining fetch paths, D getOrLoad concurrency, E embed
  dispatch). Implemented: safeFetch bounded ordered-address fallback
  under one total deadline (cert errors + POST restrictions);
  NetMozi caller-header stripping/CRLF sanitization + wrapper
  initial-host restriction (TLS verify default still OFF; live plan
  documented, not executed); Batch A/B + meta/subtitles/epg fetch
  migrations (onlinestream/catalog sweeps deferred with evidence);
  getOrLoad deferred registration + ALS re-entrancy guard;
  parsed-hostname dispatch via new hostMatch.js across prod +
  discovery. New suite test-phase11i-fallback-hostgate (37 checks);
  adversarial cache characterization updated deliberately for the
  fixed window. No commits/pushes/deployments; no live verification
  claimed anywhere.
- 2026-12-15 Phase 11J (TLS architecture, rotation resilience &
  provider compatibility): baseline verified (HEAD 8676c52 ==
  origin/main, 44 modified +1512/−474, 6 untracked 11H/11I files
  intact, full `npm test` green) before any change. Five read-only
  agents (A transport inventory, B cert/infra rotation, C NetMozi
  compatibility, D shared-transport design, E regression gaps).
  Findings: no TLS library exists (hand-rolled Node tls); no
  leaf/CA pinning anywhere; NetMozi `netmoziTlsRequest` is the sole
  unauthenticated transport (verification off by default, env-gated,
  ClientHello-independent — flip still requires a controlled live
  chain check, not done); root trust follows the Node runtime store
  (deployment contract now documented). Implemented: explicit
  verification + ca-only test seam on safeFetch/cfRequest/httpRequest;
  cert-error fail-fast aligned (cfRequest, NetMozi verify-ON);
  ordered fallback for cfRequest-HTTP + httpRequest (was
  first-address-only); NetMozi warn-once while verify off (default
  unchanged). New offline suite test-phase11j-tls-rotation (43
  checks, real local TLS + fixture PKI, loopback only) wired into
  `npm test`. Report: docs/research/phase11j-tls-architecture.md;
  security matrix + phase11h-findings updated. Evidence capped at
  Offline fixture verified; no live requests, commits, pushes,
  Docker rebuilds, or deployments.
- 2026-12-15 Phase 11K (discovery, hoster extraction & playback
  reliability): baseline = 11J end state intact (HEAD 8676c52).
  Baseline `npm test` flaked once (phase10 D1 overload timing under
  parallel agent launch; passes isolated and in the 11J final run).
  Five read-only agents (A discovery, B extraction, C media/HU
  evidence, D playback, E diagnostics). Implemented (offline only,
  no live requests): matchesEpisode positive-evidence requirement +
  diacritic-insensitive episode titles; TMDB search[0] year guard in
  Hungarian-title resolution; NetMozi search type-filter leak fix;
  packer unpacker bounds (a>=2, c<=10000) in all copies + bounded
  multi-block unpacker preferred in Packer hoster; VOE probeHlsMaster
  wiring extinfDrift so proven CMAF mistiming strips hlsVerified
  (1923 defect class); StreamRuby LANGUAGE-only candidate identity +
  AUDIO-group preference; Ruby proxy in-place session re-mint on
  token expiry + position-based playlist rewrite (no signed-URI
  leaks, all tag URIs blanked) + remux Range NaN fix; NetMozi
  Mindjart hostUrl pass-through; MediaKlikk master rewrite via
  new URL(); proxied aggregates at partial VOD TTL; bucketed diag
  codes at addon chokepoint + secret-safe errDiag in server.js +
  provider-test timeout status. New suite test-phase11k-reliability
  (16 checks) wired into npm test. Report:
  docs/research/phase11k-findings.md. Evidence capped at Offline
  fixture verified; no live provider or PC-player playback claims.
- 2026-12-15 Phase 11K consolidation: every 11K claim re-verified
  against code; confirmed remaining defects fixed — muxed-HU
  connect-vs-stall timeout separation (was 8 s total-lifetime
  abort); concurrent re-mint dedupe (one in-flight per session);
  migrated RPM dispatcher + VOE-direct + Mindjart listing off
  auto-follow/uncapped fetch (pinned safeFetch / manual mirror
  policy + reader caps); catalog partial-result short TTL +
  verification-roll clearing of meta/search caches (bounded-cache
  clear()+epoch); filmezek anchored season test (substring matched
  "11." for season 1); sorozatok_net anchored episode parsing with
  legacy fallback; filemoon/luluvdo packer fallthrough to extra
  dispatcher. Benchmark RPM scenarios re-pointed to the fetch-backed
  seam (assertions unchanged). 11K suite extended 16→26 checks.
  Deferred with reasons: mediaklikk positional numbering (no error
  evidence), shelves generation scoping, discovery media.js wiring,
  NetMozi TLS flip. No live requests; no commits/pushes.
