# Phase 11J — TLS Architecture, Rotation Resilience & Provider Compatibility

Status: implemented offline; **no live provider requests were made** in this
phase. Evidence labels used throughout:

- **Code verified** — read directly in the working tree (HEAD `8676c52` +
  uncommitted 11H/11I + 11J changes below).
- **Offline fixture verified** — proven by `scripts/test-phase11j-tls-rotation.js`
  against local TLS servers with a throwaway fixture PKI.
- **External TLS verified / Provider compatibility verified / Actual LG
  playback verified** — **none of these were obtained in Phase 11J.** No claim
  below should be read at a stronger level than its label.

Starting checkpoint: HEAD `8676c52` == `origin/main`; 44 tracked modified
(+1512/−474) and 6 untracked files from 11H/11I, all preserved. Baseline
`npm test` passed before any 11J change (soak: 16 phases, 0 failures).

## 1. Transport inventory

There is **no TLS impersonation library**. Dependencies are only `cors` and
`express` (`package.json:12-15`). Every custom stack is hand-rolled over Node's
built-in `tls`/`https`. `engines.node >=18` is floating; Docker pins floating
`node:22-alpine` — runtime OpenSSL/Undici versions are therefore not pinned
in-tree (Code verified).

| ID | Transport | File | Cert auth | ClientHello | DNS pinning | Addr fallback |
|---|---|---|---|---|---|---|
| T1 | `safeFetch` pinned `https.request` | `src/utils/safeFetch.js` | **On** (explicit since 11J) | Node defaults | Validated once per hop, dial validated IP, SNI/Host = original host | Ordered, all addrs; cert errors never retried; POST connect-phase only |
| T2a | `cfRequest` HTTPS raw `tls.connect` | `src/utils/http.js:189ff` | **On** (explicit since 11J) | Pinned: ALPN `http/1.1`, TLS 1.2–1.3, 7-cipher list, `X25519:P-256:P-384`, `SSL_OP_NO_TICKET` | Same pinning | Ordered all addrs; cert fail-fast since 11J |
| T2b | `cfRequest` HTTP branch | `src/utils/http.js:44ff` | n/a (plain HTTP) | n/a | Pinned per hop | **Ordered all addrs since 11J** (was first-only) |
| T3 | `netmoziTlsRequest` raw `tls.connect` | `src/scrapers/netmozi.js:194ff` | **OFF by default** (`NETMOZI_TLS_VERIFY=1` opts in) — unchanged in 11J | `SSL_OP_NO_TICKET` only; no ALPN; runtime-default ciphers/curves/versions | Same pinning | Ordered all addrs; cert fail-fast added for verify-ON path |
| T4 | `httpRequest` (NetMozi hosters) | `src/utils/netmozi_hosters.js:56ff` | **On** (explicit since 11J) | Node defaults | Same pinning | **Ordered all addrs since 11J** (was first-only) |
| T5–T9 | Undici `fetch()` residuals (VOE, StreamRuby passthrough, catalogs, MediaKlikk player, Mindjart listing, OnlineStream, RPM copy) | various | On (Undici defaults) | Undici defaults (may negotiate h2) | **None** (validate-then-refetch TOCTOU where preflight exists) | Undici/OS-internal only |

Key facts (Code verified):

- The **only** `rejectUnauthorized` in `src/` before 11J was NetMozi's (`netmozi.js:305`).
- **No leaf/CA/SPKI pinning, no hardcoded CA PEM, no custom `checkServerIdentity`
  anywhere.** "Pinned" in this codebase means DNS-pinned (dial validated IP,
  keep SNI/Host), never certificate-pinned.
- No code passes `ca:`; trust = the running Node binary's bundled Mozilla
  roots. An OS `ca-certificates` update alone has no effect; root rotation
  requires a Node runtime update (or operator-set `NODE_EXTRA_CA_CERTS` /
  `--use-system-ca`, neither configured in-tree). This is a deployment
  contract that was previously undocumented.
- `resolveValidated` fails the whole resolution if **any** answer is
  prohibited (fail-closed by design; a CDN returning one private
  split-horizon record alongside public ones breaks pinned transports).

## 2. Security properties

- T1/T2/T4 authenticate the peer (chain + hostname vs original hostname,
  even while dialing a pinned IP — proven offline, §5).
- T3 does **not** authenticate the peer by default: DNS pinning prevents
  private-IP rebinding but any on-path/public-IP impersonator can terminate
  the connection and receive the guest-session cookie jar, XFF trio, and
  token-bearing URLs. This is documented in-code (`netmozi.js:212-216,299-304`)
  and is **not** claimed otherwise anywhere in 11J docs.
- No transport silently retries with weaker verification after a certificate
  failure. T1 already failed fast; 11J aligns T2a and T3(verify-ON) to the
  same policy (Offline fixture verified).
