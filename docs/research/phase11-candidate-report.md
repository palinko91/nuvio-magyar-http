# Phase 11 — Site Discovery, Hoster Discovery and Relationship Report

Generated: 2026-12-15T05:52:01.548Z · Live requests this run: 27. Cumulative Phase 11 live requests: 27 (11B 17 + Sbot probe 3 + 11C 3 + 11D 4). Phase 11E/11F: 0 live requests (offline security audit + safeFetch boundary).
Sites, hosters and relationships are reported SEPARATELY. Scores are evidence grades, not live rates.
Maturity ladder: discovered -> structurally analyzed -> extraction understood -> extractor implemented -> media validated -> Hungarian audio verified -> LG playback verified. Claims never exceed evidence.

## 1. Sites (separate from hosters)

| Site | Domains | Status (code-evidence) | Site score | Missing evidence | Gaps / notes |
|---|---|---|---|---|---|
| Sorozat.cc | sorozat.cc | verified_from_code_tests | 8/14 | movieOrSeriesExample 1/2; bogusControl 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 |  |
| Sorozatok.net | sorozatok.net | unverified_live | 4/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | episode = last-two-numbers heuristic; first 4 hosters only; no page/runtime validation |
| NetMozi | netmozi.com | verified_from_code_tests | 6/14 | movieOrSeriesExample 1/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | synthesized/TVMaze episodes when stub <3 eps, no complete flag |
| Mindjart (NetMozi outbound aggregator) | mindjart.megnezed.com | seed_only | 3/14 | usefulCatalogContent 0/1; movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | Outbound aggregator seed, not a separate scraper. Relationship: netmozi -> mindjart -> hosters. |
| Mediaklikk VOD | mediaklikk.hu, mtva.hu | partial_code | 6/14 | movieOrSeriesExample 1/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | page 1 only (no pagination loop); positional episode fallback [epNum-1]\|\|[0] |
| Videa.hu (site role) | videa.hu | partial_code (dual: hoster:videa) | 5/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; languageMetadata 0/1 | no pagination; candidate caps |
| Indavideo.hu (site role) | indavideo.hu | unverified_live (dual: hoster:indavideo) | 4/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | no pagination |
| JobbMintATV | jobbmintatv.org, jobbmintatv.pro | unverified_live | 4/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | blind URL-constructed episodes; series skips page check |
| HDMozi | hdmozi.hu | partial_code | 4/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | blind /episodes/<slug>-<S>x<E>/ URLs; slug guessing retained; cloud-excluded |
| Filmvilag2 | onlinefilmvilag2.eu | unverified_live | 3/14 | usefulCatalogContent 0/1; movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | P0: no episode discrimination (no matchesEpisode); series claim unsupported — movie-only honest claim |
| Filmezek | filmezek.com | unverified_live | 6/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | P0: series filter = title season-substring, no episode number |
| OnlineFilmek | onlinefilmekingyen1.com | unverified_live | 3/14 | usefulCatalogContent 0/1; movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | VOE branch returns even when empty; blind episode URLs |
| DMDAmedia | dmdamedia.hu | unverified_live | 4/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | tabs fetched but only Videa/Inda implemented; other tabs dropped; blind /<slug>/<S>.evad/<E>.resz URLs; cloud-excluded slow tier |
| MeseFilm / MeseKincstar | mesekincstar.tv, mesefilmek.hu | unverified_live | 4/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | P0: Inda branch has NO episode check; mesefilmek.hu header-only, never fetched (speculative) |
| VideoKid (site role) | videakid.hu | unverified_live (dual: hoster:videa (alias)) | 4/14 | movieOrSeriesExample 1/2; episodeDiscovery 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | brittle title/aria adjacency regex |
| Mafab.hu (catalog candidate) | mafab.hu | candidate_speculative | 1/14 | usefulCatalogContent 0/1; movieOrSeriesExample 1/2; episodeDiscovery 0/2; linkExtraction 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | Catalog/ranking only in repo; Turnstile bail. Value = outbound links to provider pages. NOT a proven stream site. Probe: does a title page link to a playable provider? |
| MeseFilmek.hu (speculative) | mesefilmek.hu | candidate_speculative | 0/14 | usefulCatalogContent 0/1; movieOrSeriesExample 0/2; episodeDiscovery 0/2; linkExtraction 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | Header mention only (mesefilm.js:3); zero fetch code. Probe <=3 req: resolve/redirect -> alias or drop. |
| Online-Filmek.me (speculative mirror) | online-filmek.me | candidate_speculative | 0/14 | usefulCatalogContent 0/1; movieOrSeriesExample 0/2; episodeDiscovery 0/2; linkExtraction 0/2; bogusControl 0/2; completeness 0/2; stability 0/1; metadataQuality 0/1; languageMetadata 0/1 | UI label only; real code domain onlinefilmekingyen1.com. Probe: redirect + DooPlay nonce parity. |

