'use strict';
/**
 * Phase 11 discovery: URL/domain canonicalization + evidence redaction.
 * Pure/offline. Journal rule (hoster-findings.md): never store signed
 * URLs, tokens, cookies — store shapes only. `redactUrl` therefore
 * keeps param NAMES and drops values of token-shaped keys.
 */
const crypto = require('node:crypto');

const SECOND_LEVEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'com.au', 'net.au', 'co.jp', 'com.br', 'co.nz'
]);
const SENSITIVE_PARAMS = /^(token|md5|hash|signature|sig|auth|key|password|passwd|secret|session|cookie|access_token|refresh_token|api[-_]?key|x-signature|lk3s)$/i;
const EXPIRY_PARAMS = /^(expires|exp|expiry|x-expires|expire)$/i;

function safeUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (s.startsWith('//')) s = 'https:' + s;
  try { return new URL(s); } catch { return null; }
}

/** Lowercase host, strip leading www. and trailing dot. */
function canonicalHost(raw) {
  const u = typeof raw === 'string' && /^https?:/i.test(raw) ? safeUrl(raw) : null;
  let host = u ? u.hostname : String(raw || '').toLowerCase();
  host = host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  return host;
}

/** Last-two-labels registrable domain (three for known 2nd-level suffixes). */
function registrableDomain(host) {
  const h = canonicalHost(host).split(':')[0];
  if (!h || /^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h; // bare IPv4 / empty
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  const lastTwo = parts.slice(-2).join('.');
  if (SECOND_LEVEL_SUFFIXES.has(lastTwo)) return parts.slice(-3).join('.');
  return lastTwo;
}

/**
 * Canonical form for dedupe: https-normalized scheme, canonical host,
 * default port dropped, fragment dropped, trailing-slash path kept,
 * query param ORDER sorted by name (values untouched — dedupe only,
 * never persist sensitive values; see redactUrl for storage).
 */
function canonicalUrl(raw) {
  const u = safeUrl(raw);
  if (!u) return null;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = canonicalHost(u.href);
  const port = u.port && !((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) ? `:${u.port}` : '';
  const params = [...u.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const qs = params.length ? '?' + params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : '';
  return `${u.protocol}//${host}${port}${u.pathname || '/'}${qs}`;
}

/** Storage-safe URL shape: sensitive VALUES replaced, expiry kept as name only. */
function redactUrl(raw) {
  const u = safeUrl(raw);
  if (!u) return null;
  const host = canonicalHost(u.href);
  const parts = [];
  const seen = new Set();
  for (const [k, v] of u.searchParams.entries()) {
    if (seen.has(k)) continue;
    seen.add(k);
    if (SENSITIVE_PARAMS.test(k) || EXPIRY_PARAMS.test(k)) parts.push(`${k}=[redacted]`);
    else if (v.length > 80) parts.push(`${k}=[redacted-long]`);
    else parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  const port = u.port && !((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) ? `:${u.port}` : '';
  return `${u.protocol}//${host}${port}${u.pathname || '/'}${parts.length ? '?' + parts.join('&') : ''}`;
}

/** Expiry shape only: which expiry-ish params exist + parsed epoch if plausible. Never the token. */
function expiryShape(raw) {
  const u = safeUrl(raw);
  if (!u) return { params: [], expiresAt: null };
  const params = [];
  let expiresAt = null;
  for (const k of u.searchParams.keys()) {
    if (EXPIRY_PARAMS.test(k) && !params.includes(k)) params.push(k);
  }
  for (const k of ['expires', 'exp', 'expiry', 'x-expires', 'expire']) {
    const v = u.searchParams.get(k);
    if (v === null) continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      // seconds (10 digits) vs milliseconds (13 digits)
      expiresAt = n > 1e11 ? n : n * 1000;
      break;
    }
  }
  const hasToken = [...u.searchParams.keys()].some(k => SENSITIVE_PARAMS.test(k));
  return { params, expiresAt, hasTokenShape: hasToken };
}

function bodyHash(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

module.exports = { safeUrl, canonicalHost, registrableDomain, canonicalUrl, redactUrl, expiryShape, bodyHash, SENSITIVE_PARAMS, EXPIRY_PARAMS };
