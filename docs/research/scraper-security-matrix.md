# Scraper Security Matrix — Outbound Request Inventory & Safe-Boundary Status

> Phase 11F (2026-12-15), offline inventory by three read-only agents +
> code verification. No live requests were sent for this document.
> Site/hoster support matrices remain separate documents; this matrix
> tracks *network safety per outbound path*, not support claims.
>
> Legend: 🤖 auto-redirect (Undici default follow ≤20, any host) ·
> 📖 unbounded body read · 🎯 fetches a URL extracted from upstream
> HTML/JSON/playlist · 🔒 manual+validated redirect · 🆕 safeFetch.

## 0. Summary verdict

| Path group | Verdict |
|---|---|
| Discovery crawler default transport | 🆕 **Migrated to safeFetch** (pinned DNS, manual validated redirects, caps) |
| `/proxy/hls` redirector (server.js) | **Partially hardened 11F** — literal private/loopback/credentialed targets rejected; DNS names resolved by client (redirect-only, by design) |
| Sbot leg + VOE (`voeFetchValidated`, 11C/11E) | **Partially safe** — manual validated hops, no XFF; DNS *not* pinned (fetch re-resolves) |
| All other scrapers/hosters/catalog (plain `fetch`) | ⚠️ **Not migrated** — auto-redirects, unbounded reads, payload-URL fetches without host/IP validation (details below). No provider removed; migration is incremental (see §5) |
| StreamRuby proxy | Session-bound (no user URL), fixed mint pair; upstream segment URLs are hoster-controlled and fetched server-side — **partially safe** |
| `cfRequest` (raw TLS) / `netmoziTlsRequest` / `httpRequest` | Manual-ish redirects but **targets unvalidated**; `cfRequest` decompresses after cap (zip-bomb residual); `netmoziTlsRequest` has `rejectUnauthorized:false` + fabricated XFF — **not safe, documented, unchanged this phase** |

Global facts: **no JavaScript execution anywhere in `src/`** (grep:
`eval(`/`new Function` appear only in a comment; packer unpackers are
static string decoders). No scraper fetches poster/subtitle files
(URLs are passed to the client as strings). No DNS/IP validation
existed anywhere before `safeFetch` (11F).

## 1. Shared clients

| Client | Used by | Redirects | Timeout / size cap | AbortSignal | Header forwarding |
|---|---|---|---|---|---|
| Global `fetch` (Undici) | Most scrapers/utils | 🤖 follow ≤20 any host (except explicit-manual sites) | Per-call timeouts vary; 📖 unbounded unless noted | Often `combineSignal`; many extractor fns take **no signal at all** | Fixed UA/Referer per call; no cookie jar (Set-Cookie dropped) |
| `cfRequest` (`utils/http.js`) | sorozatcc, sorozatok_net, metadata paths | https: manual ≤4 unvalidated targets, headers resent; http: undici follow (≤20 regardless of count) | 8500 ms default; 4 MiB raw cap, **decompressed size unchecked** | `options.signal` ✓ (listener detached on settle) | UA (pinned `undefined`!) + caller headers verbatim; no DNS/IP checks; URL port honored |
| `netmoziTlsRequest` (`scrapers/netmozi.js`) | NetMozi, DMDAmedia primary | None itself (raw); wrapper loop ≤3 any-host `Location` | Idle 6.5s + absolute 25s; 4 MiB cap | `options.signal` ✓ where passed (many call sites pass none) | Session jar cookies ✓; **fabricated XFF trio** (`clientIp \|\| 185.112.156.1`); `rejectUnauthorized:false` 🚩 |
| `httpRequest` (`utils/netmozi_hosters.js`) | Extra hosters (vTube/Byse/Vidara/MixDrop/LuluVid) | Manual ≤4 recursion, **Location unvalidated**, method/body/headers resent | 7000 ms; 4 MiB cap | `options.signal` (listener never removed ⚠) | Chrome125 UA + caller headers verbatim |
| 🆕 `safeFetch` (`utils/safeFetch.js`, 11F) | Discovery crawler default; future migrations | **Manual, each hop revalidated+re-resolved+pinned, max 3 default** | Per-call timeout; **streamed byte cap enforced during read** | ✓ (DNS race + stream destroy) | Authorization/Cookie/XFF-family/Host **stripped**; Host set from validated URL |

## 2. Scrapers (per file; GET unless noted)

