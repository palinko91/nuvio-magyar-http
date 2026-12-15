# Phase 11Q — Controlled Deployment Readiness & Real Playback Verification

**No deployment, rebuild, commit, or push was performed. No code was
changed in this phase. All five PC-player scenarios are NOT TESTED —
the new code is not deployed anywhere reachable from here (details
below). Nothing is claimed as PC-player verified.**

Evidence levels: **Code-reviewed** · **Offline-tested** ·
**Live-tested** · **PC-player verified**.

## 1. Starting and ending Git state

- Branch `main`, HEAD `8676c526…` == `origin/main` (identical).
  `git diff --check` clean before and after.
- Tree: 49 tracked files modified (+3543/−867 cumulative 11H–11P)
  plus untracked 11H–11P reports/tests and `src/utils/
  hlsSessionProxy.js`. All Phase 11H–11P work present; Stage 0
  grep-verified every 11O fix marker and re-ran 11O suites green.
- Full `npm test` at 11Q start: **exit 0** (benchmark 668 scenarios,
  0 failures, 2061ms in-suite on this loaded host; soak passed).

## 2. Deployment source and current deployment identity

| Item | Actual value |
|---|---|
| Fork (push remote) | `palinko91/nuvio-magyar-http` (`origin`) |
| Upstream (fetch-only) | `Player798xy/nuvio-magyar-http` (`upstream`, push = `DO-NOT-PUSH`) |
| Committed HEAD | `8676c52` on both remotes |
| New code location | **Uncommitted working tree only.** A normal `git pull` / GHCR pull **cannot** obtain 11H–11P until the owner commits and pushes to the fork. |
| Running container | `nuvio-magyar-http` from image `nuvio-magyar-http:local` = `sha256:9713993675b18b…`, built **2026-12-08**, started 2026-12-14, healthy |
| Container code markers | Absent (`post-prepare dedup`, `REASON_PRIORITY`, `prefixBytes` all grep-empty inside container) → deployed code ≈ committed HEAD era, **none of 11H–11P** |
| Ports | `127.0.0.1:38117 -> 7000/tcp` (host override; repo Compose default is `${PORT:-7000}:7000`) |
| Mounts | Only `/home/palinko/nuvio/nuvio-data -> /app/data` (rw) — source is **not** bind-mounted |
| Compose image | `ghcr.io/player798xy/nuvio-magyar-http:latest` (upstream!) with Watchtower label + optional auto-update profile (6h poll). **Deploying via Compose as-written would pull upstream code, not this tree.** No watchtower container is currently running. |

## 3. Deployment health checks (current, OLD deployment)

Read-only GETs against the running container (new code not involved):

- `GET /manifest.json` → **200**, manifest `org.nuvio.magyar.http`
  v2.7.0 served.
- `GET /catalog/movie/nuvio-hungarian-movies.json` → **200**.
- `GET /api/netmozi/verify/status` → `{"ok":true,"verified":false,
  "validUntil":null}`. The persisted session file exists in the
  data volume (`netmozi-session.json`, content not inspected) but
  the session is currently **not verified** (expired) — the owner
  must re-solve the guest CAPTCHA at `/netmozi-verify` after any
  redeploy before NetMozi authenticated paths work.
- No startup errors observable; container `healthy`.

These checks verify the **old** deployment only. They say nothing
about 11H–11P behavior.

## 4. Deployment checklist (owner-executed; nothing done automatically)

1. **Choose source path.**
   - *Local build from this tree (fastest, no commit needed):*
     `docker build -t nuvio-magyar-http:local .` in this checkout —
     build context is the filesystem, so uncommitted 11H–11P files
     are included. Verify Dockerfile copies `src/` (it builds from
     the tree as-is).
   - *GitHub path:* owner reviews `git diff`, commits, pushes to
     fork `main`; then build/pull from the fork. **Do not** use the
     repo Compose image reference (upstream GHCR) for this code.
