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
const { combineSignal } = require('./deadline');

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
  if (allowLoopbackHttp && isLoopbackHost(host)) return [{ address: '127.0.0.1', family: 4 }];
  let addrs;
  try { addrs = await withAbort(Promise.resolve().then(() => dnsLookup(host)), signal); }
  catch (e) {
    if (e instanceof SafeFetchError) throw e;
    throw new SafeFetchError('dns-failed', `DNS resolution failed for ${host}: ${e && e.message}`);
  }
  if (!Array.isArray(addrs) || !addrs.length) throw new SafeFetchError('dns-failed', `no DNS addresses for ${host}`);
  for (const a of addrs) {
    if (!a || !a.address || isProhibitedIp(a.address)) {
      throw new SafeFetchError('dns-prohibited', `DNS for ${host} returned prohibited address ${a && a.address}`);
    }
  }
  return addrs;
}

// ---------- Transport (pinned) ----------

function defaultTransport({ ip, family, port, servername, hostHeader, path, method, headers, body, timeoutMs, useTls }) {
  return new Promise((resolve, reject) => {
    const lib = useTls ? https : http;
    const reqOpts = {
      hostname: ip, family, port, path, method, headers,
      servername: useTls ? servername : undefined,
      timeout: timeoutMs,
    };
    const req = lib.request(reqOpts, (res) => {
      resolve({
        status: res.statusCode,
        headers: res.headers,
        stream: res,
        destroy: () => { try { res.destroy(); } catch {} },
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('request timeout')); } catch {} });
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

async function readBodyCapped(stream, maxBytes, signal, destroyFn) {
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
  const transport = deps.transport || defaultTransport;
  const defaults = deps.defaults || {};

  async function safeFetch(rawUrl, opts = {}) {
    const merged = { ...defaults, ...opts };
    const {
      method: initialMethod = 'GET', headers = {}, body = null, signal = null,
      timeoutMs = 8500, maxBytes = 1024 * 1024, maxRedirects = 3,
      allowHttp = false, allowLoopbackHttp = false, allowedHosts = null,
      contentTypes = null,
    } = merged;
    const urlOpts = { allowHttp, allowLoopbackHttp, allowedHosts };
    let current = validateSafeUrl(rawUrl, null, urlOpts);
    let method = String(initialMethod || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(method)) throw new SafeFetchError('method', `method ${method} not allowed by safe boundary`);
    const baseHeaders = cleanHeaders(headers);
    const chain = [];

    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted before request');
      const hostname = current.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      const addrs = await resolveValidated(hostname, { dnsLookup, signal, allowLoopbackHttp });
      const picked = addrs[0];
      const port = current.port ? Number(current.port) : (current.protocol === 'https:' ? 443 : 80);
      const hostForHeader = net.isIPv6(hostname) ? `[${hostname}]` : hostname;
      const hostHeader = current.port ? `${hostForHeader}:${current.port}` : hostForHeader;
      let res;
      try {
        res = await transport({
          ip: picked.address, family: picked.family, port,
          servername: hostname, hostHeader,
          path: (current.pathname || '/') + current.search,
          method,
          headers: { ...baseHeaders, Host: hostHeader },
          body: method === 'GET' || method === 'HEAD' ? null : body,
          timeoutMs, signal: combineSignal(signal, timeoutMs),
          useTls: current.protocol === 'https:',
        });
      } catch (e) {
        if (signal && signal.aborted) throw new SafeFetchError('aborted', 'aborted during request');
        throw new SafeFetchError('transport', `transport failed for ${hostname}: ${e && e.message}`);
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
        buf = await readBodyCapped(res.stream, maxBytes, signal, res.destroy);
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
  sharedFetcher = fetcher || null;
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
  isProhibitedIp, ipv4MappedV4, isLoopbackHost, cleanHeaders, SafeFetchError,
  getSafeFetcher, setSafeFetcherForTests, safeFetchText, safeFetchBytes, responseLike,
  createFetchBackedFetcher,
};