| File | Outbound paths | Key risks |
|---|---|---|
| `sorozatcc.js` | Livewire page+POST (`cfRequest`, session cookies replayed same-host), season/sitemap, Sbot leg 🔒 | cfRequest auto-redirects; sitemap 15 MiB post-read check (buffered first); direct-table embeds → generic resolver unvalidated |
| `sorozatok_net.js` | Index/page/go.php via `cfRequest`; Hunter-decoded `videoplayback.php` fetched with manual redirect ✓ then Location dispatched | Hunter URL host unvalidated; downstream extractors fetch unvalidated |
| `netmozi.js` | TLS client (above); search/detail/loadLinks/Mindjart; `netmoziFetchWithRedirects` ≤3 any-host | 🚩 TLS verify off; fabricated XFF; several internal calls pass no signal; absolute Mindjart routes any-host |
| `dmdamedia.js` | TLS primary + `fetch` fallback (🤖, unbounded) | Inherits NetMozi TLS risks; detail URLs host-pinned ✓ |
| `hdmozi.js` | Search (no signal), DooPlayer config URL **any absolute host accepted**, detail | 🎯 config-driven fetch unvalidated; auto-redirects |
| `jobbmintatv.js` | AJAX search; candidate `<a href>` fetched verbatim (≤3) | 🎯 any-host candidate fetch |
| `filmvilag.js` | estranky POST; article `<a href>` any `.html` host fetched (≤4) | 🎯 any-host article fetch |
| `filmezek.js` | Search/detail; OK.ru JSON `ondemandHls`/`hlsManifestUrl` 🎯 fetched; Videa fallback fetch | 🎯 manifest URLs unvalidated; XFF when clientIp present; substring host gates spoofable |
| `onlinefilmek.js` | DooPlay JSON `itemUrl` 🎯 fetched (movie path unvalidated); DooPlayer v2/ajax (no signal) | 🎯 API-supplied URL fetched |
| `mediaklikk.js` | MTVA AJAX/player; player-HTML `file` m3u8 🎯 probed unvalidated (×2 sites); live XFF if public IP (one site unguarded) | 🎯 probe fetch; auto-redirects |
| `videa.js` / `videakid.js` / `indavideo.js` / `mesefilm.js` | Hardcoded player/API hosts; results regex-pinned to own host ✓; extractors take no signal | Auto-redirect; unbounded reads; Videa XML `<error>` page URL regex-pinned to videa.hu ✓ |
| `onlinestream.js` | Static catalog + page-scrape fallback; first `m3u8` regex from HTML 🎯 fetched; playlist variant lines | 🎯 HTML-extracted master fetched any-host |
| `sorozatok_net` Hunter | Static decode only, no JS exec ✓ | See above |

## 3. Hosters / utils

| Path | Notes |
|---|---|
| `extractVoe` (11C/11E) | 🔒 manual validated hops (≤3), established mirror only, no XFF; DNS not pinned (fetch re-resolves); 📖 body unbounded (page text) |
| `extractVoeDirectStreams` | No XFF; JS-redirect hops validated 11E; HTTP auto-follow under JS loop (residual); probe gated https/no-private 11E |
| `probeHlsHeight` (`crypto_decoders`) | 🎯 generic manifest probe — caller must gate (VOE callers now do, 11E); other callers: check per site |
| `extractPackerHoster`, `extractOkRu` (hosters.js) | Page fetch 🤖; extracted media URLs **emitted, not fetched** ✓ |
| `extractDtube` | Hardcoded gateways 🤖; variants emitted ✓; captions probe non-fatal |
| `extractVidmoly` | 🎯 m3u8 probe fetched (must start `#EXTM3U`); fabricated XFF (unchanged, dead-suspected) |
| `resolveRpmStream` (crypto) | Hardcoded API hosts 🤖; decrypted source emitted ✓ |
| `rpm.js` (HDMozi copy) | 🎯 master probe of decrypted source, **IP-literal hosts explicitly fetched**, no signal param |
| `videa_indavideo` | Hardcoded hosts 🤖; noembed `<error>` URL 🎯 fetched (regex pins videa.hu in scraper copy; utils copy unvalidated); media URLs emitted ✓ |
| `netmozi_hosters` extras | Via `httpRequest` (manual ≤4 **unvalidated** redirects, headers resent); payload URLs emitted ✓ |
| StreamRuby (`prepareStreamRuby` + proxy) | 🎯 master/rendition URLs from `#EXT-X-MEDIA` + seg0 ×3 fetched unvalidated (≤9 fetches); 📖 whole segments buffered in remux; proxy: session-bound, Range-only forwarding, unknown playlist lines passed verbatim; sid 48-bit, 100-session cap, 2h sliding |
| `meta.js` APIs | Fixed hosts (TMDB/Wikidata/Wikipedia/Kitsu/Cinemeta) 🤖 📖; TVDB dereferrer `Location` 🎯 fetched unvalidated; several loaders ignore caller signal (timeout-only) |