- `NODE_TLS_REJECT_UNAUTHORIZED=0` in a deployment environment would
  silently disable verification in Node-default transports; nothing in-tree
  sets or guards it (remaining risk, §10).

## 3. Provider compatibility requirements

Per-provider wire identity that must not be casually changed (Code verified):

- **NetMozi / DMDAmedia (T3):** `SSL_OP_NO_TICKET`, no ALPN, Chrome/120 UA,
  raw HTTP/1.1 header order, cookie jar, fabricated XFF trio
  (`clientIp || '185.112.156.1'`), `Connection: close`, no `Accept-Encoding`.
  DMDAmedia uses T3 as its *primary* path (`dmdamedia.js:40`); the verified
  `safeFetch` leg is only a fallback.
- **Sorozat.cc / Sorozatok.net (T2):** pinned cipher list, ALPN `http/1.1`,
  curve order, Ticket suppression, set-cookie collapsing shape that
  Livewire parsing depends on.
- **StreamRuby:** fixed `(UA, Accept-Language)` pair bound to signed URLs;
  buffered legs use T1, muxed-HU segment streaming uses validate-then-
  Undici-fetch (T9, documented TOCTOU residual).
- **Videa/Inda:** literal `'undefined'` UA preserved after T1 migration.
- **MediaKlikk player.php:** public-client-IP XFF trio for token minting
  (Undici path, unpinned — legacy exception, unchanged in 11J).

## 4. Certificate rotation behavior

| Change | Verified transports (T1/T2/T4) | T3 (verify off) |
|---|---|---|
| New leaf, same hostname/SAN, trusted issuer | **Works, no code change** (Offline fixture verified: leaf-renewal case) | Works (accepts anything) |
| New intermediate / different chain length, full chain presented | **Works** (Offline fixture verified: intermediate-replacement case) | Works |
| Missing intermediate (leaf-only chain) | Fails closed — provider must present complete chain (Offline fixture verified) | Silently accepted ⚠️ |
| Expired / wrong-host / untrusted root | Fails closed, exactly 1 attempt (Offline fixture verified) | Silently accepted ⚠️ |
| Root-store rotation | Requires Node runtime update or operator CA env — deployment item, not code (Code verified) | n/a while off |

Provider-side obligations (legitimate maintenance, not code): present the
complete chain, keep SAN == hostname, keep certs in validity window.

## 5. DNS/IP rotation behavior

- No application DNS cache: pinned transports re-resolve per request and
  per redirect hop; CDN IP changes propagate on the next request subject
  only to OS/platform resolver caching (Code verified).
- Ordered fallback: IPv4-first, resolver order within family, deduped
  (`orderValidatedAddresses`). Dead first address → next validated address
  (Offline fixture verified for T1, T2a, T2b, T4; T2b/T4 fixed in 11J).
- IPv6-only answers and dead-IPv4→IPv6 fallback work on T1 (Offline fixture
  verified); on a IPv6-only *network* with a stale IPv4 answer, attempts
  burn up to the per-attempt cap (3 s default; T1 non-last cap) before IPv6.
- Redirects trigger fresh validation + resolution with the new hop's own
  SNI/Host (Offline fixture verified).
- Total deadline: T1 has one budget across DNS+attempts+hops+body; T2/T3/T4
  budgets are per-attempt/per-hop composites (unchanged in 11J; documented
  residual).

## 6. TLS fingerprint requirements

- ClientHello customization is separable from authentication:
  `rejectUnauthorized`/`ca` are post-handshake checks and do not appear in
  the ClientHello. Offline proof: NetMozi with verification ON negotiates
  the same no-ALPN hello as OFF (Offline fixture verified: `alpnProtocol ===
  false` in both modes; `cfRequest` negotiates `http/1.1`).
- Whether `NO_TICKET` + no-ALPN is *necessary or sufficient* against
  NetMozi's Cloudflare setup has **no evidence in-repo** (no JA3 capture or
  A/B fixture exists). Confidence: intent code-verified; efficacy unknown.

## 7. NetMozi exception analysis

- `netmoziTlsRequest` is raw Node `tls` with one ClientHello knob
  (`SSL_OP_NO_TICKET`); there is no library limitation preventing
  verification. The in-code obstacle is honest: live chain compatibility
  "cannot be proven offline" (`netmozi.js:299-304`).
- Verification **can** be enabled without changing the ClientHello
  (Offline fixture verified). The blocker is solely the unproven live
  chain for netmozi.com / *.megnezed.com / mindjart / dmdamedia.hu through
  this stack. **11J does not flip the default.** Required before flipping:
  controlled live check with `NETMOZI_TLS_VERIFY=1` across all four host
  families, recording Node cert error codes, with no auto-fallback.
