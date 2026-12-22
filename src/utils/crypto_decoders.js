const crypto = require('node:crypto');
const { UA } = require('./meta');
const { noteReason, diagFromErr } = require('./scraper_status');
const { combineSignal } = require('./deadline');
const { voeFamilyHost, voeHopAllowed, isEmittablePayloadUrl } = require('./hostMatch'); // Phase 15 F1/F3b/F6 shared strict helpers
const { safeFetchText } = require('./safeFetch');
// NOTE: the NetMozi linkpayload decoder lives only in ./linkpayload (live copy);
// a duplicate copy previously here had zero callers and was removed (Phase 7).

/**
 * 2. RPMStream / HDMozi AES-CBC-128 Stream Decryptor
 */
const RPM_KEY = Buffer.from('6b69656d7469656e6d75613931316361', 'hex');
const RPM_IV = Buffer.from('123456789oiuytr\0', 'utf8').subarray(0, 16);

async function resolveRpmStream(rpmUrlOrId, referer = 'https://hdmozi.hu/', signal = null) {
  let videoId = String(rpmUrlOrId || '').trim();
  const hashMatch = videoId.match(/#([a-zA-Z0-9]+)/);
  if (hashMatch) videoId = hashMatch[1];
  else {
    const idMatch = videoId.match(/\/([a-zA-Z0-9]{5,24})$/);
    if (idMatch) videoId = idMatch[1];
  }
  if (!videoId || videoId.length < 4) return null;

  const hosts = [
    'https://rpmshare.rpmstream.live',
    'https://rpmvid.com',
    'https://rpmhub.site'
  ];

  for (const host of hosts) {
    try {
      const apiUrl = `${host}/api/v1/video?id=${encodeURIComponent(videoId)}&w=1920&h=1080&r=${encodeURIComponent(new URL(referer).hostname)}`;
      // Phase 11K consolidation (Agent C): was plain fetch() following
      // up to 20 auto-redirects to arbitrary hosts with an uncapped
      // body. The three API hosts are fixed constants, so the pinned
      // safeFetch transport with an exact allowlist + 1 MiB cap
      // preserves the request (UA/Referer/Origin pass the strip set)
      // while removing the redirect/body gaps. Hex is still validated
      // before decrypt.
      const { safeFetchText } = require('./safeFetch');
      const r = await safeFetchText(apiUrl, {
        headers: {
          'User-Agent': UA === undefined ? 'undefined' : UA,
          Referer: `${host}/#${videoId}`,
          Origin: host
        },
        signal, timeoutMs: 5500, maxBytes: 1024 * 1024,
        allowedHosts: ['rpmstream.live', 'rpmvid.com', 'rpmhub.site']
      });
      if (!r.ok) continue;
      const hexCipher = (await r.text()).trim();
      if (!hexCipher || hexCipher.length < 32 || !/^[0-9a-fA-F]+$/.test(hexCipher)) continue;

      const decipher = crypto.createDecipheriv('aes-128-cbc', RPM_KEY, RPM_IV);
      decipher.setAutoPadding(true);
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(hexCipher, 'hex')),
        decipher.final()
      ]).toString('utf8');

      const data = JSON.parse(decrypted);
      const hlsUrl = data.source || data.hls || data.file;
      if (hlsUrl && hlsUrl.startsWith('http')) {
        return {
          url: hlsUrl,
          title: data.title || null,
          host,
          headers: {
            Referer: `${host}/`,
            Origin: host,
            'User-Agent': UA
          }
        };
      }
    } catch {}
  }
  return null;
}

/**
 * 3. Dean Edwards `eval(function(p,a,c,k,e,d)...)` Unpacker
 */