## 4. Server / catalog / proxy (from Agent C inventory)

| Path | Notes |
|---|---|
| Catalog/meta/subtitle/EPG APIs | Fixed hosts only; user input is encoded path/query segments; unbounded `.json()`; mostly no caller signal threaded |
| `catalog.js` JobbMintATV | 🚩 fetches `<a href>` targets parsed from upstream search HTML server-side (blind GET, no allowlist) — P0 migration candidate |
| `/proxy/hls` | Zero-proxy 302 redirector (no server fetch, no headers forwarded). **11F:** literal private/loopback/link-local/credentialed targets now 400. DNS-name targets resolved by client — residual by design |
| `/proxy-ruby/*` | Session-bound, no user URL; upstream segment URIs hoster-controlled (see StreamRuby above) |
| Posters/images | Never fetched server-side; upstream URLs passed to client ✓ |
| Stats (Upstash POST) | Env-config URL only, gated off unless configured ✓ |

## 5. Safe boundary (`src/utils/safeFetch.js`) & migration status

**Guarantees (migrated paths):** URL canonicalization before request
(https-only default; explicit `allowHttp` exception; credentials,
non-default ports, malformed hosts rejected; trailing-dot/IDN
normalization via URL parser); literal-IP prohibition incl.
IPv4-mapped IPv6 and NAT64-embedded private addresses; **all**
A/AAAA answers validated (any prohibited ⇒ reject); connection pinned
to a validated IP with SNI + Host preserved (no second resolution —
`servername` keeps certificate verification on the original hostname);
manual redirects revalidated hop-by-hop (downgrade rejected);
per-request deadline via `combineSignal`; streamed byte cap with
stream destroy; optional content-type gate; caller
Authorization/Cookie/XFF-family/Host headers stripped; redacted
errors (codes only, no URLs/tokens in messages).

**Migrated:** discovery crawler default transport (incl. robots.txt,
same boundary; loopback HTTP only via explicit test seam
`allowLoopbackHttp`, never production default).
**Partially hardened in place:** `/proxy/hls` redirector validation;
VOE paths (11C/11E allowlists/manual redirects, but DNS unpinned).
**Not migrated (priority order):** (1) payload-fetch probes —
StreamRuby master/seg0, Vidmoly m3u8 probe, MédiaKlikk height probe,
OK.ru manifest fetches, Videa `<error>` page, TVDB dereferrer
Location; (2) HTML-extracted page fetches — JobbMintATV candidates,
Filmvilag articles, HDMozi search/config URLs, OnlineFilmek itemUrl,
catalog JobbMintATV hrefs; (3) client primitives — `cfRequest`
(auto-follow + decompression-after-cap), `httpRequest` redirect
validation, `netmoziTlsRequest` (TLS verify-off + fabricated XFF +
any-host redirect loop); (4) fixed-host APIs (lower risk: host fixed,
but add size caps + signal threading opportunistically).

**Why not a big-bang migration:** most prod paths are exercised only
through global-`fetch` stubs in offline tests; switching transports
blind would break fixtures and risk silent behavior changes (redirect
semantics, header quirks like the pinned `undefined` UA, TLS
fingerprinting that several sites require). Migration must be
per-path with its tests updated in the same change.

**Ad/deceptive-page isolation (Phase C design, as implemented in
discovery):** static HTML parsing only — no JS execution anywhere in
`src/` (grep-verified), no form submission/clicking, no ad/script/
pixel/iframe loading (pages are fetched as text, never rendered).
Links classify as hoster / media-endpoint / site-navigation /
cdn / advertisement / tracking / download-only / unknown **with a
recorded reason** (`analyze.classifyLink`); unknown and
ad/tracking links are never fetched automatically; hoster-looking
URLs still must pass safeFetch validation before any request.

