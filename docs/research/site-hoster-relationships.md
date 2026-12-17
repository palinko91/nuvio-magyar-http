# Site → Hoster Relationship Matrix

> Which **sites** (scrapers) emit which **hosters** (media services), and
> whether those links are actually usable. Sites and hosters are inventoried
> separately in [site-support-matrix.md](./site-support-matrix.md) and
> [hoster-support-matrix.md](./hoster-support-matrix.md).
>
> Baseline: `main@837cdb0`, audit 2026-12-15. **All counts below are
> code-path counts, not live observations.** A hoster working via one site
> does not prove it works via another site's URL wrapper/redirect/session.
> "Links discovered / extracted / working media / Hungarian audio / verified
> playback" live columns are **unmeasured** until bounded Tier-1/2/3
> benchmarks run (see audit report §5) — do not fill them from code presence.
>
> **Phase 4–8 update (2026-12-15, uncommitted):** label/evidence semantics
> changed, relationships did not. `hosters.js` builders (VOE/Vidmoly/packer/
> RPM/OK.ru/direct) now emit `huEvidence:'none'` + honest heights (no assumed
> Magyar); StreamRuby proxied = `pts`, fallback = `none`; NetMozi/Sorozat.cc
> rows compose as `row`/`en` at their finalizers. Limited live probe:
> sorozat.cc S27/S28 season pages 200 (1 req each, budget stop) — no
> relationship counts updated. See ecosystem-audit §8.

