# Hoster Findings — Research Journal

Long-term cumulative record of hoster extraction research for the Nuvio
addon: what each hoster actually serves, how its media is structured, and
how Stremio/LG webOS actually plays it. This file is the persistent source
of truth for future investigations — update it after every meaningful test
instead of relying on chat history.

## How to use this journal

- One dated entry per investigation (series + episode + hoster set).
- Every claim carries an explicit status:
  - `CONFIRMED` — independently reproduced (server-side bytes/responses, or
    coordinator re-verification), not inferred.
  - `OBSERVED ON ONE EPISODE` — true for the tested episode/context only;
    do not generalize provider-wide without more samples.
  - `HYPOTHESIS` — plausible explanation, unproven.
  - `NOT TESTED` — explicitly unknown.
  - `FAILED` — attempted and demonstrably did not work (state the failure point).
- Distinguish three scopes on every finding: **provider-wide**, **episode-specific**,
  and **LG-player-specific**. A finding on one LG TV is not a finding about
  Stremio clients generally.
- **Evidence rules (learned the hard way):**
  - Player titles/page metadata are never proof of episode identity.
  - Verify actual media: duration (container/playlist), video + audio
    presence, track languages from in-band metadata, codecs, segment access.
  - A ~1 MB MP4 with a declared 22-minute duration is a decoy, not a stream.
  - A playlist that only contains audio or only video is not a complete stream.
  - HTTP 200 alone proves nothing.
- **Redaction:** never record signed URLs, tokens, cookies, or session
  contents in this journal — host/path shapes, statuses, sizes, durations only.
- **Access-control boundary:** ordinary public redirects and static page
  responses are fair game. CAPTCHA, anti-bot JavaScript challenges, login,
  DRM, and human verification are not to be automated or bypassed. A
  dismissible advertising interstitial is distinct from those — classify
  what is actually observed before deciding.

## Entry template (copy for every future investigation)

```markdown
### YYYY-MM-DD — Series SxxEyy — <hoster(s)>

- **Date:**
- **Series / episode:**
- **Original source link(s) + hoster(s):**
- **Resolution/extraction path:** (step-by-step, shapes only)
- **Episode identity independently verified?** (how: duration cross-match,
  in-band tracks, subtitles, landing-page episode label, ...)
- **Media duration:**
- **Video:** codec/profile, resolution, frame rate, container (TS/fMP4/MP4)
- **Audio:** tracks, languages, codec/channels; metadata default vs
  **actual LG default**; manual track switching works?
- **Token/session lifetime + network restrictions:** (expiry observed,
  IP/ASN binding, header binding, cookie/JS requirements)
- **Range requests / seeking / playback stability:**
- **Full-episode playback completed?**
- **Confirmed findings:** (CONFIRMED)
- **Observations (single episode):** (OBSERVED ON ONE EPISODE)
- **Suspected explanations:** (HYPOTHESIS)
- **Untested questions:** (NOT TESTED)
- **Failed approaches:** (FAILED — exact failure point)
- **Reusable improvements for Nuvio:**
- **References:** commit hashes, diagnostic logs, test fixtures (when available)
```

---

## 2026-12-14 — South Park S27E01 — Sbot, Vidmoly, Bigwarp, StreamRuby

- **Date:** 2026-12-09 … 2026-12-14 (server-side investigation, then LG TV tests)
- **Series / episode:** South Park S27E01 (Sorozat.cc series 79, season 27 page;
  IMDb `tt0121955:27:1` verified via Cinemeta as the same item)
- **Original source links (Sorozat.cc S27E01 table, all “Magyar szinkron”):**
  1. Sbot: `https://sbot.cf/?k=MjIyMDkwMw`
  2. Vidmoly: `https://vidmoly.net/embed-iuexx1v2utpb.html`
  3. Bigwarp: `https://bigwarp.pro/uu2vewdq9o7s`
  4. StreamRuby: `https://streamruby.com/9fg3m0iuu1mx.html`

### Sbot → VOE

- **Resolution path:** `sbot.cf/?k=…` → 302 → `streambot.click` landing
  (“StreamPlay”, episode label `27. Évad 1. Epizód`, no static media) →
  statically decoded Hunter packer call (string arithmetic only, no JS
  execution) → `videoplayback.php?hash=<32hex>` iframe URL → 302 →
  VOE slug → VOE player JSON payload → signed HLS + signed MP4.
- **Identity verified (CONFIRMED):** landing episode label + matching
  ~1345s duration across HLS and MP4 + Hungarian theme-song subtitles.
  The VOE payload itself carries no episode title — identity rests on
  link context + duration cross-match + subtitles.
- **Media (CONFIRMED, in-band parse):** duration ~1345s; H.264 video
  720×404 @24fps; two AAC audio tracks — Hungarian (`hun`, tkhd
  enabled/default in metadata), English (`eng`, disabled). HU audio
  ~1343.895s (≈1.15s shorter than video, tail only).
- **Metadata inconsistencies (CONFIRMED):** VOE JSON claims
  `default_audio_language: "sq"` and `multi_audio: false` while the
  container/playlist carry HU+EN. **In-band track metadata (MP4 tkhd/mdhd,
  HLS renditions) is more trustworthy than VOE JSON fields.**