**Docker egress (documented only, no changes made):** the container
currently has unrestricted egress (default bridge). Network-level
defense-in-depth worth authorizing separately: deny egress to
RFC1918/link-local/metadata ranges at the Docker network or host
firewall (blocks SSRF even from unmigrated paths), and/or route
egress through an allowlisting proxy sidecar. This complements but
does not replace application-layer pinning (rebinding within allowed
public ranges, redirect escapes to public-but-wrong hosts).

## 6. Regression evidence (offline, Phase 11F)

`scripts/test-phase11f-safefetch.js` — **35 checks**: private/mixed/
changing DNS answers rejected with transport-call count 0 for the bad
hop; literal loopback/metadata/IPv4-mapped rejected pre-transport;
pinning verified (transport receives validated IP + original SNI/Host);
caller Authorization/Cookie/XFF/Host stripped, legit headers kept;
unapproved-domain/downgrade/loopback redirects rejected before hop 2;
redirect loop bounded; oversize destroys stream; abort during DNS and
during streaming fail closed; 3,000-link ad-page classification bounded
with hoster still detected; fake download buttons never classified as
hosters; JS-only player yields no media pattern; `/proxy/hls` rejects
metadata/loopback/credentialed targets (400) and allows public (302)
via a real loopback server. Full `npm test` green (see progress log).

Remaining risks: DNS rebinding on unmigrated fetch paths (documented
per path above), `cfRequest` decompression-after-cap, NetMozi TLS
verify-off (intentional fingerprint tier — revisit only with live
evidence), StreamRuby hoster-controlled segment fetches.

## Phase 11G migration update (2026-12-15, offline only — 0 live requests)

**Migrated to safeFetch (pinned DNS):**
- StreamRuby resolution: `rubyFetchText` (embed/master/renditions) and
  `rubyFetchSeg0` (playlist + seg0 bytes, caps 4 MiB / 16 MiB). PTS
  classification, segment alignment, remux decisions unchanged
  (21-check suite green, incl. mint-pair consistency).
- StreamRuby proxy: playlist fetch + remux segment fetches (buffered
  paths) via safeFetch. Muxed-HU streaming passthrough deliberately
  stays on `fetch` (streaming preserved) with pre-flight
  `validateUrlAndDns` — documented residual: that one hop re-resolves.
- Vidmoly: page + playlist-probe fetches via safeFetch; fabricated
  XFF trio removed (boundary strips them regardless).
- MédiaKlikk `probeMediaKlikkHeight`: safeFetch (1 MiB cap); failure
  still height 0/'none'.
- Videa error-page fetches (`videa_indavideo.js` + `videa.js` copies):
  safeFetch restricted to videa.hu/videakid.hu.
- JobbMintATV candidate page fetch: safeFetch restricted to
  jobbmintatv.org/.pro (off-host candidates fail closed — tradeoff:
  hypothetical third mirror domains would be skipped).
- TVDB dereferrer `Location` fetch: safeFetch restricted to
  thetvdb.com. (Deref request itself unchanged: fixed host, manual.)

**Shared clients (Phase 3):**
- `cfRequest`: HTTP branch now manual redirects honoring the count
  (was undici ≤20 ignoring it) with hop validation + cross-host
  sensitive-header stripping; HTTPS branch rejects downgrade/
  credentialed/private-literal hops and strips sensitive headers
  cross-host; **decompressed body now capped** (`maxOutputLength` +
  post-decompress check — zip-bomb residual closed). Still not
  DNS-pinned (custom TLS stack; documented).
- `httpRequest`: redirect hops validated (no creds/downgrade/private
  literals); cross-host hops strip Authorization/Cookie/IP headers.
  Still not DNS-pinned (documented).
- `netmoziTlsRequest`: `rejectUnauthorized` now env-gated
  (`NETMOZI_TLS_VERIFY=1` opts into verification; **default unchanged
  OFF**). Exact obstacle: compatibility with netmozi.com's chain
  through this custom TLS stack cannot be proven offline, and this
  phase forbids live requests — a one-request live check behind the
  env flag is the prescribed follow-up. Fabricated XFF in this
  transport likewise unchanged (needs live verification).

**Provider-specific exceptions:** StreamRuby test fetcher only via
`setSafeFetcherForTests` (loopback seam never in prod default);
JobbMintATV/Videa/TVDB host allowlists above; Vidmoly/MediaKlikk
probes are HTTPS-only now (http playlist URLs fail safe to no-stream/
height-0).

