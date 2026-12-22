'use strict';
/**
 * Phase 11I (2E): shared parsed-hostname matching for production embed
 * dispatch. Replaces whole-URL substring predicates, which let a
 * trusted-looking name in path/query/fragment/userinfo — or a suffix
 * host like `voe.sx.attacker.example` / `notvidea.hu` — dispatch to a
 * trusted extractor. All predicates operate on the PARSED hostname:
 *
 *   regIs(P, 'videa.hu')  — host is that registrable domain or a subdomain
 *   segIs(P, 'voe')       — registrable second-level label equals name (any TLD)
 *   segHas(P, 'wolf')     — registrable SLD contains word (VOE mirrors only)
 *
 * registrableDomain mirrors src/discovery/canonical.js (last-two-labels
 * + the same small second-level suffix set) — adequate for the TLDs in
 * evidenced use; it is NOT a full public-suffix list.
 */

const SECOND_LEVEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'com.au', 'net.au', 'co.jp', 'com.br', 'co.nz',
  // Phase 13 (adversarial A3): common second-level suffixes whose
  // absence made segIs routing fail closed-dead (SLD computed as
  // "co"/"com") and inverted hostgate checks on such hosts.
  'co.in', 'com.cn', 'co.kr', 'com.tw', 'co.za', 'com.mx', 'co.il',
  'com.sg', 'com.hk', 'co.id', 'com.pl', 'com.tr', 'com.ar', 'com.co',
]);

function registrableOf(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h || /^[0-9.]+$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  const lastTwo = parts.slice(-2).join('.');
  if (SECOND_LEVEL_SUFFIXES.has(lastTwo)) return parts.slice(-3).join('.');
  return lastTwo;
}

function parseEmbedUrl(rawUrl) {
  let s = String(rawUrl || '').trim();
  if (s.startsWith('//')) s = 'https:' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  const registrable = registrableOf(host);
  const labels = host.split('.').filter(Boolean);
  const defaultPort = u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : null;
  return {
    u,
    host,
    registrable,
    sld: urlSld(registrable),
    labels,
    pathname: u.pathname || '',
    hasCreds: !!(u.username || u.password),
    hasNonDefaultPort: !!u.port && u.port !== defaultPort,
    isAsciiHost: /^[a-z0-9.-]+$/.test(host),
  };
}
function urlSld(registrable) {
  const parts = String(registrable || '').split('.').filter(Boolean);
  // For 3-label registrables (co.uk style) the SLD is the label before the suffix.
  if (parts.length >= 3 && SECOND_LEVEL_SUFFIXES.has(parts.slice(-2).join('.'))) return parts[parts.length - 3];
  return parts[0] || '';
}

function regIs(P, reg) {
  if (!P) return false;
  return P.host === reg || P.host.endsWith('.' + reg);
}
function segIs(P, sld) {
  if (!P) return false;
  return P.sld === sld;
}
function segHas(P, word) {
  if (!P) return false;
  return P.sld.includes(word);
}

/**
 * Hard gate for trusted-hoster dispatch: ASCII hostname, no URL
 * credentials, no non-default port. Direct-media pathname passthrough
 * is intentionally NOT gated by this (except credentials, checked by
 * callers at the top level).
 */
function hosterGate(P) {
  return !!P && P.isAsciiHost && !P.hasCreds && !P.hasNonDefaultPort;
}

/** VOE mirror words (transitional Tier-2, hostname-scoped SLD contains).
 * Phase II plan: replace with journaled exact registrables, then delete. */
const VOE_MIRROR_WORDS = [
  'shanelocaldog', 'walterprettytheir', 'yodelswart', 'launchreliant',
  'diananatureforeign', 'jilliandeborah', 'reputationsicklyheavily',
  'tupacpreston', 'cloudwindow', 'ugc-cdn', 'eunice', 'generousdiscipline',
  'audaciouscarpenter', 'fractional', 'timely', 'fidget', 'wolf', 'leona',
  'stephanie', 'donald', 'mikayla', 'greys',
];
const net = require('node:net');
const { isProhibitedIp, isLoopbackHost } = require('./safeFetch'); // safeFetch does not import hostMatch (no cycle)

/** Phase 15 (F3b): strict VOE-family test on the PARSED registrable
 *  domain — SLD exactly 'voe' or starting 'voe-'. Replaces the old
 *  substring regex /(^|\.)voe\./ which accepted voe as any interior
 *  label (sub.voe.attacker.example, voe.127001.example). */
function voeFamilyHost(host) {
  const reg = registrableOf(String(host || '').toLowerCase());
  const sld = String(reg.split('.')[0] || '').toLowerCase();
  return sld === 'voe' || sld.startsWith('voe-');
}
/** Established VOE mirror hosts (exact registrable only, never wildcards).
 *  susanexpectcare.com was already established in-tree. brittanytotalunder.com
 *  (voe.sx JS-redirect target) and arianathankspecial.com (susanexpectcare
 *  HTTP-redirect target) were live-verified 2026-12-22: deterministic per
 *  slug, serving the canonical VOE payload whose file_code matches the
 *  requested slug (enforced at emission in hosters.js/crypto_decoders.js).
 *  Unknown rotating mirrors stay blocked. */
const VOE_ESTABLISHED_MIRROR_HOSTS = new Set([
  'susanexpectcare.com', 'brittanytotalunder.com', 'arianathankspecial.com'
]);
/** Phase 15 (F3b): redirect-hop policy — same host, an established
 *  mirror, or a strict VOE-family registrable. */
function voeHopAllowed(host, sameHost) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (VOE_ESTABLISHED_MIRROR_HOSTS.has(h)) return true;
  if (sameHost && h === String(sameHost).toLowerCase().replace(/\.$/, '')) return true;
  return voeFamilyHost(h);
}
/** Phase 15 (F1): payload-URL emission gate shared by both VOE paths.
 *  http/https, no credentials, default port only, no loopback/private
 *  literal hosts. Applied BEFORE any probe fetch. */
function isEmittablePayloadUrl(u) {
  try {
    const p = new URL(u);
    if (p.protocol !== 'https:' && p.protocol !== 'http:') return false;
    if (p.username || p.password) return false;
    if (p.port && p.port !== '443' && p.port !== '80') return false;
    const h = p.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h || isLoopbackHost(h) || h.endsWith('.local') || h.endsWith('.localhost')) return false;
    if (net.isIP(h) && isProhibitedIp(h)) return false;
    return true;
  } catch { return false; }
}
/** Phase 15 (F2): any punycode label present (IDN hostname). Generic
 *  acceptance rejects these outright (fail-closed): confusable folding
 *  is not a trust basis, and trusted adapters match ASCII SLDs anyway. */
function hasPunycodeLabel(host) {
  return String(host || '').toLowerCase().split('.').some(l => l.startsWith('xn--'));
}

function isVoeCandidateHost(P) {
  if (!hosterGate(P)) return false;
  if (segIs(P, 'voe') || P.sld.startsWith('voe-') || [...VOE_ESTABLISHED_MIRROR_HOSTS].some(m => regIs(P, m))) return true;
  return VOE_MIRROR_WORDS.some(w => segHas(P, w));
}

module.exports = {
  parseEmbedUrl, registrableOf, regIs, segIs, segHas, hosterGate,
  isVoeCandidateHost, VOE_MIRROR_WORDS,
  voeFamilyHost, voeHopAllowed, VOE_ESTABLISHED_MIRROR_HOSTS, isEmittablePayloadUrl, hasPunycodeLabel,
};