- **Tokens/network (CONFIRMED):** signed URLs are IP/ASN-bound. The Sbot
  hash is short-lived and rotates per landing fetch — decode-and-follow
  immediately in the same request flow. Minting and media fetching must
  use one consistent server network identity. **Do not spoof
  `X-Forwarded-For`** (existing repo VOE code does; one-episode test from
  this egress showed its URLs still played, but consistent identity is the
  safe rule — see template notes below).
- **LG TV playback (OBSERVED ON ONE EPISODE):** picture correct; both HU
  and EN audio tracks present/selectable; **English was selected by
  default despite HU being the metadata-enabled track**; manually
  selecting Hungarian then played correctly. Range/seeking worked through
  the diagnostic proxy (206s, incl. mid-file seeks). Full-episode
  completion via proxy: diagnostic session still in progress at time of
  writing — treat long-duration stability as NOT TESTED.
- **Provider-wide reliability: NOT TESTED** (one episode, one network).

### StreamRuby

- **Structure (CONFIRMED):** master with 360p/480p/720p variants
  (H.264/AAC, 60fps SDR, VOD ~1345s); Hungarian is a **demuxed**
  alternate-audio rendition (DEFAULT in master); every variant's
  in-segment muxed audio is the **English** encode (360p byte-identical
  to EN rendition; 480/720 same PTS/frame counts at higher bitrate).
  No muxed-Hungarian variant exists at any rung.
- **Token binding (CONFIRMED):** StreamRuby media URLs are bound to the
  exact **(User-Agent, Accept-Language) pair** presented at mint time
  (controlled one-variable tests; TLS/stack exonerated — undici's automatic
  `Accept-Language: *` caused the original “fetch works, httpRequest 403s”
  confusion, compounded by Chrome124-vs-125 UA mismatch in repo stacks).
  Any consumer not repeating the exact pair gets 403 — including a TV
  fetching directly. Same-token lifetime verified to ~5 min; longer
  validity NOT TESTED.
- **LG TV playback (OBSERVED ON ONE EPISODE, user-reported):** master →
  Hungarian not rendered audibly (attempts differed: picture-no-sound,
  then sound-no-picture — never both together); direct 720p → picture +
  English sound, no Hungarian track. HYPOTHESIS (unproven): the webOS
  player and the host's web player apply different audio-selection logic
  to demuxed renditions; the host page itself configures no audio track
  and relies on HLS DEFAULT behaviour.
- **Remux assessment (analysis only, NOT implemented):** packet-level
  transplant of HU audio into variant segments is numerically feasible
  (AAC-LC 48kHz stereo both sides; ≤~21ms sampled PTS offset; needs
  PCR stripping on transplanted audio packets and continuity renumbering;
  HU rendition ends ~1.15s early). Superseded by Sbot→VOE MP4 (below) —
  do not start unless VOE fails in practice.

### Bigwarp

- **FAILED (CONFIRMED decoy):** the watch page's sole JWPlayer `sources`
  MP4 is ~1,033,738 bytes, **8.011s**, 240 frames, near-silent audio —
  byte-identical across bare/Referer/cookie/UA contexts — despite
  episode-matching page metadata (title, poster, HU/EN subtitle tracks,
  declared duration 1345.05s). Declared duration masks the mismatch in a
  browser player.
