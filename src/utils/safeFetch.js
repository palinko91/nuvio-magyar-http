'use strict';
/**
 * Phase 11F: shared safe outbound request boundary.
 *
 * Genuine DNS pinning: the hostname is resolved ONCE (all A/AAAA via
 * dns.lookup), every returned address is validated, and the TCP/TLS
 * connection is opened to the validated IP string directly while SNI
 * (`servername`) and the HTTP `Host` header keep the original hostname,
 * so certificate verification still binds to the hostname the caller
 * asked for. The HTTP client never re-resolves independently (no TOCTOU
 * gap between validation and connect). If pinning cannot be performed,
 * the request fails closed.
 *
 * Redirects are manual: every hop is re-parsed, re-validated, and
 * re-resolved before another request is made. HTTPS only by default;
 * plain HTTP requires an explicit per-call `allowHttp` (provider-specific
 * exception) or the test-only `allowLoopbackHttp` seam. Caller-supplied
 * Authorization/Cookie/IP-identity/Host headers are never forwarded.
 *
 * Transport and resolver are injectable for offline tests; production
 * defaults use node:https/http with certificate validation on.
 */
const https = require('node:https');
const http = require('node:http');
const dns = require('node:dns');
const net = require('node:net');
const { Readable } = require('node:stream');
const { combineSignal, remainingMs } = require('./deadline');

class SafeFetchError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---------- IP prohibition ----------

function ipv4ToInt(ip) {
  const p = String(ip).split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const part of p) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function inCidr(n, base, bits) {
  if (n === null) return false;
  const shift = 32 - bits;
  return (n >>> shift) === (ipv4ToInt(base) >>> shift);
}

const PROHIBITED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.51.100.0', 24], ['198.18.0.0', 15],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
];

/** Embedded IPv4 for ::ffff:a.b.c.d and ::ffff:xxxx:xxxx forms. */
function ipv4MappedV4(host) {
  const h = String(host || '').toLowerCase();
  let m = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (m) return m[1];
  m = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (m) {
    const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

function isProhibitedIp(ip) {
  const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return true;
  const mapped = ipv4MappedV4(raw);
  if (mapped) return isProhibitedIp(mapped);
  if (net.isIPv4(raw)) {
    const n = ipv4ToInt(raw);
    return PROHIBITED_V4.some(([base, bits]) => inCidr(n, base, bits));
  }
  if (net.isIPv6(raw)) {
    const h = raw.replace(/^0+:/, ':');
    if (h === '::' || h === '::1') return true;
    if (/^64:ff9b:/.test(h)) {
      // NAT64 well-known prefix embeds an IPv4 in the last 32 bits.
      const groups = h.split(':');
      const last2 = groups.slice(-2);
      if (last2.length === 2 && /^[0-9a-f]{1,4}$/.test(last2[0]) && /^[0-9a-f]{1,4}$/.test(last2[1])) {
        const hi = parseInt(last2[0], 16), lo = parseInt(last2[1], 16);
        return isProhibitedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
      }
      return true;
    }
    const first = parseInt(h.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (h.startsWith('2001:db8:') || h === '2001:db8') return true; // documentation
    if (h.startsWith('100:') && h.split(':')[1] === '0') return true; // 100::/64 discard (approx: 100:0::/64 shape)
    return false;
  }
  return true; // unparseable treated as prohibited (fail closed)
}

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\./.test(h);
}

// ---------- URL validation ----------

function validateSafeUrl(rawUrl, baseUrl, opts = {}) {
  const { allowHttp = false, allowLoopbackHttp = false, allowedHosts = null } = opts;
  let u;
  try { u = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl); }
  catch { throw new SafeFetchError('invalid-url', `unparseable URL: ${String(rawUrl).slice(0, 80)}`); }
  const isLoopback = isLoopbackHost(u.hostname);
  if (allowLoopbackHttp && isLoopback) {
    // Test seam only: explicit loopback HTTP, any port. Never production default.
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new SafeFetchError('scheme', `unsupported scheme ${u.protocol}`);
    if (u.username || u.password) throw new SafeFetchError('credentials', 'URL credentials are rejected');
    return u;
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) {
    throw new SafeFetchError('scheme', `scheme ${u.protocol} not allowed (https required)`);
  }
  if (u.username || u.password) throw new SafeFetchError('credentials', 'URL credentials are rejected');
  const defaultPort = u.protocol === 'https:' ? '443' : '80';
  if (u.port && u.port !== defaultPort) throw new SafeFetchError('port', `non-default port ${u.port} rejected`);
  let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) throw new SafeFetchError('invalid-url', 'empty hostname');
  if (!net.isIP(host) && !/^[a-z0-9.-]+$/.test(host)) throw new SafeFetchError('invalid-url', `malformed hostname: ${host}`);
  if (!net.isIP(host) && (host.startsWith('.') || host.includes('..') || host.startsWith('-') || host.endsWith('-'))) {
    throw new SafeFetchError('invalid-url', `malformed hostname: ${host}`);
  }
  if (allowedHosts && allowedHosts.length) {
    const ok = allowedHosts.some(a => {
      const ah = String(a).toLowerCase().replace(/\.$/, '');
      return host === ah || host.endsWith('.' + ah);
    });
    if (!ok) throw new SafeFetchError('host-not-allowed', `host ${host} not in allowlist`);
  }
  if (net.isIP(host) && isProhibitedIp(host)) {
    throw new SafeFetchError('prohibited-ip', `literal destination ${host} is prohibited`);
  }
  return u;
}

