'use strict';
/**
 * Phase 11 discovery: bounded, resumable crawler (manual runs only).
 * NOT a daemon, NOT wired into production request handling.
 * - explicit seeds + domain allowlist; external links are RECORDED as
 *   candidates and only fetched if their host is allowlisted;
 * - sequential processing (per-domain concurrency 1 by construction);
 * - per-domain interval, AbortSignal, wall/request/depth/page caps;
 * - response-size + content-type gates; redirect cap (default fetcher);
 * - robots.txt per origin (once per run, cached; 404=allow, 5xx=skip host);
 * - SSRF guard: private/loopback literal hosts denied unless allowLoopback
 *   (test seam). DNS-rebinding is NOT solved by existing utils — documented.
 * Fetcher is injectable for offline tests:
 *   fetchPage(url,{signal,timeoutMs,maxBytes}) ->
 *     {status,text,contentType,finalUrl,headers?,redirectChain?,error?}
 */
const { canonicalUrl, canonicalHost, registrableDomain, redactUrl } = require('./canonical');
const { combineSignal } = require('../utils/deadline');
const { analyzeSitePage, analyzeLinks } = require('./analyze');
const { createSafeFetcher } = require('../utils/safeFetch');

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1|\[::1\]|169\.254\.|.*\.local$)/i;
const HTML_CT = new Set(['text/html', 'application/xhtml+xml', 'text/plain']);

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (ms <= 0 || (signal && signal.aborted)) return resolve();
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

function parseRobots(text, pathToCheck, uaToken = 'nuvio-discovery') {
  // Minimal: longest-match Allow/Disallow for our UA group or *; Crawl-delay raises interval.
  const lines = String(text || '').split(/\r?\n/).map(l => l.split('#')[0].trim());
  let inGroup = false, applies = false, crawlDelay = 0;
  const rules = [];
  let groupSeen = false;
  const decide = (agent) => {
    const a = agent.toLowerCase();
    if (a === '*' || a === uaToken.toLowerCase()) { applies = true; inGroup = true; if (a === uaToken.toLowerCase()) groupSeen = true; }
    else if (inGroup) { /* new group starts: stop applying unless it is ours */ if (applies && !groupSeen) applies = false; inGroup = false; }
  };
  for (const line of lines) {
    const m = line.match(/^([^:]+):\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].trim().toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') decide(val);
    else if (applies && inGroup) {
      if (key === 'disallow' && val) rules.push({ type: 'disallow', path: val });
      else if (key === 'allow' && val) rules.push({ type: 'allow', path: val });
      else if (key === 'crawl-delay') { const n = Number(val); if (Number.isFinite(n)) crawlDelay = Math.max(crawlDelay, n * 1000); }
    }
  }
  const check = (p) => {
    let best = null;
    for (const r of rules) if (p.startsWith(r.path) && (!best || r.path.length > best.path.length)) best = r;
    return best ? best.type === 'allow' : true;
  };
  return { allowed: (url) => { try { return check(new URL(url).pathname || '/'); } catch { return false; } }, crawlDelayMs: crawlDelay };
}

// Phase 11F: default discovery transport is the shared safe boundary
// (src/utils/safeFetch.js) — validated+pinned DNS, manual redirects,
// size cap. The loopback seam is test-only (cfg.allowLoopback).
const discoverySafeFetch = createSafeFetcher();

async function defaultFetchPage(url, { signal, timeoutMs = 8500, maxBytes = 1024 * 1024, maxRedirects = 3, allowLoopback = false } = {}) {
  try {
    const res = await discoverySafeFetch(url, {
      signal, timeoutMs, maxBytes, maxRedirects,
      allowLoopbackHttp: !!allowLoopback,
      headers: { 'User-Agent': 'NuvioDiscovery/1.0 (+research; bounded)', 'Accept-Encoding': 'identity' },
    });
    return {
      status: res.status, text: res.text,
      contentType: String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase(),
      finalUrl: res.finalUrl, headers: res.headers,
      redirectChain: (res.redirectChain || []).map(c => c.host),
    };
  } catch (e) {
    if (e && e.code === 'oversize') return { status: e.status || 0, oversize: true, error: 'oversize', redirectChain: [] };
    return { status: 0, error: (e && e.code) || String((e && e.message) || e), redirectChain: (e && e.chain) || [] };
  }
}

function hostAllowed(host, cfg) {
  const reg = registrableDomain(host);
  if (cfg.allowHosts && cfg.allowHosts.length) return cfg.allowHosts.some(d => {
    const dh = canonicalHost(d.includes('://') ? d : 'https://' + d);
    return registrableDomain(dh) === reg || dh === host;
  });
  return cfg._seedRegistrables.has(reg);
}