**Remaining unmigrated (priority):** HTML-extracted page fetches in
hdmozi/filmvilag/onlinefilmek/catalog-JobbMintATV; OK.ru manifest
fetches (filmezek); StreamRuby muxed streaming hop (pre-validated,
unpinned); `cfRequest`/`httpRequest` DNS pinning; NetMozi TLS verify
+ XFF (needs live check); fixed-host API size caps/signal threading.

Tests: p11f suite 40 checks (incl. provider never-contacted cases for
Vidmoly DNS-private, cfRequest/httpRequest redirect-to-private on
loopback); sorozatcc suite 53; streamruby 21; full `npm test` exit 0.

## Phase 11H migration update (2026-12-15, offline-first; see phase11h-findings.md)

**Migrated to safeFetch (pinned DNS, manual validated redirects, streamed caps):**
- hdmozi: search (`resolveHdmoziUrl`, signal threaded), DooPlayer
  admin-ajax POST + REST GET (page-extracted `dtAjax` URLs now
  restricted to hdmozi.hu; off-host/http player APIs fail closed),
  detail + no-year retry (hdmozi.hu allowlist).
- filmvilag: katalog.estranky.cz search POST (host-pinned); article
  fetches Tier-2 (no allowlist — legit hosts not enumerable offline;
  private/metadata/rebinding/redirect-escape still blocked; title-match
  + ≤4-candidate caps unchanged).
- onlinefilmek: DooPlay search API, WP HTML search, detail page
  (API-supplied `itemUrl` now site-host allowlisted), dooplayer/v2 +
  admin-ajax player resolution (signal threaded; JSON from capped text).
- filmezek: OK.ru embed (ok.ru allowlist) + `ondemandHls` /
  `hlsManifestUrl` manifest fetches (Tier-2 pinned, no allowlist);
  **caller-IP XFF forwarding deleted** (leaked user IP to manifest
  hosts; boundary strips regardless). Videa-embed fallback pinned to
  videa.hu; search/detail pinned to filmezek.com.
- catalog.js JobbMintATV: AJAX search (safeFetchBytes) + candidate
  pages (jobbmintatv.org/.pro allowlist, mirroring the scraper).
- videakid search; indavideo API/search/page (http→https normalized
  for regex-pinned page URLs); mesefilm search/detail (signal threaded);
  jobb mintatv AJAX search; mediaklikk master-playlist fetch (Tier-2)
  and Mk7 XFF now `isPublicIp`-guarded like the other two sites;
  sorozatcc sitemap (streamed 15 MiB cap replaces post-buffer check);
  sorozatok_net episode page (closes absolute-href host escape).

**Custom clients DNS-pinned in place (fingerprint-preserving):**
- `cfRequest` HTTPS: resolve once, validate all answers, dial validated
  IP(s) with SNI/Host unchanged; ordered multi-address fallback (3s
  connect attempt) added after soak evidence showed first-route stalls.
  HTTP branch: pinned `http.request` with per-hop validation (any-port
  and body-resend semantics preserved; https upgrade delegates to the
  TLS path). Decompression capped in both branches.
- `httpRequest`: pinned IP + SNI + explicit Host; abort listener now
  detached on settle; IPv4-first ordering (full retry = documented
  residual, same as safeFetch core).
- `netmoziTlsRequest`: pinned in place with ordered fallback;
  `NETMOZI_TLS_VERIFY` default **still OFF** (exact obstacle unchanged:
  chain compatibility through the custom stack needs a controlled live
  check — pinning ≠ authentication). Wrapper `netmoziFetchWithRedirects`
  now validates hops (https/no-creds/no-prohibited-literal) and
  suppresses jar cookies + fabricated XFF cross-host; Mindjart
  absolute routes to non-Mindjart hosts are skipped before any cookie
  is sent (T4 fix).

**safeFetch core:** body phase now bounded by `timeoutMs` alone
(combined signal into `readBodyCapped` + socket wiring in
`defaultTransport`).

