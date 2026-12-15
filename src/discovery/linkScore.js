'use strict';
/**
 * Phase 11H: explainable two-axis link scoring (offline, URL + captured
 * page context only — no fetching, no MIME claims).
 *
 * Two separate axes, never collapsed into one number (mirrors the
 * site/hoster/relationship separation in score.js):
 *   legitimacy — evidence this is real episode media on a known hoster
 *   risk       — evidence it is ad / tracking / download-lure /
 *                redirector / decoy / lookalike
 * No single keyword or hostname substring decides a verdict: every
 * signal carries bounded points, signal groups are capped, and every
 * point records its evidence. Signals that could not be computed are
 * listed in missingEvidence instead of silently scoring zero.
 *
 * Hard safety invariants (private IPs, credentials, DNS) are NOT scored
 * here — they remain safeFetch/VOE-path vetoes, not judgement calls.
 */
const { classifyHosterUrl, HOSTERS, DOWNLOAD_ONLY } = require('./hosterRegistry');
const { canonicalHost, registrableDomain } = require('./canonical');
const { domainToUnicode } = require('node:url');

const SHORTENER_REGISTRABLES = new Set([
  'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'buff.ly', 'rb.gy',
  'is.gd', 'v.gd', 'ouo.io', 'adf.ly', 'shorte.st', 'bc.vc', 'rebrand.ly',
  'cutt.ly', 'qps.ru', 's.id',
]);
const AD_REGISTRABLES = new Set([
  'doubleclick.net', 'googlesyndication.com', 'a-ads.com', 'popads.net',
  'exoclick.com', 'propellerads.com', 'adsrvr.net', 'smartadserver.com',
  'amazon-adsystem.com', 'adsterra.com', 'onclickads.net',
]);
const TRACKING_REGISTRABLES = new Set([
  'googletagmanager.com', 'google-analytics.com', 'connect.facebook.net',
  'bat.bing.com', 'clarity.ms', 'scorecardresearch.com', 'hotjar.com',
]);
const NESTED_URL_PARAMS = new Set(['u', 'url', 'target', 'redirect', 'next', 'link', 'go', 'dest', 'destination', 'ref']);
const TRACKING_PARAMS = /^(gclid|fbclid|ttclid|clickid|utm_.*|msclkid)$/i;

// Common Cyrillic/Greek confusables folded to Latin for skeleton checks.
const CONFUSABLES = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y',
  'і': 'i', 'ј': 'j', 'һ': 'h', 'ԁ': 'd', 'ѕ': 's', 'ԛ': 'q', 'ԝ': 'w',
  'α': 'a', 'ε': 'e', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'ν': 'v', 'κ': 'k',
  'μ': 'u', 'ι': 'i', 'χ': 'x',
};
function skeletonOf(host) {
  let s = String(host || '');
  try { s = domainToUnicode(s); } catch {}
  s = s.normalize('NFKC').toLowerCase();
  s = s.replace(/[\u0300-\u036f]/g, '');
  s = [...s].map(ch => CONFUSABLES[ch] || ch).join('');
  return s;
}
function editDistance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    if (Math.min(...dp[i]) > max) return max + 1;
  }
  return dp[a.length][b.length];
}
const KNOWN_DOMAINS = (() => {
  const out = new Set();
  const add = (d) => {
    const s = String(d || '').toLowerCase().replace(/^\*\./, '').replace(/^\./, '').replace(/\.\*$/, '').replace(/\.$/, '');
    if (s && s.includes('.') && !s.includes('*')) out.add(s);
  };
  for (const h of HOSTERS) { (h.domains || []).forEach(add); (h.aliases || []).forEach(add); }
  DOWNLOAD_ONLY.forEach(add);
  AD_REGISTRABLES.forEach(add);
  TRACKING_REGISTRABLES.forEach(add);
  return [...out];
})();

