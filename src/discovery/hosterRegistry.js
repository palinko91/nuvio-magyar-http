'use strict';
/**
 * Phase 11 discovery: canonical HOSTER registry (research layer only).
 * Seeded from the production dispatcher (src/utils/hosters.js:510-661,
 * src/utils/netmozi_hosters.js:394-420) and hoster-support-matrix.md.
 * Rules: id != softwareFamily != extractor kind (packer family stays
 * per-domain); conflicts block auto-merge; matching here is
 * hostname-anchored (production uses whole-URL substrings — a known
 * false-positive source, recorded per entry as matchKind).
 * Statuses: impl_verified | impl_unverified | dead_suspected |
 * intentionally_unsupported | unimplemented | probe_required | absent
 */
const { canonicalHost, registrableDomain } = require('./canonical');

function entry(o) {
  return Object.assign({
    aliases: [], urlPatterns: [], conflicts: [], duplicates: [],
    media: {}, session: {}, evidence: [], softwareFamily: null,
    methodClass: null, // A direct-MP4 B HLS C DASH D embedded E JS-player
  }, o);
}

const HOSTERS = [
  entry({
    id: 'voe', displayName: 'VOE', status: 'impl_unverified', methodClass: 'B',
    matchKind: 'substring_legacy', priority: 5, terminalOnEmpty: false,
    domains: ['voe.sx'],
    aliases: ['voe.', 'voe-', 'shanelocaldog','walterprettytheir','yodelswart','launchreliant','diananatureforeign','susanexpectcare','jilliandeborah','reputationsicklyheavily','tupacpreston','cloudwindow','ugc-cdn','eunice','generousdiscipline','audaciouscarpenter','fractional','timely','fidget','wolf','leona','stephanie','donald','mikayla','greys'],
    urlPatterns: ['/(e|d)/<alnum>', '/<alnum{8,20}>', 'mirror /<slug> (no /e/)'],
    extractor: { module: 'src/utils/hosters.js', fn: 'extractVoe', kind: 'json_payload' },
    decoder: 'decodeVoePayload (crypto_decoders.js)',
    duplicates: [{ module: 'src/utils/crypto_decoders.js', fn: 'extractVoeDirectStreams', notes: 'env-gated 2nd impl, no mirror/classic fallback' }],
    media: { mp4: true, hlsFmp4: true },
    session: { signedUrls: true, ipLocked: true, expiry: 'fresh resolve per request; lifetime unmodelled' },
    softwareFamily: 'voe-mirror',
    evidence: [{ file: 'src/utils/hosters.js', line: 547 }, { file: 'src/utils/crypto_decoders.js', line: 124 }],
    notes: 'Broad legacy substrings match anywhere in URL (wolf/leona/... words) — false-positive risk. Phase 11E: fabricated/caller-forwarded XFF-family headers removed from extractVoe + extractVoeDirectStreams validated mirror policy (susanexpectcare.com established in-tree; allisonargueworker.com from 11D explicitly untrusted/blocked).',
  }),
  entry({
    id: 'videa', displayName: 'Videa', status: 'impl_unverified', methodClass: 'A',
    matchKind: 'host_suffix', priority: 1, terminalOnEmpty: true,
    domains: ['videa.hu', 'videakid.hu'], // videakid.hu merges: same software (Agent C)
    urlPatterns: ['?f=<token> (priority)', '?v=<code>', '-<16 alnum> slug', 'bare code'],
    extractor: { module: 'src/utils/videa_indavideo.js', fn: 'extractVideaStreams', kind: 'rc4_xml' },
    duplicates: [{ module: 'src/scrapers/videa.js', fn: 'RC4 XML copy', notes: 'divergent copies (matrix R5)' }],
    media: { mp4: true },
    session: { expiry: 'expires/md5 appended; never clock-checked in prod' },
    evidence: [{ file: 'src/utils/hosters.js', line: 518 }, { file: 'src/utils/videa_indavideo.js', line: 162 }],
    notes: 'videa.hu is ALSO a site (catalog). Dual role recorded in siteRegistry; hoster identity is the media service.',
  }),
  entry({
    id: 'indavideo', displayName: 'Indavideo', status: 'impl_unverified', methodClass: 'A',
    matchKind: 'host_suffix', priority: 2, terminalOnEmpty: true,
    domains: ['indavideo.hu', 'embed.indavideo.hu', 'amfphp.indavideo.hu'],
    urlPatterns: ['embed.indavideo.hu/player/video/<hex>', '<8-16 hex>', '#emb_hash scrape'],
    extractor: { module: 'src/utils/videa_indavideo.js', fn: 'extractIndavideoStreams', kind: 'api' },
    apiEndpoints: ['amfphp.indavideo.hu/...getVideoData/<hash>/12/?callback=json'],
    duplicates: [{ module: 'src/scrapers/indavideo.js', fn: 'scraper copy', notes: 'token-append divergence (matrix R5)' }],
    media: { mp4: true },
    session: { expiry: 'per-height filesh token; height-exact only' },
    evidence: [{ file: 'src/utils/hosters.js', line: 521 }],
  }),
  entry({
    id: 'dtube', displayName: 'DTube', status: 'impl_verified', methodClass: 'B',
    matchKind: 'exact_host', priority: 3, terminalOnEmpty: true,
    domains: ['play.d.tube'],
    urlPatterns: ['?v=<base58> -> UUID -> {nas1,nas2}.d.tube/videos/<uuid>/master.m3u8'],
    extractor: { module: 'src/utils/hosters.js', fn: 'extractDtube', kind: 'api' },
    media: { hls: true },
    session: { expiry: 'static URLs' },
    evidence: [{ file: 'src/utils/hosters.js', line: 524 }, { file: 'scripts/test-sorozatcc-dtube.js', line: 60 }],
    notes: 'Verified by mocked tests only (not live). HU audio: none claimed.',
  }),
  entry({
    id: 'rpmstream', displayName: 'RPMStream family', status: 'probe_required', methodClass: 'B',
    matchKind: 'substring_legacy', priority: 4, terminalOnEmpty: true,
    domains: ['rpmstream.live', 'rpmvid.com', 'rpmhub.site', 'rpmshare.*'],
    aliases: ['rpmstream', 'rpmvid', 'rpmhub', 'rpmshare'],
    urlPatterns: ['#<id>', '/<5-24 alnum>$'],
    extractor: { module: 'src/utils/crypto_decoders.js', fn: 'resolveRpmStream', kind: 'aes_cbc' },
    apiEndpoints: ['/api/v1/video?id=&w=&h=&r='],
    duplicates: [{ module: 'src/utils/rpm.js', fn: 'extractRpmStream', notes: 'HDMozi copy diverges (token never sent); survivor unresolved — needs live fixture' }],
    media: { hls: true },
    evidence: [{ file: 'src/utils/hosters.js', line: 529 }, { file: 'src/utils/rpm.js', line: 138 }],
  }),
  entry({
    id: 'streamruby', displayName: 'StreamRuby', status: 'impl_verified', methodClass: 'B',
    matchKind: 'hostname_regex', priority: 11, terminalOnEmpty: true,
    domains: ['streamruby.com', 'rubystm.*', 'nuvorel.*', 'rubyvid.*'],
    urlPatterns: ['/<code>.html', '/embed-<code>.html (same-origin rewrite)'],
    extractor: { module: 'src/utils/streamruby.js', fn: 'prepareStreamRuby', kind: 'pts_remux' },
    media: { hlsTs: true },
    session: { uaPairBound: true, signedUrls: true, proxyRequired: true, expiry: 'mint pair (UA, Accept-Language:*); session proxy 2h sliding' },
    conflicts: [{ withId: 'streamruby-clones', winnerNow: 'streamruby (core only)', reason: 'clones absent from dispatch regex; probe before enabling', probeRequired: true }],
    evidence: [{ file: 'src/utils/netmozi_hosters.js', line: 400 }, { file: 'scripts/test-streamruby-production.js', line: 1 }],
    notes: 'Only production hoster with in-band HU evidence (PTS). Core-domain regex uses rubyvid. with dot — rubyvidhub. does NOT match.',
  }),
  entry({
    id: 'streamruby-clones', displayName: 'StreamRuby clones', status: 'probe_required', methodClass: 'B',
    matchKind: 'host_suffix', priority: 0, terminalOnEmpty: false,
    domains: ['rubystream.*', 'rubyvidhub.*', 'sruby.*'],
    urlPatterns: ['assumed same as streamruby — UNVERIFIED'],
    extractor: { module: 'src/utils/streamruby.js', fn: 'prepareStreamRuby (domain-agnostic, not routed)', kind: 'pts_remux' },
    softwareFamily: 'streamruby-template',
    conflicts: [{ withId: 'streamruby', winnerNow: 'streamruby', reason: 'template match unproven; do not merge on similar player alone', probeRequired: true }],
    evidence: [{ file: 'docs/research/hoster-support-matrix.md', line: 38 }],
  }),
  entry({
    id: 'okru', displayName: 'OK.ru', status: 'impl_unverified', methodClass: 'D',
    matchKind: 'host_suffix', priority: 6, terminalOnEmpty: true,
    domains: ['ok.ru', 'odnoklassniki.ru'],
    urlPatterns: ['no path constraint; data-options flashvars.metadata'],
    extractor: { module: 'src/utils/hosters.js', fn: 'extractOkRu', kind: 'api' },
    duplicates: [{ module: 'src/scrapers/filmezek.js', fn: 'locked-tracks impl (canonical, 5 sites)', notes: 'behavior depends on site path' }],
    media: { mp4: true, hls: true },
    session: { signedUrls: true },
    evidence: [{ file: 'src/utils/hosters.js', line: 579 }],
  }),
  entry({
    id: 'vidmoly', displayName: 'Vidmoly', status: 'dead_suspected', methodClass: 'B',
    matchKind: 'substring_legacy', priority: 7, terminalOnEmpty: false,
    domains: ['vidmoly.biz', 'vidmoly.net', 'vidmoly.me', 'vidmoly.to'],
    urlPatterns: ['/embed-<id>.html', '/w/<alnum>'],
    extractor: { module: 'src/utils/hosters.js', fn: 'extractVidmoly', kind: 'regex_m3u8' },
    media: { hls: true },
    session: { ipLocked: true },
    evidence: [{ file: 'docs/research/hoster-findings.md', line: 161 }],
    notes: 'Journal: real=bogus byte-identical 404 shells server-side; .to JS challenge never executed. Fail-closed. Do not enable on recognition.',
  }),
  entry({
    id: 'bigwarp', displayName: 'Bigwarp', status: 'intentionally_unsupported', methodClass: 'A',
    matchKind: 'substring_legacy', priority: 8, terminalOnEmpty: true,
    domains: ['bigwarp.pro'],
    urlPatterns: ['/<code>'],
    extractor: { module: null, fn: null, kind: 'none' },
    evidence: [{ file: 'src/utils/hosters.js', line: 586 }, { file: 'docs/research/hoster-findings.md', line: 144 }],
    notes: 'Decoy: sole player MP4 ~1MB/8s ad vs declared 1345s. Fail-closed BEFORE voe-guess.',
  }),
  entry({
    id: 'sbot', displayName: 'Sbot/Streambot -> VOE', status: 'impl_unverified', methodClass: 'D',
    matchKind: 'host_suffix', priority: 0, terminalOnEmpty: false,
    domains: ['sbot.cf', 'streambot.click'],
    urlPatterns: ['sbot.cf/?k=<b64> -> 302 landing -> Hunter -> videoplayback.php?hash= -> VOE slug'],
    extractor: { module: 'src/scrapers/sorozatcc.js', fn: 'resolveSbotToVoeUrl -> resolveAnyEmbed (VOE)', kind: 'json_payload' },
    softwareFamily: 'wrapper->voe',
    evidence: [{ file: 'docs/research/hoster-findings.md', line: 79 }, { file: 'src/scrapers/sorozatcc.js', line: 809 }],
    notes: 'Phase 11B: fresh live chain reproduced in 3 requests (2026-12-15: sbot 302 -> streambot landing h1 match -> Hunter -> videoplayback 302 -> voe.sx slug); prod branch added in sorozatcc.js delegating to existing VOE extractor. Journal diag x5 with in-band hun MP4 + 1 LG observation (diag path). huEvidence stays none until in-band parser exists.',
  }),
  entry({
    id: 'minochinos', displayName: 'Minochinos/Callistanise (VidHide/XUpload)', status: 'unimplemented', methodClass: 'E',
    matchKind: 'host_suffix', priority: 0, terminalOnEmpty: false,
    domains: ['minochinos.com', 'callistanise.com'],
    urlPatterns: ['302 -> callistanise.com/embed/<id>; packed JWPlayer config'],
    extractor: { module: null, fn: null, kind: 'packer' },
    decoder: 'unpackPacker (static, exists)',
    media: { hlsWrappedTs: true },
    session: { signedUrls: true, expiry: '+60s OK, longer untested; not UA-bound' },
    evidence: [{ file: 'docs/research/hoster-findings.md', line: 269 }],
    notes: 'CONFIRMED x5 structure (S28): demuxed HU/EN, 70-byte PNG-wrapped TS segments (TikTok CDN) need strip proxy. Zero src/ hits. Needs probe + strip-proxy decision.',
  }),
  entry({
    id: 'filemoon', displayName: 'Filemoon', status: 'probe_required', methodClass: 'E',
    matchKind: 'substring_legacy', priority: 9, terminalOnEmpty: true,
    domains: ['filemoon.*'],
    aliases: ['filemoon'],
    urlPatterns: ['/<code> (packer fetch-as-is)'],
    extractor: { module: 'src/utils/hosters.js', fn: 'extractPackerHoster', kind: 'packer' },
    conflicts: [{ withId: 'byse', winnerNow: 'packer (production order)', reason: 'packer return shadows Byse AES path; which template real filemoon.* serves is UNKNOWN', probeRequired: true }],
    evidence: [{ file: 'src/utils/hosters.js', line: 594 }],
    notes: 'Do NOT merge with byse despite similar software. extractByse mislabels itself Filemoon (netmozi_hosters.js).',
  }),
  entry({
    id: 'byse', displayName: 'Byse family', status: 'impl_unverified', methodClass: 'D',
    matchKind: 'hostname_regex', priority: 11, terminalOnEmpty: true,
    domains: ['byse.*', 'bysesayeveum.*', 'byselapuix.*', 'bysetayico.*', 'moonmov.*', 'filemoon.*'],
    urlPatterns: ['/(d|e|v|f)/<alnum> only (no fallback)'],
    extractor: { module: 'src/utils/netmozi_hosters.js', fn: 'extractByse', kind: 'aes_gcm' },
    apiEndpoints: ['GET /api/videos/<code>'],
    conflicts: [{ withId: 'filemoon', winnerNow: 'packer for filemoon.*', reason: 'see filemoon entry', probeRequired: true }],
    evidence: [{ file: 'src/utils/netmozi_hosters.js', line: 415 }],
    notes: 'Unreachable for filemoon.*; mislabels output hosterName Filemoon.',
  }),
  entry({
    id: 'vtube', displayName: 'vTube', status: 'impl_unverified', methodClass: 'B',
    matchKind: 'exact_host', priority: 11, terminalOnEmpty: true,
    domains: ['vtbe.to'],
    urlPatterns: ['fetch as-is; first .m3u8 regex'],
    extractor: { module: 'src/utils/netmozi_hosters.js', fn: 'extractVtube', kind: 'regex_m3u8' },
    evidence: [{ file: 'src/utils/netmozi_hosters.js', line: 403 }],
    notes: 'Referer hardcoded to Mindjart.',
  }),
  entry({
    id: 'luluvid', displayName: 'LuluVid/LuluStream', status: 'probe_required', methodClass: 'E',
    matchKind: 'hostname_regex', priority: 11, terminalOnEmpty: true,
    domains: ['luluvid.*', 'lulustream.*'],
    urlPatterns: ['last segment -> rewrite /e/<code>'],
    extractor: { module: 'src/utils/netmozi_hosters.js', fn: 'extractLuluvid', kind: 'packer' },
    conflicts: [{ withId: 'packer:luluvdo', winnerNow: 'packer:luluvdo for luluvdo.*', reason: 'luluvdo also in packer branch; needs /e/+generalUnpack probe', probeRequired: true }],
    evidence: [{ file: 'src/utils/netmozi_hosters.js', line: 406 }],
  }),
  entry({
    id: 'mixdrop', displayName: 'MixDrop/MxDrop', status: 'impl_unverified', methodClass: 'A',
    matchKind: 'hostname_regex', priority: 11, terminalOnEmpty: true,
    domains: ['mixdrop.*', 'mxdrop.*'],
    urlPatterns: ['/e/<code> or /<code> -> /e/<code>'],
    extractor: { module: 'src/utils/netmozi_hosters.js', fn: 'extractMixdrop', kind: 'regex' },
    decoder: 'MDCore.wurl / wurl=',
    media: { mp4: true },
    evidence: [{ file: 'src/utils/netmozi_hosters.js', line: 409 }],
  }),
  entry({
    id: 'vidara', displayName: 'Vidara', status: 'impl_unverified', methodClass: 'D',
    matchKind: 'exact_host', priority: 11, terminalOnEmpty: true,
    domains: ['vidara.to'],
    urlPatterns: ['/(v|e)/<alnum> else last segment -> POST /api/stream {filecode}'],
    extractor: { module: 'src/utils/netmozi_hosters.js', fn: 'extractVidara', kind: 'api' },
    apiEndpoints: ['POST /api/stream'],
    evidence: [{ file: 'src/utils/netmozi_hosters.js', line: 412 }],
    notes: '.com unrouted. streaming_url labelled HLS unconditionally in prod.',
  }),
  entry({
    id: 'dood', displayName: 'Dood', status: 'dead_suspected', methodClass: 'E',
    matchKind: 'host_suffix', priority: 0, terminalOnEmpty: false,
    domains: ['dood.*', 'ds2play.*', 'd000d.*'],
    urlPatterns: ['unknown (never inspected server-side)'],
    extractor: { module: null, fn: null, kind: 'none' },
    evidence: [{ file: 'docs/research/hoster-support-matrix.md', line: 53 }],
    notes: 'Probe-only to classify (1 static GET max, stop on challenge); expected outcome continued rejection.',
  }),
  entry({
    id: 'waaw', displayName: 'Waaw/Netu', status: 'dead_suspected', methodClass: 'D',
    matchKind: 'host_suffix', priority: 0, terminalOnEmpty: false,
    domains: ['waaw.*', 'netu.*'],
    extractor: { module: null, fn: null, kind: 'none' },
    evidence: [{ file: 'docs/research/hoster-support-matrix.md', line: 54 }],
  }),
  entry({
    id: 'hqq', displayName: 'HQQ', status: 'absent', methodClass: null,
    matchKind: 'host_suffix', priority: 0, terminalOnEmpty: false,
    domains: ['hqq.*'],
    extractor: { module: null, fn: null, kind: 'none' },
    evidence: [{ file: 'docs/research/hoster-support-matrix.md', line: 56 }],
    notes: 'Zero mentions in src/. Absent != supported.',
  }),
  entry({
    id: 'streamtape', displayName: 'Streamtape', status: 'absent', methodClass: null,
    matchKind: 'host_suffix', priority: 0, terminalOnEmpty: false,
    domains: ['streamtape.*', 'strtape.*'],
    extractor: { module: null, fn: null, kind: 'none' },
    evidence: [{ file: 'docs/research/hoster-support-matrix.md', line: 56 }],
  }),
  entry({
    id: 'direct-media', displayName: 'Direct media endpoint (not a hoster)', status: 'impl_unverified', methodClass: 'A',
    matchKind: 'path_extension', priority: 10, terminalOnEmpty: true,
    domains: [],
    urlPatterns: ['*.m3u8 (step 10, before extra)', '*.mp4 (step 12, after extra)'],
    extractor: { module: 'src/utils/hosters.js', fn: 'resolveAnyEmbed direct branches', kind: 'passthrough' },
    evidence: [{ file: 'src/utils/hosters.js', line: 610 }],
    notes: 'Kind = media-endpoint, NOT a canonical hoster. Recorded so discovery never invents a hoster from a file URL.',
  }),
];