- Session/IP incoherence (pre-existing, unchanged): one global guest jar
  (`netmozi_session.js`, 6 h verified-flag TTL, cookies have no expiry
  tracking) is shared across users while `clientIp` varies per request;
  the CAPTCHA path uses the fabricated default IP with the same jar.
  Inbound `clientIp` derives from the first `X-Forwarded-For` entry
  (`server.js getClientIp`) with no public-IP validation on the NetMozi
  path — downstream only CRLF is stripped. Fabricated default
  `185.112.156.1` has no in-code justification; whether NetMozi honors
  spoofed XFF at all is unknown (Cloudflare normally uses the TCP peer).
- 11J changes here: warn-once log while verification is off (operational
  visibility, zero wire impact); cert fail-fast when verification is ON;
  `options.ca` test seam. Default wire behavior is byte-identical.

## 8. Recommended shared architecture

Adopted as profiles (documentation + targeted seams in 11J; no big-bang
rewrite — wire behavior of every existing transport is preserved):

| Profile | Transports | TLS auth |
|---|---|---|
| P0 standard-verified | T1 (+P1 allowHttp variant) | On |
| P2 cf-fingerprinted-verified | T2a/T2b | On, pinned ClientHello |
| P3 netmozi-opaque-session | T3 | **Off by default (documented exception)** |
| P4 hoster-node-pinned-verified | T4 | On |
| P5/P6/P7 legacy-undici | T5–T9 residuals | Undici defaults, unpinned |

Shared-without-wire-change candidates (future steps, per Agent D): pin-plan
preamble, `orderValidatedAddresses` (adopted in 11J for T2/T3/T4), raw-TLS
connect loop, header-strip mechanism with per-profile sets, redirect
engine with per-profile method tables as data. Must never be unified away:
T2-vs-T3 ClientHello objects, raw header order, T3 XFF fabrication,
StreamRuby header pair, per-transport redirect tables, return shapes.

11J deviations from a strict reading of the plan, deliberate:

- T2b/T4 were **not** left first-address-only: ordered fallback with the
  T1 retry policy (cert-never, POST connect-phase-only) only converts
  previously-total failures into attempts on already-validated addresses.
  Per-attempt wire bytes are unchanged. (Offline fixture verified.)
- No `ca` seam exists in production call sites; the seam (`deps.tls.ca` /
  `options.ca`) defaults to `undefined` = runtime store.

## 9. Migration plan (remaining)

1. **Controlled live NetMozi check** (`NETMOZI_TLS_VERIFY=1`, all four host
   families) → only then flip T3 default to opt-out. Own phase, needs
   network authorization.
2. Validate `clientIp` (public-IP check) before the XFF trio; decide the
   fabricated default by A/B evidence; thread `clientIp` consistently
   through meta/episode/CAPTCHA paths or suppress consistently.
3. Migrate Undici residuals (T5–T9) to P0/P5 profiles in risk order
   (TVDB dereferrer → RPM copy → VOE validated → VOE direct → Mindjart
   branches → catalogs), each with redirect-manual + body caps. Flagged:
   removes Undici auto-follow; needs per-caller evidence.
4. Single total-deadline budget for T2/T3/T4 (mirror T1).
5. Startup guard: refuse/warn if `NODE_TLS_REJECT_UNAUTHORIZED=0` outside
   tests; pin Docker Node minor; document the root-store contract.
6. ClientHello golden tests (options-object level) before any raw-TLS
   connect-loop extraction.

## 10. Remaining risks

- **T3 unauthenticated peer (highest).** MITM can harvest session cookies /
  tokens. Accepted only until the controlled live check in §9.1.
- **Undici residuals (T5–T9):** unpinned DNS, auto-redirects to unvalidated
  hops on some paths, uncapped `text()` bodies. Unchanged in 11J.
- **XFF spoofing/fabrication** on NetMozi/DMDA paths (§7).
- **Fingerprint drift:** T3 ciphers/curves/versions are runtime defaults on
  a floating Node version; the "bypass" surface can drift silently.
- **Deployment env footgun:** `NODE_TLS_REJECT_UNAUTHORIZED=0` would
  silently disable Node-default verification (T1's explicit
  `rejectUnauthorized: true` in 11J mitigates T1/T2/T4; Undici paths remain
  exposed). No in-tree guard yet.
- **Root-store contract is accidental** (§1): provider root rotation needs
  a runtime rebuild or operator env; undocumented operationally until §9.5.
- Mixed DNS answers (one prohibited + public) fail closed entirely —
  correct for SSRF, but a CDN migration returning split-horizon records
  would break all pinned transports at once.
- Evidence gaps: no External TLS / Provider compatibility / LG playback
  verification exists for any 11J claim. All rotation results are
  Offline fixture verified only.