Candidate sites (mafab.hu, mesefilmek.hu, online-filmek.me) require the full proof set (movie example + site-side episode enumeration + bogus control + Tier-2 media spot-check) before any integration. None is recommended on current evidence.

## 2. Hosters (separate from sites)

| Hoster | Canonical id | Status | Method | Maturity reached | Hoster score | Missing evidence | Conflicts / shadow |
|---|---|---|---|---|---|---|---|
| VOE | voe | impl_unverified | B | extractorImplemented | 7/15 | extractionReliability 1/3; manifestQuality 0/1; huAudioEvidence 0/2; compatibility 0/1; lgPlayback 0/2 |  |
| Videa | videa | impl_unverified | A | extractorImplemented | 4/15 | extractionReliability 1/3; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Indavideo | indavideo | impl_unverified | A | extractorImplemented | 3/15 | extractionReliability 1/3; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| DTube | dtube | impl_verified | B | extractorImplemented | 8/15 | audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; lgPlayback 0/2 |  |
| RPMStream family | rpmstream | probe_required | B | extractorImplemented | 4/15 | extractionReliability 1/3; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| StreamRuby | streamruby | impl_verified | B | lgPlaybackVerified | 15/15 | none | streamruby-clones: streamruby (core only) |
| StreamRuby clones | streamruby-clones | probe_required | B | structurallyAnalyzed | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 | streamruby: streamruby |
| OK.ru | okru | impl_unverified | D | extractorImplemented | 3/15 | extractionReliability 1/3; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Vidmoly | vidmoly | dead_suspected | B | extractorImplemented | 3/15 | extractionReliability 1/3; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Bigwarp | bigwarp | intentionally_unsupported | A | structurallyAnalyzed | 1/15 | extractionReliability 0/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Sbot/Streambot -> VOE | sbot | impl_unverified | D | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Minochinos/Callistanise (VidHide/XUpload) | minochinos | unimplemented | E | extractionUnderstood | 3/15 | extractionReliability 0/3; manifestQuality 0/1; videoEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Filemoon | filemoon | probe_required | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 | byse: packer (production order) |
| Byse family | byse | impl_unverified | D | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 | filemoon: packer for filemoon.* |
| vTube | vtube | impl_unverified | B | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| LuluVid/LuluStream | luluvid | probe_required | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 | packer:luluvdo: packer:luluvdo for luluvdo.* |
| MixDrop/MxDrop | mixdrop | impl_unverified | A | extractorImplemented | 3/15 | extractionReliability 1/3; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Vidara | vidara | impl_unverified | D | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Dood | dood | dead_suspected | E | structurallyAnalyzed | 1/15 | extractionReliability 0/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Waaw/Netu | waaw | dead_suspected | D | structurallyAnalyzed | 1/15 | extractionReliability 0/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| HQQ | hqq | absent | — | structurallyAnalyzed | 1/15 | extractionReliability 0/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Streamtape | streamtape | absent | — | structurallyAnalyzed | 1/15 | extractionReliability 0/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| Direct media endpoint (not a hoster) | direct-media | impl_unverified | A | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| streamwish | packer:streamwish | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| wishembed | packer:wishembed | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| kerapoxy | packer:kerapoxy | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| vidoza | packer:vidoza | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| speedfiles | packer:speedfiles | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| goodstream | packer:goodstream | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| supervideo | packer:supervideo | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |
| luluvdo | packer:luluvdo | impl_unverified | E | extractorImplemented | 2/15 | extractionReliability 1/3; directMediaAvailability 0/1; manifestQuality 0/1; videoEvidence 0/1; audioEvidence 0/1; huAudioEvidence 0/2; rangeProxySupport 0/1; tokenReliability 0/1; compatibility 0/1; lgPlayback 0/2 |  |

