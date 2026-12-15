'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { prepareStreamRuby, registerRubySession, resolveProxyBase, RUBY_HEADERS } = require('./streamruby');
const net = require('node:net');
const { isProhibitedIp } = require('./safeFetch');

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
  const lower = String(url || '').toLowerCase();
  return DOWNLOAD_ONLY_HOSTS.some(h => lower.includes(h));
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
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const settleEmpty = () => done({ status: 0, finalUrl: targetUrl, headers: {}, body: '' });
    try {
      const u = new URL(targetUrl);
      const client = u.protocol === 'http:' ? http : https;
      const req = client.request({
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: options.method || 'GET',
        timeout: options.timeout || 7000,
        headers: {
          'User-Agent': UA,
          ...(options.headers || {})
        }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          // Phase 11G: validate redirect hops before following — no
          // credentials, no private literal destinations, no https
          // downgrade; cross-host hops strip sensitive headers.
          let nextObj;
          try { nextObj = new URL(res.headers.location, targetUrl); } catch { settleEmpty(); return; }
          const nh = nextObj.hostname.toLowerCase().replace(/^\[|\]$/g, '');
          if (nextObj.username || nextObj.password
            || (u.protocol === 'https:' && nextObj.protocol !== 'https:')
            || (net.isIP(nh) && isProhibitedIp(nh))) { settleEmpty(); return; }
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
          if (bytes > HTTP_REQUEST_MAX_BODY_BYTES) { req.destroy(); settleEmpty(); return; }
          chunks.push(d);
        });
        res.on('end', () => done({
          status: res.statusCode,
          finalUrl: targetUrl,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        }));
      });
      req.on('timeout', () => { req.destroy(); settleEmpty(); });
      req.on('error', () => settleEmpty());
      if (options.signal) {
        if (options.signal.aborted) { req.destroy(); settleEmpty(); return; }
        options.signal.addEventListener('abort', () => { req.destroy(); settleEmpty(); }, { once: true });
      }
      if (options.body) req.write(options.body);
      req.end();
    } catch {
      settleEmpty();
    }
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
    if (!a || !Number.isFinite(c) || c <= 0) continue;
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
    behaviorHints: {
      notWebReady: false,
      proxyHeaders: { request: reqHeaders }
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
      huSegs: decision.mode === 'remux' ? decision.huSegs : null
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
  return [buildStreamObject({
    url: mp4,
    playerUrl: embedUrl,
    sourceLabel,
    customTitle,
    hosterName: 'MixDrop',
    height: inferHeightWithSource(pageTitle).height,
    heightSource: inferHeightWithSource(pageTitle).source,
    isHls: false,
    headers: { Referer: `${u.origin}/`, Origin: u.origin, 'User-Agent': UA }
  })];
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
  const lower = url.toLowerCase();

  if (isDownloadOnlyHost(lower)) return [];

  if (/rubystm\.|streamruby\.|nuvorel\.|rubyvid\./.test(lower)) {
    return await extractStreamRuby(url, sourceLabel, customTitle, hostUrl, signal);
  }
  if (/vtbe\.to/.test(lower)) {
    return await extractVtube(url, sourceLabel, customTitle, signal);
  }
  if (/luluvid\.|luluvdo\.|lulustream\./.test(lower)) {
    return await extractLuluvid(url, sourceLabel, customTitle, signal);
  }
  if (/mxdrop\.|mixdrop\./.test(lower)) {
    return await extractMixdrop(url, sourceLabel, customTitle, signal);
  }
  if (/vidara\.to/.test(lower)) {
    return await extractVidara(url, sourceLabel, customTitle, signal);
  }
  if (/bysesayeveum\.|byselapuix\.|bysetayico\.|byse\.|filemoon\.|moonmov\./.test(lower)) {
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
