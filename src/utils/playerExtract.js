'use strict';
/**
 * Phase 13: shared static player-config extraction for embed pages.
 *
 * One bounded harvester used by the packer-family extractor, the generic
 * unknown-host fallback, and the NetMozi extra adapters (vTube/LuluVid).
 * Pure static parsing only — no JavaScript is ever executed; packed
 * blocks are decoded by the existing bounded static unpackers in
 * crypto_decoders.js before harvesting.
 *
 * Candidate sources, in precedence order:
 *   1. Structured player config: `file`/`source`/`src`/`url`/`hls`/`mp4`/
 *      `stream` string values (JWPlayer `sources:[{file:…}]`, Plyr,
 *      VideoJS `setup({sources:[…]})`, JSON blobs in <script>).
 *   2. Media tags: <video src>, <source src>, og:video / twitter:player
 *      meta content.
 *   3. Absolute / escaped (`https:\/\/…`, `\u0026`) / protocol-relative /
 *      relative `.m3u8` / `.mp4` URLs anywhere in the text (relative and
 *      protocol-relative forms are resolved against the page URL).
 *
 * Emission is probe-gated by buildStreamsFromCandidates():
 * HLS candidates must fetch as a playlist (line-anchored #EXTM3U +
 * EXTINF/STREAM-INF + a real segment/variant URI line) AND pass a
 * first-segment sync check (TS 0x47 sync or fMP4 box; a PNG-wrapped or
 * HTML segment is definite-invalid — this is what stops the journal-
 * documented PNG-wrapped-TS family from passing as "verified").
 * MP4 candidates go through the bounded ftyp signature probe.
 * Definite-invalid candidates are dropped without shadowing siblings;
 * extensionless candidates are emitted only on a *valid* probe verdict;
 * unverified known-extension candidates are kept but demoted
 * (hlsVerified/mp4Verified false). HTTP 200 alone proves nothing.
 * Candidates beyond the probe budget are never emitted unprobed.
 */

const { safeFetchText, safeFetchBytes, isLoopbackHost, isProhibitedIp } = require('./safeFetch');
const { probeMp4Signature } = require('./crypto_decoders');
const { noteReason, reasonForHttpStatus } = require('./scraper_status');
const { combineSignal } = require('./deadline');

const UA_STR = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** Emit gate for page-derived media URLs (Phase 13/C): https only, no
 *  credentials, no non-default port, no loopback/private literal hosts.
 *  (Stricter than the legacy packer gate in hosters.js, which allows
 *  http — candidates here are probed via the https-only pinned
 *  transport, so an http candidate could only ever be emitted
 *  unprobed; fail closed instead.) */
function isEmittableUrl(u) {
  try {
    const p = new URL(u);
    if (p.protocol !== 'https:') return false;
    if (p.username || p.password) return false;
    if (p.port && p.port !== '443') return false;
    const h = p.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h || isLoopbackHost(h) || h.endsWith('.local') || h.endsWith('.localhost')) return false; // Phase 13 (B10): *.localhost rejected (isLoopbackHost covers bare localhost only)
    if (require('node:net').isIP(h) && isProhibitedIp(h)) return false;
    return true;
  } catch { return false; }
}

/** Decode the escapes that legitimately appear in player configs before
 *  URL extraction: HTML entities in signed query strings and JS string
 *  escapes. Applied to candidate *values*, never to the whole document
 *  (which would corrupt packed payloads). Fail-closed note: a literal
 *  trailing backslash in a token is trimmed (signature mismatch ->
 *  probe invalid -> dropped, never wrongly emitted). */
function decodeCandidateValue(v) {
  let s = String(v || '');
  s = s.replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;/gi, "'")
    .replace(/&#34;/gi, '"');
  return s.replace(/\\+$/, '').trim();
}

function resolveCandidate(raw, baseUrl) {
  let s = decodeCandidateValue(raw);
  if (!s || /\s/.test(s)) return null;
  if (s.startsWith('//')) s = 'https:' + s;
  try {
    const abs = baseUrl ? new URL(s, baseUrl).href : new URL(s).href;
    return isEmittableUrl(abs) ? abs : null;
  } catch { return null; }
}