**Still unmigrated (documented, with reasons):** Sorozat.cc Livewire
(cookie/CSRF session over cfRequest — cfRequest pinning now covers its
DNS; transport replacement would break the session), sbot chain and
other Location-without-following probes (safeFetch cannot return an
unfollowed Location; interim per-hop validation stands), NetMozi
session transports + fabricated XFF (needs live verification),
MédiaKlikk player.php XFF token fetches (Mk7 guard fixed; transport
unchanged pending live check), videa/indavideo player+XML fetches
(fixed-host; drop-in candidates next), onlinestream probe fetches
(http/IP-literal/port catalog URLs need explicit exceptions; emitted
URLs unaffected), StreamRuby muxed streaming passthrough (preflight
only), Upstash (Authorization would be stripped), hosters.js generic
embed dispatch (substring routing — discovery-side classification was
hardened instead; production routing unchanged this phase).

Tests: new `scripts/test-phase11h-adversarial.js` (45 grouped checks:
encoded-IP literals at fetcher + /proxy/hls with zero-contact counters,
single-hop rebinding contract, validateUrlAndDns TOCTOU pin, redirect
branches incl. late-evil hop/307/303/maxRedirects:0, trickle timeout,
cf/http pinning seams); p11f 40 (loopback seam updated); benchmark
530 distinct + reporting; soak passes incl. new event-loop-p95 gate.
No live verification claimed.

## Phase 11I closure update (2026-12-15, offline-first)

**safeFetch fallback (2A):** bounded ordered-address fallback in the
pinned transport loop only — IPv4-first deduped validated addresses,
3s per-attempt cap (last address gets the full remaining budget),
retry only on pre-response transport rejection (connect-phase codes
always; reset/timeout classes for GET/HEAD only; POST restricted to
connect-phase), TLS certificate errors never retried, resolved HTTP
responses never retried, one total deadline across DNS/attempts/
redirects/body (budgets no longer multiply per hop). Every attempt
dials an exact validated IP with original SNI/Host; cert verification
remains bound to the original hostname. Evidence level: **DNS-pinned
transport** (45→50 adversarial checks + 37 new Phase 11I checks with
zero-contact counters).

**NetMozi (2B):** TLS verification default **unchanged OFF**
(`NETMOZI_TLS_VERIFY=1` seam; pinning ≠ authentication — a ≤4-call
controlled live plan is documented in agent findings, not executed).
Caller `options.headers` now have XFF-family/Authorization/Forwarded
stripped and CRLF-sanitized names/values on the raw socket; fabricated
XFF trio behavior itself unchanged (server-side `clientIp` or
documented default). Wrapper initial hop restricted to evidenced
netmozi.com/megnezed.com hosts. Evidence level: **DNS-pinned, not
TLS-authenticated** for the raw-TLS paths.

**Migrations (2C):** probeHlsHeight internal safeFetch; videa.js
player/XML/search (signal threaded); videa_indavideo utils copy
(page leg allowlisted indavideo.hu; literal `'undefined'` UA preserved
deliberately); hosters.js OK.ru/DTube/Packer extractors; rpm.js APIs +
master probe (Tier-2 `allowHttp`, fallback preserved); mediaklikk
Mk1/Mk2/Mk4 fixed-host legs; TVMaze legs (+numeric id validation);
dmdamedia fallback leg; meta.js fixed-host loaders (TMDB/Wikipedia/
Wikidata/Kitsu/Cinemeta, caps + allowlists; TVDB deref hop-1 stays
manual by design); subtitles TMDB/OpenSubtitles legs; epg port.hu
legs; sorozatcc signal threading on season/series-page defaults.
Deferred with reasons: catalog.js/catalogs.js mechanical sweep
(fixed hosts, timeout-only — larger stub churn, next increment);
onlinestream probes (catalog evidences many non-default ports —
safeFetch would break those entries; emitted URLs untouched);
extractVoe/extractVoeDirectStreams pinning (needs host-predicate
extension); sbot/TVDB-hop-1/Location probes (need `returnRedirect`);
mediaklikk player.php + NetMozi session legs (cookie/XFF-bound);
Livewire (cfRequest pinned already); Upstash (Authorization).

**getOrLoad (2D):** deferred registered before loader invocation +
AsyncLocalStorage re-entrancy guard (`ERR_CACHE_REENTRANT`): sync and
post-await same-key re-entry fail fast instead of duplicate-load /
self-deadlock; independent joiners unchanged; rejection cleanup and
retry preserved; caller signal remains ignored by design (shared
loader-owned work). No production loader recurses same-key (9 call
sites traced).