// ---------- DNS ----------

function defaultDnsLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new SafeFetchError('aborted', 'aborted before DNS resolution'));
  return Promise.race([
    promise,
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(new SafeFetchError('aborted', 'aborted during DNS resolution')), { once: true })),
  ]);
}

async function resolveValidated(hostname, { dnsLookup = defaultDnsLookup, signal = null, allowLoopbackHttp = false } = {}) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (net.isIP(host)) {
    if (!allowLoopbackHttp && isProhibitedIp(host)) throw new SafeFetchError('prohibited-ip', `literal IP ${host} is prohibited`);
    return [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  }
  // Phase 11J: an explicitly injected resolver (offline fixtures) is
  // honored even for loopback hosts so multi-address/IPv6 fallback can
  // be exercised against real sockets; the default resolver keeps the
  // historical fixed-127.0.0.1 shortcut.
  if (allowLoopbackHttp && isLoopbackHost(host) && dnsLookup === defaultDnsLookup) return [{ address: '127.0.0.1', family: 4 }];
  let addrs;
  try { addrs = await withAbort(Promise.resolve().then(() => dnsLookup(host)), signal); }
  catch (e) {
    if (e instanceof SafeFetchError) throw e;
    throw new SafeFetchError('dns-failed', `DNS resolution failed for ${host}: ${e && e.message}`);
  }
  if (!Array.isArray(addrs) || !addrs.length) throw new SafeFetchError('dns-failed', `no DNS addresses for ${host}`);
  for (const a of addrs) {
    // Phase 11J: the test-only loopback seam also permits loopback
    // ANSWERS from an injected resolver (real-TLS fixtures on
    // 127.0.0.0/8 / ::1). Production default (allowLoopbackHttp=false)
    // is unchanged: any prohibited answer still fails closed.
    const loopbackAnswer = allowLoopbackHttp && a && a.address
      && (a.address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a.address));
    if (!a || !a.address || (!loopbackAnswer && isProhibitedIp(a.address))) {
      throw new SafeFetchError('dns-prohibited', `DNS for ${host} returned prohibited address ${a && a.address}`);
    }
  }
  return addrs;
}

// ---------- Ordered-address fallback (Phase 11I, Agent A design) ----------

const CONNECT_ATTEMPT_TIMEOUT_MS = 3000;

/** Dedupe validated answers; IPv4 first (stable resolver order within
 * family) — mirrors the custom-client fallback policy codebase-wide. */
function orderValidatedAddresses(addrs) {
  const seen = new Set();
  const v4 = [], rest = [];
  for (const a of addrs || []) {
    if (!a || !a.address) continue;
    const k = `${a.family}:${a.address}`;
    if (seen.has(k)) continue;
    seen.add(k);
    (a.family === 4 ? v4 : rest).push(a);
  }
  return [...v4, ...rest];
}

const CERT_ERROR_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_HOSTNAME_VERIFICATION_FAILED',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED',
]);
function isCertificateError(e) {
  if (!e) return false;
  if (e.code && CERT_ERROR_CODES.has(e.code)) return true;
  return /self-signed certificate|unable to verify the first certificate|certificate has expired|does not match certificate's alt names|hostname\/ip does not match|certificate is not trusted/i.test(String(e.message || ''));
}

const RETRYABLE_CONNECT_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ESERVFAIL', 'EAI_FAIL']);
const RETRYABLE_PRE_RESPONSE_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ERR_SOCKET_CLOSED', 'ERR_TLS_HANDSHAKE_TIMEOUT']);