function kindOfUrl(u) {
  const path = (() => { try { return new URL(u).pathname.toLowerCase(); } catch { return String(u).toLowerCase(); } })();
  if (/\.m3u8$/i.test(path)) return 'hls';
  if (/\.mp4$/i.test(path)) return 'mp4';
  return 'unknown';
}

/** Decoy/sample filter on the URL *pathname* only (signed query tokens
 *  must never trigger it). */
function isDecoyPath(u) {
  let path = '';
  try { path = new URL(u).pathname.toLowerCase(); } catch { path = String(u || '').toLowerCase(); }
  if (/big[-_ ]?buck[-_ ]?bunny|elephants?[-_ ]?dream|sintel|tears[-_ ]of[-_ ]steel|for[-_ ]bigger|bipbop|samplevideo|(^|[\/_-])bbb([\/.]|$)/.test(path)) return true;
  return /(^|[\/_-])(sample|trailer|promo)([\/_.-]|$)/.test(path);
}

const STRUCTURED_KEYS = ['file', 'source', 'src', 'url', 'hls', 'mp4', 'stream', 'playUrl', 'videoUrl', 'mediaUrl'];

function looksUrlishValue(s) {
  if (!s) return false;
  const t = decodeCandidateValue(s);
  if (t.length < 8) return false;
  if (/^(https?:)?\/\//i.test(t)) return true;
  if (t.startsWith('/') && /\.(m3u8|mp4)(\?|#|$)/i.test(t + '?')) return true;
  if (/^\.\.?\//.test(t) && /\.(m3u8|mp4)(\?|#|$)/i.test(t + '?')) return true;
  return false;
}

/**
 * Harvest media candidates from embed HTML (already-unpacked text may be
 * passed concatenated by the caller). Returns deduped candidates in
 * precedence order: [{url, kind, via}]. Pure; never throws.
 */
function extractMediaCandidates(text, baseUrl) {
  const out = [];
  const seen = new Set();
  // Phase 13 (adversarial B1/B6/B11): bound work — comments stripped
  // (bait in comments never harvested), input sliced, candidate cap.
  const doc = String(text || '').slice(0, 2 * 1024 * 1024).replace(/<!--[\s\S]*?-->/g, ' ');
  const push = (raw, via) => {
    if (out.length >= 64) return;
    const abs = resolveCandidate(raw, baseUrl);
    if (!abs || seen.has(abs) || isDecoyPath(abs)) return;
    seen.add(abs);
    out.push({ url: abs, kind: kindOfUrl(abs), via });
  };
  try {
    // 1. Structured keys (quoted or unquoted JSON/JS values).
    const keyRe = new RegExp(`["']?\\b(${STRUCTURED_KEYS.join('|')})["']?\\s*[:=]\\s*["']([^"'\\s<>]{4,})["']`, 'gi');
    for (const m of doc.matchAll(keyRe)) {
      // Skip keys glued to a preceding word/hyphen char (data-src=…).
      if (m.index > 0 && /[\w-]/.test(doc[m.index - 1])) continue;
      if (looksUrlishValue(m[2])) push(m[2], 'structured');
    }
    // 2. Media tags + meta.
    for (const m of doc.matchAll(/<(?:video|source)[^>]{0,1024}?\bsrc\s*=\s*["']([^"']+)["']/gi)) push(m[1], 'tag');
    for (const m of doc.matchAll(/<meta[^>]{0,1024}?(?:og:video(?::secure_url)?|twitter:player:stream)[^>]{0,1024}?content\s*=\s*["']([^"']+)["']/gi)) push(m[1], 'meta');
    for (const m of doc.matchAll(/<meta[^>]{0,1024}?content\s*=\s*["']([^"']+)["'][^>]{0,1024}?(?:og:video(?::secure_url)?|twitter:player:stream)/gi)) push(m[1], 'meta');
    // 3. Bare media URLs: absolute, escaped, protocol-relative, relative.
    //    The extension lookahead stops `.m3u8.mp4` truncating at `.m3u8`.
    const bareRe = /(?:^|["'=\s(])(https?:\\?\/\\?\/[^\s"'`<>|]{1,768}?\.(?:m3u8|mp4)(?![A-Za-z0-9.])(?:[?#][^\s"'`<>|]{0,512})?|\/\/[^\s"'`<>|]{1,768}?\.(?:m3u8|mp4)(?![A-Za-z0-9.])(?:[?#][^\s"'`<>|]{0,512})?|\/[^\s"'`<>|]{1,768}?\.(?:m3u8|mp4)(?![A-Za-z0-9.])(?:[?#][^\s"'`<>|]{0,512})?)/gi;
    for (const m of doc.matchAll(bareRe)) push(m[1], 'bare');
  } catch {}
  return out;
}

/** Iframe srcs (resolved + emit-gated), deduped, capped. Pure. */
function extractIframeSrcs(text, baseUrl, cap = 2) {
  const out = [];
  const seen = new Set();
  try {
    for (const m of String(text || '').matchAll(/<iframe[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      const abs = resolveCandidate(m[1], baseUrl);
      if (!abs || seen.has(abs)) continue;
      if (baseUrl && abs.split('?')[0].split('#')[0].replace(/\/$/, '') === String(baseUrl).split('?')[0].split('#')[0].replace(/\/$/, '')) continue;
      seen.add(abs);
      out.push(abs);
      if (out.length >= cap) break;
    }
    for (const m of String(text || '').matchAll(/<iframe[^>]*\bsrc\s*=\s*([^\s>"'][^\s>]*)\/?>/gi)) {
      const abs = resolveCandidate(m[1], baseUrl);
      if (!abs || seen.has(abs)) continue;
      seen.add(abs);
      out.push(abs);
      if (out.length >= cap) break;
    }
  } catch {}
  return out;
}

/** Same-registrable-domain check for iframe chasing (adversarial C):
 *  chased iframes must belong to the embed page's own registrable
 *  domain — arbitrary cross-host ad/tracker iframes are never fetched.
 *  Uses the same small second-level-suffix set as hostMatch.js. */
const { registrableOf } = require('./hostMatch');
function registrableHost(host) {
  return registrableOf(host);
}
const MULTI_TENANT_SUFFIXES = ['github.io', 'vercel.app', 'workers.dev', 'pages.dev', 'blogspot.com', 'netlify.app', 'herokuapp.com', 'glitch.me', 'firebaseapp.com', 'azurewebsites.net'];
function sameRegistrable(a, b) {
  try {
    const reg = (u) => {
      const h = new URL(u).hostname.toLowerCase();
      for (const suf of MULTI_TENANT_SUFFIXES) {
        if (h === suf || h.endsWith('.' + suf)) return h.split('.').slice(-2).join('.');
      }
      return registrableHost(h);
    };
    return reg(a) === reg(b);
  } catch { return false; }
}

/** Referer value with the query/fragment stripped — full embed URLs
 *  (which may carry tokens) are never sent as Referer (adversarial C). */
function refererOf(u) {
  try {
    const p = new URL(u);
    return `${p.origin}${p.pathname}`;
  } catch { return ''; }
}

/** Strong anti-bot/challenge markers. Weak mentions of "cloudflare" in
 *  ordinary page chrome do not count. Pure. */
const CHALLENGE_RE = /challenges\.cloudflare\.com|turnstile|grecaptcha|h-captcha|cf_chl|checking your browser|ddos-?guard|captcha-box/i;
function looksLikeChallenge(text) {
  try { return CHALLENGE_RE.test(String(text || '').slice(0, 262144)); } catch { return false; }
}

/** Height from real `#EXT-X-STREAM-INF` attribute lines only (anchored;
 *  comment-spoofed RESOLUTION text is ignored — adversarial D H4). Pure. */
function parseHlsHeightFromText(text) {
  let best = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('#EXT-X-STREAM-INF')) continue;
    const m = t.match(/RESOLUTION=\d+x(\d+)/i);
    if (m) { const h = parseInt(m[1], 10) || 0; if (h > best && h <= 4320) best = h; } // Phase 13 (B12): clamp advertised height (<=8K)
  }
  return best;
}

function parsePlaylistLines(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim());
  let isMaster = false;
  let hasTag = false;
  let firstUri = null;
  let mapUri = null;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF')) { isMaster = true; hasTag = true; }
    else if (line.startsWith('#EXTINF')) { hasTag = true; }
    else if (line.startsWith('#EXT-X-MAP:') && !mapUri) {
      mapUri = (line.match(/URI="([^"]+)"/i) || [])[1] || null;
      hasTag = true;
    } else if (!line.startsWith('#') && !firstUri) {
      firstUri = line;
    }
  }
  return { isMaster, hasTag, firstUri, mapUri };
}

function classifySegmentBytes(buf) {
  if (!buf || !buf.length) return 'unknown';
  // PNG-wrapped TS (journal-confirmed family): definite reject.
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'bad';
  // TS: at least one full packet with the next sync aligned (B3: a
  // lone 'G' byte or tiny crafted prefix is inconclusive, not valid).
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'bad'; // JPEG disguised as media segment
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'GIF8') return 'bad';
  if (buf[0] === 0x47 && buf.length >= 188 && (buf.length % 188 === 0 || buf[188] === 0x47)) return 'ok';
  if (buf.length >= 8) {
    const box = buf.subarray(4, 8).toString('latin1');
    if (box === 'ftyp' || box === 'styp' || box === 'moof') {
      const size = buf.readUInt32BE(0);
      if (size >= 8 && size <= 1048576) return 'ok';
      return 'unknown'; // absurd box size: crafted label, inconclusive
    }
  }
  const head = buf.subarray(0, 64).toString('utf8');
  if (head.trimStart().startsWith('<') || head.trimStart().startsWith('{')) return 'bad';
  return 'unknown';
}

async function fetchPrefixBytes(url, headers, signal, timeoutMs) {
  try {
    const res = await safeFetchBytes(url, {
      headers: { 'User-Agent': UA_STR, ...headers, Range: 'bytes=0-255' },
      signal, timeoutMs, maxBytes: 16384, prefixBytes: 4096,
    });
    if (!res || (res.status !== 200 && res.status !== 206)) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch { return null; }
}

/**
 * First-segment sync check for a playlist body already fetched.
 * Returns 'ok' | 'bad' | 'unknown'. Masters recurse one level into the
 * first variant playlist. EXT-X-MAP init segments use the box check.
 * Bounded: ≤2 extra fetches, prefix reads only.
 */
async function probeSegmentSync(text, playlistUrl, headers, signal, timeoutMs, depth = 0) {
  try {
    const { isMaster, firstUri, mapUri } = parsePlaylistLines(text);
    if (mapUri) {
      const abs = new URL(mapUri, playlistUrl).href;
      if (!isEmittableUrl(abs)) return 'unknown';
      const buf = await fetchPrefixBytes(abs, headers, signal, timeoutMs);
      return buf ? classifySegmentBytes(buf) : 'unknown';
    }
    if (!firstUri) return 'bad';
    const uriAbs = new URL(firstUri, playlistUrl).href;
    if (isMaster && depth === 0) {
      if (!isEmittableUrl(uriAbs)) return 'unknown';
      const vr = await safeFetchText(uriAbs, {
        headers: { 'User-Agent': UA_STR, ...headers },
        signal, timeoutMs, maxBytes: 1024 * 1024,
      });
      if (!vr || !vr.ok) return 'unknown';
      const vText = await vr.text();
      if (!String(vText || '').trimStart().startsWith('#EXTM3U')) return 'bad';
      return probeSegmentSync(vText, vr.url || uriAbs, headers, signal, timeoutMs, 1);
    }
    if (!isEmittableUrl(uriAbs)) return 'unknown';
    const buf = await fetchPrefixBytes(uriAbs, headers, signal, timeoutMs);
    return buf ? classifySegmentBytes(buf) : 'unknown';
  } catch { return 'unknown'; }
}

/**
 * Bounded HLS probe. Verdicts:
 *  valid   — playlist-shaped (anchored #EXTM3U, tag, URI line) and the
 *            first segment sync-checks ok (TS sync / fMP4 box)
 *  invalid — HTTP error, non-playlist/HTML/JSON body, no URI line, or a
 *            segment that is HTML/PNG-wrapped
 *  unverified — transport failure/timeout or inconclusive segment check
 */
async function probeHlsCandidate(url, headers = {}, signal = null, timeoutMs = 2500) {
  const out = (verdict, height, reason) => ({ verdict, height: height || 0, reason });
  try {
    const res = await safeFetchText(url, {
      headers: { 'User-Agent': UA_STR, ...headers },
      signal, timeoutMs, maxBytes: 1024 * 1024
    });
    if (!res || !res.ok) {
      const st = res && res.status;
      // Phase 13 integrity: only 404/410 are definite-invalid (gone);
      // 401/403/429/5xx are inconclusive (hotlink/IP/header-gated CDNs
      // may still play in the client) -> unverified, never dropped
      // as definite-invalid on status alone.
      if (st === 404 || st === 410) return out('invalid', 0, reasonForHttpStatus(st));
      return out('unverified', 0, reasonForHttpStatus(st));
    }
    const text = String(await res.text());
    const t = text.replace(/^\uFEFF/, '').trimStart();
    if (t.startsWith('<') || t.startsWith('{')) return out('invalid', 0, 'invalid_media');
    if (!t.startsWith('#EXTM3U')) return out('invalid', 0, 'invalid_media');
    const parsed = parsePlaylistLines(t);
    if (!parsed.hasTag || (!parsed.firstUri && !parsed.mapUri)) return out('invalid', 0, 'invalid_media');
    const height = parseHlsHeightFromText(t);
    if (signal && signal.aborted) return out('unverified', height, 'cancelled');
    const seg = await probeSegmentSync(t, res.url || url, headers, signal, Math.min(timeoutMs, 2000));
    if (seg === 'bad') return out('invalid', height, 'invalid_media');
    if (seg === 'ok') return out('valid', height, undefined);
    return out('unverified', height, 'provider_request_failed');
  } catch (e) {
    const reason = (signal && signal.aborted) ? 'cancelled' : 'media_validation_timeout';
    return out('unverified', 0, reason);
  }
}

/**
 * Probe-gate a candidate list into stream objects.
 * Emission order: valid HLS, valid MP4, valid extensionless, then
 * unverified HLS/MP4 (demoted). Probing is capped per kind and every
 * emitted candidate was probed (no unprobed emission past the cap);
 * an aborted signal stops all further emission. MP4s are probed when
 * no *valid* HLS was found (an unverified HLS decoy no longer shadows
 * a signature-valid MP4). Extensionless candidates emit only on a
 * valid probe. Never throws.
 * opts: { sourceLabel, customTitle, hosterName, headers, signal,
 *         maxPerKind=4, hlsTimeoutMs=2500 }
 */
async function buildStreamsFromCandidates(candidates, opts = {}) {
  const {
    sourceLabel = 'Stream', customTitle = '', hosterName = 'Hoster',
    headers = {}, signal = null, maxPerKind = 4, hlsTimeoutMs = 2500,
  } = opts;
  const aborted = () => !!(signal && signal.aborted);
  const list = (Array.isArray(candidates) ? candidates : []).filter(c => c && c.url && isEmittableUrl(c.url));
  const title = `🎬 ${customTitle || sourceLabel}\n📺 LABEL • 🔊 Nyelv ismeretlen • 🌐 ${hosterName}`;
  const mk = (url, kindLabel, extra) => ({
    name: `🇭🇺 ${sourceLabel}\\n${kindLabel}`,
    title: title.replace('LABEL', kindLabel),
    url,
    quality: kindLabel,
    height: 0,
    heightSource: 'none',
    huEvidence: 'none',
    headers,
    ...extra,
  });

  const validHls = [], unverifiedHls = [], validMp4 = [], unverifiedMp4 = [], validExt = [];

  // Known-extension HLS: probe within budget; invalid dropped.
  let hlsProbes = 0;
  for (const c of list.filter(x => x.kind === 'hls')) {
    if (hlsProbes >= maxPerKind || aborted()) break;
    hlsProbes++;
    const pr = await probeHlsCandidate(c.url, headers, signal, hlsTimeoutMs);
    if (aborted()) break; // Phase 13 integrity: verdicts under cancellation never emit
    if (pr.verdict === 'invalid') { noteReason(pr.reason || 'invalid_media', 'media'); continue; }
    const height = pr.height || 0;
    const label = height ? `${height}p HLS` : 'HLS';
    const s = mk(c.url, label, { isHls: true, hlsVerified: pr.verdict === 'valid', height, heightSource: height ? 'probe' : 'none' });
    (pr.verdict === 'valid' ? validHls : unverifiedHls).push(s);
  }

  // MP4 only when no valid HLS (unverified HLS must not shadow it),
  // unless probeAllKinds (Byse: ranked same-essence alternatives).
  if ((!validHls.length || opts.probeAllKinds) && !aborted()) {
    let mp4Probes = 0;
    for (const c of list.filter(x => x.kind === 'mp4')) {
      if (mp4Probes >= maxPerKind || aborted()) break;
      mp4Probes++;
      const sig = await probeMp4Signature(c.url, headers, 2000, signal);
      if (aborted()) break;
      if (sig.verdict === 'invalid') { noteReason(sig.reason || 'invalid_media', 'media'); continue; }
      const verified = sig.verdict === 'valid';
      const s = mk(c.url, 'MP4', { isHls: false, mp4Verified: verified });
      (verified ? validMp4 : unverifiedMp4).push(s);
    }
  }

  // Extensionless: valid probe only.
  if (!validHls.length && !validMp4.length && !aborted()) {
    let tried = 0;
    for (const c of list.filter(x => x.kind === 'unknown')) {
      if (tried >= 3 || aborted()) break;
      tried++;
      const pr = await probeHlsCandidate(c.url, headers, signal, hlsTimeoutMs);
      if (aborted()) break;
      if (pr.verdict === 'valid') {
        const height = pr.height || 0;
        const label = height ? `${height}p HLS` : 'HLS';
        validExt.push(mk(c.url, label, { isHls: true, hlsVerified: true, height, heightSource: height ? 'probe' : 'none' }));
        continue;
      }
      if (pr.verdict === 'invalid') noteReason(pr.reason || 'invalid_media', 'media');
      else if (aborted()) break;
      const sig = await probeMp4Signature(c.url, headers, 2000, signal);
      if (aborted()) break;
      if (sig.verdict === 'valid') validExt.push(mk(c.url, 'MP4', { isHls: false, mp4Verified: true }));
      else if (sig.verdict === 'invalid') noteReason(sig.reason || 'invalid_media', 'media');
    }
  }

  return [...validHls, ...validMp4, ...validExt, ...unverifiedHls, ...unverifiedMp4];
}

/**
 * Fetch an embed page (pinned safeFetch), harvest candidates, and when
 * the page itself yields no *emitted* streams, follow up to
 * `maxIframes` same-registrable-domain iframe documents (depth 1) with
 * a query-stripped parent Referer. An aggregate deadline
 * (`totalBudgetMs`, default 12 s, combined with the caller signal)
 * bounds the whole extraction — doc fetches, iframe chases and probes
 * all draw from it (adversarial C amplification bound).
 * Returns { streams, candidates, fetchedShapes, fetchOk } — shapes are
 * host+path only (never signed URLs) and are for diagnostics only.
 * opts: { signal, timeoutMs=6000, maxBytes=2MiB, unpackText(html)->string|null,
 *         maxIframes=2, totalBudgetMs=12000, ...buildOpts }
 */
async function extractFromEmbedPage(embedUrl, opts = {}) {
  const {
    signal = null, timeoutMs = 6000, maxBytes = 2 * 1024 * 1024,
    unpackText = null, maxIframes = 2, totalBudgetMs = 12000, buildOpts = {},
  } = opts;
  const shapeOf = (u) => { try { const x = new URL(u); return `${x.hostname}${x.pathname}`; } catch { return 'invalid'; } };
  const fetchedShapes = [];
  const totalSignal = totalBudgetMs ? combineSignal(signal, totalBudgetMs) : signal;
  async function fetchDoc(url, referer) {
    return safeFetchText(url, {
      headers: { 'User-Agent': UA_STR, Referer: refererOf(referer || url) },
      signal: totalSignal, timeoutMs, maxBytes
    });
  }
  const harvest = (html, pageUrl) => {
    let text = String(html || '');
    if (typeof unpackText === 'function') {
      try { const u = unpackText(text); if (u) text = `${text}\n${String(u).slice(0, 1024 * 1024)}`; } catch {} // Phase 13 (B2): bounded unpacked contribution
    }
    return extractMediaCandidates(text, pageUrl);
  };

  let r;
  try { r = await fetchDoc(embedUrl, embedUrl); } catch { noteReason('provider_request_failed', 'embed'); return { streams: [], candidates: [], fetchedShapes, fetchOk: false }; }
  if (!r || !r.ok) { noteReason(reasonForHttpStatus(r && r.status), 'embed'); return { streams: [], candidates: [], fetchedShapes, fetchOk: false }; }
  const html = await r.text();
  const finalUrl = r.url || embedUrl;
  fetchedShapes.push(shapeOf(finalUrl));

  const hasValidStream = (ss) => (ss || []).some(x => x.hlsVerified === true || x.mp4Verified === true);
  let candidates = harvest(html, finalUrl);
  let streams = candidates.length
    ? await buildStreamsFromCandidates(candidates, { signal: totalSignal, ...buildOpts })
    : [];
  if (streams.length && hasValidStream(streams)) return { streams, candidates, fetchedShapes, fetchOk: true };
  // Phase 13 (adversarial B4): unverified-only results are a fallback,
  // not a terminal answer — still chase iframes for a valid source.
  let fallbackStreams = streams.length ? streams : [];

  if (looksLikeChallenge(html) && !candidates.length) {
    noteReason('blocked_or_auth', 'embed');
    return { streams: [], candidates: [], fetchedShapes, fetchOk: true };
  }

  // Same-registrable-domain iframe chase only (adversarial C): adverts
  // and trackers on foreign registrables are never fetched.
  const iframes = extractIframeSrcs(html, finalUrl, maxIframes + 2)
    .filter(f => sameRegistrable(f, finalUrl))
    .slice(0, maxIframes);
  for (const fUrl of iframes) {
    if (totalSignal && totalSignal.aborted) break;
    let fr;
    try { fr = await fetchDoc(fUrl, finalUrl); } catch { continue; }
    if (!fr || !fr.ok) continue;
    const fHtml = await fr.text();
    fetchedShapes.push(shapeOf(fr.url || fUrl));
    const fCands = harvest(fHtml, fr.url || fUrl);
    if (!fCands.length) {
      if (looksLikeChallenge(fHtml)) noteReason('blocked_or_auth', 'embed');
      continue;
    }
    candidates = fCands;
    const fStreams = await buildStreamsFromCandidates(fCands, { signal: totalSignal, ...buildOpts });
    if (fStreams.length && hasValidStream(fStreams)) { streams = fStreams; break; }
    if (fStreams.length && !fallbackStreams.length) fallbackStreams = fStreams;
  }
  if (!streams.length && fallbackStreams.length) streams = fallbackStreams;
  if (!streams.length && !candidates.length) noteReason('extraction_failed', 'embed');
  return { streams, candidates, fetchedShapes, fetchOk: true };
}

module.exports = {
  isEmittableUrl,
  decodeCandidateValue,
  resolveCandidate,
  kindOfUrl,
  isDecoyPath,
  extractMediaCandidates,
  extractIframeSrcs,
  sameRegistrable,
  refererOf,
  looksLikeChallenge,
  parseHlsHeightFromText,
  parsePlaylistLines,
  classifySegmentBytes,
  probeHlsCandidate,
  buildStreamsFromCandidates,
  extractFromEmbedPage,
};
