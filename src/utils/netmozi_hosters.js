'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { prepareStreamRuby, registerRubySession, resolveProxyBase, RUBY_HEADERS } = require('./streamruby');
const net = require('node:net');
const { isProhibitedIp, resolveValidated, isLoopbackHost, orderValidatedAddresses, isRetryablePreResponseError, headersWithContentLength } = require('./safeFetch');
const { parseEmbedUrl, regIs, segIs, hosterGate } = require('./hostMatch');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const DOWNLOAD_ONLY_HOSTS = [
  'frdl.io', 'fredl.ru', 'katfile.', 'uploady.', 'rapidgator.', 'turbobit.',
  'nitroflare.', 'ddownload.', '1fichier.', 'mega.nz', 'mediafire.com',
  'diablotorrent', 'myupload.us'
];

const IP_LOCKED_HOST_PATTERNS = [
  'cloudwindow-route',
  'ugc-cdn',
  'vmpx.online',
  'vmnow.online',
  'r66nv9ed.com',
  'sprintcdn',
  '97bf1.com'
];

function isDownloadOnlyHost(url) {
  // Phase 11I (2E): hostname-scoped matching (mirrors the discovery
  // registry rules) — a download-only name in path/query no longer
  // suppresses a legitimate direct-media URL.
  const P = parseEmbedUrl(url);
  if (!P) return false;
  return DOWNLOAD_ONLY_HOSTS.some(h => {
    const pat = h.replace(/\.$/, '').toLowerCase();
    if (pat.includes('.')) return regIs(P, pat);
    return segIs(P, pat) || P.labels.includes(pat);
  });
}

/**
 * Checks whether a resolved media URL is bound to the scraper's egress IP or ASN.
 */
function isUrlIpLocked(mediaUrl) {
  if (!mediaUrl || typeof mediaUrl !== 'string') return false;
  const lower = mediaUrl.toLowerCase();
  if (IP_LOCKED_HOST_PATTERNS.some(p => lower.includes(p))) return true;
  if (/[?&]asn=\d+/i.test(mediaUrl)) return true;
  if (/token=[^&]*-\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}-/i.test(mediaUrl)) return true;
  if (/[?&]i=(?!0\.3(?:&|$)|0\.0(?:&|$))\d{1,3}\.\d{1,3}/i.test(mediaUrl)) return true;
  return false;
}