/**
 * Only ever called on transport() rejection (provably before response
 * headers). Certificate failures are never retried to another address
 * (authentication binding is fail-closed). POST retries only the
 * connect-phase set (request provably undelivered); GET/HEAD may also
 * retry reset/timeout-class errors. Unknown errors are not retried.
 */
function isRetryablePreResponseError(e, method) {
  if (!e || isCertificateError(e)) return false;
  if (e.code && RETRYABLE_CONNECT_CODES.has(e.code)) return true;
  if (method === 'POST') return false;
  if (e.attemptTimeout) return true;
  if (e.code && RETRYABLE_PRE_RESPONSE_CODES.has(e.code)) return true;
  return /socket hang up/i.test(String(e.message || ''));
}

/** Race a transport attempt against its attempt signal. On attempt
 * timeout the attempt rejects tagged `attemptTimeout`; a late-resolving
 * transport result is destroyed so no socket/stream leaks. */
function withAttemptSignal(promise, attemptSignal, totalSignal) {
  const p = Promise.resolve(promise);
  if (!attemptSignal) return p;
  if (attemptSignal.aborted) {
    p.then(r => { try { r && r.destroy && r.destroy(); } catch {} }, () => {});
    const e = new Error('connect attempt aborted');
    e.code = 'ETIMEDOUT'; e.attemptTimeout = true;
    return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      p.then(r => { try { r && r.destroy && r.destroy(); } catch {} }, () => {});
      const e = new Error(totalSignal && totalSignal.aborted ? 'request deadline exceeded' : 'connect attempt timeout');
      e.code = 'ETIMEDOUT'; e.attemptTimeout = true;
      reject(e);
    };
    attemptSignal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { try { attemptSignal.removeEventListener('abort', onAbort); } catch {} };
    p.then(
      (v) => { if (!settled) { settled = true; cleanup(); resolve(v); } },
      (e) => { if (!settled) { settled = true; cleanup(); reject(e); } },
    );
  });
}

// ---------- Transport (pinned) ----------

// Phase 11S: single source of truth for Content-Length handling in
// both pinned and legacy transports. Actual byte length of the body
// as written (Buffer.byteLength handles string->UTF8 and Buffer);
// a correct caller value is preserved (original key case kept),
// a wrong one is repaired, duplicates collapsed. No body -> headers
// unchanged. Empty string/Buffer -> '0'.
function headersWithContentLength(headers, body) {
  if (body == null) return headers;
  const actual = String(Buffer.byteLength(body));
  const out = {};
  let has = false;
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === 'content-length') {
      if (!has) { out[k] = String(v) === actual ? v : actual; has = true; }
    } else {
      out[k] = v;
    }
  }
  if (!has) out['Content-Length'] = actual;
  return out;
}

function defaultTransport({ ip, family, port, servername, hostHeader, path, method, headers, body, timeoutMs, useTls, signal, attemptTimeoutMs, tlsOptions }) {
  const socketTimeoutMs = Number.isFinite(attemptTimeoutMs) ? attemptTimeoutMs : timeoutMs;
  return new Promise((resolve, reject) => {
    const lib = useTls ? https : http;
    // Phase 11R/S: strict servers (e.g. katalog.estranky.cz) reject
    // chunked POST bodies with 411 — always send a correct
    // Content-Length for bodies (undici fetch did this implicitly).
    const sendHeaders = headersWithContentLength(headers, body);
    const reqOpts = {
      hostname: ip, family, port, path, method, headers: sendHeaders,
      servername: useTls ? servername : undefined,
      timeout: socketTimeoutMs,
    };
    if (useTls) {
      // Phase 11J: verification is explicit (was Node's implicit default,
      // identical semantics). The optional tlsOptions seam ({ ca })
      // exists so offline fixtures can inject a
      // test CA; production passes none. The seam accepts { ca } only —
      // verification cannot be turned off through it.
      reqOpts.rejectUnauthorized = true;
      if (tlsOptions && tlsOptions.ca) reqOpts.ca = tlsOptions.ca;
    }
    let onAbort = null;
    const req = lib.request(reqOpts, (res) => {
      // Headers received: the per-attempt budget is spent. Detach the
      // attempt abort listener and clear the socket idle timer — the
      // body phase is governed by the total deadline via readBodyCapped.
      if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} onAbort = null; }
      try { req.setTimeout(0); } catch {}
      resolve({
        status: res.statusCode,
        headers: res.headers,
        stream: res,
        destroy: () => { try { res.destroy(); } catch {} },
      });
    });
    req.on('error', reject);
    // Phase 11H: wire the combined deadline signal into the socket so
    // abort/timeout during connect/header-wait settles promptly (the
    // caller signal previously only reached the transport unused).
    if (signal) {
      onAbort = () => { try { req.destroy(new Error('request aborted')); } catch {} };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => { if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} onAbort = null; } });
    }
    req.setTimeout(socketTimeoutMs, () => { try { req.destroy(new Error('request timeout')); } catch {} });
    if (body) req.write(body);
    req.end();
  });
}