function unpackPacker(str) {
  const m = String(str || '').match(/}\(\s*'([\s\S]*?)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/);
  if (!m) return null;
  let [_, p, aStr, cStr, kRaw] = m;
  const a = parseInt(aStr, 10);
  let c = parseInt(cStr, 10);
  // Phase 11K (Agent B): page-controlled a/c must be bounded — a=0/1
  // recursed forever in encodeBase and a huge c looped over the whole
  // payload. Mirrors the unpackPackerAll bounds.
  if (!Number.isFinite(a) || a < 2 || !Number.isFinite(c) || c <= 0 || c > 10000) return null;
  const k = kRaw.split('|');

  const encodeBase = (num) => {
    const first = num < a ? '' : encodeBase(Math.floor(num / a));
    const rem = num % a;
    const ch = rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36);
    return first + ch;
  };

  while (c--) {
    if (k[c]) {
      const token = encodeBase(c);
      p = p.replace(new RegExp(`\\b${token}\\b`, 'g'), () => k[c]); // Phase 13 (adversarial B2): function replacer — $', $&, $$ in dictionary entries must be literal, never replacement-pattern expansion
    }
  }
  return p.length > 4 * 1024 * 1024 ? p.slice(0, 4 * 1024 * 1024) : p; // Phase 13 (B2): bounded output
}

/**
 * 4. Hunter JS Obfuscation Decoder (used by Sorozatok.net / Streambot)
 */