const HTTP_REQUEST_MAX_BODY_BYTES = 4 * 1024 * 1024;
function httpRequest(targetUrl, options = {}, redirectsLeft = 4) {
  return new Promise((resolve) => {
    let settled = false;
    let onAbort = null;
    const done = (v) => {
      if (!settled) {
        settled = true;
        // Phase 11H: detach the abort listener on settle (previously
        // leaked on shared parent signals for the request's lifetime).
        if (options.signal && onAbort) { try { options.signal.removeEventListener('abort', onAbort); } catch {} onAbort = null; }
        resolve(v);
      }
    };
    // Phase 11P: capture ALS context at entry — AbortSignal listeners
    // do not propagate ALS in Node, so listener-driven settles would
    // otherwise lose the cancelled event.
    const diagCtx = (() => { try { return require('./scraper_status').getStatusContext(); } catch { return null; } })();
    const settleEmpty = (reasonCode) => {
      if (reasonCode) {
        try {
          const ss = require('./scraper_status');
          ss.withStatusContext(diagCtx, () => ss.noteReason(reasonCode, 'embed'));
        } catch {}
      }
      done({ status: 0, finalUrl: targetUrl, headers: {}, body: '' });
    };
    (async () => {
    try {
      const u = new URL(targetUrl);
      if (u.username || u.password) { settleEmpty('invalid_url_or_redirect'); return; }
      // Phase 11H: DNS-pin in place (Agent B verdict: migrate-with-
      // caveat). Resolve once, validate every answer, connect to the
      // validated IP with SNI/Host preserved. Any-port and http:
      // semantics are preserved (no validateSafeUrl port/scheme bans);
      // cross-host redirect header stripping below is unchanged.
      // Test-only seams: options.dnsLookup / options.allowLoopbackHttp.
      const hostLc = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (net.isIP(hostLc) && isProhibitedIp(hostLc)
        && !(options.allowLoopbackHttp === true && isLoopbackHost(hostLc))) { settleEmpty('invalid_url_or_redirect'); return; }
      let addrs;
      try {
        addrs = await resolveValidated(hostLc, {
          signal: options.signal || null,
          dnsLookup: options.dnsLookup,
          allowLoopbackHttp: options.allowLoopbackHttp === true,
        });
      } catch (e) { settleEmpty(require('./scraper_status').diagFromErr(e, options.signal)); return; }
      // Phase 11J: ordered fallback over ALL validated addresses (was
      // first-address-only, the documented residual). Retry policy
      // mirrors safeFetch: only pre-response errors are retried to the
      // next address, certificate errors never, and POST retries only
      // connect-phase codes (a possibly-delivered request is never
      // resent). Per-attempt wire behavior (headers/Host/SNI) is
      // identical across attempts.
      const client = u.protocol === 'http:' ? http : https;
      const method = options.method || 'GET';
      const attemptOnce = (cand) => new Promise((resA) => {
        let gotResponse = false;
        let settledA = false;
        let myAbort = null;
        const finish = (v, detachAbort) => {
          if (settledA) return;
          settledA = true;
          if (detachAbort && options.signal && myAbort) {
            try { options.signal.removeEventListener('abort', myAbort); } catch {}
            if (onAbort === myAbort) onAbort = null;
          }
          resA(v);
        };
        const req = client.request({
          hostname: cand.address,
          family: cand.family,
          servername: u.protocol === 'https:' ? u.hostname : undefined,
          // Phase 11J: explicit verification (was Node's implicit
          // default). options.ca is a test seam; production passes none.
          ...(u.protocol === 'https:' ? { rejectUnauthorized: true, ca: options.ca } : {}),
          port: u.port || undefined,
          path: u.pathname + u.search,
          method,
          timeout: options.timeout || 7000,
          headers: headersWithContentLength({
            'User-Agent': UA,
            ...(options.headers || {}),
            Host: u.host
          }, options.body)
        }, (res) => {
          gotResponse = true;
          finish({ handled: true }, false);
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          // Phase 11G: validate redirect hops before following — no
          // credentials, no private literal destinations, no https
          // downgrade; cross-host hops strip sensitive headers.
          let nextObj;
          try { nextObj = new URL(res.headers.location, targetUrl); } catch { settleEmpty('invalid_url_or_redirect'); return; }
          const nh = nextObj.hostname.toLowerCase().replace(/^\[|\]$/g, '');
          if (nextObj.username || nextObj.password
            || (u.protocol === 'https:' && nextObj.protocol !== 'https:')
            || (net.isIP(nh) && isProhibitedIp(nh))) { settleEmpty('invalid_url_or_redirect'); return; }
          let nextOptions = options;
          if (nh !== u.hostname.toLowerCase()) {
            const cleanHeaders = {};
            for (const [k, v] of Object.entries(options.headers || {})) {
              if (!/^(authorization|cookie|x-forwarded-for|x-real-ip|client-ip|forwarded)$/i.test(k)) cleanHeaders[k] = v;
            }
            nextOptions = { ...options, headers: cleanHeaders };
          }
          httpRequest(nextObj.toString(), nextOptions, redirectsLeft - 1).then(done); return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', d => {
          bytes += d.length;
          if (bytes > HTTP_REQUEST_MAX_BODY_BYTES) { req.destroy(); settleEmpty('provider_request_failed'); return; }
          chunks.push(d);
        });
        res.on('end', () => done({
          status: res.statusCode,
          finalUrl: targetUrl,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        }));
        });
        req.on('timeout', () => {
          try { req.destroy(); } catch {}
          if (gotResponse) { settleEmpty('timeout'); finish({ handled: true }, false); return; }
          const e = new Error('request timeout'); e.code = 'ETIMEDOUT'; e.attemptTimeout = true;
          finish({ err: e }, true);
        });
        req.on('error', (e) => {
          if (gotResponse) { finish({ handled: true }, false); return; }
          finish({ err: e }, true);
        });
        if (options.signal) {
          if (options.signal.aborted) { try { req.destroy(); } catch {} settleEmpty('cancelled'); finish({ handled: true }, false); return; }
          myAbort = () => { try { req.destroy(); } catch {} settleEmpty('cancelled'); };
          onAbort = myAbort;
          options.signal.addEventListener('abort', myAbort, { once: true });
        }
        if (options.body) req.write(options.body);
        req.end();
      });
      for (const cand of orderValidatedAddresses(addrs)) {
        if (options.signal && options.signal.aborted) { settleEmpty('cancelled'); return; }
        const outcome = await attemptOnce(cand);
        if (outcome.handled) return;
        if (!isRetryablePreResponseError(outcome.err, String(method).toUpperCase())) { settleEmpty(require('./scraper_status').diagFromErr(outcome.err, options.signal)); return; }
      }
      settleEmpty('provider_request_failed');
    } catch (e) {
      settleEmpty(require('./scraper_status').diagFromErr(e, options.signal));
    }
    })().catch((e) => settleEmpty(require('./scraper_status').diagFromErr(e, options.signal)));
  });
}