// Packer family: distinct hoster ids, shared extractor (never merged).
for (const name of ['streamwish', 'wishembed', 'kerapoxy', 'vidoza', 'speedfiles', 'goodstream', 'supervideo', 'luluvdo']) {
  HOSTERS.push(entry({
    id: `packer:${name}`, displayName: name, status: 'impl_unverified', methodClass: 'E',
    matchKind: 'substring_legacy', priority: 9, terminalOnEmpty: true,
    domains: [`${name}.*`], aliases: [name],
    urlPatterns: ['fetch as-is; Dean-Edwards unpack; first .m3u8 else .mp4 (excl. samples)'],
    extractor: { module: 'src/utils/hosters.js', fn: 'extractPackerHoster', kind: 'packer' },
    decoder: 'unpackPacker (single-block) vs generalUnpack (global) — divergent',
    softwareFamily: 'packer',
    evidence: [{ file: 'src/utils/hosters.js', line: 594 }],
    notes: 'Shared packer software does NOT merge identity. Output label = raw hostname.',
  }));
}

const DOWNLOAD_ONLY = ['frdl.io', 'fredl.ru', 'katfile.', 'uploady.', 'rapidgator.', 'turbobit.', 'nitroflare.', 'ddownload.', '1fichier.', 'mega.nz', 'mediafire.com', 'diablotorrent', 'myupload.us'];
const IP_LOCKED_MEDIA = ['cloudwindow-route', 'ugc-cdn', 'vmpx.online', 'vmnow.online', 'r66nv9ed.com', 'sprintcdn', '97bf1.com'];