**Embed dispatch (2E):** new shared `src/utils/hostMatch.js`;
`resolveAnyEmbed`, `resolveExtraNetMoziHoster`, `addonRejectReason`
+ sorter directness, onlinefilmek dispatch, sorozatcc VOE-final/DTube
gates, and discovery `hostMatches` wildcard all use parsed-hostname
rules (registrable/SLD), hard gate on credentials/non-default
port/non-ASCII hosts for trusted dispatch; direct-media passthrough
now requires pathname extension (query/fragment extensions no longer
count, in prod and registry). VOE Tier-2 mirror words are
hostname-SLD-scoped only (transitional; exact journaled hosts are a
Phase-II item). VOE-guess fallback kept behind parsed-shape + https/
default-port/no-download-only gates (documented residual). Evidence:
**static extraction / URL+DNS validation**, not media or playback proof.

Validation levels used in this matrix from now on: URL-validation-only
/ DNS-validated / DNS-pinned transport / TLS-authenticated transport /
static extraction / media validation / HU-audio evidence / LG playback
— never conflated. No path is described as fully secure on offline
tests alone.

## Phase 11J update — TLS architecture (2026-12-15)

Full analysis: `docs/research/phase11j-tls-architecture.md`. Concerns are
kept separate: DNS-pinned transport ≠ TLS-authenticated transport ≠
custom ClientHello ≠ provider compatibility ≠ certificate-rotation
resilience ≠ live provider verification ≠ LG playback.

- **Transport inventory (T1–T9)** re-verified across the tree. No TLS
  impersonation library exists (deps: `cors`, `express` only); every
  custom stack is hand-rolled Node `tls`/`https`. **No leaf/CA/SPKI
  pinning anywhere** — "pinned" means DNS-pinned (dial validated IP,
  SNI/Host keep the original hostname).
- **TLS-authenticated transports:** T1 `safeFetch`, T2 `cfRequest`
  (fingerprinted ClientHello, verification on), T4 `httpRequest`
  (NetMozi hosters). 11J made `rejectUnauthorized: true` explicit in
  all three (was Node's implicit default; semantics unchanged) and
  added a `ca`-only test seam (production passes none).
- **Not TLS-authenticated:** T3 `netmoziTlsRequest` (NetMozi +
  DMDAmedia primary) — verification **OFF by default**, env
  `NETMOZI_TLS_VERIFY=1` opts in. 11J did **not** flip the default:
  verification is ClientHello-neutral (offline-fixture verified: same
  no-ALPN hello with verification on/off), but the live cert chain is
  unproven, so a controlled live check is required first. 11J added a
  warn-once log while verification is off, and cert-error fail-fast
  on the verify-ON path. T3 must never be described as
  TLS-authenticated while the default is off.
- **Certificate rotation (offline fixture verified):** new leaf (same
  SAN/issuer) and intermediate replacement are accepted with zero code
  change on verified transports; expired / wrong-host / untrusted-root
  / missing-intermediate are rejected fail-closed in exactly one
  attempt, with no insecure retry. Root-store rotation is a Node
  runtime/deployment item (no `ca:` is passed anywhere; OS store
  updates alone do nothing) — now documented in the 11J report.
- **DNS/IP rotation (offline fixture verified):** per-hop re-resolution,
  IPv4-first ordered fallback, dead-IPv4→IPv6, redirect re-resolution,
  SNI/Host preservation under pinning, one total deadline on T1.
  11J fixes: `cfRequest` HTTP branch and `httpRequest` were
  first-address-only — both now iterate all validated addresses under
  the T1 retry policy (cert-never, POST connect-phase-only).
  `cfRequest` HTTPS also now fails fast on certificate errors
  (previously retried every address).
- **Custom ClientHello:** T2 pins ALPN/ciphers/curves/versions/
  NO_TICKET (unchanged); T3 sets only `SSL_OP_NO_TICKET`, no ALPN
  (unchanged). ClientHello characterization at the negotiated-options
  level is now pinned by the 11J suite (ALPN observability, SNI).
- **Residuals unchanged by 11J:** Undici T5–T9 paths remain unpinned
  with auto-redirect/uncapped-body caveats; XFF fabrication +
  unvalidated inbound `clientIp` on NetMozi paths; T2/T3/T4 composite
  (non-total) deadlines; floating Node/OpenSSL versions.
- Evidence level for every 11J claim: **Code verified** or **Offline
  fixture verified** (`scripts/test-phase11j-tls-rotation.js`, 43
  checks, loopback-only). No live provider, external-TLS, or LG
  playback verification was performed or is claimed.