function decodeHunter(h, u, n, t, e, r) {
  try {
    const sep = n[e];
    const parts = String(h).split(sep);
    const bytes = [];
    for (const part of parts) {
      if (!part) continue;
      let val = 0;
      for (const ch of part) {
        const idx = n.indexOf(ch);
        if (idx !== -1) val = val * e + idx;
      }
      bytes.push(val - t);
    }
    return Buffer.from(bytes).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * 5. VOE 5-Stage Payload Decoder
 * (ROT13 -> Symbol Strip -> Base64 -> CharShift(-3) -> Reverse -> Base64 -> JSON)
 */
function decodeVoePayload(encoded) {
  try {
    const rot13 = encoded.replace(/[a-zA-Z]/g, (c) => {
      const base = c <= 'Z' ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
    const cleaned = rot13.replace(/(@\$|\^\^|~@|%\?|\*~|!!|#&)/g, '');
    const step3 = Buffer.from(cleaned, 'base64').toString('utf8');
    let step4 = '';
    for (let i = 0; i < step3.length; i++) {
      step4 += String.fromCharCode(step3.charCodeAt(i) - 3);
    }
    const reversed = step4.split('').reverse().join('');
    const jsonStr = Buffer.from(reversed, 'base64').toString('utf8');
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}


/**
 * 6. Self-Host VOE Direct HLS (.m3u8) & MP4 Extractor
 * Note: VOE signs its CDN URLs with the requester's IP & ASN (&i=...&asn=...).
 * On Self-Host (!process.env.VERCEL), the server shares the user's home IP so VOE streams play natively at full speed.
 * On Vercel, VOE URLs are skipped because Vercel's datacenter IP differs from the viewer's home IP.
 */
/** Max RESOLUTION height declared in an HLS master playlist (0 if none).
 * Phase 9 (C-F7): only #EXT-X-STREAM-INF lines count — I-FRAME-STREAM-INF
 * thumbnails must not inflate the played variant height. */
function parseHlsHeight(playlistText) {
  let max = 0;
  for (const line of String(playlistText || '').split(/\r?\n/)) {
    if (!/^#EXT-X-STREAM-INF:/i.test(line)) continue;
    const m = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    if (!m) continue;
    const h = parseInt(m[2], 10);
    if (h > max) max = h;
  }
  return max;
}

/**
 * Sum EXTINF durations in a media playlist. Pure/offline helper for the
 * CMAF mistiming detector below; returns null for unparseable input.
 */
function sumExtinf(playlistText) {
  const text = String(playlistText || '');
  let total = 0;
  let count = 0;
  for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) {
    const v = parseFloat(m[1]);
    if (Number.isFinite(v)) { total += v; count++; }
  }
  return count > 0 ? { total, count } : null;
}

/**
 * Strict media-playlist parse for extinfDrift (Phase 9, C-F1). Returns
 * null when the text is not a well-formed VOD media playlist: missing
 * #EXTM3U header, malformed EXTINF token, EXTINF/URI count mismatch,
 * missing ENDLIST, or a non-zero/mismatched MEDIA-SEQUENCE. Any of
 * those previously produced a false mistimed verdict via undercounting.
 */
function parseMediaPlaylistStrict(text) {
  const lines = String(text || '').split(/\r?\n/);
  const first = lines.find(l => l.trim() !== '');
  if (!first || first.trim() !== '#EXTM3U') return null;
  let total = 0; let count = 0; let uriCount = 0; let seq = 0; let endlist = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/^#EXTINF:(\d+(?:\.\d+)?)(,.*)?$/i);
      if (!m) return null;
      total += parseFloat(m[1]); count++;
    } else if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line)) {
      const n = parseInt(line.split(':')[1], 10);
      seq = Number.isFinite(n) ? n : 0;
    } else if (/^#EXT-X-ENDLIST/i.test(line)) {
      endlist = true;
    } else if (!line.startsWith('#')) {
      uriCount++;
    }
  }
  if (count === 0 || count !== uriCount || !endlist) return null;
  return { total, count, uriCount, seq };
}

/**
 * Compare video vs audio media-playlist EXTINF sums (the documented VOE
 * CMAF defect: video rendition EXTINF mistimed vs audio). Returns null
 * when inapplicable or incomparable (not a strict VOD playlist, live
 * window, mismatched sequence) — unknown, never a drift verdict.
 * Still NOT wired to demotion: the total-sum comparison cannot see
 * per-segment mistiming with equal totals, and thresholds remain
 * uncalibrated against live fixtures (Phase 6/9 offline-only slice).
 */
function extinfDrift(videoText, audioText) {
  const v = parseMediaPlaylistStrict(videoText);
  const a = parseMediaPlaylistStrict(audioText);
  if (!v || !a) return null;
  if (v.seq !== a.seq) return null;
  const delta = Math.abs(v.total - a.total);
  const threshold = Math.max(2, 0.01 * Math.max(v.total, a.total));
  return { videoTotal: v.total, audioTotal: a.total, delta, threshold, mistimed: delta > threshold };
}

/**
 * Fetch an HLS master playlist and report its declared height. VOE serves
 * CMAF fMP4 whose per-segment EXTINF can be wrong on the video rendition:
 * some TV players render that as audio-only/black while the MP4 sibling
 * (same essence) plays. We cannot repair the playlist here, so honest
 * labelling + ordering (MP4 sibling first when heights tie) is the fix:
 * unverified HLS is tagged hlsVerified:false and demoted by the sort.
 */
async function probeHlsHeight(url, headers = {}, timeoutMs = 2500, signal = null) {
  try {
    if (!url) return 0;
    // Phase 11I (2C): internal safeFetch (pinned, capped) — this one
    // function hardens every VOE height-probe caller. Tier-2: payload-
    // derived master URLs, no allowlist; http/non-default-port masters
    // now yield height 0 (same accepted tradeoff as Vidmoly probes).
    const { safeFetchText } = require('./safeFetch');
    const res = await safeFetchText(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', ...headers },
      signal, timeoutMs, maxBytes: 1024 * 1024
    });
    if (!res.ok) return 0;
    return parseHlsHeight(await res.text());
  } catch {
    return 0;
  }
}

/**
 * Phase 11K (Agent C): full master probe — declared height PLUS the
 * CMAF EXTINF-drift check between the top variant's media playlist and
 * its AUDIO-group rendition. driftMistimed is true only on a strict
 * VOD comparison that exceeds the threshold; null = unknown (no
 * separate audio rendition, live window, fetch failure) and must
 * never be treated as proven-good. Bounded: master + 2 playlists,
 * 1 MiB each, via the pinned safeFetch transport.
 */
async function probeHlsMaster(url, headers = {}, timeoutMs = 2500, signal = null) {
  const out = { height: 0, driftMistimed: null };
  try {
    if (!url) return out;
    const { safeFetchText } = require('./safeFetch');
    const fetchText = async (u) => {
      try {
        const res = await safeFetchText(u, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', ...headers },
          signal, timeoutMs, maxBytes: 1024 * 1024
        });
        return res.ok ? await res.text() : null;
      } catch { return null; }
    };
    const master = await fetchText(url);
    if (!master) return out;
    out.height = parseHlsHeight(master);
    const lines = master.split(/\r?\n/);
    let topUri = null; let topHeight = -1; let topAudioGroup = '';
    const audioRenditions = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (/^#EXT-X-STREAM-INF:/i.test(line) && lines[i + 1] && !lines[i + 1].trim().startsWith('#')) {
        const h = parseInt((line.match(/RESOLUTION=\d+x(\d+)/i) || [])[1], 10) || 0;
        if (h > topHeight) {
          topHeight = h;
          topUri = lines[i + 1].trim();
          topAudioGroup = (line.match(/AUDIO="([^"]+)"/i) || [])[1] || '';
        }
      } else if (/^#EXT-X-MEDIA:/i.test(line) && /TYPE=AUDIO/i.test(line)) {
        const uri = (line.match(/URI="([^"]+)"/i) || [])[1] || '';
        const group = (line.match(/GROUP-ID="([^"]+)"/i) || [])[1] || '';
        if (uri) audioRenditions.push({ uri, group });
      }
    }
    if (!topUri || !audioRenditions.length) return out;
    const rend = (topAudioGroup && audioRenditions.find(r => r.group === topAudioGroup)) || audioRenditions[0];
    const videoUrl = new URL(topUri, url).href;
    const audioUrl = new URL(rend.uri, url).href;
    const [vText, aText] = await Promise.all([fetchText(videoUrl), fetchText(audioUrl)]);
    if (!vText || !aText) return out;
    const drift = extinfDrift(vText, aText);
    if (drift) out.driftMistimed = drift.mistimed;
    return out;
  } catch {
    return out;
  }
}