function generalUnpack(html) {
  const results = [];
  if (!html) return results;
  const re = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\((['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\((['"])\|\7\)/g;
  for (const m of html.matchAll(re)) {
    let p = m[2];
    const a = parseInt(m[3], 10);
    let c = parseInt(m[4], 10);
    const k = m[6].split('|');
    // Phase 11K (Agent B): bound page-controlled a/c (a<2 recurses
    // forever in encode; huge c loops over the payload).
    if (!Number.isFinite(a) || a < 2 || !Number.isFinite(c) || c <= 0 || c > 10000) continue;
    const encode = (n) => {
      const prefix = n < a ? '' : encode(Math.floor(n / a));
      const rem = n % a;
      return prefix + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
    };
    while (c--) {
      if (k[c]) {
        p = p.replace(new RegExp('\\b' + encode(c) + '\\b', 'g'), k[c]);
      }
    }
    results.push(p);
  }
  return results;
}

function inferHeightWithSource(text) {
  const s = String(text || '');
  if (/\b2160p?\b|\b4k\b|\buhd\b/i.test(s)) return { height: 2160, source: 'declared' };
  if (/\b1080p?\b|\bfhd\b|\bfull\s*hd\b/i.test(s)) return { height: 1080, source: 'declared' };
  if (/\b720p?\b/i.test(s)) return { height: 720, source: 'declared' };
  if (/\b480p?\b|\bsd\b|\bdvd\b/i.test(s)) return { height: 480, source: 'declared' };
  if (/\b360p?\b/i.test(s)) return { height: 360, source: 'declared' };
  return { height: 0, source: 'none' };
}

function inferHeight(text, fallback = 720) {
  const s = String(text || '');
  if (/\b2160p?\b|\b4k\b|\buhd\b/i.test(s)) return 2160;
  if (/\b1080p?\b|\bfhd\b|\bfull\s*hd\b/i.test(s)) return 1080;
  if (/\b720p?\b/i.test(s)) return 720;
  if (/\b480p?\b|\bsd\b|\bdvd\b/i.test(s)) return 480;
  if (/\b360p?\b/i.test(s)) return 360;
  return fallback;
}

function buildStreamObject({ url, playerUrl, sourceLabel, customTitle, hosterName, height, isHls, headers, huEvidence, heightSource }) {
  const evidence = huEvidence || 'none';
  const src = heightSource || (Number.isFinite(height) && height > 0 ? 'declared' : 'none');
  // Phase 9 (C-F2): a 'declared' source without a finite height is still
  // unknown — never invent 720 here.
  const h = Number.isFinite(height) ? height : 0;
  const kindLabel = isHls ? 'HLS' : 'MP4';
  const qStr = h > 0 ? `${h}p` : kindLabel;
  // Phase 9 (B4): inband/rendition are Hungarian media evidence (sorter
  // tiers above 'row') — label them consistently with their rank.
  const langLabel = (['pts', 'inband', 'rendition', 'row'].includes(evidence)) ? '🔊 Magyar'
    : evidence === 'en' ? '🔊 Nem magyar szinkron' : '🔊 Nyelv ismeretlen';
  const reqHeaders = headers || {};
  return {
    name: `🇭🇺 ${sourceLabel}\n${qStr} ${kindLabel}`,
    title: `🎬 ${customTitle || sourceLabel}\n📺 ${qStr} ${kindLabel} • ${langLabel} • 🌐 ${hosterName}`,
    url,
    playerUrl: playerUrl || url,
    quality: qStr,
    height: h,
    heightSource: src,
    huEvidence: evidence,
    ...(isHls && !['pts', 'inband', 'rendition'].includes(evidence) && src === 'none' ? { hlsVerified: false } : {}),
    isHls: Boolean(isHls),
    hoster: hosterName,
    source: 'netmozi',
    headers: reqHeaders,
    // Phase 11T: an empty proxyHeaders object still triggers the
    // player's local /proxy/ route (which breaks relative HLS
    // segment paths) while injecting no headers — proxied backend
    // sessions (headers {}) must omit it entirely. Direct streams
    // with real headers keep it.
    behaviorHints: {
      notWebReady: false,
      ...(Object.keys(reqHeaders).length > 0 ? { proxyHeaders: { request: reqHeaders } } : {})
    }
  };
}

function b64urlDecode(str) {
  let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

function decryptBysePlayback(playback) {
  if (!playback || playback.algorithm !== 'AES-256-GCM') return null;
  if (!Array.isArray(playback.key_parts) || !playback.iv || !playback.payload) return null;

  const tryIndices = [];
  const v = parseInt(playback.version, 10);
  if (Number.isInteger(v) && v >= 1 && v <= playback.key_parts.length && (30 - v) < playback.key_parts.length) {
    tryIndices.push([v - 1, 30 - v]);
  }

  for (const [idx1, idx2] of tryIndices) {
    try {
      const key = Buffer.concat([b64urlDecode(playback.key_parts[idx1]), b64urlDecode(playback.key_parts[idx2])]);
      const iv = b64urlDecode(playback.iv);
      const buf = b64urlDecode(playback.payload);
      if (key.length !== 32 || iv.length !== 12 || buf.length <= 16) continue;
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(buf.subarray(buf.length - 16));
      const plain = Buffer.concat([decipher.update(buf.subarray(0, buf.length - 16)), decipher.final()]).toString('utf8');
      return JSON.parse(plain);
    } catch {
      // ignore mismatch
    }
  }
  return null;
}

async function extractStreamRuby(url, sourceLabel, customTitle, hostUrl = null, signal = null) {
  const decision = await prepareStreamRuby(url, signal);
  if (!decision || !decision.masterUrl) return [];
  const origin = (() => { try { return new URL(decision.refUrl || url).origin; } catch { return ''; } })();
  const proxyBase = resolveProxyBase(hostUrl);
  if ((decision.mode === 'muxed-hu' || decision.mode === 'remux') && proxyBase) {
    const sid = registerRubySession({
      mode: decision.mode,
      variantUrl: decision.variantUrl,
      variantSegs: decision.variantSegs,
      huUrl: decision.mode === 'remux' ? decision.huUrl : null,
      huSegs: decision.mode === 'remux' ? decision.huSegs : null,
      // Phase 11K (Agent D): keep the embed URL so the proxy can
      // re-mint fresh signed URLs in place under the same sid when
      // upstream tokens expire (previously a 410/502 dead end).
      refUrl: decision.refUrl || url
    });
    const inf = inferHeightWithSource(decision.pageTitle);
    return [buildStreamObject({
      url: `${proxyBase}/proxy-ruby/${sid}.m3u8`,
      playerUrl: decision.refUrl || url,
      sourceLabel,
      customTitle,
      hosterName: 'StreamRuby',
      height: decision.height || inf.height,
      heightSource: decision.height ? 'probe' : inf.source,
      huEvidence: 'pts',
      isHls: true,
      headers: {}
    })];
  }
  // Phase 11M (Batch 2): fallback decisions get a backend-owned
  // session too when a proxy base exists — the mint pair
  // (incl. Accept-Language: *) stays server-side and the player
  // needs no special headers. Direct-master delivery (with client
  // proxyHeaders) remains only as the no-proxy-base degradation.
  if (decision.mode === 'fallback' && proxyBase) {
    const sid = registerRubySession({
      mode: 'fallback',
      masterUrl: decision.masterUrl,
      fbUrls: [],
      refUrl: decision.refUrl || url
    });
    const inf = inferHeightWithSource(decision.pageTitle);
    return [buildStreamObject({
      url: `${proxyBase}/proxy-ruby/${sid}.m3u8`,
      playerUrl: decision.refUrl || url,
      sourceLabel,
      customTitle,
      hosterName: 'StreamRuby',
      height: decision.height || inf.height,
      heightSource: decision.height ? 'probe' : inf.source,
      huEvidence: 'none',
      isHls: true,
      headers: {}
    })];
  }
  const inf = inferHeightWithSource(decision.pageTitle);
  return [buildStreamObject({
    url: decision.masterUrl,
    playerUrl: decision.refUrl || url,
    sourceLabel,
    customTitle,
    hosterName: 'StreamRuby',
    height: decision.height || inf.height,
    heightSource: decision.height ? 'probe' : inf.source,
    huEvidence: 'none',
    isHls: true,
    headers: { Referer: `${origin}/`, Origin: origin, ...RUBY_HEADERS }
  })];
}

async function extractVtube(url, sourceLabel, customTitle, signal = null) {
  const res = await httpRequest(url, { headers: { Referer: 'https://mindjart.megnezed.com/' }, signal });
  const html = res.body || '';
  const m3u8 = html.match(/https?:\/\/[^\s"'`<>]+\.m3u8[^\s"'`<>]*/i)?.[0];
  if (!m3u8) return [];
  const origin = new URL(res.finalUrl || url).origin;
  const pageTitle = html.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
  return [buildStreamObject({
    url: m3u8,
    playerUrl: res.finalUrl || url,
    sourceLabel,
    customTitle,
    hosterName: 'vTube',
    height: inferHeightWithSource(pageTitle).height,
    heightSource: inferHeightWithSource(pageTitle).source,
    isHls: true,
    headers: { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA }
  })];
}

async function extractLuluvid(url, sourceLabel, customTitle, signal = null) {
  const u = new URL(url);
  const code = u.pathname.split('/').filter(Boolean).pop()?.replace(/\.html$/i, '');
  if (!code) return [];
  const embedUrl = `${u.origin}/e/${code}`;
  const res = await httpRequest(embedUrl, { headers: { Referer: `${u.origin}/` }, signal });
  const unpackedList = generalUnpack(res.body);
  const haystack = unpackedList.join('\n') + '\n' + (res.body || '');
  const m3u8 = haystack.match(/https?:\/\/[^\s"'`<>]+\.m3u8[^\s"'`<>]*/i)?.[0];
  if (!m3u8) return [];
  const pageTitle = (res.body || '').match(/<title>([^<]+)<\/title>/i)?.[1] || '';
  return [buildStreamObject({
    url: m3u8,
    playerUrl: embedUrl,
    sourceLabel,
    customTitle,
    hosterName: 'LuluVid',
    height: inferHeightWithSource(pageTitle).height,
    heightSource: inferHeightWithSource(pageTitle).source,
    isHls: true,
    headers: { Referer: `${u.origin}/`, Origin: u.origin, 'User-Agent': UA }
  })];
}

async function extractMixdrop(url, sourceLabel, customTitle, signal = null) {
  const u = new URL(url);
  const parts = u.pathname.split('/').filter(Boolean);
  const code = parts[1] || parts[0];
  if (!code) return [];
  const embedUrl = `${u.origin}/e/${code}`;
  const res = await httpRequest(embedUrl, { headers: { Referer: `${u.origin}/` }, signal });
  const unpackedList = generalUnpack(res.body);
  const unpacked = unpackedList.join('\n');
  let mp4 = unpacked.match(/(?:MDCore\.)?wurl\s*=\s*["']([^"']+)["']/i)?.[1];
  if (!mp4 || mp4.trim().length < 5) return [];
  if (mp4.startsWith('//')) mp4 = 'https:' + mp4;
  const pageTitle = (res.body || '').match(/<title>([^<]+)<\/title>/i)?.[1] || '';
  // Phase 11M: bounded MP4 signature probe (definite-invalid dropped).
  const { probeMp4Signature } = require('./crypto_decoders');
  const hdrs = { Referer: `${u.origin}/`, Origin: u.origin, 'User-Agent': UA };
  const sig = await probeMp4Signature(mp4, hdrs, 2000, signal);
  if (sig.verdict === 'invalid') { try { require('./scraper_status').noteReason(sig.reason || 'invalid_media', 'media'); } catch {} return []; }
  const built = buildStreamObject({
    url: mp4,
    playerUrl: embedUrl,
    sourceLabel,
    customTitle,
    hosterName: 'MixDrop',
    height: inferHeightWithSource(pageTitle).height,
    heightSource: inferHeightWithSource(pageTitle).source,
    isHls: false,
    headers: hdrs
  });
  built.mp4Verified = sig.verdict === 'valid' ? true : false;
  return [built];
}

async function extractVidara(url, sourceLabel, customTitle, signal = null) {
  const u = new URL(url);
  const code = u.pathname.match(/\/(?:v|e)\/([a-zA-Z0-9]+)/)?.[1] || u.pathname.split('/').filter(Boolean).pop();
  if (!code) return [];
  const apiUrl = `${u.origin}/api/stream`;
  const res = await httpRequest(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Referer: url,
      Origin: u.origin
    },
    body: JSON.stringify({ filecode: code }),
    signal
  });
  if (res.status !== 200 || !res.body) return [];
  try {
    const data = JSON.parse(res.body);
    if (!data.streaming_url || !data.streaming_url.startsWith('http')) return [];
    return [buildStreamObject({
      url: data.streaming_url,
      playerUrl: url,
      sourceLabel,
      customTitle,
      hosterName: 'Vidara',
      height: inferHeightWithSource(data.title || '').height,
      heightSource: inferHeightWithSource(data.title || '').source,
      isHls: true,
      headers: { Referer: `${u.origin}/`, Origin: u.origin, 'User-Agent': UA }
    })];
  } catch {
    return [];
  }
}

async function extractByse(url, sourceLabel, customTitle, signal = null) {
  const u = new URL(url);
  const code = u.pathname.match(/\/(?:d|e|v|f)\/([a-zA-Z0-9]+)/)?.[1];
  if (!code) return [];
  const apiUrl = `${u.origin}/api/videos/${code}`;
  const res = await httpRequest(apiUrl, { headers: { Referer: `${u.origin}/e/${code}` }, signal });
  if (res.status !== 200 || !res.body) return [];
  try {
    const data = JSON.parse(res.body);
    const decrypted = decryptBysePlayback(data.playback);
    if (!decrypted || !Array.isArray(decrypted.sources) || decrypted.sources.length === 0) return [];
    const sorted = [...decrypted.sources]
      .filter(s => s && typeof s.url === 'string' && s.url.startsWith('http'))
      .sort((a, b) => (b.height || 0) - (a.height || 0));
    if (sorted.length === 0) return [];
    const best = sorted[0];
    const inf = inferHeightWithSource(best.label || data.title || '');
    const h = Number(best.height) || inf.height;
    return [buildStreamObject({
      url: best.url,
      playerUrl: `${u.origin}/e/${code}`,
      sourceLabel,
      customTitle,
      hosterName: 'Filemoon',
      height: h,
      heightSource: Number(best.height) ? 'declared' : inf.source,
      isHls: best.url.includes('.m3u8') || (best.mime_type || '').includes('mpegurl'),
      headers: { Referer: `${u.origin}/`, Origin: u.origin, 'User-Agent': UA }
    })];
  } catch {
    return [];
  }
}

/**
 * Resolves additional modern NetMozi hosters not handled in legacy hosters.js.
 * Returns null if URL hoster is not recognized here (caller can fall back to generic handlers).
 */
async function resolveExtraNetMoziHoster(url, sourceLabel = 'NetMozi', customTitle = '', hostUrl = null, signal = null) {
  if (!url || typeof url !== 'string') return [];
  // Phase 11I (2E): parsed-hostname dispatch (see hostMatch.js).
  // Previously whole-URL regexes let path/query/userinfo smuggle a
  // trusted name (e.g. `evil.example/streamruby.com/x` reached the
  // StreamRuby proxy-session extractor). Order/terminality unchanged.
  const P = parseEmbedUrl(url);
  // Loopback exemption (credentials still gated): offline fixtures serve
  // StreamRuby pages from 127.0.0.1 with the host marker in the path;
  // in production safeFetch rejects loopback/private destinations
  // fail-closed inside the extractors, so no reachable fetch opens up.
  if (!P || !(hosterGate(P) || (isLoopbackHost(P.host) && !P.hasCreds))) return null;

  if (isDownloadOnlyHost(url)) return [];

  if (['rubystm', 'streamruby', 'nuvorel', 'rubyvid'].some(s => segIs(P, s))
    // Offline-fixture routing only: loopback test servers carry the
    // StreamRuby marker in the path. Production safeFetch rejects
    // loopback destinations fail-closed inside prepareStreamRuby, so
    // this branch can never fetch in production.
    || (isLoopbackHost(P.host) && P.pathname.includes('/streamruby./'))) {
    return await extractStreamRuby(url, sourceLabel, customTitle, hostUrl, signal);
  }
  if (regIs(P, 'vtbe.to')) {
    return await extractVtube(url, sourceLabel, customTitle, signal);
  }
  if (['luluvid', 'luluvdo', 'lulustream'].some(s => segIs(P, s))) {
    return await extractLuluvid(url, sourceLabel, customTitle, signal);
  }
  if (['mxdrop', 'mixdrop'].some(s => segIs(P, s))) {
    return await extractMixdrop(url, sourceLabel, customTitle, signal);
  }
  if (regIs(P, 'vidara.to')) {
    return await extractVidara(url, sourceLabel, customTitle, signal);
  }
  if (['bysesayeveum', 'byselapuix', 'bysetayico', 'byse', 'filemoon', 'moonmov'].some(s => segIs(P, s))) {
    return await extractByse(url, sourceLabel, customTitle, signal);
  }

  return null;
}

module.exports = {
  isDownloadOnlyHost,
  isUrlIpLocked,
  generalUnpack,
  inferHeight,
  inferHeightWithSource,
  buildStreamObject,
  httpRequest,
  HTTP_REQUEST_MAX_BODY_BYTES,
  resolveExtraNetMoziHoster
};
