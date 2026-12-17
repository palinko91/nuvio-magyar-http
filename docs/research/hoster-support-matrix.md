# Video Hoster Support Matrix

> **Maintained inventory — update this file, don't restart from scratch.**
> Hosters = services that *store/serve the actual media* (VOE, Videa,
> StreamRuby…). Sites are in [site-support-matrix.md](./site-support-matrix.md);
> site→hoster relationships in [site-hoster-relationships.md](./site-hoster-relationships.md).
>
> Baseline: `main@837cdb0` (2026-12-15 audit, Agents B/C/D). Dispatcher:
> `src/utils/hosters.js:470-611` (`resolveAnyEmbed`) →
> `src/utils/netmozi_hosters.js:350-376` (extra). **Ordering trap:** packer
> branch (`hosters.js:550-563`) and some direct branches run *before* the
> extra dispatch, shadowing extractors (§2).
>
> **Phase 4–8 update (2026-12-15, working tree, uncommitted):** builders in
> `hosters.js`/`crypto_decoders.js`/`netmozi_hosters.js` now emit honest
> `heightSource` (invented 1080/720 defaults removed in direct/packer/
> Vidmoly/classic-VOE/RPM/direct paths; VOE-MP4 `||720` removed) and
> `huEvidence:'none'` with "Nyelv ismeretlen" labels instead of assumed
> Magyar; StreamRuby proxied modes emit `pts`, fallback emits `none`.
> Sorter demotes invented/none HLS and ranks by HU evidence (never drops).
> Dead NetMozi payload copy deleted from `crypto_decoders.js`. `UA` remains
> `undefined` by deliberate pin (wire-identity change needs a live session).
> Statuses below are otherwise unchanged; extraction ≠ playback still holds.
>
> Legend: Y handled · N not handled · ? never inspected · A assumed/invented.
> HU methods: **PTS** in-band evidence · **meta** in-band metadata ·
> **row** site-table claim · **assume** hardcoded label.
> Extraction ≠ playback. Code presence ≠ live verified.
> `ffprobe`/`ffmpeg` are **absent on the dev machine** (verified 2026-12-15)
> and unused in `src/` — no decode validation exists in production code.