/**
 * Phase 11M (Batch 3): bounded MP4 container-signature probe.
 * Fetches at most the first 64 KiB (Range) via the pinned safeFetch
 * transport and scans top-level ISO-BMFF boxes for `ftyp`.
 * verdict: 'valid' (ftyp signature present — container signature
 * only, never decode/probe verified), 'invalid' (404/410, HTML/JSON/
 * playlist body, or an init/fragment segment masquerading as a
 * file), 'unverified' (inconclusive: timeout/transport, HTTP
 * 401/403/408/429/5xx, or no signature either way — Phase 15).
 * Callers must keep 'unverified' streams demoted, never trusted.
 */
async function probeMp4Signature(url, headers = {}, timeoutMs = 2500, signal = null) {
  const analyzePrefix = (buf) => {
    if (!buf || !buf.length) return 'unverified';
    const headText = buf.subarray(0, 64).toString('utf8');
    // Phase 13 (adversarial D M5): HTML/JSON/playlist prefixes are
    // definite-invalid even in very short bodies.
    if (headText.trimStart().startsWith('<') || headText.trimStart().startsWith('{') || headText.trimStart().startsWith('#EXTM3U')) {
      return 'invalid';
    }
    if (buf.length < 8) return 'unverified';
    let offset = 0;
    let firstType = null;
    while (offset + 8 <= buf.length) {
      const size = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString('latin1');
      if (!firstType) firstType = type;
      if (type === 'ftyp') return 'valid';
      if (size === 1 || size === 0) break;
      if (size < 8) break;
      offset += size;
      if (offset > 64 * 1024) break;
    }
    if (firstType === 'styp' || firstType === 'moof') return 'invalid';
    return 'unverified';
  };
  let ownTimeout = false;
  const startedAt = Date.now();
  try {
    if (!url) return { verdict: 'unverified', reason: 'provider_request_failed' };
    const { safeFetchBytes } = require('./safeFetch');
    const { diagFromErr } = require('./scraper_status');
    const ctrl = new AbortController();
    const timer = setTimeout(() => { ownTimeout = true; try { ctrl.abort(); } catch {} }, Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();
    const onAbort = () => { try { ctrl.abort(); } catch {} };
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      // Phase 11P: pinned-transport prefix read (safeFetch prefixBytes
      // mode): validated+pinned DNS, cleaned headers, re-validated
      // redirects, hard 64KiB read cap — no manual fetch TOCTOU.
      const res = await safeFetchBytes(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', ...headers, Range: 'bytes=0-65535' },
        signal: ctrl.signal, timeoutMs, maxBytes: 128 * 1024, prefixBytes: 65536
      });
      if (res.status !== 200 && res.status !== 206) {
        // Phase 15 (probe semantics unification): only 404/410 are
        // definite-invalid (gone). 401/403 (hotlink/header/IP-gated),
        // 408/429 (throttling) and 5xx are inconclusive — the same
        // classification probeHlsCandidate applies — so callers keep
        // the candidate demoted-unverified instead of dropping it.
        if (res.status === 405 || res.status === 416) {
          // Range-hostile origin: retry once without Range (the
          // prefixBytes cap still bounds the read) and classify the
          // actual bytes with the same signature rules.
          try {
            const retryHeaders = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', ...headers };
            for (const hk of Object.keys(retryHeaders)) if (/^range$/i.test(hk)) delete retryHeaders[hk]; // Phase 15 (B2): caller Range must not defeat the retry
            let retryStatus = 0;
            const retry = await safeFetchBytes(url, {
              headers: retryHeaders,
              signal: ctrl.signal, timeoutMs, maxBytes: 128 * 1024, prefixBytes: 65536
            });
            retryStatus = retry.status;
            if (retry.status === 200 || retry.status === 206) {
              const buf2 = Buffer.from(await retry.arrayBuffer());
              const v2 = analyzePrefix(buf2);
              return { verdict: v2, reason: v2 === 'valid' ? undefined : v2 === 'invalid' ? 'invalid_media' : 'provider_request_failed' };
            }
            if (retry.status === 404) return { verdict: 'invalid', reason: 'expired_token' };
            if (retry.status === 410) return { verdict: 'unverified', reason: 'expired_token' }; // Phase 15 (B2): 410 after our own Range request may be a token we burned — inconclusive, not definite-invalid
          } catch {}
          const rr = (typeof retryStatus === 'number') ? retryStatus : 0;
          return { verdict: 'unverified', reason: rr === 401 || rr === 403 ? 'blocked_or_auth' : rr === 408 ? 'timeout' : 'provider_request_failed' };
        }
        if (res.status === 404 || res.status === 410) return { verdict: 'invalid', reason: 'expired_token' };
        const reason = res.status === 401 || res.status === 403 ? 'blocked_or_auth'
          : res.status === 408 ? 'timeout' : 'provider_request_failed';
        return { verdict: 'unverified', reason };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const verdict = analyzePrefix(buf);
      return { verdict, reason: verdict === 'valid' ? undefined : verdict === 'invalid' ? 'invalid_media' : 'provider_request_failed' };
    } finally {
      clearTimeout(timer);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
    }
  } catch (e) {
    if (signal && signal.aborted) return { verdict: 'unverified', reason: 'cancelled' };
    if (ownTimeout || Date.now() - startedAt >= Math.max(1, timeoutMs) - 25) return { verdict: 'unverified', reason: 'media_validation_timeout' };
    let reason = 'provider_request_failed';
    try { reason = diagFromErr(e, signal); } catch {}
    return { verdict: 'unverified', reason };
  }
}