Absent (HQQ, Streamtape, DASH/.mpd handling) is NOT support. Dead-suspected (Vidmoly, Dood, Waaw) stay fail-closed. Intentionally unsupported (Bigwarp decoy, download-only) stay excluded.
StreamRuby HU/LG maturity is scoped to its verified modes (muxed-HU + PTS remux, hoster-findings.md); fallback mode carries no HU evidence. DTube "verified" = mocked-fixture tests, not live.

## 3. Site -> Hoster relationships (separate matrix)

| Site | Canonical hoster | Discovered | Extracted | Resolved | Media validated | HU verified | LG verified | Relationship score | Notes |
|---|---|---|---|---|---|---|---|---|---|
| sorozatcc | voe | Y | Y | Y | — | — | — | 4/13 | hlsVerified dropped by normalizer (matrix); prod path |
| sorozatcc | videa | Y | Y | Y | — | — | — | 4/13 | shared RC4 extractor |
| sorozatcc | indavideo | Y | Y | Y | — | — | — | 4/13 | shared AMFPHP extractor |
| sorozatcc | dtube | Y | Y | Y | — | — | — | 4/13 | fixture-verified shape (mocked tests) |
| sorozatcc | streamruby | Y | Y | Y | Y | Y | — | 8/13 | passes hostUrl; PTS proxy or fallback |
| sorozatcc | vidmoly | Y | Y | Y | — | — | — | 4/13 | journal FAILED server-side (real=bogus shell) |
| sorozatcc | bigwarp | Y | — | — | — | — | — | 2/13 | fail-closed decoy, zero fetch |
| sorozatcc | sbot | Y | Y | Y | — | — | — | 4/13 | journal diag x5 CONFIRMED; prod skip-listed |
| sorozatcc | minochinos | Y | — | — | — | — | — | 2/13 | journal structure x5; no prod branch; PNG-wrapped TS |
| sorozatcc | filemoon | Y | Y | Y | — | — | — | 4/13 | packer branch (generic) |
| sorozatoknet | voe | Y | Y | Y | — | — | — | 4/13 | post-Hunter redirect; first 4 hosters only |
| sorozatoknet | videa | Y | Y | Y | — | — | — | 4/13 | listed finals only |
| sorozatoknet | okru | Y | Y | Y | — | — | — | 4/13 | listed finals only |
| netmozi | streamruby | Y | Y | Y | Y | Y | — | 8/13 | Mindjart path does NOT pass hostUrl (gap) |
| netmozi | vtube | Y | Y | Y | — | — | — | 4/13 |  |
| netmozi | luluvid | Y | Y | Y | — | — | — | 4/13 |  |
| netmozi | mixdrop | Y | Y | Y | — | — | — | 4/13 |  |
| netmozi | vidara | Y | Y | Y | — | — | — | 4/13 |  |
| netmozi | byse | Y | Y | Y | — | — | — | 4/13 | filemoon.* shadowed by packer in prod |
| netmozi | voe | Y | Y | Y | — | — | — | 4/13 |  |
| netmozi | vidmoly | Y | Y | Y | — | — | — | 4/13 | journal-failed |
| netmozi | okru | Y | Y | Y | — | — | — | 4/13 | simple impl (not filmezek locked-tracks) |
| netmozi | rpmstream | Y | Y | Y | — | — | — | 4/13 |  |
| dmdamedia | videa | Y | Y | Y | — | — | — | 4/13 | only Videa/Inda implemented; other tabs dropped |
| dmdamedia | indavideo | Y | Y | Y | — | — | — | 4/13 |  |
| onlinefilmek | videa | Y | Y | Y | — | — | — | 4/13 |  |
| onlinefilmek | indavideo | Y | Y | Y | — | — | — | 4/13 |  |
| onlinefilmek | okru | Y | Y | Y | — | — | — | 4/13 |  |
| onlinefilmek | voe | Y | Y | Y | — | — | — | 4/13 | VOE branch returns even when empty |
| filmezek | videa | Y | Y | Y | — | — | — | 4/13 |  |
| filmezek | okru | Y | Y | Y | — | — | — | 4/13 | locked-tracks canonical impl |
| filmvilag2 | videa | Y | Y | Y | — | — | — | 4/13 | 3-host iframe filter; no episode discrimination |
| filmvilag2 | okru | Y | Y | Y | — | — | — | 4/13 |  |
| jobbmintatv | videa | Y | Y | Y | — | — | — | 4/13 | 3-host iframe filter |
| jobbmintatv | okru | Y | Y | Y | — | — | — | 4/13 |  |
| hdmozi | rpmstream | Y | Y | Y | — | — | — | 4/13 | rpm.js copy (divergent) |
| hdmozi | videa | Y | Y | Y | — | — | — | 4/13 |  |
| mesefilm | videa | Y | Y | Y | — | — | — | 4/13 | episode-checked |
| mesefilm | indavideo | Y | Y | Y | — | — | — | 4/13 | P0: no episode check on Inda branch |
| videakid-site | videa | Y | Y | Y | — | — | — | 4/13 |  |
| videa-site | videa | Y | Y | Y | — | — | — | 4/13 | self (site+hoster dual role) |
| indavideo-site | indavideo | Y | Y | Y | — | — | — | 4/13 | self (site+hoster dual role) |
| mediaklikk | direct-media | Y | Y | Y | — | — | — | 4/13 | MTVA CDN, no 3rd-party hoster |