| Hoster | URL recognition | Extraction | Redirect/token/session | MP4 | HLS-TS | HLS-fMP4/CMAF | Video integrity | Hungarian audio | Range/proxy | Expiry handling | LG playback | Reliability (code) | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **VOE** (+mirrors) | broad substrings incl. `wolf/leona/timely/greys…` (`hosters.js:503-530`); VOE-guess fallback `602-608` | `extractVoe` (`222-366`): mirror `susanexpectcare.com` → JS redirect → 5-step payload (`crypto_decoders.js:225-243`); classic fallback `344-363`. 2nd impl `crypto_decoders.js:287-360` (env-gated) | Signed, IP/ASN-bound; **XFF-spoofed HU IP** (`225,237-239`) — journal warns against this (`hoster-findings.md:98-104`) | Y | ? | Y (CMAF; EXTINF mistiming documented `crypto_decoders.js:265-272`, probe checks only `RESOLUTION=`) | playlist-text only | **assume** (“Magyar” `308,327`); in-band `hun` track exists (journal `:90-97`) but no code reads it | direct + `proxyHeaders` | none; fresh resolve per req. | LG-V 1 ep (MP4 sibling, diag path); HLS LG-U | Medium | **Implemented-unverified-live** (prod path) |
| **Videa / Videakid** | `videa.hu`/`videakid.hu` substr. (`478`); `?f=/?v=`/slug (`videa_indavideo.js:151-163`) | RC4 XML decrypt ×3 copies (`videa_indavideo.js:5-189`, `videa.js:39-335`) | `md5`+`expires` appended; no session | Y | N | N | none (height from XML attr else name guess) | **assume** | direct MP4; scraper caches 15m (may outlive `expires`) | `expires` never checked | LG-U | Medium | **Implemented-unverified-live** |
| **Indavideo** | `indavideo.hu` (`481`) | AMFPHP `getVideoData` + `filesh` token (`videa_indavideo.js:191-273`; scraper copy `indavideo.js:28-109`) | per-height token; fallback = first token (wrong-height risk) | Y | N | N | height from filename regex, else 360 | **assume** | direct MP4; 15m cache (scraper) | none modelled | LG-U | Medium | **Implemented-unverified-live** |
| **StreamRuby** (core domains) | `rubystm.\|streamruby.\|nuvorel.\|rubyvid.` (`netmozi_hosters.js:356`) | `prepareStreamRuby` (`streamruby.js:451-513`): master parse, seg0×3, scored PTS classify (`234-243`: ≥3 exact, margin ≥2), remux transplant (`116-159`), validate (`160-187`) | **(UA,Accept-Language) pair-bound mint**, fixed pair (`33-34`); signed URLs server-side only | N | Y (188B TS assumed) | N (proxy blanks `EXT-X-MAP/KEY` `328-331`) | `tsHasAv` + per-segment revalidation; CC/PCR checks per-seg | **PTS** — only hoster with in-band HU evidence; **fallback mode still labelled Magyar (R1)** | session proxy `/proxy-ruby/*` (`server.js:740-752`): 2h sliding, cap 100, HEAD+Range; degrades to direct master without `hostUrl` | 410 on session expiry; upstream token expiry → 502 loop, no re-mint | **LG-V** remux S28E05 + S28E01–E04 (journal `:518-519,659-672`); muxed-HU LG-U | High (verified paths) / Low (fallback) | **Implemented-verified-by-tests** (21 checks, `test-streamruby-production.js`) |
| **StreamRuby clones** `rubystream./rubyvidhub./sruby.` | named in dead formatters, **absent from dispatch regex** | would reuse domain-agnostic `prepareStreamRuby` (`457`) | presumably same pair-binding (unverified) | N | Y? | N | — | PTS if template matches | proxy if routed | — | LG-U | Unknown | **Partial gap — probe before enabling** (Agent C #5) |
| **DTube** | exact `play.d.tube`, base58-UUID `?v=` (`80-83,484-488`) | gateway masters nas2→nas1 (`109-123`), variant parse (`44-69`), prefer 720p (`134-138`) | none; captions probe non-fatal | N | ? | ? | real master parse; honest heights | **none for audio** (comment `18-20`) but `name` still 🇭🇺 (`152`); HU only for subtitles | direct + `proxyHeaders` | static URLs | LG-U | Medium-high (honest labelling) | **Implemented-verified-by-tests** (mocked, `test-sorozatcc-dtube.js:60-188`) |
| **Vidmoly** | `vidmoly` substr. (`538`) | first `.m3u8` regex (`195`); **invented 1080p** (`203-208`) | XFF-spoofed HU IP (`181-190`); IP-locked CDN `vmpx.online` | N | ? | ? | none | **assume** (`204`) | direct; remote-mode pre-skip (`netmozi.js:1189`) | none | LG-U; journal: server resolution **failed** (real=bogus 404 shell; `.to` JS challenge, never execute) | Low | **Dead-suspected** (keep fail-closed behaviour; extractor yields `[]` on shells — test-pinned) |
| **Bigwarp** | `bigwarp` (`549`); Sorozat.cc skip (`809`) | **none — fail-closed before fetch** | — | N | N | N | — | — | — | — | LG-U (decoy) | — | **Intentionally unsupported** — player MP4 = ~1MB/8s ad vs 1345s declared (journal `:146-155`); test asserts zero fetches |
| **Sbot / Streambot → VOE** | Sorozat.cc skip-list only (`809,825`); no dispatcher branch | **none in prod.** Full chain diag-only: 302→Hunter decode→`videoplayback.php`→VOE (journal `:79-112,204-254`); decoders exist (`crypto_decoders.js:198-219`, VOE `222+`) | short-lived rotating hash (diag) | diag Y | diag ? | diag Y | diag: duration/tkhd checks | diag: in-band `hun`+`eng` MP4 | — | hash immediate-use | TV observed 1 ep (diag) | High evidence, no prod code | **Intentionally unsupported (prod)** — stale comment at `sorozatcc.js:801-809` contradicts journal; top implementation candidate, needs bounded probe + production impl + tests |
| **Minochinos → Callistanise** (VidHide/XUpload) | **zero hits in `src/`** | **none.** Journal: packed JWPlayer, demuxed HU/EN, **70-byte PNG-wrapped TS** needing strip proxy (`:269-302`) | TikTok-CDN signed segs, not UA-bound; +60s OK, longer untested | N | ◐ wrapped | N | journal PTS checks | journal: HU demuxed; muxed HU only E03 | none | unknown | LG-U (TV not tested) | Medium evidence | **Unimplemented** — 100% silent loss on Sorozat.cc S28; needs probe + strip-proxy decision |
| **OK.ru** | `ok.ru\|odnoklassniki.ru` (`535`) | **two impls:** simple dispatcher (`416-464`, master-or-MP4 @1080 assumed) vs elaborate locked-tracks (`filmezek.js:28-237`) | HMAC-signed; `&pr=10` throttle rationale; opt. XFF | Y | Y (assumed) | N | elaborate: duration trailer-gate | **assume** | direct | none | LG-U | Medium (impl-dependent) | **Partial** — behaviour depends on *site* path |
| **RPMStream family** | substrings (`489`) | **two impls:** dispatcher `crypto_decoders.js:114-169` (AES-CBC, 3 hosts, labelled 1080p) vs HDMozi `rpm.js:138-261` (token generated `145` never sent; rpm-domain master ⇒ `[]` `163`) | hex-token API | ? | Y assumed | ? | dispatcher: none; rpm.js: master parse only for IP/non-rpm hosts | **assume** | dispatcher direct; HDMozi: no headers emitted | none | LG-U | Low-medium | **Partial (divergent)** — dedup candidate |
| **Filemoon** (proper) | `filemoon` → **packer branch** (`551`) | `extractPackerHoster` (`368-414`): first `.m3u8` else `.mp4` | self-Referer | Y fallback | ? | ? | URL regex only | **assume** (`389,405`) | direct + `headers` only | none | LG-U | Unknown | **Implemented-unverified-live** ⚠ packer `return` shadows Byse AES path — which template real `filemoon.*` serves is **unknown**; probe decides |
| **Byse family** (`byse*/moonmov`) | regex `netmozi_hosters.js:371` (non-filemoon hosts only) | `GET /api/videos/<code>` → AES-256-GCM decrypt (`151-176`), best-by-height (`314-344`) | API response only | ? | ? | ? | height from payload | **assume** (`buildStreamObject:129`) | direct + headers | none | LG-U | Unknown, zero tests | **Implemented-unverified-live / Partial** (mislabelled `hosterName:'Filemoon'` `336`) |
| **Packer family** Streamwish/WishEmbed/Kerapoxy/Vidoza/SpeedFiles/Goodstream/SuperVideo/**LuluVdo** | substrings (`550-560`) | same packer extractor; `unpackPacker` single-block only (`crypto_decoders.js:174-196`) | self-Referer | Y fallback | ? | ? | none; invented 1080/720, no `height` | **assume** | direct + `headers` only | none | LG-U | Unknown, zero tests | **Implemented-unverified-live** (generic) |
| **vTube** (`vtbe.to`) | `netmozi_hosters.js:359` | first `.m3u8` regex (`214-231`); Referer hardcoded to Mindjart (`215`) | none | N | ? | ? | title-inferred height | **assume** | direct | none | LG-U | Unknown | **Implemented-unverified-live** |
| **LuluVid/LuluStream** | `362` (`luluvdo.` shadowed by packer) | `/e/<code>`, `generalUnpack`, first `.m3u8` (`233-254`) | none | N | ? | ? | none | **assume** | direct | none | LG-U | Unknown | **Implemented-unverified-live** |
| **MixDrop/MxDrop** | `365` | `MDCore.wurl` MP4 (`256-279`) | none | Y | N | N | none | **assume** | direct | none | LG-U | Unknown | **Implemented-unverified-live** |
| **Vidara** (`.to` only dispatched) | `368` | `POST /api/stream` → `streaming_url`, labelled HLS unconditionally (`281-312`) | none | ? | ? | ? | none | **assume** | direct | none | LG-U | Unknown | **Implemented-unverified-live / Partial** (`.com` unrouted) |
| **Dood / ds2play / d000d** | dead formatters only; Mindjart tier −1 skip (`netmozi.js:1134`); addon embed-reject (`addon.js:622-626`) | **none** | — | N | N | N | — | — | — | — | LG-U | — | **Dead-suspected** — do not enable on recognition; 1 static GET probe max, stop on challenge |
| **Waaw/Netu, Vinovo, Upstream.to** | dead formatters only (`netmozi.js:816-855` etc.) | **none** (Vinovo `/e/` shape wastes a VOE-guess fetch) | — | N | N | N | — | — | — | — | LG-U | — | **Dead-suspected** |
| **Savefiles/Playmogo/Vidnest** | tier −1 mention only | none | — | N | N | N | — | — | — | — | — | — | **Not implemented (skip)** |
| **HQQ, Streamtape** | zero mentions in `src/` | none | — | N | N | N | — | — | — | — | LG-U | — | **Intentionally unsupported (absent)** — listed in brief examples, **not** implemented |
| **Direct `.m3u8`/`.mp4`** | extension regex (`566,583`) | passthrough | invented Origin/Referer | Y (720 assumed) | ? | ? | none | **assume** | m3u8: none; mp4: `proxyHeaders` | none | LG-U | Low labelling honesty | **Implemented-unverified-live** |
| **Download-only hosts** (frdl, katfile, rapidgator, turbobit, nitroflare, 1fichier, mega, mediafire…) | `netmozi_hosters.js:10-14`; addon always-reject (`addon.js:617-620`) | none (by design); extra returns `[]` blocking passthrough (`354`) | — | N | N | N | — | — | — | — | — | — | **Intentionally unsupported (fail-closed)** |
| **DASH (`.mpd`)** | — | **no handling anywhere in `src/`** | — | — | — | — | — | — | — | — | LG-U | — | **Absent** — a stray mpd would fail silently in client |

## Cross-cutting defects (ranked)

- **R1 StreamRuby fallback labels English/master audio “Magyar”** (`netmozi_hosters.js:202-211` + `:129`) — the documented black-video path, indistinguishable from verified remux in ranking (no HU-evidence sort key exists, `addon.js:692-717`).
- **R2 VOE:** XFF-spoofed minting contradicts journal identity guidance; Sorozat.cc normalizer **drops `hlsVerified`** (`sorozatcc.js:845-895`, re-verified) so VOE-HLS demotion never fires on that path; broad mirror substrings false-positive.
- **R3 Vidmoly** invented-1080 “Magyar” over a dead extraction.
- **R4 “Magyar” assumed almost everywhere** — only StreamRuby (PTS) verifies language in production (DTube honest for audio, still 🇭🇺 prefix).
- **R5 Duplicate extractors diverged:** Videa RC4×3, Indavideo×2 (scraper token-append bug `indavideo.js:86-89`), OK.ru×2, VOE×2, RPM×2. Fixes land in one copy only.
- **R6 `UA` is `undefined` on utils paths** — `meta.js:1097-1101` exports no `UA`, yet `videa_indavideo.js:1`, `crypto_decoders.js:2`, `http.js:4` destructure it (re-verified). Fixing changes wire identity → needs live re-verification, not a silent patch.
- **R7 Proxy:** `/proxy/hls` unauthenticated open redirect, `ref=` param emitted (`netmozi.js:1314`) but ignored by handler (`server.js:720-735`); `/proxy-ruby` sliding 2h expiry refreshed per hit, Range single-range only (`bytes=-`→NaN edge), upstream URI rotation can leak signed segment URL verbatim (`streamruby.js:325-326`).
- **R8 Shadowing:** packer-before-extra dispatch makes Byse unreachable for `filemoon.*` and LuluVid unreachable for `luluvdo.*`; `extractByse` mislabels itself Filemoon.
- **R10 Expiry:** Videa `expires`/tokens never clock-checked; 60-min VOD cache and edge `s-maxage=1800` can serve dead signed URLs; no re-mint path except StreamRuby session 410.
- **F5/F6 remux internals:** second audio PID survives transplant (`streamruby.js:120,151-155`); per-segment CC reset; `afc===2` PCR packets fail validation → mid-playback 502. All unit-testable offline.

## Separate hoster reliability scores (code-evidence grades, not live rates)

| Dimension | StreamRuby verified | StreamRuby fallback | VOE | Videa/Inda | DTube | Vidmoly | Packer/Byse/etc. |
|---|---|---|---|---|---|---|---|
| Extraction reliability (code) | High | High (master fetch) | Medium | Medium | High (fixture) | Low (dead) | Unknown |
| Media integrity evidence | High (PTS+validate) | None | Low (RESOLUTION only) | None | Playlist-text | None | None |
| Hungarian-audio verification | **PTS-verified** | **None (mislabelled)** | None | None | None | None | None |
| End-to-end playback (LG) | LG-V (1 ep class) | LG-V *negative* (black video) | LG-V 1 ep MP4 / LG-U HLS | LG-U | LG-U | LG-U | LG-U |

**Highest-value implementation candidates (require bounded probes first — see audit report):**
1. **Sbot→VOE** (Sorozat.cc) — live-verified ×5 in journal, components in-tree.
2. **Minochinos/Callistanise** (Sorozat.cc) — live-verified structure ×5, needs PNG-strip proxy design.
3. **Filemoon/Byse shadowing resolution** — 3 sites, two competing extractors, one unreachable.
4. **StreamRuby clone domains** — possibly one routing line if template+PTS match.
5. **Dood** — probe only to classify; expected outcome is continued rejection.

## Phase 11B live investigation (2026-12-15)

Evidence tiers below are kept separate: *offline* (code/fixtures/journal),
*live HTTP* (Phase 11B probes), *extracted media*, *decode*, *LG*.

| Candidate | Canonical | Live probe | Observed (live HTTP) | Extraction / media | HU / LG | Remaining unknowns |
|---|---|---|---|---|---|---|
| A. Sbot→VOE | `sbot` | **3 requests** (row URL from journal/fixtures) | 302 `sbot.cf/?k=…`→`streambot.click/?k=…`; landing 200 (17.5KB), h1 `27. Évad 1. Epizód` (identity match); Hunter decode → 1× `videoplayback.php?hash=…`; 302 → `voe.sx/e/<slug>` | Chain reproduced fresh; stopped at VOE redirect (no VOE/media fetch this batch). **Prod branch implemented** in sorozatcc.js delegating to existing VOE extractor; offline fixture tests (50-check suite) | HU `none` (prod VOE path has no in-band parser); LG not tested this batch (journal diag: 1 ep observed) | End-to-end live media via new prod branch unverified; hash rotation/TTL unmeasured; provider-wide reliability |
| B. Minochinos | `minochinos` | none (no concrete URL in fixtures; journal structure only) | — | Offline/journal: packed JWPlayer, demuxed HU/EN, PNG-wrapped TS needs strip proxy | Journal PTS per-episode (Dec); LG-U | Fresh example needed; strip-proxy design decision |
| C. Filemoon/Byse | `filemoon` vs `byse` | none (fixture IDs are synthetic) | — | Offline/code: packer shadows Byse for `filemoon.*`; Byse mislabels `hosterName:'Filemoon'` | assume/none; LG-U | Which template real `filemoon.*` serves — needs a real URL from a site batch |
| D. StreamRuby clones | `streamruby-clones` | none (no clone URL example anywhere) | — | Offline: `prepareStreamRuby` domain-agnostic but unrouted for clones | PTS only if template matches (unproven) | Any clone example; template/PTS parity |
| E. Dood | `dood` | none (no URL example) | — | No extractor; dead-suspected | — | Classification probe needs a real link |
| F. RPM | `rpmstream` | none (fixture IDs synthetic; HDMozi not in approved seeds) | — | Offline: two divergent impls (dispatcher AES-CBC vs rpm.js token-never-sent) | assume/none; LG-U | Live fixture to pick survivor |

No speculative extractors implemented. Only Sbot met the §4 gate
(real example + reproducible + existing downstream extractor + fixture).

## Phase 11C update — Sbot branch hardened + integrated live check (2026-12-15)

Offline inspection found the 11B branch fetched redirect/Hunter/final
hops without validation. Fixed before live testing: https-only,
no credentials/ports, private-host denial, per-hop host allowlists
(entry→landing→same-host videoplayback→VOE-like final), exact entry-host
matching, landing-`<h1>` episode-identity check, redirect-body cancel.
Regression tests pin fail-closed-before-fetch for private-IP, evil-host,
cross-host, non-VOE-final, episode-mismatch, and http-entry cases
(sorozatcc suite 51 checks). Live: integrated prod resolver sent
**3 requests** (sbot 302 → streambot landing 200, identity passed →
videoplayback 302 → `voe.sx/e/…`); the VOE extractor's fetch was blocked
by the budget harness (not sent), so payload/media remain
**unverified-live**. `huEvidence:'none'` unchanged. Residuals: DNS
rebinding; VOE-final allowlist excludes generic-word mirrors (fail-safe).

## Phase 11D update — extraction attempt blocked at VOE mirror shell (2026-12-15)

Integrated prod resolver, 4 requests sent (sbot→landing→videoplayback→
voe.sx slug 200). The slug page is a JS-redirect shell to
`allisonargueworker.com` (VOE mirror); no payload in the initial HTML.
Mirror fallback, JS-redirect follow, and the dispatcher retry were all
blocked by the 11D budget harness (never sent): **0 streams returned**.
Playlist probe never reached; no media fetched. Prod `extractVoe`
unrestricted would follow the JS redirect (journal ×5 diag to payload
in Dec), but that path is unverified-live in prod form and needs an
explicit follow-up budget naming mirror domains. Pre-existing prod
XFF-spoofing in `extractVoe` was stripped by the harness this test and
left unchanged (needs its own authorized fix + re-verification).
`huEvidence:'none'` unchanged; LG unverified.

## Phase 11E update — VOE XFF removal + mirror policy (2026-12-15, offline only)

`extractVoe` no longer sends fabricated (`185.112.156.1` default) or
caller-forwarded XFF/Client-IP/X-Real-IP headers; `clientIp` is now
unused for identity (signature kept). `extractVoeDirectStreams` had
none. Every VOE page fetch now validates hops before sending:
HTTPS-only, no credentials/non-default ports, private/loopback/
link-local denied, manual HTTP redirects (max 3), JS-redirect targets
restricted to same-host / voe-family / established mirror
`susanexpectcare.com`. The 11D-observed `allisonargueworker.com` has
no in-tree trust evidence and stays **blocked**. Payload playlist
probes only run on public https URLs. Tests: sorozatcc suite 53 checks
(no-XFF + escape-blocked + same-host-allowed + mirror-fallback-intact).
Unchanged per scope (documented follow-ups): Vidmoly and NetMozi-TLS
fabricated-XFF patterns, MédiaKlikk/Filmezek caller-IP forwarding.
No live requests were sent in 11E.

> **Phase 11F security note (2026-12-15):** VOE paths were additionally
> given validated manual redirects + probe gating in 11E; payload-fetch
> paths for other hosters (StreamRuby seg0, Vidmoly probe, RPM master
> probe) remain unmigrated — see [scraper-security-matrix.md](./scraper-security-matrix.md).
> No hoster support status changed in 11F.

## Phase 11H security update (2026-12-15, offline-first)

No hoster support status changed in 11H; no live verification performed.
Security-relevant changes only:

- **OK.ru (filmezek copy):** embed fetch pinned to ok.ru; `ondemandHls`
  + `hlsManifestUrl` manifest fetches migrated to pinned safeFetch
  (no allowlist — manifest CDN hosts not enumerable offline);
  caller-IP XFF forwarding to embed/manifest hosts **deleted**.
  IP-locked/heavy-throttle behavior documented in code is unchanged;
  whether OK.ru still resolves without XFF needs live re-verification
  (forbidden this phase) — treat OK.ru rows as offline-only until then.
- **httpRequest consumers (vTube/Byse/Vidara/MixDrop/LuluVid via
  netmozi_hosters):** transport DNS-pinned in place (SNI/Host
  preserved, any-port/http semantics and POST-redirect body-resend
  unchanged); abort listener leak fixed. Payload URLs remain
  emitted-not-fetched.
- **cfRequest consumers (sorozatcc/sorozatok_net):** DNS pinning with
  ordered-address fallback; fingerprint unchanged.
- Discovery-side only (no production claim): DASH/HLS validation now
  flags unsafe manifest refs; static player pipeline added under
  `src/discovery/` (not wired into production dispatch).
  Hungarian-audio evidence unchanged everywhere (`pts` StreamRuby only;
  no new `inband`/`rendition` producers).

## Phase 13 update — generic extraction + coverage (2026-12-17, uncommitted)

- **Shared static harvester** (`src/utils/playerExtract.js`): structured
  player config, media tags/meta, escaped/relative/protocol-relative
  media URLs, packed text, one nested-iframe level; probe-gated emission
  (HLS playlist fetch / MP4 ftyp). Used by the packer family, a new
  host-gated **generic fallback** for adapter-less hosts, and
  vTube/LuluVid. No JavaScript execution anywhere.
- **Minochinos → Callistanise**: was unimplemented (100% silent loss).
  Now extracted via the generic path (South Park S28E3 live). After
  adversarial review, HLS emission is segment-sync-probed: PNG-wrapped
  prefixes are definite-invalid when the prefix fetch succeeds;
  inconclusive fetches emit unverified/demoted only. Playback still
  needs a strip-proxy decision; do not call this playable.
- **Waaw**: generic attempt now reaches the nested player; the sampled
  Sandman candidate failed validation (expired signed CDN).
- **Packer HLS** is now probe-validated; dead HLS no longer shadows MP4
  siblings. Direct `.m3u8` passthrough is probe-gated and runs after
  specific adapters.
- **StreamRuby clones** (`rubystream/rubyvidhub/sruby`): routed to the
  domain-agnostic prepare path; offline-fixture tested, live-unproven.
- **Vidara** `.com` routed alongside `.to` (exact registrables),
  alternate response keys, probe-decided HLS/MP4. **Byse** bare-code
  links resolve; top-2 sources emitted, probe-gated with verified flags.
- **Filemoon.to SPA** remains `player_config_missing` (Byse API 404 on
  that origin — not the Byse template). **MxDrop** sampled link is an
  anti-bot challenge (fail-closed). **Streamtape** sampled link 404.
- Statuses are evidence-based: extraction ≠ playlist-validated ≠
  segment-playable ≠ playback-verified. Site support unchanged.

## Phase 15 update — budget/hostgate/fallback repair (2026-12-17, uncommitted)

- **Waaw-class wrappers**: ad-script assets are no longer probed as media;
  iframe-document chasing (same registrable) happens before extensionless
  probing, within the aggregate per-embed deadline. Sandman Waaw link now
  reaches its candidate (emitted unverified on that sample).
- **Probe semantics unified**: MP4 and HLS probes now share HTTP-status
  classification (404/410 invalid; 401/403/408/429/5xx inconclusive →
  demoted-unverified; 405/416 Range-retry once without Range). Segment-sync
  check gained the same Range retry.
- **Generic hostgate widened safely**: query-bearing embeds, short/hyphen
  codes, `.php` endpoints and VOE-mirror-word hosts are now attemptable;
  brand-smuggling (encoded/unicode/prefix/suffix/query) stays blocked
  (pinned by attack tests). `savefiles` joined the download-only list.
- **Harvesting**: wider bare boundaries, unquoted config values, more
  player keys, scheme-less/extensionless-relative resolution, 2048-char
  queries preserved, prioritized candidate caps (decoy floods cannot evict
  structured config), linear meta scan.
- **Fallback discipline**: recognized-empty adapters and unverified-only
  packer/extra results no longer shadow verified rescue paths; held
  fallbacks return last and never after abort. StreamRuby-family hosts are
  excluded from generic rescue (require the fixed mint pair/session).
- **Orchestration**: per-wave soft deadline (1200 ms, Sorozat.cc) with a
  short settle grace; detached slots leased (30 s) and counted across the
  Livewire phase; refusal/wave-timeout diagnostics explicit.
- Statuses: Minochinos remains extracted-not-playback-verified; Waaw
  extraction-tested-live (unverified on sample); all other Phase 13
  statuses unchanged. See phase15-findings.md.
