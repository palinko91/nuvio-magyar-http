'use strict';
/**
 * Phase 11J: offline TLS rotation / DNS-pinning suite.
 *
 * Real local TLS servers (throwaway EC fixture PKI in scripts/fixtures/tls/,
 * SAN=localhost) + injected DNS. No external network access: every dial
 * targets 127.0.0.0/8 or ::1 via the allowLoopbackHttp test seam.
 *
 * Covers: leaf renewal, intermediate replacement, expired/wrong-host/
 * untrusted/missing-intermediate rejection, DNS answer rotation,
 * IPv4/IPv6 fallback, SNI + Host preservation under IP pinning,
 * redirect re-resolution, abort during handshake, deadline across
 * fallback attempts, no unvalidated-address attempts, no insecure
 * retry after certificate failure, NetMozi custom-TLS behavior
 * (verification default unchanged), cookie continuity.
 */
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const net = require('node:net');
const { createSafeFetcher } = require('../src/utils/safeFetch');
const { cfRequest } = require('../src/utils/http');
const { httpRequest } = require('../src/utils/netmozi_hosters');
const { netmoziTlsRequest } = require('../src/scrapers/netmozi');

const FIX = path.join(__dirname, 'fixtures', 'tls');
const pem = (n) => fs.readFileSync(path.join(FIX, n), 'utf8');
const ROOT = pem('root.cert.pem');
const CHAIN = {
  good: { key: pem('leaf-good.key.pem'), cert: `${pem('leaf-good.cert.pem')}\n${pem('inter1.cert.pem')}` },
  rotated: { key: pem('leaf-rotated.key.pem'), cert: `${pem('leaf-rotated.cert.pem')}\n${pem('inter1.cert.pem')}` },
  inter2: { key: pem('leaf-inter2.key.pem'), cert: `${pem('leaf-inter2.cert.pem')}\n${pem('inter2.cert.pem')}` },
  expired: { key: pem('leaf-expired.key.pem'), cert: `${pem('leaf-expired.cert.pem')}\n${pem('inter1.cert.pem')}` },
  wronghost: { key: pem('leaf-wronghost.key.pem'), cert: `${pem('leaf-wronghost.cert.pem')}\n${pem('inter1.cert.pem')}` },
  rogue: { key: pem('leaf-rogue.key.pem'), cert: pem('leaf-rogue.cert.pem') },
  leafOnly: { key: pem('leaf-good.key.pem'), cert: pem('leaf-good.cert.pem') },
  selfsigned: { key: pem('leaf-selfsigned.key.pem'), cert: pem('leaf-selfsigned.cert.pem') },
};

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { failed++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const servers = [];
function track(s) { servers.push(s); return s; }

function startTls({ material, host = '127.0.0.1', handler }) {
  const stats = { connections: 0, secure: 0, snis: [], alpns: [], protocols: [], requests: [] };
  const srv = https.createServer({ key: material.key, cert: material.cert }, handler || ((req, res) => {
    stats.requests.push({ url: req.url, method: req.method, headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('phase11j-ok');
  }));
  srv.on('connection', () => { stats.connections++; });
  srv.on('secureConnection', (sock) => {
    stats.secure++;
    stats.snis.push(sock.servername || '');
    stats.alpns.push(sock.alpnProtocol || false);
    stats.protocols.push(sock.getProtocol());
  });
  srv.on('tlsClientError', () => {});
  track(srv);
  return new Promise((resolve) => srv.listen(0, host, () => resolve({ srv, port: srv.address().port, stats })));
}
function startHttp({ host = '127.0.0.1', handler }) {
  const stats = { requests: [] };
  const srv = http.createServer(handler || ((req, res) => {
    stats.requests.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('phase11j-http-ok');
  }));
  track(srv);
  return new Promise((resolve) => srv.listen(0, host, () => resolve({ srv, port: srv.address().port, stats })));
}
/** TCP accept-and-hold sink: consumes the handshake budget, never speaks TLS. */
function startHold({ host = '127.0.0.1', port = 0 }) {
  const stats = { connections: 0 };
  const held = new Set();
  const srv = net.createServer((sock) => { stats.connections++; held.add(sock); sock.on('close', () => held.delete(sock)); });
  srv.on('error', () => {});
  track(srv);
  return new Promise((resolve) => srv.listen(port, host, () => resolve({ srv, port: srv.address().port, stats, held })));
}

function makeFetcher(addrs, { attemptMs = 800 } = {}) {
  let dnsCalls = 0;
  const f = createSafeFetcher({
    dnsLookup: async () => { dnsCalls++; return addrs; },
    tls: { ca: ROOT },
    connectAttemptTimeoutMs: attemptMs,
  });
  return { f, dnsCalls: () => dnsCalls };
}
const A = (address) => ({ address, family: net.isIPv6(address) ? 6 : 4 });
async function sf(f, port, p = '/x', opts = {}) {
  return f(`https://localhost:${port}${p}`, {
    allowLoopbackHttp: true, timeoutMs: opts.timeoutMs || 6000,
    signal: opts.signal || null, method: opts.method || 'GET',
    body: opts.body || null, headers: opts.headers || {},
  });
}

async function main() {
  console.log('Phase 11J TLS rotation suite (offline, loopback only)');
  const savedEnv = process.env.NETMOZI_TLS_VERIFY;
  delete process.env.NETMOZI_TLS_VERIFY;

  // --- 3A: certificate rotation / chain handling (safeFetch) ---
  console.log('[safeFetch certificates]');
  {
    const s = await startTls({ material: CHAIN.good });
    const { f } = makeFetcher([A('127.0.0.1')]);
    const r = await sf(f, s.port);
    check('valid chain accepted', r.status === 200 && r.text.includes('phase11j-ok'));
    check('SNI is original hostname', s.stats.snis[0] === 'localhost', JSON.stringify(s.stats.snis));
    check('Host header is original hostname:port', s.stats.requests[0] && s.stats.requests[0].headers.host === `localhost:${s.port}`, s.stats.requests[0] && s.stats.requests[0].headers.host);
  }
  {
    const s = await startTls({ material: CHAIN.rotated });
    const { f } = makeFetcher([A('127.0.0.1')]);
    const r = await sf(f, s.port);
    check('leaf renewal (new key/serial, same SAN+issuer) accepted without code change', r.status === 200, `status=${r.status}`);
  }
  {
    const s = await startTls({ material: CHAIN.inter2 });
    const { f } = makeFetcher([A('127.0.0.1')]);
    const r = await sf(f, s.port);
    check('intermediate CA replacement (new intermediate, same root) accepted', r.status === 200, `status=${r.status}`);
  }
  for (const [label, mat] of [['expired', CHAIN.expired], ['wrong-host', CHAIN.wronghost], ['untrusted-root', CHAIN.rogue], ['missing-intermediate', CHAIN.leafOnly]]) {
    const s = await startTls({ material: mat });
    const { f } = makeFetcher([A('127.0.0.1')]);
    let err = null;
    try { await sf(f, s.port); } catch (e) { err = e; }
    check(`${label} certificate rejected`, !!err && err.code === 'transport', err && `${err.code}: ${err.message}`);
    check(`${label}: exactly one TCP attempt`, s.stats.connections === 1, `connections=${s.stats.connections}`);
  }
  {
    // No insecure retry: cert failure with two validated addresses.
    const s1 = await startTls({ material: CHAIN.wronghost, host: '127.0.0.2' });
    const s2 = await startTls({ material: CHAIN.wronghost, host: '127.0.0.1' });
    const { f } = makeFetcher([A('127.0.0.2'), A('127.0.0.1')]);
    let err = null;
    try { await sf(f, s2.port); } catch (e) { err = e; }
    const total = s1.stats.connections + s2.stats.connections;
    check('cert failure is not retried to next IP (total attempts=1)', !!err && total === 1, `err=${err && err.code} attempts=${total} (s1=${s1.stats.connections},s2=${s2.stats.connections})`);
  }

  // --- 3B: DNS/IP rotation ---
  console.log('[safeFetch DNS/IP rotation]');
  {
    const s = await startTls({ material: CHAIN.good });
    const { f } = makeFetcher([A('127.0.0.2'), A('127.0.0.1')]); // .2: nothing listening
    const r = await sf(f, s.port);
    check('unreachable first address falls through to validated second', r.status === 200);
  }
  {
    const s = await startTls({ material: CHAIN.good, host: '127.0.0.2' });
    const { f } = makeFetcher([A('127.0.0.2')]);
    const r = await sf(f, s.port);
    check('pinned non-primary loopback IP still presents original SNI/Host', r.status === 200 && s.stats.snis[0] === 'localhost' && s.stats.requests[0].headers.host === `localhost:${s.port}`);
  }
  {
    const s = await startTls({ material: CHAIN.good, host: '::1' });
    const { f } = makeFetcher([A('::1')]);
    const r = await sf(f, s.port);
    check('IPv6-only answer works', r.status === 200, `status=${r.status}`);
  }
  {
    const s = await startTls({ material: CHAIN.good, host: '::1' });
    const { f } = makeFetcher([A('127.0.0.2'), A('::1')]); // dead v4 first
    const r = await sf(f, s.port);
    check('dead IPv4 falls back to IPv6', r.status === 200);
  }
  {
    const target = await startTls({ material: CHAIN.good });
    const redir = await startTls({
      material: CHAIN.good,
      handler: (req, res) => { res.writeHead(302, { location: `https://localhost:${target.port}/final` }); res.end(); },
    });
    const { f, dnsCalls } = makeFetcher([A('127.0.0.1')]);
    const r = await sf(f, redir.port, '/start');
    check('redirect followed to re-resolved hop', r.status === 200 && r.text.includes('phase11j-ok'));
    check('redirect triggers fresh DNS resolution', dnsCalls() >= 2, `dnsCalls=${dnsCalls()}`);
    check('both hops present original SNI', redir.stats.snis[0] === 'localhost' && target.stats.snis[0] === 'localhost');
  }
  {
    const s = await startTls({ material: CHAIN.good });
    const priv = makeFetcher([A('10.11.12.13'), A('127.0.0.1')]);
    let err = null;
    try { await sf(priv.f, s.port); } catch (e) { err = e; }
    check('mixed answer with private IP fails closed before connect', !!err && err.code === 'dns-prohibited' && s.stats.connections === 0, err && err.code);
  }
  {
    const hold = await startHold({ host: '127.0.0.1' });
    const { f } = makeFetcher([A('127.0.0.1')]);
    const ctrl = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ctrl.abort(), 150);
    let err = null;
    try { await sf(f, hold.port, '/x', { signal: ctrl.signal, timeoutMs: 8000 }); } catch (e) { err = e; }
    const elapsed = Date.now() - t0;
    check('abort during TLS handshake settles promptly as aborted', !!err && err.code === 'aborted' && elapsed < 2500, `err=${err && err.code} elapsed=${elapsed}ms`);
  }
  {
    const live = await startTls({ material: CHAIN.good });
    // Same port number on 127.0.0.2: the first attempt truly stalls in
    // the TLS handshake until its per-attempt cap fires.
    const hold = await startHold({ host: '127.0.0.2', port: live.port });
    const { f } = makeFetcher([A('127.0.0.2'), A('127.0.0.1')], { attemptMs: 700 });
    const t0 = Date.now();
    const r = await sf(f, live.port, '/x', { timeoutMs: 4000 });
    const elapsed = Date.now() - t0;
    check('deadline bounds fallback: stalled first attempt, second succeeds within total budget', r.status === 200 && elapsed >= 500 && elapsed < 4000 && hold.stats.connections >= 1, `elapsed=${elapsed}ms holdConns=${hold.stats.connections}`);
  }

  // --- cfRequest (fingerprinted, verified) ---
  console.log('[cfRequest]');
  {
    const s = await startTls({ material: CHAIN.good });
    const r = await cfRequest(`https://localhost:${s.port}/x`, {
      dnsLookup: async () => [A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, timeoutMs: 5000,
    });
    check('cfRequest valid chain accepted', !!r && r.status === 200 && r.text.includes('phase11j-ok'), r && `status=${r.status}`);
    check('cfRequest ClientHello: ALPN http/1.1 negotiated', s.stats.alpns[0] === 'http/1.1', JSON.stringify(s.stats.alpns));
    check('cfRequest SNI is original hostname', s.stats.snis[0] === 'localhost');
  }
  {
    const s1 = await startTls({ material: CHAIN.wronghost, host: '127.0.0.2' });
    const s2 = await startTls({ material: CHAIN.wronghost, host: '127.0.0.1' });
    const r = await cfRequest(`https://localhost:${s2.port}/x`, {
      dnsLookup: async () => [A('127.0.0.2'), A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, timeoutMs: 5000,
    });
    const total = s1.stats.connections + s2.stats.connections;
    check('cfRequest cert failure fails fast (null, 1 attempt, no insecure retry)', r === null && total === 1, `result=${r} attempts=${total}`);
  }
  {
    const s = await startTls({ material: CHAIN.good });
    const r = await cfRequest(`https://localhost:${s.port}/x`, {
      dnsLookup: async () => [A('127.0.0.2'), A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, timeoutMs: 5000,
    });
    check('cfRequest unreachable first address falls through', !!r && r.status === 200);
  }
  {
    const s = await startHttp({});
    const r = await cfRequest(`http://localhost:${s.port}/x`, {
      dnsLookup: async () => [A('127.0.0.2'), A('127.0.0.1')], allowLoopbackHttp: true, timeoutMs: 4000,
    });
    check('cfRequest HTTP branch falls through past dead first address', !!r && r.status === 200 && r.text.includes('phase11j-http-ok'), r && `status=${r.status}`);
  }

  // --- httpRequest (netmozi_hosters, verified) ---
  console.log('[httpRequest]');
  {
    const s = await startTls({ material: CHAIN.good });
    const r = await httpRequest(`https://localhost:${s.port}/x`, {
      dnsLookup: async () => [A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, timeout: 5000,
    });
    check('httpRequest valid chain accepted', r.status === 200 && r.body.includes('phase11j-ok'), `status=${r.status}`);
    check('httpRequest SNI/Host preserved under pinning', s.stats.snis[0] === 'localhost' && s.stats.requests[0].headers.host === `localhost:${s.port}`);
  }
  {
    const s1 = await startTls({ material: CHAIN.wronghost, host: '127.0.0.2' });
    const s2 = await startTls({ material: CHAIN.wronghost, host: '127.0.0.1' });
    const r = await httpRequest(`https://localhost:${s2.port}/x`, {
      dnsLookup: async () => [A('127.0.0.2'), A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, timeout: 5000,
    });
    const total = s1.stats.connections + s2.stats.connections;
    check('httpRequest cert failure: status 0 after exactly 1 attempt', r.status === 0 && total === 1, `status=${r.status} attempts=${total}`);
  }
  {
    const s = await startTls({ material: CHAIN.good });
    const r = await httpRequest(`https://localhost:${s.port}/x`, {
      dnsLookup: async () => [A('127.0.0.2'), A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, timeout: 5000,
    });
    check('httpRequest unreachable first address falls through (11J fix)', r.status === 200 && r.body.includes('phase11j-ok'), `status=${r.status}`);
  }
  {
    const s = await startHttp({});
    const r = await httpRequest(`http://localhost:${s.port}/x`, {
      dnsLookup: async () => [A('127.0.0.2'), A('127.0.0.1')], allowLoopbackHttp: true, timeout: 4000,
    });
    check('httpRequest HTTP dead-first fallback works', r.status === 200 && r.body.includes('phase11j-http-ok'), `status=${r.status}`);
  }

  // --- netmoziTlsRequest (custom ClientHello; verification default UNCHANGED) ---
  console.log('[netmoziTlsRequest]');
  {
    const s = await startTls({
      material: CHAIN.selfsigned,
      handler: (req, res) => {
        s.stats.requests.push({ url: req.url, headers: req.headers });
        res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'sess2=abc123; Path=/' });
        res.end('phase11j-ok');
      },
    });
    try { delete process.env.NETMOZI_TLS_VERIFY; } catch {}
    const jar = new Map([['PHPSESSID', 'testval']]);
    const r = await netmoziTlsRequest(`https://localhost:${s.port}/x`, {
      dnsLookup: async () => [A('127.0.0.1')], allowLoopbackHttp: true,
      suppressCookies: false, noFabricatedXff: true, ca: ROOT,
    }, jar);
    check('NetMozi verify-OFF default unchanged: self-signed accepted (documented behavior)', r.statusCode === 200 && String(r.body).includes('phase11j-ok'), `statusCode=${r.statusCode}`);
    check('NetMozi ClientHello: no ALPN offered (verify off)', s.stats.alpns[0] === false, JSON.stringify(s.stats.alpns));
    check('NetMozi SNI is original hostname', s.stats.snis[0] === 'localhost');
    check('NetMozi cookie jar sent on request', (s.stats.requests[0].headers.cookie || '').includes('PHPSESSID=testval'), s.stats.requests[0].headers.cookie);
    check('NetMozi Set-Cookie ingested into jar', jar.get('sess2') === 'abc123', `jar=${JSON.stringify([...jar.entries()])}`);
  }
  {
    const s1 = await startTls({ material: CHAIN.selfsigned, host: '127.0.0.2' });
    const s2 = await startTls({ material: CHAIN.selfsigned, host: '127.0.0.1' });
    process.env.NETMOZI_TLS_VERIFY = '1';
    let err = null;
    try {
      await netmoziTlsRequest(`https://localhost:${s2.port}/x`, {
        dnsLookup: async () => [A('127.0.0.2'), A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, noFabricatedXff: true,
      }, new Map());
    } catch (e) { err = e; } finally { delete process.env.NETMOZI_TLS_VERIFY; }
    const total = s1.stats.connections + s2.stats.connections;
    check('NetMozi verify-ON: self-signed rejected, fail-fast single attempt', !!err && total === 1, `err=${err && (err.code || err.message)} attempts=${total}`);
  }
  {
    const s = await startTls({ material: CHAIN.good });
    process.env.NETMOZI_TLS_VERIFY = '1';
    let r = null, err = null;
    try {
      r = await netmoziTlsRequest(`https://localhost:${s.port}/x`, {
        dnsLookup: async () => [A('127.0.0.1')], allowLoopbackHttp: true, ca: ROOT, noFabricatedXff: true,
      }, new Map());
    } catch (e) { err = e; } finally { delete process.env.NETMOZI_TLS_VERIFY; }
    check('NetMozi verify-ON: valid chain accepted (ClientHello unchanged, verification independent)', !!r && r.statusCode === 200 && String(r.body).includes('phase11j-ok'), err && err.message);
    check('NetMozi verify-ON ClientHello: still no ALPN', s.stats.alpns[0] === false, JSON.stringify(s.stats.alpns));
  }

  if (savedEnv !== undefined) process.env.NETMOZI_TLS_VERIFY = savedEnv;

  console.log(`\nPhase 11J TLS suite: ${passed} passed, ${failed} failed`);
  for (const s of servers) { try { s.close(); } catch {} }
  await sleep(50);
  process.exit(failed ? 1 : 0);
}

const watchdog = setTimeout(() => { console.error('Phase 11J watchdog timeout'); process.exit(1); }, 90000);
watchdog.unref();
main().catch((e) => { console.error('suite crashed', e); process.exit(1); });