Live columns (discovered/extracted/working-media counts) are unmeasured until bounded Tier-1/2/3 probes run. A hoster working via one site does not prove it via another site wrapper.

## 4. Prioritized implementation candidates (evidence-gated)

1. **Sbot -> VOE** (sorozatcc): IMPLEMENTED Phase 11B, hardened Phase 11C (per-hop validation + episode-identity check). Phase 11D live extraction attempt (4 requests sent): VOE slug page 200 is a JS-redirect shell to a mirror domain; mirror/second-page fetches were out of budget, so NO stream object was returned and payload/media remain unverified-live. `huEvidence` stays none until in-band parser.
2. **Minochinos/Callistanise** (sorozatcc): journal CONFIRMED x5 structure, PNG-wrapped TS needs strip-proxy design. Gate: probe + proxy decision.
3. **Filemoon/Byse shadowing resolution**: 3 sites, two competing extractors, one unreachable. Gate: probe which template real `filemoon.*` serves (packer vs AES-GCM API) + fix Byse mislabel.
4. **StreamRuby clones** (`rubystream./rubyvidhub./sruby.`): possibly one routing line IF template+PTS match. Gate: probe first (do not merge on similar player).
5. **Dood**: classify-only probe (1 static GET, stop on challenge); expected outcome continued rejection.
6. **RPM survivor**: two divergent impls; needs live fixture to decide (dispatcher AES-CBC vs rpm.js token-never-sent).

## 5. Limitations

- ffmpeg/ffprobe absent on dev machine: Stage-2 ceiling is playlist/manifest text + container signatures; Stage-3 decode and Stage-5 LG playback cannot be validated here and are reported as not-tested.
- No live crawl in the offline validation run; live probes are separate, bounded (<=12 req/site, bogus control, stop-on-challenge), and never counted from simulated fixtures.
- Extraction learned from a player page is a CANDIDATE pattern; implementing an extractor requires a reproducible public example (hoster-findings.md rules).