| Site/source | Hoster | Links discovered (code path) | Links extracted | Working media | Hungarian audio | Verified playback | Notes |
|---|---|---|---|---|---|---|---|
| sorozatcc | VOE (+mirrors) | table rows + iframe snapshots (`sorozatcc.js:673-784,815-833`) | via `resolveAnyEmbed` | unmeasured | assumed label only | LG-U (this path) | `hlsVerified` **dropped** by normalizer (`:845-895`) — demotion broken here; URLs through this site lose top-level `headers` |
| sorozatcc | Videa / Indavideo | same rows (`hosters.js:478,481`) | RC4 / AMFPHP extractors | unmeasured | assumed | LG-U | shared extractors, see hoster matrix |
| sorozatcc | DTube | rows (`sorozatcc.js:826-828` pre-route) | gateway variants (`hosters.js:71-169`) | fixture-verified shape | none claimed for audio (🇭🇺 prefix remains) | LG-U | best-tested extra path (`test-sorozatcc-dtube.js`) |
| sorozatcc | StreamRuby | rows → extra dispatch | PTS-verified proxy **or** fallback master | verified-mode: LG-V class (journal, NetMozi-minted); this site's mint unmeasured | PTS (verified mode) / none (fallback, mislabelled) | see hoster matrix | Sorozat.cc passes `hostUrl` correctly (`:829`) |
| sorozatcc | Vidmoly | rows | first-`.m3u8` regex, invented 1080p | journal: server-side **failed** (S27+S28) | assumed | LG-U | wastes 1 of ≤4 link slots when dead |
| sorozatcc | Bigwarp | rows | **fail-closed, zero fetch** (`:809,825`) | decoy (8s ad) | — | — | correct rejection; still consumes a capped slot (`:1013`) |
| sorozatcc | Sbot/Streambot→VOE | rows (`:366` fixture) | **none in prod** (skip-list) | journal diag: ×5 confirmed | journal in-band `hun` | TV observed 1 ep (diag only) | HF fixture: 3 of 4 slots wasted (Sbot+Vidmoly+Bigwarp) |
| sorozatcc | Minochinos/Callistanise | rows (journal S28 ×5) | **none — no branch** → VOE-guess waste or `[]` | journal structure verified | journal PTS per ep | LG-U | HF S28: 2 of 3 slots wasted; 100% silent loss |
| sorozatcc | Filemoon/Streamwish/packer tail, RPM, OK.ru, direct files | rows/iframes | packer/direct paths (`hosters.js:489-608`) | unmeasured | assumed | LG-U | generic labelling risks apply |
| sorozatoknet | VOE (post-Hunter) | `go.php`→Hunter→`videoplayback.php`→Location (`sorozatok_net.js:213-239`) | redirect host only | unmeasured | assumed | LG-U | only Videa/Videakid/Inda/OK.ru/VOE finals resolved (`:47-116`); first 4 only |
| sorozatoknet | Videa/Videakid, Indavideo, OK.ru | same redirect | shared extractors | unmeasured | assumed | LG-U | other final hosts → `[]` |
| netmozi (Mindjart) | StreamRuby | tier-0 rows (`netmozi.js:1130-1153`) | PTS proxy **iff `hostUrl` env present** — Mindjart path does **not** pass it (`:1419`, gap) | journal LG-V via diag/prod paths | PTS / fallback-mislabel | LG-V (verified modes) | remote-no-proxy mode skips family upstream (`:1187-1189`) |
| netmozi | vTube, LuluVid, MixDrop, Vidara, Byse/Filemoon | tier rows (`:1136-1153`) | `netmozi_hosters.js:214-344` | unmeasured, zero tests | assumed | LG-U | Filemoon shadowed by packer (see hoster matrix R8) |
| netmozi | VOE, Vidmoly | tier rows | `extractVoe` (XFF-minted) / Vidmoly regex | unmeasured (Vidmoly journal-failed) | assumed | LG-U | IP-locked URLs dropped in remote context (`:1304-1315`); `&ref=` emitted but `/proxy/hls` ignores it |
| netmozi | OK.ru, Videa, Indavideo, RPM | tier rows | simple OK.ru / RC4 / AMFPHP / RPM dispatcher | unmeasured | assumed | LG-U | NetMozi gets *simple* OK.ru impl, not locked-tracks |
| netmozi | Dood, Savefiles, Playmogo, Vidnest | tier −1 (`:1133-1134`) | **skipped pre-fetch** | — | — | — | conserves `/links/open` requests; Dood probe-only candidate |
| dmdamedia | Videa, Indavideo | iframes (`:292-344`) | implemented live loop | unmeasured | assumed | LG-U | **All other named hosters dropped** (Filemoon, VOE, Vidmoly, StreamRuby, Vinovo, Vidara, Mixdrop, Upstream, Waaw, Dood — dead formatter `:29-119`); plus import bug `:224` |
| onlinefilmek | Videa, Indavideo, OK.ru, VOE, direct file | DooPlayer options (`:299-367`) | implemented paths | unmeasured | assumed | LG-U | Filemoon/Vidmoly/StreamRuby/Streamwish/Dood/Mixdrop named only in **dead** formatter (`:84-132`, zero callers); VOE branch `return`s even when empty (`:350-353`); import bug `:255` |
| filmezek | Videa, OK.ru (locked tracks) | `data-url`/iframe (`:359-400`) | RC4 + elaborate OK.ru (`:28-237`) | unmeasured | assumed | LG-U | canonical OK.ru impl lives here — 5 sites share it |
| filmvilag2 | Videa, Indavideo, OK.ru | iframes filtered to 3 (`:95-158`) | shared extractors | unmeasured | assumed | LG-U | other hosters invisible by construction; no ep discrimination |
| jobbmtv (jobbmintatv) | Videa, Indavideo, OK.ru | iframes (`:147-208`) | shared extractors | unmeasured | assumed | LG-U | embed filter = 3 hosters only |
| hdmozi | RPM (rpmshare), Videa | DooPlayer (`:203-375,414-476`) | `rpm.js` impl (HDMozi-only copy) / RC4 | unmeasured | assumed (`Szinkron` stamp) | LG-U | RPM impl diverges from dispatcher copy; cloud-excluded site |
| mediaklikk VOD | MTVA CDN (no 3rd-party hoster) | player token (`:1063-1100`) | direct `.m3u8` | unmeasured | n/a (HU broadcaster) | LG-U | XFF spoofing on fetch (`:1287-1291`) |
| mesefilm | Videa, Indavideo | detail regex (`:103-177`) | shared extractors | unmeasured | assumed | LG-U | Inda links lack ep-match (`:152-156`) |
| videakid | Videa (via videakid cards) | card regex (`:63-96`) | RC4 MP4 | unmeasured | assumed | LG-U | brittle card regex (`:46`) |
| videa (site) | videa.hu MP4 (self) | search → player (`:629-727`) | RC4 XML / `f=` | unmeasured (scraper copy) | assumed | LG-U | truncating caps (≤22 cand., stop rules) |
| indavideo (site) | indavideo.hu MP4 (self) | search → video page (`:139-209`) | AMFPHP token | unmeasured | assumed | LG-U | token-append bug in scraper copy (`:86-89`) |
| mediaklikk-live / onlinestream | MTVA / static channel servers (GradeTV etc.) | static lists | master/variant parse | unmeasured | n/a | LG-U | live-TV only; demuxed masters passed through (LG demux risk retained) |

## Silent-loss summary (code paths, Agent C §4)