function tokensOf(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function scoreLink(rawUrl, pageUrl, context = {}) {
  const signals = [];
  const missingEvidence = ['mime (offline phase)', 'redirect-chain (not followed)'];
  if (context.anchorText === undefined) missingEvidence.push('anchor-text');
  if (context.cohortCount === undefined) missingEvidence.push('cohort');
  if (context.snippet === undefined) missingEvidence.push('dom-context');

  let u = null;
  try { u = new URL(rawUrl.startsWith('//') ? 'https:' + rawUrl : rawUrl); } catch {}
  if (!u) {
    return {
      legitimacy: { points: 0, breakdown: [] }, risk: { points: 0, breakdown: [] },
      signals, missingEvidence: missingEvidence.concat(['parsed-url']),
    };
  }
  const host = canonicalHost(u.href);
  const registrable = registrableDomain(host);
  const labels = host.split('.').filter(Boolean);
  const hostTokens = labels.flatMap(l => tokensOf(l));
  const pathTokens = tokensOf(u.pathname);
  const lastSegment = String(u.pathname || '').split('/').filter(Boolean).pop() || '';
  const lastTokens = tokensOf(lastSegment);
  const snippet = String(context.snippet || '');
  const snippetTokens = tokensOf(snippet);
  const anchorText = String(context.anchorText || '');
  const anchorTokens = tokensOf(anchorText);
  const hoster = classifyHosterUrl(rawUrl);
  const rawLower = String(rawUrl || '').toLowerCase();

  const groupSum = { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0, G: 0 };
  const GROUP_CAPS = { A: 30, B: 35, C: 30, D: 25, E: 30, F: 25, G: 15 };
  const legit = [];
  const risk = [];
  const addL = (id, points, evidence) => { legit.push({ id, points, evidence }); signals.push({ axis: 'legitimacy', id, points, evidence }); };
  const addR = (group, id, points, evidence) => {
    const room = GROUP_CAPS[group] - groupSum[group];
    if (room <= 0) return;
    const p = Math.min(points, room);
    groupSum[group] += p;
    risk.push({ id, points: p, evidence });
    signals.push({ axis: 'risk', id, points: p, evidence });
  };

  // ---- Legitimacy ----
  if (hoster.kind === 'hoster' && String(hoster.via || '').includes('substring_legacy')) {
    addL('legacy-substring-host', 5, `registry match via legacy substring (${hoster.hosterId})`);
  } else if (hoster.kind === 'hoster') {
    addL('exact-registry-host', 25, `hostname matches registry (${hoster.hosterId})`);
  }
  let pathDec = u.pathname || '';
  try { pathDec = decodeURIComponent(pathDec); } catch {}
  const properMediaPath = /\.(mp4|m3u8|mpd)$/i.test(pathDec);
  if (properMediaPath) addL('media-pathname', 10, 'pathname ends .mp4/.m3u8/.mpd');
  if (pathTokens.some(t => ['master', 'index', 'playlist', 'hls'].includes(t))) addL('media-path-token', 3, 'master/index/playlist token in path');
  if (/jwplayer|video-container|data-type/i.test(snippet) || /\bplayer\b/i.test(snippet)) addL('player-context', 15, 'player container/config context');
  if (context.kind === 'iframe' && !context.hidden) addL('iframe-visible', 5, 'iframe without hidden markers');
  if (context.cohortCount !== undefined && context.cohortCount >= 1 && context.cohortCount <= 5) addL('cohort-sanity', 5, `${context.cohortCount} link(s) from this registrable on page`);

  // ---- Risk A: known-bad identity ----
  if (AD_REGISTRABLES.has(registrable)) addR('A', 'known-ad-registrable', 30, `registrable ${registrable} is a known ad network`);
  if (TRACKING_REGISTRABLES.has(registrable)) addR('A', 'known-tracking-registrable', 30, `registrable ${registrable} is a known tracking network`);
  const adLabelTokens = hostTokens.filter(t => ['ads', 'adserver', 'popunder', 'sponsor', 'banner'].includes(t));
  if (adLabelTokens.length) addR('A', 'host-ad-token', Math.min(15, adLabelTokens.length * 10), `host label token(s): ${[...new Set(adLabelTokens)].join(',')}`);

  // ---- Risk B: redirector ----
  if (SHORTENER_REGISTRABLES.has(registrable)) addR('B', 'known-shortener', 25, `registrable ${registrable} is a known shortener`);
  for (const [k, v] of u.searchParams.entries()) {
    if (!NESTED_URL_PARAMS.has(k.toLowerCase())) continue;
    let inner = null;
    try { inner = new URL(decodeURIComponent(v)); } catch {}
    if (inner && /^https?:$/.test(inner.protocol)) {
      const innerReg = registrableDomain(canonicalHost(inner.href));
      if (innerReg !== registrable) {
        addR('B', 'nested-url-param', 15, `param ${k} nests absolute URL on ${innerReg}`);
        break;
      }
    }
  }
  const pathSegs = String(u.pathname || '').split('/').filter(Boolean);
  if (pathSegs.length === 1 && pathSegs[0].length >= 4 && pathSegs[0].length <= 12 && !pathDec.includes('.')) {
    addR('B', 'short-opaque-path', 8, 'single short opaque path segment');
  }

  // ---- Risk C: download-lure context ----
  if (anchorTokens.some(t => ['download', 'letoltes', 'letolt', 'downloadnow', 'free'].includes(t))) {
    addR('C', 'anchor-download', 15, 'anchor text is a download imperative');
  }
  if (context.downloadAttr || context.dataLinkType === 'download' || snippetTokens.some(t => t === 'download' && /btn|button/i.test(snippet))) {
    addR('C', 'download-attr', 15, 'download attribute / data-link-type=download / download button');
  }
  if (hostTokens.includes('download') || hostTokens.includes('dl')) {
    addR('C', 'host-download-token', 8, 'host label token download/dl');
  }
  if (pathTokens.some(t => ['download', 'get', 'free'].includes(t))) {
    addR('C', 'path-download-token', 8, 'download/get/free token in path');
  }

  // ---- Risk D: filename / shape abuse ----
  if (lastTokens.some(t => ['promo', 'trailer', 'sample', 'teaser', 'ad', 'spot'].includes(t))) {
    addR('D', 'promo-filename', 15, 'promo/trailer/sample token in filename');
  }
  if (!properMediaPath && /\.(mp4|m3u8|mpd)(\?|#|$)/i.test(rawLower)) {
    addR('D', 'query-only-extension', 10, 'media extension present only outside pathname');
  }

  // ---- Risk E: DOM / cohort abuse ----
  if (context.hidden) addR('E', 'hidden-iframe', 20, 'hidden/zero-size iframe markers');
  if (snippetTokens.some(t => ['ads', 'sponsor', 'banner', 'popup', 'popunder'].includes(t)) && /class|id/i.test(snippet)) {
    addR('E', 'ad-slot-ancestor', 15, 'ad-slot ancestor/class context');
  }
  if (context.cohortCount !== undefined) {
    if (context.cohortCount > 50) addR('E', 'flood-cohort', 20, `${context.cohortCount} links from this registrable on page`);
    else if (context.cohortCount > 20) addR('E', 'flood-cohort', 10, `${context.cohortCount} links from this registrable on page`);
  }

  // ---- Risk F: identity spoofing ----
  if (labels.some(l => l.startsWith('xn--'))) addR('F', 'punycode-host', 10, 'punycode label present');
  {
    const sk = skeletonOf(host);
    const asciiFold = host.normalize('NFKC').toLowerCase();
    if (sk !== asciiFold) {
      // Exact skeleton match to a known domain (host itself is the
      // punycode/unicode form, never the ASCII domain) is the strongest
      // lookalike case; edit distance <=2 covers near misses.
      const hit = KNOWN_DOMAINS.find(d => d === sk || editDistance(sk, d) <= 2);
      if (hit) addR('F', 'idn-lookalike', 25, `skeleton matches/near ${hit} but host is not that ASCII domain`);
    }
  }
  if (u.username || u.password || (u.port && !((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')))) {
    addR('F', 'userinfo-or-odd-port', 10, 'URL userinfo or non-default port');
  }

  // ---- Risk G: tracking dress ----
  let tp = 0;
  for (const k of u.searchParams.keys()) if (TRACKING_PARAMS.test(k)) tp++;
  if (tp) addR('G', 'tracking-params', Math.min(15, tp * 5), `${tp} tracking param(s)`);

  return {
    legitimacy: { points: legit.reduce((s, x) => s + x.points, 0), breakdown: legit },
    risk: { points: risk.reduce((s, x) => s + x.points, 0), breakdown: risk },
    signals, missingEvidence,
  };
}
module.exports = { scoreLink, SHORTENER_REGISTRABLES, AD_REGISTRABLES, TRACKING_REGISTRABLES, skeletonOf, tokensOf };
