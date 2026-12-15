'use strict';
/**
 * Phase 11 discovery: page analysis (offline, regex-based like the rest
 * of the repo — no deps). Produces EVIDENCE + CANDIDATES, never proof
 * of support: a site needs search+detail+episode enumeration+hoster
 * links+bogus control (Agent B §6); a homepage alone is insufficient.
 * Signed URL values are redacted in all outputs (canonical.redactUrl).
 */
const { classifyHosterUrl } = require('./hosterRegistry');
const { scoreLink } = require('./linkScore');
const { classifySiteDomain } = require('./siteRegistry');
const { canonicalHost, canonicalUrl, redactUrl, registrableDomain, bodyHash } = require('./canonical');

const ATTR_RE = /(?:href|src|data-url|data-link-loader|data-href)\s*=\s*["']([^"']+)["']/gi;
const IFRAME_RE = /<iframe[^>]+src\s*=\s*["']([^"']+)["']/gi;

function decodeEntities(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\\u0026/g, '&');
}

/** Phase 11H: bounded per-link DOM context (anchor text, hidden markers,
 * download attributes, ancestor snippet) for explainable scoring. */
function linkContext(body, m, kind) {
  const idx = typeof m.index === 'number' ? m.index : 0;
  const snippet = body.slice(Math.max(0, idx - 250), idx + 300);
  let anchorText = '';
  const after = body.slice(idx + m[0].length, idx + m[0].length + 300);
  const am = after.match(/^[^<]*>([\s\S]{0,200}?)<\/a>/i);
  if (am) anchorText = am[1].replace(/<[^>]+>/g, ' ').trim().slice(0, 120);
  const tagSlice = body.slice(Math.max(0, idx - 300), idx + m[0].length);
  const hidden = /\bwidth\s*=\s*["']?0["'\s>]|\bheight\s*=\s*["']?0["'\s>]|display\s*:\s*none|visibility\s*:\s*hidden/i.test(tagSlice);
  const downloadAttr = /[\s<]download(?:[\s=>/]|$)/i.test(tagSlice);
  const dm = tagSlice.match(/data-link-type\s*=\s*["']([^"']+)["']/i);
  return { kind, snippet, anchorText, hidden, downloadAttr, dataLinkType: dm ? dm[1] : null };
}

function extractRawLinks(html, baseUrl) {
  const out = [];
  const seen = new Set();
  const body = String(html || '');
  const push = (raw, kind, m) => {
    if (!raw) return;
    const v = decodeEntities(raw).trim();
    if (!v || v.startsWith('#') || v.startsWith('javascript:') || v.startsWith('mailto:')) return;
    let abs;
    try { abs = new URL(v, baseUrl).href; } catch { return; }
    if (!/^https?:/i.test(abs)) return;
    const canon = canonicalUrl(abs);
    const key = canon || abs;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url: abs, kind, context: m ? linkContext(body, m, kind) : undefined });
  };
  for (const m of body.matchAll(IFRAME_RE)) push(m[1], 'iframe', m);
  for (const m of body.matchAll(ATTR_RE)) push(m[1], 'attr', m);
  // DooPlayer option triples + NetMozi-style loader/data attrs captured via data-* above;
  // also inline media refs in scripts (packed configs handled in player analysis)
  for (const m of body.matchAll(/["'](https?:\/\/[^"'\s]+\.(?:m3u8|mp4|mpd)(?:\?[^"'\s]*)?)["']/gi)) push(m[1], 'inline-media', m);
  for (const m of body.matchAll(/(?:source|file|url|streaming_url|wurl)\s*[:=]\s*["']([^"']+)["']/gi)) push(m[1], 'player-config', m);
  return out;
}

const CDN_HINTS = [/cdn/i, /akamai/, /cloudfront/, /googleusercontent/, /fastly/, /cloudflare/, /^nas\d*\./, /\.d\.tube$/, /vmpx\.|vmnow\.|sprintcdn/];