2. **Preserve data:** keep the `/app/data` bind mount
   (`nuvio-data`) so `netmozi-session.json` survives; after start,
   re-check `/api/netmozi/verify/status`; if `verified:false`,
   complete the human CAPTCHA at `/netmozi-verify`.
3. **Recreate container** with the same port mapping
   (`127.0.0.1:38117->7000`) and data mount; confirm
   `GET /manifest.json` → 200 and container `healthy`.
4. **Rollback if needed:** recreate from the preserved previous
   image `sha256:9713993675b18b8fe1a61e41edc45815cd1591c2eaf6496a56549806559af9af`
   with the same mount/port. The data volume is untouched by code
   changes (session file only), so rollback is code-only.
5. **Watchtower warning:** the service carries the watchtower label
   and Compose defines a 6h auto-update profile against the
   upstream GHCR image. Do not enable that profile for this
   deployment, or it will overwrite the fork build with upstream.
6. **Then** run the five PC-player scenarios (§5) on the Windows PC
   via the existing Nuvio client against this backend; record
   start/video/audio/seek per scenario plus any `[Stream] diag`
   lines (additive reason codes, no secrets).

Approval requested: committing/pushing (owner decision), local
`docker build`, and container recreation are all owner-executed
steps. This phase performed none of them.

## 5. Five PC-player scenarios — results

| # | Scenario | Result | Reason |
|---|---|---|---|
| 1 | StreamRuby fallback + token expiry/remint, dedup reuse, seg-signature guard | **NOT TESTED** | New code not deployed; no Windows PC player in this environment |
| 2 | Referer-dependent HLS via session proxy | **NOT TESTED** | Same |
| 3 | Direct MP4 playback (pinned probe) | **NOT TESTED** | Same |
| 4 | Hungarian audio evidence | **NOT TESTED** | Same |
| 5 | Season-0 special end-to-end | **NOT TESTED** | Same |

No scenario is marked passed or failed; claiming any result would
require testing the old deployment or offline fixtures, neither of
which verifies the new code on the PC player.

## 6. Logs and diagnostic evidence (sanitized)

Only the three health responses in §3 were collected (no URLs with
tokens, no cookies, no credentials were requested or recorded).
Full-suite results: exit 0, benchmark 668/0, all 11H–11P suites
green (see §1). No regressions were introduced in 11Q because no
code changed.

## 7. Regressions

None introduced by 11Q (audit-only). Pre-existing deployment/current
tree divergences found: (a) running container is ~7 days older than
the tree's uncommitted work, (b) repo Compose points at the upstream
GHCR image rather than the fork, (c) NetMozi persisted session is
currently expired (`verified:false`) despite the session file
existing.

## 8. Remaining known limitations

All 11P §10 items stand (provider rotation under one embed URL,
packer decoy shadowing pending live templates, Byse/LuluVid success
offline-unreachable, per-scraper `no_episode` defaulting, HLS 16MiB
hard-502, MP4 legacy-302 Referer loss, unprobed MP4 families,
whole-page `tt` scan, same-title remakes). Additionally: the five
playback scenarios above are entirely unverified until §4 is
executed by the owner.

## 9. Final recommendation

**Not ready to declare normal-use ready; ready for owner-controlled
deployment.** The tree is Code-reviewed + Offline-tested across
11H–11P with a green full suite, and the current deployment is
healthy but stale (pre-11H code, expired NetMozi session).

**Exact next action:** owner reviews the diff, then either
`docker build -t nuvio-magyar-http:local .` from this tree (or
commit+push to the fork first), recreates the container with the
same port/data mount, re-verifies NetMozi guest session if needed,
confirms `/manifest.json` 200, and runs the five PC-player
scenarios — starting with StreamRuby fallback token expiry
mid-playback. Rollback: recreate from
`sha256:9713993675b18b…` (above). Do not enable the Watchtower
auto-update profile against the upstream image.