- Download anchors advertising larger files (`/d/<code>_o`, `/d/<code>_x`)
  were **not** investigated (would require executing the download flow).
  Do not conclude every Bigwarp route is invalid — only that the player
  source is a decoy (**OBSERVED** for this episode's watch page).
- Production posture (correct, verified in code): bigwarp is fail-closed
  (`UNSUPPORTED_DIRECT_HOSTS` in the Sorozat.cc scraper + explicit
  dispatcher rejection). Principle: **never expose a stream merely
  because page metadata looks correct.**

### Vidmoly

- **FAILED server-side (CONFIRMED for this ID):** `.net/.biz/.org` return
  a 404 “video not found” shell that is **byte-identical for the real ID
  and a bogus control ID**; `.me` watch page states the video “could not
  be found or is no longer active”; `.to` presents a JavaScript anti-bot
  challenge (characterized, **never executed or replayed** — doing so
  would be automating an access control). No media endpoint exists in any
  server-visible response across mirrors/path forms/request variations.
- **Unresolved discrepancy (OBSERVED, unexplained):** the user reports
  browser playback works. No server-accessible path reproduces it;
  plausible explanations (post-challenge browser session, different
  backend state) are HYPOTHESIS only. Do not bypass the challenge to
  investigate further.

### Cross-cutting conclusions for this episode

- **CONFIRMED:** Sbot→VOE MP4 is the only tested source delivering
  picture + selectable Hungarian audio on the LG TV; StreamRuby delivers
  either picture+English (direct) or unreliable demuxed Hungarian (master).
- **CONFIRMED:** metadata “default track” claims do not predict LG webOS
  actual default selection (VOE MP4: metadata HU-enabled → TV defaulted
  to English; manual switching works).
- **OBSERVED ON ONE EPISODE:** token/header binding, hash freshness, and
  IP-binding behaviors above; all need multi-episode confirmation.
- **NOT TESTED:** provider-wide reliability of any hoster; Bigwarp
  download routes; Vidmoly browser-session path; StreamRuby token
  lifetime beyond ~5 minutes; VOE signed-URL lifetime beyond minutes;
  full-episode completion through the diagnostic proxy.

### Next tests queued

1. Another episode of the **same series** (South Park S27E02) via
   Sbot→VOE: chain reproducibility, slug/hash behavior, track defaults.
2. An episode from a **different series** via Sbot: landing h1 identity,
   VOE payload shape, MP4 track languages (HU always enabled?).
3. Longer-horizon token/session expiry checks (MP4 signed URL fetched
   after extended delay; proxy session behaviour mid-playback).
4. Production implementation of Sbot→VOE (separate task; diagnostic
   prototype exists in `/tmp/diag-server.js`, entry `[DIAG-3 …]`).

---

## 2026-12-14 — South Park S27E02–S27E05 — Sbot → VOE MP4 (diagnostic extension)

Follow-up to the S27E01 entry above. Same method per episode, resolved
independently (fresh landing → static Hunter decode → immediate
`videoplayback.php` follow → VOE payload → in-band MP4 verification →
diagnostic proxy). Episodes tested server-side only; **no LG TV playback
results yet for E02–E05** (user test pending).

Shared pattern (CONFIRMED ×4 episodes): every episode's Sorozat.cc row
has an `sbot.cf` link (Magyar szinkron); landing h1 matches the episode
number (`27. Évad N. Epizód`); distinct VOE slug and distinct MP4 file
size per episode; payload reports HU+EN `audio_languages` with the same
inconsistent `default_audio_language: "sq"` / `multi_audio: false`
fields as E01 (in-band metadata trusted instead). XFF A/B (from E01 work):
no-XFF consistent identity works; repo's XFF-spoofed mint also played
from this egress — diag uses no spoofing regardless.

- **S27E02** — CONFIRMED server-side. Duration 1345.1s; video
  720×404; `soun:hun` 1344s enabled, `soun:eng` 1345.1s disabled;
  total 92,871,285 B. HEAD 200, Range start/mid 206 via proxy.
  Repeated resolution rotates the proxy session (fresh mint each request).
- **S27E03** — CONFIRMED server-side. Duration 1345.0s; 720×404;
  `hun` 1344.5s enabled, `eng` 1345s disabled; total 82,171,224 B.
  HEAD/Range start/mid 206 via proxy.
- **S27E04** — CONFIRMED server-side. Duration 1345.0s; 720×404;
  `hun` 1344s enabled, `eng` 1345s disabled; total 89,913,200 B.
  HEAD/Range start/mid 206 via proxy. (Table also lists a direct
  `voe.sx` row for this episode — not tested here.)
- **S27E05** — CONFIRMED server-side. Duration 1345.1s; 720×404;
  `hun` 1344.5s enabled, `eng` 1345.1s disabled; total 83,930,971 B.
  HEAD/Range start/mid 206 via proxy.

Differences from S27E01: none structural. Durations are near-identical
across episodes (~1345s), so duration alone never distinguishes episodes
— identity rests on the Sorozat.cc row link → landing h1 episode number
→ distinct slug chain. HU track remains ~0.5–1.1s shorter than video in
every episode (tail only).

Diagnostic implementation notes (isolated `/tmp/diag-server.js` only,
production untouched): per-episode entries `[DIAG-4]`…`[DIAG-7]` served
only after in-code verification (h1 match, duration 1335–1355s, video
track present, `hun` enabled, `eng` present); proxy streams upstream
without full buffering, forwards Range/206/Content-Range, aborts upstream
on client disconnect, sliding 2h session window; unknown/expired session
→ 410. S27E01 entries (Diag 1–3) preserved unchanged. E06 and
wrong-series IDs verified rejected (0 streams).

**NOT TESTED:** LG TV playback/default-audio for E02–E05 (E01 pattern —
English default despite metadata, manual HU selection works — is
OBSERVED ON ONE EPISODE and must not be assumed); provider-wide
reliability beyond one series; signed-URL lifetime beyond minutes.

---

## 2026-12-14 — South Park S28E01–E05 — discovery (Minochinos, StreamRuby, Vidmoly)

Discovery-only investigation (no production changes; the running
diagnostic server on port 7131 was not touched, restarted, or reloaded —
verified PID/file-hash unchanged before and after). Season page lists
**5 episodes** (E1–E5). Hosters per episode (3 direct rows each, all
labelled Magyar szinkron/DVD): `minochinos.com` ×5, `streamruby.com` ×5,
`vidmoly.net` ×4, `vidmoly.me` ×1 (E01). **No Sbot, Bigwarp, or direct
VOE rows exist in Season 28** — the S27 Sbot→VOE MP4 route is unavailable
here. No iframe-button sources either.

### Minochinos (NEW hoster; VidHide/XUpload family)

- **Path:** table link 302s to `callistanise.com/embed/<id>`; JWPlayer
  setup is Dean-Edwards-packed (statically unpacked with the repo
  `unpackPacker`, no eval). Config `duration` matches playlist sums;
  title carries episode name+number (e.g. E01 “Twisted Christian”,
  E05 “The Crap Out”) — corroborating, not used as sole identity proof.
- **Structure (CONFIRMED ×5):** single variant 1920×1080 @23.974fps,
  `avc1.640028,mp4a.40.2`, BANDWIDTH 1.6–2.1 Mbps, `AUDIO="audio0"`
  with demuxed HU (index-a1) + EN (index-a2) renditions; 10s segments.
  Master DEFAULT flips per episode: HU default E01/E02/E04, EN default
  E03/E05 (metadata only — see S27E01 TV lesson).
- **Segments are PNG-wrapped TS (CONFIRMED):** segment URLs are signed
  TikTok-CDN image URLs (`lk3s`, `x-expires`, `x-signature`); every
  segment body starts with a 70-byte 1×1 PNG prefix, after which clean
  MPEG-TS begins (sync at offset 70). Wrapper is unconditional across
  UA/Accept/Referer variants tested. A Nuvio extractor must strip the
  70-byte prefix per segment (e.g. in a proxy) — raw segment URLs will
  not play as HLS. Some rendition playlists begin with a wrapper-only
  (70 B, empty) first segment (E04 HU, E05 EN). Alternate `hls3` link
  form resolved naively returns 404 — unresolved, primary `hls4` works.
- **Muxed-audio language (PTS-verified within episode):** E01 a2 = EN
  (exact PTS match vs EN rendition), E02 a2 = EN (exact), **E03 a2 = HU
  (exact PTS match vs HU rendition — despite the `a2` name)**, E04 a2 =
  EN (exact), E05 a1 = EN-probable (PES intervals match EN, not HU;
  naming does not map consistently — PTS, not filenames, is decisive).
- **Durations:** E01 1343.1s, E02 1338s, E03 1338s, E04 1338s,
  E05 1531s (25.5 min episode). HU renditions run ~1–2s shorter (tail).
- **Tokens (CONFIRMED):** segment CDN is **not UA-bound** (200 for
  Chrome/Exo/empty UA) and still 200 after +60s; raw Range requests work
  upstream (206, wrapper included). Longevity beyond minutes NOT TESTED.
- **LG viability:** E03 (muxed HU, once unwrapped by a stripping proxy)
  is a candidate; other episodes are EN-muxed + demuxed HU, i.e. the
  known webOS demuxed-audio problem. NOT TESTED on TV.

### StreamRuby (Season 28 encodes differ from S27)

- **Structure (CONFIRMED ×5):** single-variant masters (vs S27 three-rung
  ladder): E01 1600×900, E02 1920×1080, E03 1600×900, E04 1920×1080,
  E05 1600×900, all 23.974fps H.264/AAC, ~5s TS segments (clean TS, no
  wrapper), demuxed HU (DEFAULT=YES in all five masters) + EN renditions.
  Variant naming: a2 except E03 = a1.
- **Muxed-audio language (PTS-verified within episode):** E01 a2 = EN
  (exact), E02 a2 = EN (exact), **E03 a1 = HU (exact PTS match vs HU
  rendition)**, E04 a2 = EN (exact), E05 a2 = EN-probable (first two PES
  PTS exact vs EN; third PES deviates ~70ms — naming + first-two match).
- **Durations:** E01 1343.1s, E02 1338s, E03 1338s, E04 1338s, E05 1531s.
- Token model unchanged from S27 (exact mint (UA, Accept-Language) pair);
  re-verified implicitly by consistent-stack fetches. Longevity beyond
  ~5 min NOT TESTED for S28.
- **LG viability:** E03 direct variant is clean muxed HU+video TS —
  the strongest HU candidate for E03 (NOT TESTED on TV; by analogy to
  S27 direct-720 EN playback it should play, with Hungarian this time).
  Other episodes: EN muxed or demuxed HU only.

### Vidmoly (all 5 episodes)

- **FAILED server-side (CONFIRMED):** E02–E05 `.net/embed-*` → 404 Sorry
  shell on vidmoly.biz, byte-identical (same SHA-256) across episodes
  **and** a bogus control ID. E01 `.me/w/<id>` → 200 Nuxt “Video not
  found”. No media endpoint exists in any response. `.to` challenge not
  present in S28 rows and not pursued. Same conclusion as S27.

### Bigwarp / Sbot / direct VOE

- **Not present in Season 28 tables at all** (discovery-verified).
  Sbot→VOE MP4 route unavailable for this season from Sorozat.cc links.

### Differences from Season 27 (CONFIRMED)

- S28 has 5 episodes with only 3 hosters each and **no Sbot/Bigwarp/VOE
  rows**; a new hoster (Minochinos/VidHide) appears on every episode.
- StreamRuby S28 is single-variant (vs S27 3-rung 60fps ladder) at
  23.974fps; resolutions alternate 1600×900/1920×1080 per episode.
- Minochinos masters flip the metadata-default audio per episode;
  StreamRuby masters keep HU DEFAULT on all five.
- **Muxed-Hungarian variants exist in S28 for E03 on both StreamRuby
  (clean TS) and Minochinos (PNG-wrapped TS)** — PTS-exact vs HU
  rendition. In S27 no muxed-HU variant existed on StreamRuby; the
  muxed-HU source was the VOE MP4 instead.
- Variant filename suffixes (a1/a2) do **not** reliably indicate muxed
  language (Minochinos E03 `a2` = HU; E05 `a1` = EN-probable). PTS
  matching within the episode is the reliable test.

### NOT TESTED / open questions

- LG TV playback for every S28 source (esp. StreamRuby E03 muxed HU,
  Minochinos E03 stripped-proxy playback, and any demuxed-HU master).
- Minochinos segment-token lifetime beyond ~1 minute; `hls3` link form.
- Whether the host's own web player strips the PNG wrapper in-page
  (mechanism unidentified; server-side stripping is deterministic).
- Provider-wide reliability beyond South Park; S28 episodes beyond E05
  do not yet exist on the season page.

---

## 2026-12-14 — South Park S28E03 — isolated StreamRuby diag (port 7132)

Built while the port-7131 diagnostic server kept serving an active
playback session (verified PID/file-hash unchanged throughout; the 7132
server is a separate file `/tmp/diag-s28e03-server.js` with separate
sessions — production untouched).

- **Fresh resolution (CONFIRMED ×3 in tests):** landing title
  “Watch South Park S28E03”, master 200, single variant 1600×900,
  playlist EXTINF sum 1338.1s, segment 0 clean TS (video PID e0 +
  audio PID c0 present).
- **Muxed-Hungarian re-verified (CONFIRMED):** variant audio PES PTS
  9090,71708,138612 exactly equals the Magyar rendition seg0 PTS and
  differs from English (9090,69694,132388) — checked fresh on every
  stream request; entry is withheld if the check fails.
- **Token pair (CONFIRMED in implementation):** mint and all upstream
  fetches use the identical explicit pair
  `User-Agent: Chrome/124…` + `Accept-Language: *`; the proxy (not the
  TV) performs upstream fetches, so client UA mismatch is irrelevant
  (verified with a deliberately wrong client UA).
- **Proxy behavior (CONFIRMED locally):** playlist rewrite to
  `/d8seg/<sid>/<n>`, segment streaming without full-episode buffering,
  Range passthrough (206 incl. mid-file offsets), HEAD on playlist and
  segment, AbortController on client disconnect, unknown/expired
  session → 410, fresh sid per stream request, no signed URL exposed.
  Wrong-episode/wrong-series IDs rejected (0 streams).
- **LAN reachability:** server binds 0.0.0.0:7132 in WSL; Windows
  portproxy currently forwards only 7131, so TV access requires the
  user to add the analogous 7132 forwarding + Private firewall rule
  (admin). Manifest:
  `http://192.168.1.25:7132/manifest.json`
  (addon id `org.nuvio.diag-s28e03-streamruby`).
- **NOT TESTED:** LG TV playback, default audio, seeking on TV,
  token lifetime beyond minutes, full-episode completion.
  HYPOTHESIS: by analogy to S27 direct-720 (muxed, clean TS, proxied),
  the muxed-HU variant should play picture+Hungarian on webOS — the
  pending TV test decides.

---

## 2026-12-14 — DIAG-8 consolidated into the 7131 diagnostic server

The isolated port-7132 S28E03 diagnostic (previous entry) was integrated
into the established port-7131 diagnostic server, per user instruction,
and the 7132 instance was stopped. No new ports/addons remain.

- **Playback safety (CONFIRMED):** before the 7131 restart, the log showed
  no playback activity for ~9 minutes (last proxy fetch at EOF ranges,
  episode finished naturally). Integration was first verified on a
  scratch port instance with identical code, then 7131 was restarted
  (new pid) during the idle window. No active session was interrupted.
- **DIAG-8 on 7131 (CONFIRMED via LAN):** entry
  `🇭🇺 [DIAG-8] South Park S28E03 — StreamRuby 1600×900 HU` resolves
  fresh per request with the exact (UA, Accept-Language) mint pair and
  the same PTS-vs-renditions Hungarian gate; proxy playlist/segment
  HEAD + Range verified through `http://192.168.1.25:7131`.
- **DIAG-1…7 preserved (CONFIRMED via LAN):** S27E01 returns Diag 1/2/3,
  S27E02–E05 return Diag 4–7 respectively, all with fresh resolution.
  Out-of-scope IDs (S28E02, S27E06, wrong series) verified rejected on
  the integrated code during pre-swap testing.
- **Manifest:** unchanged addon id/URL
  (`http://192.168.1.25:7131/manifest.json`), version bumped to 0.0.6.
  Stremio users should reload the plugin once to pick up the new version.
- **NOT TESTED:** LG TV playback of Diag 8 on 7131 (same code/feed as the
  verified 7132 instance; TV result still pending user test).

---

## 2026-12-14 — South Park S28E01 — DIAG-9 StreamRuby HU-remux (7131)

S28E01 previously returned no diagnostic stream: routing accepted only
S27E01–E05 and S28E03, so `tt0121955:28:1` was rejected (confirmed in
server log: three TV stream-list requests, all rejected).

Fresh verification (CONFIRMED): StreamRuby S28E01 single variant
1600×900 @23.974, 269×5s segs = 1343.1s, clean TS; variant audio PTS
exactly equals the English rendition (EN-muxed), Hungarian exists only
as the demuxed DEFAULT rendition (269 segs, aligned 1:1 with variant).
Minochinos S28E01 likewise EN-muxed (PTS-exact) with PNG-wrapped
segments — no muxed-HU source exists for E01 on either hoster.

**DIAG-9 implementation (isolated diag server, port 7131):** TS remux
proxy — per segment, HU-rendition audio PES (PCR stripped, pid remapped
to the variant audio pid, continuity renumbered) is transplanted into
the variant TS at the corresponding EN-audio PES positions; video
packets and PAT/PMT untouched. Standalone validation on segments
0/1/100 before integration: sync 100%, CC sequential per pid, PCR only
on the video pid, output audio PTS exactly equal to HU rendition.
Server-side gate re-verifies identity (landing S28E01 title), EN-muxed
variant PTS, HU alignment, and remuxed seg0 validity on every fresh
resolution; failure withholds the entry. Proxy: exact (UA,
Accept-Language) mint pair throughout, playlist/segment HEAD + Range
(206) verified via LAN, upstream abort on disconnect, no full-episode
buffering (per-segment), no signed URL exposed, fresh session per
request. Restart safety: 7131 log showed no media fetches for ~19 min
(finished playback at EOF ranges) before the swap; DIAG-1…8 verified
preserved after restart via LAN.

**NOT TESTED:** LG TV playback of the remuxed stream (user test pending —
this is the first remuxed-TS diagnostic; player strictness on PES
interleaving/PCR handling is the open risk), lip-sync beyond PTS
measurements, long-session token lifetime.

---

## 2026-12-14 — Production StreamRuby integration (muxed-HU + HU remux proxy)

Productionized from the diagnostic findings above (not yet committed at
time of writing; pending review). Diagnostic prototype ≠ production:
the diag server on 7131 is unchanged by this work.

- **New module `src/utils/streamruby.js`:** fixed mint pair
  (`User-Agent` Chrome/124 + `Accept-Language: *`) used for landing,
  playlist, rendition and segment fetches; fresh classification per
  resolution — variant audio PES PTS compared within-episode against
  HU/EN rendition segment-0 PTS:
  - `muxed-hu` (variant PTS == HU): served via session proxy passthrough.
  - `remux` (variant PTS == EN, HU rendition segment count aligned,
    trial remux validates): TS audio transplant proxy (PCR stripped on
    transplanted pid, CC renumbered, video/PAT/PMT preserved).
  - `fallback`: everything else → legacy direct master URL. Fail-closed
    for Hungarian claims: remux/muxed modes require exact PTS evidence
    and (remux) a validated trial segment; mismatch never falls back to
    a mislabeled stream.
- **Proxy:** `/proxy-ruby/<sid>.m3u8` + `/proxy-ruby-seg/<sid>/<n>`
  mounted in `server.js`; sessions sliding 2h (outlives the 60-min VOD
  stream cache), upstream abort on client disconnect, Range/HEAD
  supported, signed URLs never exposed to clients. Without a proxy
  base (`hostUrl`/env), verified modes degrade to the legacy master.
- **Wiring:** `resolveAnyEmbed`/`resolveExtraNetMoziHoster` gained an
  optional `hostUrl` parameter, plumbed from `meta.hostUrl` through the
  Sorozat.cc scraper. All other hosters unchanged; Sbot remains blocked
  in production (diagnostic-only so far); Bigwarp/Vidmoly unchanged.
- **Tests:** `scripts/test-streamruby-production.js` (9 checks,
  synthetic-TS fixtures + local HTTP fixture server): remux unit
  (PCR strip/CC/PTS), classification (remux/muxed/fallback/invalid),
  proxy playlist+Range+HEAD through the real handler, header-pair
  consistency on every upstream fetch, dispatcher routing, no-host
  degradation. Live spot-checks: S28E03 → muxed-hu, S28E01 → remux,
  S27E01 → fallback (270-vs-269 segment mismatch, legacy preserved).
- **Suites:** sorozatcc-dtube 48✓, scraper-fixes 69✓, sorozatcc-timeout
  7✓, vod-cache-generation 8✓, stream-resolver ✓, verify.js green
  except the pre-existing unrelated GradeTV RTL assertion.
- **NOT TESTED:** LG TV playback of production paths (diagnostic TV
  results stand as the only TV evidence); behavior under
  `EXTERNAL_PROXY_URL` deployments; token lifetime beyond minutes;
  E02/E04/E05 language classification is by the same PTS method but
  those episodes were not individually re-verified in production form.

---

## 2026-12-14 — South Park S28E05 production regression: black video, HU audio works

Production Docker (commit 77ba989) on LG TV: S28E01–E04 play
video+Hungarian; **S28E05 plays Hungarian audio with black video**.
Investigation only — no production code changed in this pass.

- **Production classification for S28E05: `fallback`** (fresh
  `prepareStreamRuby` reconfirmed). Two independent strict checks fail:
  1. EN-muxed PTS gate: variant seg0 audio PTS
     `9090,69694,132388` vs English rendition `9090,69694,138657` —
     exact-match only 2/3 sampled PES (third differs by 6269 ticks
     ≈70ms; PES #4 matches again at 197172). HU score at seg0 is 1/3.
  2. Segment-count gate: variant 307 segs vs HU rendition 306 segs
     (HU tail shortfall, no seg306 counterpart).
  Neither `muxed-hu` nor `remux` is reached, so the legacy master URL
  is returned directly.
- **TV consequence (user-reported):** master → demuxed HU rendition is
  engaged (audible Hungarian) but video is black — the same webOS
  demuxed-rendition mishandling seen diagnostically on S27/S28 masters,
  manifesting as audio-without-picture here instead of the reverse.
- **Remux itself is valid for E05 (CONFIRMED standalone):** transplanting
  HU seg0/seg100 into variant segments yields sync-clean TS, sequential
  CC per pid, PCR only on the video pid, output audio PTS exactly equal
  to HU rendition. First PTS (9090) aligns across variant/HU/EN.
  Last variant segment (306) has a 1-PES audio stub and no HU
  counterpart — audio must be dropped there, not substituted with EN.
- **Comparison with working cases:** E01 (remux: PTS exact EN, 269=269),
  E02/E04 (remux: PTS exact EN, counts equal), E03 (muxed-hu passthrough).
  E05 is the only episode failing both strict gates.
- **Proposed minimal fix (NOT implemented, pending approval):**
  scored PTS classification on seg0 (sample ≥8 PES; classify by strict
  majority of exact matches with common first PTS — E05: EN 3 vs HU 1
  over first 4, EN-probable becomes EN), allow
  `huSegs == variantSegs || huSegs == variantSegs - 1`, and in the remux
  proxy drop audio (never substitute EN) for a missing HU tail segment.
  Regression tests: 2-of-3-style PTS deviation fixture → remux; tail
  missing-HU segment → audio-dropped valid TS; >1 segment mismatch →
  fallback; tied scores → fallback.
- **Diagnostic server status:** the 7131 diag server did not survive the
  machine shutdown/reboot (`/tmp/diag-server.js` and its log are gone;
  nothing listening). It was **not** recreated in this pass (no new
  port/addon per constraints); isolation/verification used the
  production modules directly. Recreating Diag-1…9 on 7131 remains
  possible but is not required to validate this fix — the production
  Docker TV test is the deciding check.
- **NOT TESTED:** E05 TV playback after the proposed fix; lip-sync of
  remuxed E05 on TV (HU PTS vs video PTS offsets measured server-side
  only); Minochinos E05 equivalent (EN-muxed, PNG-wrapped — same
  classifier issue would apply there).

---

## 2026-12-14 — South Park S28E05 production fix: scored PTS classification + one-segment tail allowance

Implemented (not committed, pending review): `src/utils/streamruby.js` +
`scripts/test-streamruby-production.js` only. No other hoster, container,
or diagnostic port touched.

### Live PTS evidence (fresh Sorozat.cc → StreamRuby resolution, segment 0)

Segment-0 audio PES grids (ticks @90kHz), variant vs HU vs EN renditions,
exact-match scores over the common index-corresponding pairs (n = min
count; all renditions share first PTS 9090):

- **S28E01**: EN 3 vs HU 1 (n=7) — EN exact at 0,1,2; later PES deviate
  ~2090 ticks from EN and land near HU.
- **S28E02**: EN 7 vs HU 1 (n=7) — HU/EN grids differ by only 30–76 ticks.
- **S28E03**: HU 7 vs EN 1 (n=7).
- **S28E04**: EN 7 vs HU 1 (n=7) — same sub-ms HU/EN grid difference.
- **S28E05**: EN 3 vs HU 1 (n=7) — index 2 deviates 6269 ticks (~70ms)
  from EN; indices 4–6 deviate ~2090 from EN. Counts: variant 307,
  HU 306, EN 307. Final variant segment EXTINF 1.031s (one-PES stub,
  6392 B); HU last segment 4.089s.
- **S27E01**: EN 7 vs HU 1 (n=8) — but counts variant 270 / HU 269 and
  the final variant segment EXTINF is only **0.050s**.

Key measurement: HU/EN grids in E02/E04/S27 differ by 15–76 ticks
(<1ms), so *any* tolerance window ≥1ms makes Hungarian score as well
as English and destroys discrimination (a 20ms tolerance would even
flip E01 to Hungarian). Exact equality + margin is the only sound
statistic on this data; deviating PES simply don't score, they don't
veto. Later segments are not pooled: rendition boundaries drift
(index correspondence there compares unrelated times — pooling seg1
added zero exact matches for E01/E03/E05).

### Classification rule implemented (`classifyAudioPts`)

- Sample up to 32 audio PES PTS per rendition from segment 0 (real
  encodes carry 7–10; the old cap of 3 discarded most evidence);
  compare index-corresponding pairs over n = min(lenV, lenH, lenE).
- Winner needs ≥3 exact matches **and** a margin ≥2 over the loser,
  over ≥3 common pairs. Ties / margin <2 / <3 pairs → fallback.
  The loser's single exact match in every verified EN-muxed case is
  the common index-0 PTS, so margin ≥2 means ≥2 discriminating PES.
- Language is never inferred from filenames, URLs, episode numbers, or
  metadata — PTS only.

### Segment alignment rules

- Equal counts: remux allowed (unchanged from before).
- HU exactly one segment shorter: allowed **only** when the variant's
  final segment is a genuine tail (final EXTINF ≥ 0.5s; E05 = 1.031s)
  **and** the `seg-<n>-` sequence numbers align 1:1 up to the HU end
  (structural check only; a middle gap shifts the numbers → fallback).
  >1 missing → fallback. The ≥0.5s tail guard is what preserves
  S27E01 (final EXTINF 0.050s, 270-vs-269) as legacy fallback: its
  shortfall is a differently-segmented (60fps multi-rung) family
  artefact, not the E05 tail-truncation shape. *Judgment call flagged
  for review:* a literal unconditional one-shorter rule would also
  flip S27E01 to remux (its seg0 remux validates and alignment is
  excellent), contradicting the preserve-S27 constraint — the guard
  keeps the verified S27 behaviour.
- Missing final HU segment in the proxy: the variant segment is served
  video-only (audio packets dropped via `remuxSegment(buf, null)`,
  CC renumbered, PAT/PMT/video/PCR untouched, validated sync/CC/
  single-PCR/video-present/no-audio). English audio is never
  substituted.

### Live verification (fresh resolution, production code)

- S28E01 → `remux` (269=269), S28E02 → `remux` (268=268),
  S28E03 → `muxed-hu`, S28E04 → `remux` (268=268),
  **S28E05 → `remux` (307 vs 306)**, S27E01 → `fallback` (legacy).
- E05 through the real proxy handler: seg0 audio PTS == HU rendition
  exactly; seg305 remux valid; **seg306 (missing HU tail) → 200,
  3384 B / 18 packets, PAT present, video PES present, zero audio PES,
  single PCR pid (video), CC sequential, Range 206 works.**

### Tests

`test-streamruby-production` now 21 checks (was 9): scored-classifier
units (E05-like deviation → EN, clear HU/EN, tie & margin-1 → null,
<3 samples → null), video-only remux unit (sync/CC/PCR/PAT/video,
no audio), alignment/tail helpers, and fixture-server modes for
E05-like remux, tie→fallback, few-PES→fallback, HU-one-shorter→remux
with video-only final segment through the proxy, HU-middle-gap→
fallback, HU-two-short→fallback. All pre-existing checks unchanged.

Full suites: sorozatcc-dtube 48✓, scraper-fixes 69✓, sorozatcc-timeout
7✓, vod-cache-generation 8✓, stream-resolver ✓, streamruby-production
21✓; verify.js green except the single pre-existing unrelated
GradeTV RTL assertion (unchanged; GradeTV code untouched by this fix).

### LG TV verification (DIAG-10, CONFIRMED)

The lost 7131 diagnostic server was reconstructed (minimum server at
`/home/palinko/diag-server.js`, port 7131, same manifest URL) running
the production `prepareStreamRuby`/`handleRubyProxy` code directly.
**DIAG-10 S28E05 plays correctly on the LG TV** (user-confirmed
2026-12-14): picture + Hungarian audio through the remux, including
the video-only final segment. This validates the scored classifier,
the one-shorter tail allowance, and the tail handling end-to-end on
the target player. Production Docker deployment from the pushed
commit was **not** part of this test (diagnostic ≠ deployment).

### NOT TESTED / remaining risks

- Production (Docker) playback of S28E05 after rebuild from GitHub —
  expected to match DIAG-10 (identical code path), not yet observed.
- The ≥0.5s tail guard is fitted to the E05 (1.031s) vs S27 (0.050s)
  separation; a future encode with a ≥0.5s tail but structurally
  different HU segmentation, or a <0.5s genuine tail, would
  mis-band. Fail-closed direction is fallback (legacy master).
- Lip-sync of remuxed E05 beyond PTS equality (HU vs video offsets
  measured server-side only).

---

## Cross-provider engineering opportunities

Reusable ideas for Nuvio beyond Sorozat.cc. **None of these are claimed
implemented unless code proves it** — check the code before relying on any.

- **Media validation before exposure:** verify duration vs declared,
  track presence/languages from in-band metadata, and segment/Range
  accessibility before emitting a stream — never trust titles, declared
  durations, or HTTP 200 alone (Bigwarp decoy lesson).
- **Correct audio-language metadata:** label streams from in-band track
  language (`hun`/`eng` tags, rendition languages), not provider JSON
  claims or table columns alone; record *actual client default* separately
  from *metadata default* (VOE MP4 lesson: they differed on webOS).
- **Hoster-independent redirect/token handling:** fresh resolution per
  request (never cache short-lived hashes or signed URLs), follow chains
  immediately, and treat “decode statically, never execute” packer
  handling as the pattern for interstitial JS (Sbot lesson). The repo's
  existing static decoders (`decodeHunter`, `decodeVoePayload`) are the
  reusable assets here.
- **Consistent network identity:** when signed URLs are IP/ASN-bound or
  header-pair-bound (StreamRuby (UA, Accept-Language) lesson), mint and
  fetch under one identity — and make proxying a first-class option so
  TV clients never see the binding. Avoid `X-Forwarded-For` spoofing
  toward third-party IPs; it creates exactly the identity mismatch these
  bindings punish.
- **Range/HEAD/seeking parity:** test every new source with HEAD,
  start/mid/suffix ranges, and backward seeks before claiming TV viability
  (the MP4 proxy test pattern is reusable).
- **Session/signed-URL expiration handling:** surface expiry as a clean
  “refresh the stream list” path (410-style at the proxy), log stage +
  status only, and re-mint on retry instead of replaying dead URLs.
- **Better diagnostics:** structured stage logging (landing → decode →
  redirect → payload → verify → serve) with statuses/shapes only, plus
  request-path/ID logging on diagnostic endpoints — the difference between
  the Sbot success and the early Vidmoly/Bigwarp dead ends was logging
  that showed *where* resolution stopped.
- **Reusable extractor architecture:** the Sbot shape (landing decode →
  redirect validation → delegate to an existing extractor → in-band
  verification → optional proxy) generalizes: other providers' wrappers
  around VOE/HLS hosts can reuse the same skeleton with per-host decoders.
- **Fail-closed defaults with explicit allowlists:** keep unsupported-host
  skips, but route them through named, testable resolver paths (as with
  Sbot) rather than permanent blocks or silent generic fallbacks
  (Bigwarp/VOE-guess lesson: the generic fallback must never fetch a
  known-decoy page).
- **Journal discipline:** every future hoster test gets an entry in the
  template above; a finding graduates from OBSERVED ON ONE EPISODE only
  after a second series/episode reproduces it.