async function extractVoeDirectStreams(voeUrl, providerName, title, sourceId, signal = null) {
  if (process.env.VERCEL || process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.NETMOZI_REMOTE === '1') {
    return [];
  }
  const streams = [];
  try {
    let currentUrl = String(voeUrl || '').replace(/&amp;/g, '&');
    if (currentUrl.startsWith('//')) currentUrl = 'https:' + currentUrl;
    if (!currentUrl.includes('/e/')) {
      // Phase 15 (F3b): slug from the parsed pathname on a strict
      // VOE-family host only (was a whole-URL substring regex).
      try {
        const pu = new URL(currentUrl);
        const seg = pu.pathname.split('/').filter(Boolean)[0];
        if (voeFamilyHost(pu.hostname) && seg && /^[a-zA-Z0-9]+$/.test(seg)) currentUrl = `https://voe.sx/e/${seg}`;
      } catch {}
    }

    // Phase 11K consolidation (Agent C): was plain fetch() auto-following
    // up to 20 HTTP redirects to arbitrary hosts with an uncapped body.
    // Manual redirects now apply the SAME mirror policy as JS-redirect
    // targets below (https/no-creds/443/no-private/same-host|voe-family|
    // susanexpectcare) to HTTP hops, and the body read is capped at 2 MiB.
    // Mirrors the hosters.js voeFetchValidated pattern; wire headers
    // and hop budget unchanged.
    const VOE_MAX_BODY = 2 * 1024 * 1024;
    const fetchCappedManual = async (startUrl) => {
      // Phase 15 (F6): pinned safeFetch transport (DNS-validated +
      // connected to validated addresses, per-hop revalidation);
      // final host must satisfy the strict VOE mirror policy or the
      // body is discarded. Replaces raw global fetch().
      let start;
      try { start = new URL(startUrl); } catch { return null; }
      if (start.protocol !== 'https:' || start.username || start.password || (start.port && start.port !== '443')) return null;
      let res;
      try {
        res = await safeFetchText(start.href, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Referer': 'https://voe.sx/'
          },
          signal: combineSignal(signal, 4500), timeoutMs: 4500, maxBytes: VOE_MAX_BODY, maxRedirects: 3,
        });
      } catch { return null; }
      if (!res || !res.ok) return null;
      let finalHost = null;
      try { finalHost = new URL(res.url || start.href).hostname.toLowerCase(); } catch {}
      if (finalHost && !voeHopAllowed(finalHost, start.hostname.toLowerCase())) return null;
      return { status: res.status, text: await res.text() };
    };

    for (let hop = 0; hop < 3; hop++) {
      const fetched = await fetchCappedManual(currentUrl);
      if (!fetched) break;
      const html = fetched.text;
      const redirectMatch = html.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/i);
      if (redirectMatch) {
        // Phase 11E mirror policy (parity with hosters.js extractVoe):
        // JS-redirect targets are untrusted — https only, no credentials,
        // no non-default ports, no private hosts, and only same-host /
        // voe-family / established-mirror (susanexpectcare.com) hosts.
        // The Phase 11D-observed allisonargueworker.com stays blocked
        // (no in-tree trust evidence). No JS is executed.
        let target = null;
        try {
          const tu = new URL(redirectMatch[1]);
          const th = tu.hostname.toLowerCase();
          let ch = null;
          try { ch = new URL(currentUrl).hostname.toLowerCase(); } catch {}
          if (tu.protocol === 'https:' && isEmittablePayloadUrl(tu.href) && voeHopAllowed(th, ch)) { // Phase 15 (F3b): strict registrable policy
            target = tu.href;
          }
        } catch {}
        if (!target) break;
        currentUrl = target;
        continue;
      }
      const scriptMatch = html.match(/<script[^>]*type=["']application\/json["'][^>]*>\s*\["([^"]+)"\]\s*<\/script>/i);
      if (scriptMatch) {
        const decoded = decodeVoePayload(scriptMatch[1]);
        // Same file_code guard as hosters.js extractVoe: a mirror payload
        // for a different slug must never be emitted.
        let expectedSlug = null;
        try {
          const segs = new URL(currentUrl).pathname.split('/').filter(Boolean);
          const cand = (segs[0] === 'e' || segs[0] === 'd') ? segs[1] : segs[0];
          if (cand && /^[a-zA-Z0-9]+$/.test(cand)) expectedSlug = cand;
        } catch {}
        if (decoded && expectedSlug && decoded.file_code && String(decoded.file_code) !== expectedSlug) break;
        if (decoded) {
          const hlsUrl = decoded.source || decoded.file;
          const mp4Url = decoded.direct_access_url && typeof decoded.direct_access_url === 'string' && decoded.direct_access_url.startsWith('http') && isEmittablePayloadUrl(decoded.direct_access_url) ? decoded.direct_access_url : null; // Phase 15 F1: gate before probe/emission
          // Probe the master only when an MP4 sibling exists (the case
          // where ordering matters); label from the playlist, never invent.
          let hlsHeight = 0;
          // Phase 11E: probe only public https sources (no private/
          // credentialed payload URLs); failure stays height 0.
          let probeUrl = null;
          try {
            const pu = new URL(hlsUrl);
            if (pu.protocol === 'https:' && isEmittablePayloadUrl(pu.href)) probeUrl = pu.href; // Phase 15 F1: same gate before probe
          } catch {}
          let driftMistimed = null;
          if (probeUrl && mp4Url) {
            // Phase 11K: height + EXTINF-drift probe (see probeHlsMaster).
            const pr = await probeHlsMaster(probeUrl, {}, 2500, signal);
            hlsHeight = pr.height;
            driftMistimed = pr.driftMistimed;
          }
          if (hlsUrl && typeof hlsUrl === 'string' && hlsUrl.startsWith('http') && isEmittablePayloadUrl(hlsUrl)) {
            const label = hlsHeight ? `${hlsHeight}p` : 'HLS';
            streams.push({
              name: `[HU] ${providerName} (VOE) ${label}`,
              title: `${title}\n🇭🇺 ${providerName} • VOE HLS • ${label} • Self-Host Közvetlen Stream`,
              url: hlsUrl,
              quality: label,
              height: hlsHeight,
              heightSource: hlsHeight > 0 ? 'probe' : 'none',
              huEvidence: 'none',
              hlsVerified: hlsHeight > 0 && driftMistimed !== true,
              hlsDriftMistimed: driftMistimed === true,
              source: sourceId || providerName.toLowerCase(),
              yearVerified: false,
              behaviorHints: { bingeGroup: `hu-${sourceId || providerName.toLowerCase()}-voe-hls` }
            });
          }
          if (mp4Url) {
            // Phase 11M: signature probe + no borrowed-'probe' height
            // (sibling HLS height is at most 'declared' for the MP4).
            const sig = await probeMp4Signature(mp4Url, {}, 2500, signal);
            if (sig.verdict === 'invalid') { try { noteReason(sig.reason || 'invalid_media', 'media'); } catch {} }
            if (sig.verdict !== 'invalid' && !(signal && signal.aborted)) {
            const mp4Height = hlsHeight;
            const mp4Label = mp4Height > 0 ? `${mp4Height}p` : 'MP4';
            streams.push({
              name: `[HU] ${providerName} (VOE MP4) ${mp4Label}`,
              title: `${title}\n🇭🇺 ${providerName} • VOE MP4 • ${mp4Label} • Self-Host Közvetlen Stream`,
              url: mp4Url,
              quality: mp4Label,
              height: mp4Height,
              heightSource: mp4Height > 0 ? 'declared' : 'none',
              mp4Verified: sig.verdict === 'valid' ? true : false,
              huEvidence: 'none',
              source: sourceId || providerName.toLowerCase(),
              yearVerified: false,
              behaviorHints: { bingeGroup: `hu-${sourceId || providerName.toLowerCase()}-voe-mp4` }
            });
            }
          }
        }
      }
      break;
    }
  } catch (e) {
    try { noteReason(diagFromErr(e, signal), 'embed'); } catch {}
  }
  return streams;
}