async function crawl(opts = {}) {
  const cfg = Object.assign({
    seeds: [], allowHosts: [], maxDepth: 2, maxPagesPerDomain: 20, maxTotalRequests: 50,
    perHostIntervalMs: 1000, timeoutMs: 8500, maxBodyBytes: 1024 * 1024, maxRedirects: 3,
    signal: null, journal: null, priorState: null, fetchPage: null, robots: true,
    allowLoopback: false, analyze: analyzeSitePage,
  }, opts);
  cfg._seedRegistrables = new Set((cfg.seeds || []).map(s => { try { return registrableDomain(new URL(s.startsWith('//') ? 'https:' + s : (s.includes('://') ? s : 'https://' + s)).href); } catch { return canonicalHost(s); } }));
  const fetchPage = cfg.fetchPage || ((url, o) => defaultFetchPage(url, { ...o, maxRedirects: cfg.maxRedirects, allowLoopback: cfg.allowLoopback }));
  const summary = { requests: 0, done: 0, skipped: 0, failures: 0, candidates: [], frontierRemaining: 0, stoppedReason: null };
  const seen = new Set(cfg.priorState ? cfg.priorState.seen : []);
  const queue = [];
  const enqueue = (url, depth, attempt) => {
    const canon = canonicalUrl(url.includes('://') ? url : 'https://' + url);
    if (!canon || seen.has(canon)) return;
    seen.add(canon);
    queue.push({ url: canon, depth, attempt: attempt || 1 });
  };
  for (const s of cfg.seeds) enqueue(s, 0, 1);
  if (cfg.priorState && cfg.priorState.retry) for (const u of cfg.priorState.retry) if (!seen.has(u)) { seen.add(u); queue.push({ url: u, depth: 0, attempt: 2 }); }

  const perDomainCount = new Map();
  const lastStart = new Map();
  const bannedDomains = new Set(); // challenge encountered -> stop pursuing this domain this run
  const robotsCache = new Map();
  const J = (rec) => { if (cfg.journal) cfg.journal.append(rec); };

  async function robotsFor(origin, host) {
    if (!cfg.robots) return { allowed: () => true, crawlDelayMs: 0 };
    if (robotsCache.has(origin)) return robotsCache.get(origin);
    let result = { allowed: () => false, crawlDelayMs: 0 }; // default on 5xx/unavailable: skip host
    try {
      summary.requests++;
      const res = await fetchPage(origin + '/robots.txt', { signal: cfg.signal, timeoutMs: cfg.timeoutMs, maxBytes: 512 * 1024 });
      if (res && (res.status === 404 || (res.status >= 400 && res.status < 500 && res.status !== 429))) result = { allowed: () => true, crawlDelayMs: 0 };
      else if (res && res.status === 200 && typeof res.text === 'string') result = parseRobots(res.text, '/');
      else J({ type: 'skip', url: origin + '/robots.txt', host, reason: 'robots_unavailable' });
    } catch { J({ type: 'skip', url: origin + '/robots.txt', host, reason: 'robots_unavailable' }); }
    robotsCache.set(origin, result);
    return result;
  }

  while (queue.length) {
    if (cfg.signal && cfg.signal.aborted) { summary.stoppedReason = 'aborted'; break; }
    if (summary.requests >= cfg.maxTotalRequests) { summary.stoppedReason = 'maxTotalRequests'; break; }
    const item = queue.shift();
    let u;
    try { u = new URL(item.url); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) { J({ type: 'skip', url: item.url, reason: 'scheme-or-credentials' }); summary.skipped++; continue; }
    const host = canonicalHost(u.href);
    const reg = registrableDomain(host);
    if (PRIVATE_HOST.test(host) && !cfg.allowLoopback) { J({ type: 'skip', url: item.url, host, reason: 'private-host-denied' }); summary.skipped++; continue; }
    if (bannedDomains.has(reg)) { J({ type: 'skip', url: item.url, host, reason: 'challenge-banned-domain' }); summary.skipped++; continue; }
    if (!hostAllowed(host, cfg)) { J({ type: 'skip', url: item.url, host, reason: 'not-allowlisted' }); summary.skipped++; continue; }
    if ((perDomainCount.get(reg) || 0) >= cfg.maxPagesPerDomain) { J({ type: 'skip', url: item.url, host, reason: 'maxPagesPerDomain' }); summary.skipped++; continue; }

    const robots = await robotsFor(u.origin, host);
    if (summary.requests >= cfg.maxTotalRequests) { summary.stoppedReason = 'maxTotalRequests'; queue.unshift(item); break; }
    if (!robots.allowed(item.url)) { J({ type: 'skip', url: item.url, host, reason: 'robots_disallow' }); summary.skipped++; continue; }

    const interval = Math.max(cfg.perHostIntervalMs, robots.crawlDelayMs || 0);
    const wait = Math.max(0, interval - (Date.now() - (lastStart.get(host) || 0)));
    if (lastStart.has(host)) await sleep(wait, cfg.signal);
    if (cfg.signal && cfg.signal.aborted) { summary.stoppedReason = 'aborted'; queue.unshift(item); break; }
    lastStart.set(host, Date.now());
    perDomainCount.set(reg, (perDomainCount.get(reg) || 0) + 1);
    summary.requests++;
    item.attempt = (summary._attempts && summary._attempts.get(item.url)) || item.attempt || 1;

    let res;
    try { res = await fetchPage(item.url, { signal: cfg.signal, timeoutMs: cfg.timeoutMs, maxBytes: cfg.maxBodyBytes }); }
    catch (e) { res = { status: 0, error: String(e && e.message || e) }; }
    if (!res || res.status === 0) {
      J({ type: 'fail', url: item.url, host, depth: item.depth, attempt: item.attempt, error: (res && res.error) || 'fetch-failed' });
      summary.failures++;
      continue; // transient: journal attempt<3 re-queues on next run (resume), never in-run infinite retry
    }
    if (res.oversize || (typeof res.text === 'string' && Buffer.byteLength(res.text) > cfg.maxBodyBytes)) {
      J({ type: 'skip', url: item.url, host, reason: 'oversize', status: res.status }); summary.skipped++; continue;
    }
    const ct = String(res.contentType || '').split(';')[0].trim().toLowerCase();
    if (res.status >= 400) { J({ type: 'fail', url: item.url, host, depth: item.depth, attempt: item.attempt, status: res.status }); summary.failures++; continue; }
    if (!HTML_CT.has(ct)) { J({ type: 'skip', url: item.url, host, reason: 'content-type', contentType: ct, status: res.status }); summary.skipped++; continue; }

    const analysis = cfg.analyze(res.text || '', res.finalUrl || item.url);
    if (analysis.challenges && analysis.challenges.length) bannedDomains.add(reg);
    J({
      type: 'done', url: item.url, host, depth: item.depth, status: res.status, contentType: ct,
      bytes: Buffer.byteLength(res.text || ''), finalUrl: redactUrl(res.finalUrl || item.url),
      verdict: analysis.verdict, structuralPoints: analysis.structuralPoints,
      byKind: analysis.byKind, episodeSignals: analysis.episodeSignals,
      distinctHosters: analysis.distinctHosters, challenges: analysis.challenges,
    });
    summary.done++;
    for (const h of analysis.hosterLinks || []) { const { _raw, ...safe } = h; summary.candidates.push({ from: redactUrl(item.url), ...safe }); }
    if (analysis.challenges && analysis.challenges.length) continue; // stop: do not follow this page's links
    if (item.depth >= cfg.maxDepth) continue;
    const linkScan = analyzeLinks(res.text || '', res.finalUrl || item.url);
    for (const l of linkScan.links || []) {
      if (!l.url && !l.canonicalHost) continue;
      // enqueue same-registrable pages; externals only recorded (journal discovered) unless allowlisted
      const linkUrl = l._raw || l.url;
      if (!linkUrl) continue;
      let lu; try { lu = new URL(linkUrl); } catch { continue; }
      // Phase 11B live lesson: never spend page budget on static assets
      // (9 of 12 sorozat.cc requests in the first live batch were CSS/favicon).
      if (/\.(css|js|ico|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|eot|map|mp3|mp4|m3u8|mpd)(\?|$)/i.test(lu.pathname)) continue;
      const lreg = registrableDomain(canonicalHost(lu.href));
      if (lreg === reg) enqueue(linkUrl, item.depth + 1, 1);
      else if (hostAllowed(canonicalHost(lu.href), cfg)) enqueue(linkUrl, item.depth + 1, 1);
      else J({ type: 'discovered', url: linkUrl, host: canonicalHost(lu.href), reason: 'external-candidate', kind: l.kind, hosterId: l.hosterId || null, depth: item.depth + 1 });
    }
  }
  summary.frontierRemaining = queue.length;
  return summary;
}

module.exports = { crawl, parseRobots, defaultFetchPage, PRIVATE_HOST, HTML_CT };