const AD_HOST_HINTS = ['doubleclick.net', 'googlesyndication.com', 'a-ads.com', 'popads.net', 'exoclick.com', 'adsterra', 'propellerads', 'onclickads', 'adsrvr.net', 'smartadserver.com', 'amazon-adsystem.com', '/ads/', 'adsbygoogle'];
const TRACKING_HOST_HINTS = ['googletagmanager.com', 'google-analytics.com', 'connect.facebook.net', 'bat.bing.com', 'hotjar', 'clarity.ms', 'scorecardresearch.com', 'analytics.', '/pixel', 'tr?id='];

function classifyLink(rawUrl, pageUrl, context = {}) {
  const hoster = classifyHosterUrl(rawUrl);
  const site = classifySiteDomain(rawUrl);
  let pageHost = null, sameRegistrable = false;
  try { pageHost = canonicalHost(new URL(pageUrl).href); sameRegistrable = registrableDomain(hoster.canonicalHost || '') === registrableDomain(pageHost || ''); } catch {}
  const host = String(hoster.canonicalHost || '');
  let pathname = '';
  try { pathname = new URL(rawUrl).pathname || ''; } catch {}
  // Phase 11H: explainable two-axis score (linkScore). Score signals
  // demote specific cascade verdicts; no single signal promotes.
  const score = scoreLink(rawUrl, pageUrl, context);
  const riskIds = new Set(score.signals.filter(s => s.axis === 'risk').map(s => s.id));
  let kind, reason;
  if (hoster.kind === 'download-only') { kind = 'download-only'; reason = 'download-only host list'; }
  else if (riskIds.has('known-shortener')) { kind = 'redirector'; reason = 'known URL shortener/redirector — destination is not classified from this URL'; }
  else if (riskIds.has('known-ad-registrable') && (hoster.kind === 'media-endpoint' || hoster.kind === 'hoster')) { kind = 'advertisement'; reason = 'known advertising registrable demotes media-shaped URL'; }
  else if (riskIds.has('nested-url-param') && (hoster.kind === 'media-endpoint' || hoster.kind === 'hoster')) { kind = 'unknown'; reason = 'redirector: destination URL nested in query parameter — never trusted as this link host (must not be fetched automatically)'; }
  else if (hoster.kind === 'hoster' && riskIds.has('punycode-host') && String(hoster.via || '').includes('substring_legacy')) { kind = 'unknown'; reason = 'punycode host with legacy-substring registry match only — not trusted as hoster (must not be fetched automatically)'; }
  else if (hoster.kind === 'media-endpoint' && (riskIds.has('anchor-download') || riskIds.has('download-attr') || riskIds.has('host-download-token'))) { kind = 'download-only'; reason = 'download-lure context demotes filename media claim (extension alone is not media evidence)'; }
  else if (hoster.kind === 'media-endpoint') { kind = 'media-endpoint'; reason = `direct media pathname (${hoster.mediaFormat || 'media'})`; }
  else if (hoster.kind === 'hoster') { kind = 'hoster'; reason = `registered hoster ${hoster.hosterId}`; }
  else if (site && sameRegistrable) { kind = 'site-internal'; reason = 'same-site navigation'; }
  else if (site) { kind = 'site-external'; reason = `known site ${site.id} navigation`; }
  else if (AD_HOST_HINTS.some(h => host.includes(h) || pathname.toLowerCase().includes(h)) || /(^|\.)ads?(\.|$)/.test(host)) { kind = 'advertisement'; reason = 'advertising network/path hint'; }
  else if (TRACKING_HOST_HINTS.some(h => host.includes(h) || pathname.toLowerCase().includes(h))) { kind = 'tracking'; reason = 'tracking/analytics host hint'; }
  else if (host && CDN_HINTS.some(r => r.test(host))) { kind = 'cdn'; reason = 'CDN host hint'; }
  else if (/^\/(?:cdn|static|assets|images|img)\//i.test(pathname)) { kind = 'cdn'; reason = 'static asset path'; }
  else { kind = 'unknown'; reason = 'no classification evidence (must not be fetched automatically)'; }
  return {
    kind, reason, hosterId: hoster.hosterId || null,
    siteId: site ? site.id : null,
    canonicalHost: hoster.canonicalHost,
    shadowedByOrder: hoster.shadowedByOrder || null,
    url: redactUrl(rawUrl),
    score: {
      legitimacy: score.legitimacy.points, legitimacyBreakdown: score.legitimacy.breakdown,
      risk: score.risk.points, riskBreakdown: score.risk.breakdown,
      signals: score.signals, missingEvidence: score.missingEvidence,
    },
  };
}

function analyzeLinks(html, pageUrl, { limit = 200 } = {}) {
  const raw = extractRawLinks(html, pageUrl);
  // Phase 11H: cohort pass — per-registrable counts feed flood/sanity
  // signals in the link score.
  const cohort = new Map();
  for (const l of raw) {
    let reg = '';
    try { reg = registrableDomain(canonicalHost(l.url)); } catch {}
    if (reg) cohort.set(reg, (cohort.get(reg) || 0) + 1);
  }
  const links = raw.slice(0, limit).map(l => {
    let reg = '';
    try { reg = registrableDomain(canonicalHost(l.url)); } catch {}
    const ctx = { ...(l.context || {}), kind: l.kind, cohortCount: cohort.get(reg) || 0 };
    return { ...classifyLink(l.url, pageUrl, ctx), rel: l.kind, _raw: l.url };
  });
  const byKind = {};
  for (const l of links) byKind[l.kind] = (byKind[l.kind] || 0) + 1;
  const hosterDomains = [...new Set(links.filter(l => l.kind === 'hoster').map(l => l.canonicalHost))];
  return { links, byKind, hosterDomains, truncated: raw.length > limit };
}

const EPISODE_PATTERNS = [
  { name: 'evad-resz-path', re: /\/\d+_evad\/\d+_resz\//i },
  { name: 'evad-resz-dot', re: /\/\d+\.evad\/\d+\.resz/i },
  { name: 'episodes-SxE', re: /\/episodes\/[^/]*-\d+x\d+\//i },
  { name: 'sE-path', re: /\/s\d+\/e\d+\b/i },
  { name: 'season-attrs', re: /data-(?:season|episode)/i },
  { name: 'evad-nav', re: /\/evad\/\d+/i },
  { name: 'SxExx-title', re: /\b\d{1,2}x\d{1,2}\b/ },
  { name: 'evad-epizod-text', re: /\d+\.\s*évad\s*\d+\.\s*rész/i },
];
const CHALLENGE_MARKERS = [
  { name: 'captcha', re: /captcha|g-recaptcha|h-captcha|turnstile/i },
  { name: 'cloudflare-challenge', re: /Just a moment|cf-challenge|_cf_chl/i },
  { name: 'login-wall', re: /(?:bejelentkezés|login|sign in)[^<]{0,40}(?:szükséges|required|kérjük)/i },
];

function analyzeSitePage(html, pageUrl) {
  const body = String(html || '');
  const a = analyzeLinks(body, pageUrl);
  const title = (body.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
  const episodeSignals = EPISODE_PATTERNS.filter(p => p.re.test(body)).map(p => p.name);
  const links = a.links;
  const internal = links.filter(l => l.kind === 'site-internal').length;
  const searchSignals = [];
  if (/action\s*=\s*["'][^"']*(?:search|keres)/i.test(body)) searchSignals.push('search-form-action');
  if (/<input[^>]+name\s*=\s*["'](?:s|search|q|keyword|keres|searchkeyword)["']/i.test(body)) searchSignals.push('search-input');
  if (/\/kereses\/|\/search\b|searchinput\.php|dooplay\/search|api\/search\.json/i.test(body)) searchSignals.push('search-endpoint-path');
  if (/livewire|wire:snapshot/i.test(body)) searchSignals.push('livewire-search');
  const paginationSignals = /[?&](?:page|oldal|paged)=|\bpageNumber\b|rel\s*=\s*["']next["']/i.test(body);
  const metadataSignals = [];
  if (/imdb\.com\/title\/tt\d+/i.test(body)) metadataSignals.push('imdb-tt-link');
  if (/property\s*=\s*["']og:title["']/i.test(body)) metadataSignals.push('og-title');
  if (/application\/ld\+json/i.test(body)) metadataSignals.push('json-ld');
  const langRowClaims = [];
  if (/magyar\s*szinkron/i.test(body)) langRowClaims.push('row:dub-claim-text');
  if (/magyar\s*felirat/i.test(body)) langRowClaims.push('row:subtitle-text (NOT dub proof)');
  const challenges = CHALLENGE_MARKERS.filter(c => c.re.test(body)).map(c => c.name);
  const distinctHosters = [...new Set(links.filter(l => l.kind === 'hoster').map(l => l.hosterId))];
  // Verdict ladder (structural only — NOT support proof)
  const structuralPoints =
    (internal >= 3 ? 1 : 0) + (episodeSignals.length ? 1 : 0) +
    (distinctHosters.length ? 1 : 0) + (searchSignals.length ? 1 : 0) + (metadataSignals.length ? 1 : 0);
  let verdict;
  if (challenges.length) verdict = 'stop-challenge';
  else if (/\.m3u8(\?|$)/i.test(pageUrl) || /\.mpd(\?|$)/i.test(pageUrl)) verdict = 'media-endpoint';
  else if (links.some(l => l.kind === 'hoster') && internal === 0 && episodeSignals.length === 0) verdict = 'hoster-or-embed-page';
  else if (structuralPoints >= 3 && distinctHosters.length >= 1) verdict = 'site-candidate';
  else if (structuralPoints >= 2) verdict = 'weak-site-signal';
  else verdict = 'insufficient (homepage/link alone never proves a site)';
  return {
    url: redactUrl(pageUrl), title: title.trim().slice(0, 160),
    bodyHash: bodyHash(body), bodyBytes: Buffer.byteLength(body),
    verdict, structuralPoints,
    internalLinks: internal, byKind: a.byKind,
    hosterLinks: links.filter(l => l.kind === 'hoster').map(({ _raw, ...rest }) => rest),
    siteLinks: links.filter(l => l.kind === 'site-internal' || l.kind === 'site-external').slice(0, 30).map(l => l.url),
    unknownExternalDomains: [...new Set(links.filter(l => l.kind === 'unknown').map(l => l.canonicalHost))].slice(0, 30),
    episodeSignals, searchSignals, paginationSignals: paginationSignals ? ['pagination-hint'] : [],
    metadataSignals, langRowClaims, challenges, distinctHosters,
  };
}

function analyzePlayerPage(html, pageUrl) {
  const body = String(html || '');
  const a = analyzeLinks(body, pageUrl);
  const mediaRefs = [];
  for (const m of body.matchAll(/https?:\/\/[^\s"'<>]+\.(?:m3u8|mp4|mpd)(?:\?[^\s"'<>]*)?/gi)) mediaRefs.push(m[0]);
  const patterns = [];
  if (mediaRefs.some(u => /\.m3u8/i.test(u))) patterns.push({ class: 'B', signal: 'inline .m3u8 refs', count: mediaRefs.filter(u => /\.m3u8/i.test(u)).length });
  if (mediaRefs.some(u => /\.mp4/i.test(u))) patterns.push({ class: 'A', signal: 'inline .mp4 refs', count: mediaRefs.filter(u => /\.mp4/i.test(u)).length });
  if (mediaRefs.some(u => /\.mpd/i.test(u))) patterns.push({ class: 'C', signal: 'inline .mpd refs (DASH: no prod handler)', count: mediaRefs.filter(u => /\.mpd/i.test(u)).length });
  const iframes = a.links.filter(l => l.rel === 'iframe');
  if (iframes.length) patterns.push({ class: 'D', signal: 'iframe embeds', count: iframes.length, hosters: [...new Set(iframes.map(l => l.hosterId).filter(Boolean))] });
  if (/eval\s*\(\s*function\s*\(p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e/.test(body)) patterns.push({ class: 'E', signal: 'Dean-Edwards packed script (static unpack only, never eval)' });
  if (/jwplayer|JWPlayer|setup\s*\(\s*\{[^}]*sources/i.test(body)) patterns.push({ class: 'E', signal: 'JWPlayer config' });
  if (/MDCore\.wurl|wurl\s*=/i.test(body)) patterns.push({ class: 'E', signal: 'MixDrop MDCore.wurl config' });
  if (/application\/json[^>]*>\s*\[|decodeVoe|\bhls\s*:\s*["'][A-Za-z0-9+/=]{20,}/i.test(body)) patterns.push({ class: 'E', signal: 'VOE-style JSON payload / classic hls field' });
  if (/\.m3u8/i.test(body) && /unpack|packer/i.test(body)) patterns.push({ class: 'E', signal: 'packed player with media refs inside' });
  const challenges = CHALLENGE_MARKERS.filter(c => c.re.test(body)).map(c => c.name);
  const hoster = classifyHosterUrl(pageUrl);
  return {
    url: redactUrl(pageUrl), bodyHash: bodyHash(body),
    hosterId: hoster.hosterId, hosterKind: hoster.kind,
    patterns, mediaRefShapes: mediaRefs.slice(0, 10).map(u => redactUrl(u)),
    iframeHosters: [...new Set(iframes.map(l => l.hosterId).filter(Boolean))],
    challenges,
    stop: challenges.length ? `challenge present (${challenges.join(',')}) — do not automate/bypass` : null,
    note: 'Patterns are CANDIDATES. An extractor spec may only be implemented from a reproducible public example (hoster-findings rules), never from a guessed pattern.',
  };
}

/**
 * Extraction specification (Agent D schema, research layer).
 * Describes how to investigate/implement — does NOT implement.
 */
function extractionSpec(hosterId, { evidenceRefs = [], steps = [], failureModes = [] } = {}) {
  const { getHoster } = require('./hosterRegistry');
  const h = getHoster(hosterId);
  return {
    hoster_id: hosterId,
    canonical_hoster: h ? { id: h.id, displayName: h.displayName, status: h.status, domains: h.domains, aliases: h.aliases, conflicts: h.conflicts } : null,
    category: h ? { methodClass: h.methodClass, extractor: h.extractor, decoder: h.decoder || null } : null,
    input: { url_patterns: h ? h.urlPatterns : [], api_endpoints: h ? (h.apiEndpoints || []) : [] },
    steps,
    token: h ? h.session : {},
    output: h ? { media: h.media } : {},
    failure_modes: failureModes,
    required_evidence: ['reproducible public player-page example (redacted shapes)', 'bogus-id control', 'manifest/header sample within caps', 'no signed URLs stored'],
    test_fixtures: ['known-good URL shape (offline)', 'bogus control', 'expired-token shape', 'challenge page -> stop'],
    evidence: evidenceRefs.concat(h ? h.evidence : []),
    safety: { static_decode_only: true, no_js_eval: true, no_captcha_bypass: true, no_drm_bypass: true, no_token_bruteforce: true },
    implemented_in_production: !!(h && h.extractor && h.extractor.module),
  };
}

module.exports = { extractRawLinks, classifyLink, analyzeLinks, analyzeSitePage, analyzePlayerPage, extractionSpec };