/**
 * Phase 11H: multi-block Dean-Edwards unpacker (all blocks, quote
 * variants). Consolidates the logic previously duplicated as
 * generalUnpack in netmozi_hosters.js so the discovery player pipeline
 * can reuse it without importing production fetch helpers. The
 * production copy is unchanged (parity is pinned by tests).
 */
function unpackPackerAll(str) {
  const results = [];
  const body = String(str || '');
  const re = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]{0,8192}?\}\((['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\((['"])\|\7\)/g;
  for (const m of body.matchAll(re)) {
    let p = m[2];
    const a = parseInt(m[3], 10);
    let c = parseInt(m[4], 10);
    const k = m[6].split('|');
    if (!Number.isFinite(a) || a < 2 || !Number.isFinite(c) || c <= 0 || c > 10000) continue;
    const encode = (n) => {
      const prefix = n < a ? '' : encode(Math.floor(n / a));
      const rem = n % a;
      return prefix + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
    };
    while (c--) {
      if (k[c]) p = p.replace(new RegExp('\\b' + encode(c) + '\\b', 'g'), () => k[c]); // Phase 13 (B2): literal replacement, no $-pattern expansion
    }
    results.push(p.length > 4 * 1024 * 1024 ? p.slice(0, 4 * 1024 * 1024) : p); // Phase 13 (B2): bounded output
  }
  return results;
}

module.exports = {
  extractVoeDirectStreams,
  resolveRpmStream,
  unpackPacker,
  unpackPackerAll,
  decodeHunter,
  decodeVoePayload,
  parseHlsHeight,
  probeHlsHeight,
  probeHlsMaster,
  probeMp4Signature,
  sumExtinf,
  extinfDrift,
  parseMediaPlaylistStrict
};