function hostMatches(hoster, host) {
  const h = host.toLowerCase();
  for (const d of [...hoster.domains, ...(hoster.aliases || [])]) {
    const pat = String(d).toLowerCase();
    if (!pat) continue;
    if (pat.includes('*')) {
      // Phase 11I (2E parity): wildcard `<name>.*` entries match on the
      // registrable SLD only. Previously `h.startsWith(base + '.')`
      // accepted suffix hosts like `filemoon.attacker.example`.
      const base = pat.replace(/\.?\*$/, '').replace('*', '');
      const reg = registrableDomain(h);
      const sld = reg.split('.')[0];
      if (sld === base) return true;
      continue;
    }
    if (h === pat || h.endsWith('.' + pat)) return true;
  }
  // legacy substring aliases (voe mirrors, packer names, rpm family)
  if (hoster.matchKind === 'substring_legacy') {
    for (const a of (hoster.aliases || [])) if (h.includes(String(a).toLowerCase())) return true;
    for (const d of hoster.domains) {
      const base = String(d).toLowerCase().replace(/\.\*$/, '');
      if (base && h.includes(base)) return true;
    }
  }
  return false;
}

/**
 * Classify a URL against the hoster registry (hostname-based).
 * Returns {hosterId, hoster, canonicalHost, via, shadowedBy, kind}.
 * kind: hoster | media-endpoint | download-only | unknown
 * Production shadowing is reported, not hidden: filemoon.* resolves
 * to packer order (priority 9) in prod; luluvdo.* likewise.
 */
function classifyHosterUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl.startsWith('//') ? 'https:' + rawUrl : rawUrl); } catch { return { hosterId: null, kind: 'unknown', canonicalHost: null, via: 'unparseable' }; }
  const host = canonicalHost(u.href);
  // Phase 11H (Agent D W7/W9): download-only and media-extension checks
  // use PARSED parts only — hostname for the download list, pathname
  // for media extensions. Previously whole-href substrings meant
  // `?file=x.mp4` counted as an MP4 and a hoster name in a query param
  // counted as that hoster.
  const hostLabels = host.split('.').filter(Boolean);
  const isDownloadOnlyHostName = DOWNLOAD_ONLY.some(p => {
    const pat = p.replace(/\.$/, '').toLowerCase();
    if (pat.includes('.')) return host === pat || host.endsWith('.' + pat);
    return hostLabels.includes(pat);
  });
  if (isDownloadOnlyHostName) {
    return { hosterId: null, kind: 'download-only', canonicalHost: host, via: 'download-only list' };
  }
  let pathDec = u.pathname || '';
  try { pathDec = decodeURIComponent(pathDec); } catch {}
  if (/\.mpd$/i.test(pathDec)) return { hosterId: null, kind: 'media-endpoint', mediaFormat: 'dash', canonicalHost: host, via: 'path .mpd (no prod handling)' };
  if (/\.m3u8$/i.test(pathDec)) return { hosterId: 'direct-media', kind: 'media-endpoint', mediaFormat: 'hls', canonicalHost: host, via: 'path .m3u8' };
  if (/\.mp4$/i.test(pathDec)) return { hosterId: 'direct-media', kind: 'media-endpoint', mediaFormat: 'mp4', canonicalHost: host, via: 'path .mp4' };
  const matched = HOSTERS.filter(h => hostMatches(h, host));
  if (!matched.length) return { hosterId: null, kind: 'unknown', canonicalHost: host, via: 'no registry match' };
  // production priority wins (lowest priority number = first in dispatcher);
  // entries with priority 0 are unrouted/research-only and lose to routed ones.
  matched.sort((a, b) => ((a.priority || 99) - (b.priority || 99)));
  const winner = matched[0];
  const shadowed = matched.slice(1).map(h => h.id);
  return {
    hosterId: winner.id, kind: winner.id === 'direct-media' ? 'media-endpoint' : 'hoster',
    canonicalHost: host, via: `host match (${winner.matchKind})`,
    shadowedByOrder: shadowed.length ? shadowed : undefined,
    status: winner.status,
  };
}

function getHoster(id) { return HOSTERS.find(h => h.id === id) || null; }

module.exports = { HOSTERS, DOWNLOAD_ONLY, IP_LOCKED_MEDIA, classifyHosterUrl, getHoster, hostMatches };