At least **6 independent scraper paths** drop/shadow hoster links with little
or no logging: Sorozat.cc (unsupported hosts burn capped slots), NetMozi-Mindjart
(tier −1 + remote-mode drops + VOE-guess waste), DMDAmedia (9/11 hosters),
OnlineFilmek (6 hosters in dead formatter), Sorozatok.net (non-listed finals),
HDMozi (RPM/Videa only) — plus Filmezek/Filmvilág2/JobbMintATV embed filters.
Dispatcher shadowing (`filemoon.*`, `luluvdo.*`, `vidara.com`,
`rubystream./rubyvidhub./sruby.`) compounds this.

## How to fill the live columns (future)

Per relationship, run the bounded Tier-2/Tier-3 probes defined in the audit
report (≤ caps/site, bogus-ID control, stop-on-challenge, ≤3 segments,
≤8 MB, no signed URLs stored). Record: discovered → extracted → working-media
(video track present + decode window) → HU audio evidence (PTS/in-band/rendition)
→ playback path (direct/proxy/302). Extraction success alone never increments
"working media"; LG column stays *unverified* without device evidence.

## Phase 11B update (2026-12-15)

- **sorozatcc → sbot (→VOE):** fresh live chain reproduced (3 requests,
  stopped at VOE redirect). Production branch implemented in
  `sorozatcc.js` (`resolveSbotToVoeUrl` → existing VOE extractor).
  Relationship now: discovered ✓ (site rows, journal), extracted ✓
  (fresh chain), resolved ✓ (VOE slug; journal ×5 diag to media),
  media-validated — (not this batch), HU verified — (`huEvidence:'none'`
  in prod), LG verified — (journal diag 1 ep only). End-to-end live
  verification of the new prod branch is the next bounded step.
- **sorozatcc static season pages (live):** hoster links are NOT in
  plain static HTML (Livewire `getLinks`); a static crawler harvests
  zero hoster URLs from sorozat.cc. Future discovery batches must budget
  for the Livewire session flow (as the prod scraper does) or accept
  structure-only evidence from this tier.
- **netmozi (live):** plain-fetch 403 — fingerprint-gated tier; no
  relationship evidence collected this batch (stopped, no evasion).
- **dmdamedia (live):** homepage 200 but analyzer challenge-stop;
  no relationship evidence collected (conservative stop).
- All other relationships: unchanged (offline/code evidence only).

## Phase 11H note (2026-12-15)

No relationship changed status in 11H. The discovery-side player
pipeline (`src/discovery/player.js`) and two-axis link scoring improve
offline candidate classification (packed/encoded/JSON player configs,
download-lure and redirector demotions) but produce discovery
candidates only — they are not relationship evidence and do not upgrade
any site×hoster pair. OK.ru manifest fetching moved behind pinned
safeFetch without XFF (filmezek); whether OK.ru relationships still
resolve live is unverified this phase. See
[phase11h-findings.md](./phase11h-findings.md).

## Phase 13 update (2026-12-17, uncommitted)

- **sorozatcc → minochinos**: now extracted (generic path, redirect to
  callistanise + packed JWPlayer unpack) live on South Park S28E3,
  emitted unverified/demoted after segment-sync probing (PNG-wrapped
  TS per journal; a successful prefix fetch rejects fail-closed).
  Relationship status is "extracted", not playback-validated.
- **sorozatcc → waaw**: generic attempt (nested iframe) reaches a signed
  candidate; sampled link fails validation (expired). Previously never
  attempted.
- **sorozatcc attempt budget**: download-only direct links (katfile,
  savefiles) are pre-filtered like bigwarp; cap 16 at batch 4 so ranks
  11–14 are attempted. Sandman S2E4 inventory with per-link failure
  stages: see phase13-findings.md.
- All other relationships unchanged; movie paths spot-checked live
  (Dune: Part Two, 4 streams via unchanged providers).

## Phase 15 update (2026-12-17, uncommitted)

- **sorozatcc → waaw**: generic attempt now reaches the nested same-host
  player within budget (ad-script candidates deferred/filtered); Sandman
  sample emits one unverified stream (candidate validation inconclusive
  that run) instead of never being attempted.
- **sorozatcc → savefiles**: now pre-filtered with other download-only
  hosts (was burning a full attempt).
- **sorozatcc orchestration**: per-wave deadline lets later waves start
  inside the provider race; detached saturation is diagnosed explicitly.
- **sorozatcc → minochinos / streamruby / voe / vidmoly / filemoon**:
  unchanged outcomes on live samples (Minochinos verified HLS via
  acek-cdn candidate on S28E3; VOE dead slugs; Filemoon SPA still
  `player_config_missing`). Movie paths unchanged (Dune check: 4 streams).