const FORBIDDEN_FORWARD_HEADERS = /^(authorization|cookie|host|x-forwarded-for|x-real-ip|client-ip|forwarded|true-client-ip|cf-connecting-ip)$/i;

function cleanHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (FORBIDDEN_FORWARD_HEADERS.test(k)) continue;
    out[k] = v;
  }
  return out;
}

async function readBodyCapped(stream, maxBytes, signal, destroyFn, prefixBytes = null) {
  const chunks = [];
  let total = 0;
  const onAbort = () => { try { destroyFn && destroyFn(); } catch {} if (stream && typeof stream.destroy === 'function') stream.destroy(); };
  if (signal) {
    if (signal.aborted) { onAbort(); throw new SafeFetchError('aborted', 'aborted before response body'); }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    for await (const chunk of stream) {
      if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted during response streaming');
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      // Phase 11P: prefix mode — return at most prefixBytes and
      // destroy the stream instead of throwing oversize (pinned
      // transport, bounded read; used by the MP4 signature probe).
      if (prefixBytes != null && total + buf.length >= prefixBytes) {
        const keep = Math.max(0, prefixBytes - total);
        if (keep > 0) chunks.push(buf.subarray(0, keep));
        total += keep;
        onAbort();
        break;
      }
      total += buf.length;
      if (total > maxBytes) {
        onAbort();
        throw new SafeFetchError('oversize', `response exceeded ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
  } catch (e) {
    if (e instanceof SafeFetchError) throw e;
    if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted during response streaming');
    throw e;
  } finally {
    // A stream destroyed by our abort handler can end the async
    // iterator cleanly with partial chunks — never return those.
    if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted during response streaming');
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
  }
  return Buffer.concat(chunks);
}

function createSafeFetcher(deps = {}) {
  const dnsLookup = deps.dnsLookup || defaultDnsLookup;
  // Phase 11J: deps.tls = { ca } is threaded into the default pinned
  // transport only (offline test fixtures); production passes nothing.
  const transport = deps.transport || ((args) => defaultTransport({ ...args, tlsOptions: deps.tls }));
  const defaults = deps.defaults || {};
  // Test seam (deterministic timing): per-attempt connect cap.
  const connectAttemptTimeoutMs = Number.isFinite(deps.connectAttemptTimeoutMs) && deps.connectAttemptTimeoutMs > 0
    ? deps.connectAttemptTimeoutMs : CONNECT_ATTEMPT_TIMEOUT_MS;

  async function safeFetch(rawUrl, opts = {}) {
    const merged = { ...defaults, ...opts };
    const {
      method: initialMethod = 'GET', headers = {}, body = null, signal = null,
      timeoutMs = 8500, maxBytes = 1024 * 1024, maxRedirects = 3,
      allowHttp = false, allowLoopbackHttp = false, allowedHosts = null,
      contentTypes = null, prefixBytes = null,
    } = merged;
    const urlOpts = { allowHttp, allowLoopbackHttp, allowedHosts };
    let current = validateSafeUrl(rawUrl, null, urlOpts);
    let method = String(initialMethod || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(method)) throw new SafeFetchError('method', `method ${method} not allowed by safe boundary`);
    const baseHeaders = cleanHeaders(headers);
    const chain = [];
    // Phase 11I: ONE total deadline for the whole call — DNS, every
    // address attempt, every redirect hop, and the body draw from the
    // same budget; retry budgets never multiply across hops.
    const deadlineAt = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    const totalSignal = combineSignal(signal, Number.isFinite(timeoutMs) ? timeoutMs : undefined);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted before request');
      if (totalSignal && totalSignal.aborted) throw new SafeFetchError('transport', `transport failed for ${current.hostname}: request deadline exceeded`);
      const hostname = current.hostname.toLowerCase().replace(/^\\[|\\]$/g, '').replace(/\.$/, '');
      const addrs = await resolveValidated(hostname, { dnsLookup, signal: totalSignal, allowLoopbackHttp });
      const ordered = orderValidatedAddresses(addrs);
      const port = current.port ? Number(current.port) : (current.protocol === 'https:' ? 443 : 80);
      const hostForHeader = net.isIPv6(hostname) ? `[${hostname}]` : hostname;
      const hostHeader = current.port ? `${hostForHeader}:${current.port}` : hostForHeader;
      let res = null;
      let lastErr = null;
      let attemptCount = 0;
      for (let ai = 0; ai < ordered.length; ai++) {
        const rem = remainingMs(deadlineAt);
        if (rem <= 0) break;
        if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted during request');
        const isLast = ai === ordered.length - 1;
        const attemptTimeoutMs = isLast ? rem : Math.min(connectAttemptTimeoutMs, rem);
        const attemptSignal = combineSignal(totalSignal, Number.isFinite(attemptTimeoutMs) ? attemptTimeoutMs : undefined);
        attemptCount++;
        try {
          res = await withAttemptSignal(transport({
            ip: ordered[ai].address, family: ordered[ai].family, port,
            servername: hostname, hostHeader,
            path: (current.pathname || '/') + current.search,
            method,
            headers: { ...baseHeaders, Host: hostHeader },
            body: method === 'GET' || method === 'HEAD' ? null : body,
            timeoutMs: Number.isFinite(rem) ? rem : timeoutMs,
            attemptTimeoutMs: Number.isFinite(attemptTimeoutMs) ? attemptTimeoutMs : undefined,
            signal: attemptSignal,
            useTls: current.protocol === 'https:',
          }), attemptSignal, totalSignal);
          break; // any resolved response exits — never retry on HTTP status
        } catch (e) {
          lastErr = e;
          if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted during request');
          if (totalSignal && totalSignal.aborted) break;
          if (!isRetryablePreResponseError(e, method)) break;
        }
      }
      if (!res) {
        throw new SafeFetchError('transport', `transport failed for ${hostname}: ${lastErr && lastErr.message ? lastErr.message : 'no validated address responded'}`, { attempts: attemptCount, cause: lastErr });
      }
      chain.push({ host: hostname, status: res.status });
      const status = res.status;
      const loc = res.headers && (typeof res.headers.get === 'function' ? res.headers.get('location') : (res.headers.location || res.headers.Location));
      if (status >= 300 && status < 400 && loc) {
        // Drain/cancel redirect body, then revalidate the next hop fully.
        try { if (res.destroy) res.destroy(); else if (res.stream && res.stream.destroy) res.stream.destroy(); } catch {}
        if (hop === maxRedirects) throw new SafeFetchError('redirect-limit', `exceeded ${maxRedirects} redirects`, { chain });
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) method = 'GET';
        current = validateSafeUrl(loc, current.href, urlOpts);
        continue;
      }
      const ct = String((res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '').split(';')[0].trim().toLowerCase();
      if (contentTypes && ct && !contentTypes.includes(ct)) {
        try { if (res.destroy) res.destroy(); } catch {}
        throw new SafeFetchError('content-type', `content-type ${ct} not allowed`, { status });
      }
      let buf;
      try {
        // Phase 11I: body phase draws from the same total deadline —
        // a trickling body resetting the socket idle timer cannot live
        // beyond it, with or without a caller signal.
        buf = await readBodyCapped(res.stream, maxBytes, totalSignal, res.destroy, prefixBytes);
      } catch (e) {
        if (e instanceof SafeFetchError && e.code === 'oversize') e.status = status;
        throw e;
      }
      const headersOut = {};
      const rawHeaders = res.headers || {};
      if (typeof rawHeaders.forEach === 'function') rawHeaders.forEach((v, k) => { headersOut[k.toLowerCase()] = v; });
      else for (const [k, v] of Object.entries(rawHeaders)) headersOut[k.toLowerCase()] = v;
      return {
        status, headers: headersOut,
        text: buf.toString('utf8'),
        body: buf,
        bytes: buf.length,
        finalUrl: current.href,
        redirectChain: chain,
      };
    }
    throw new SafeFetchError('redirect-limit', `exceeded ${maxRedirects} redirects`, { chain });
  }

  // Pre-flight validation for callers that must stream via fetch()
  // (DNS validated here; the subsequent fetch re-resolves — residual
  // TOCTOU documented, unlike the pinned transport above).
  safeFetch.validateUrlAndDns = async (rawUrl, { signal = null, allowHttp = false, allowedHosts = null } = {}) => {
    const mergedDefaults = defaults || {};
    const u = validateSafeUrl(rawUrl, null, {
      allowHttp: allowHttp ?? mergedDefaults.allowHttp ?? false,
      allowLoopbackHttp: mergedDefaults.allowLoopbackHttp ?? false,
      allowedHosts,
    });
    const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    await resolveValidated(hostname, { dnsLookup, signal, allowLoopbackHttp: mergedDefaults.allowLoopbackHttp ?? false });
    return u;
  };

  // Phase 13: loopback-fixture introspection for test-only exemptions
  // (production fetchers carry no test tag; see testFetcherAllowsLoopback).
  try { safeFetch.__allowLoopbackHttp = (defaults && defaults.allowLoopbackHttp === true); } catch {}
  return safeFetch;
}

const safeFetch = createSafeFetcher();

// Shared instance for migrated production paths. Tests may inject a
// fake-transport fetcher via setSafeFetcherForTests (offline fixtures);
// production code never calls the setter.
let sharedFetcher = null;
function getSafeFetcher() {
  if (!sharedFetcher) sharedFetcher = createSafeFetcher();
  return sharedFetcher;
}
function setSafeFetcherForTests(fetcher) {
  if (fetcher) { try { fetcher.__isTestFetcher = true; } catch {} }
  sharedFetcher = fetcher || null;
}
/** Phase 13: true only when a test fetcher with allowLoopbackHttp
 *  defaults is installed (loopback fixture servers). Production
 *  fetchers never carry the test tag, so this is false in prod. */
function testFetcherAllowsLoopback() {
  return !!(sharedFetcher && sharedFetcher.__isTestFetcher && sharedFetcher.__allowLoopbackHttp === true);
}

function responseLike(result) {
  return {
    status: result.status,
    ok: result.status >= 200 && result.status < 300,
    headers: { get: (k) => result.headers[String(k).toLowerCase()] ?? null },
    url: result.finalUrl,
    text: async () => result.text,
    arrayBuffer: async () => result.body.buffer.slice(result.body.byteOffset, result.body.byteOffset + result.body.byteLength),
    body: result.body,
  };
}

async function safeFetchText(url, opts = {}) {
  const result = await getSafeFetcher()(url, opts);
  return responseLike(result);
}

async function safeFetchBytes(url, opts = {}) {
  const result = await getSafeFetcher()(url, opts);
  return responseLike(result);
}

/**
 * TEST SUPPORT ONLY: builds a fetcher whose transport delegates to a
 * fetch-compatible function (usually the test's global-fetch stub).
 * URL/DNS/header validation still runs in safeFetch; only the socket
 * step is delegated. Production code must not use this.
 */
function createFetchBackedFetcher(fetchImpl) {
  const impl = fetchImpl || ((...a) => globalThis.fetch(...a));
  return createSafeFetcher({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async (args) => {
      const proto = args.useTls ? 'https:' : 'http:';
      const portPart = (!args.port || args.port === 443 || args.port === 80) ? '' : `:${args.port}`;
      const url = `${proto}//${args.servername}${portPart}${args.path}`;
      const res = await impl(url, {
        method: args.method, headers: args.headers, body: args.body,
        signal: args.signal, redirect: 'manual',
      });
      const text = res && typeof res.text === 'function' ? await res.text() : '';
      const headers = {};
      if (res && res.headers) {
        if (typeof res.headers.get === 'function') {
          for (const k of ['location', 'content-type', 'content-length', 'content-range', 'accept-ranges']) {
            const v = res.headers.get(k);
            if (v) headers[k] = v;
          }
        } else {
          for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = v;
        }
      }
      const stream = Readable.from([Buffer.from(String(text))]);
      return { status: typeof res.status === 'number' ? res.status : (res.ok ? 200 : 0), headers, stream, destroy: () => { try { stream.destroy(); } catch {} } };
    },
  });
}

module.exports = {
  safeFetch, createSafeFetcher, validateSafeUrl, resolveValidated,
  orderValidatedAddresses, isRetryablePreResponseError, isCertificateError, CONNECT_ATTEMPT_TIMEOUT_MS,
  isProhibitedIp, ipv4MappedV4, isLoopbackHost, cleanHeaders, SafeFetchError, headersWithContentLength,
  getSafeFetcher, setSafeFetcherForTests, testFetcherAllowsLoopback, safeFetchText, safeFetchBytes, responseLike,
  createFetchBackedFetcher,
};
