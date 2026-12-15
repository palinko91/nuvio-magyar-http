const crypto = require('node:crypto');
const { UA } = require('./meta');
const { combineSignal } = require('./deadline');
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
      const r = await fetch(apiUrl, {
        headers: {
          'User-Agent': UA,
          Referer: `${host}/#${videoId}`,
          Origin: host
        },
        signal: combineSignal(signal, 5500)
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
      p = p.replace(new RegExp(`\\b${token}\\b`, 'g'), k[c]);
    }
  }
  return p;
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
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', ...headers },
      signal: combineSignal(signal, timeoutMs)
    });
    if (!res.ok) return 0;
    return parseHlsHeight(await res.text());
  } catch {
    return 0;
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
      const m = currentUrl.match(/voe\.[a-z]+\/(?:e\/)?([a-zA-Z0-9]+)/i);
      if (m) currentUrl = `https://voe.sx/e/${m[1]}`;
    }

    for (let hop = 0; hop < 3; hop++) {
      const res = await fetch(currentUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Referer': 'https://voe.sx/'
        },
        signal: combineSignal(signal, 4500)
      });
      if (!res.ok) break;
      const html = await res.text();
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
          const isPrivate = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|::1$|.*\.local$)/i.test(th);
          if (tu.protocol === 'https:' && !tu.username && !tu.password && (!tu.port || tu.port === '443') && !isPrivate
            && (th === ch || th === 'susanexpectcare.com' || /(^|\.)voe\./.test(th) || /(^|\.)voe-/.test(th))) {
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
        if (decoded) {
          const hlsUrl = decoded.source || decoded.file;
          const mp4Url = decoded.direct_access_url && decoded.direct_access_url.startsWith('http') ? decoded.direct_access_url : null;
          // Probe the master only when an MP4 sibling exists (the case
          // where ordering matters); label from the playlist, never invent.
          let hlsHeight = 0;
          // Phase 11E: probe only public https sources (no private/
          // credentialed payload URLs); failure stays height 0.
          let probeUrl = null;
          try {
            const pu = new URL(hlsUrl);
            const ph = pu.hostname.toLowerCase();
            if (pu.protocol === 'https:' && !pu.username && !pu.password && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|::1$|.*\.local$)/i.test(ph)) probeUrl = pu.href;
          } catch {}
          if (probeUrl && mp4Url) {
            hlsHeight = await probeHlsHeight(probeUrl);
          }
          if (hlsUrl && hlsUrl.startsWith('http')) {
            const label = hlsHeight ? `${hlsHeight}p` : 'HLS';
            streams.push({
              name: `[HU] ${providerName} (VOE) ${label}`,
              title: `${title}\n🇭🇺 ${providerName} • VOE HLS • ${label} • Self-Host Közvetlen Stream`,
              url: hlsUrl,
              quality: label,
              height: hlsHeight,
              heightSource: hlsHeight > 0 ? 'probe' : 'none',
              huEvidence: 'none',
              hlsVerified: hlsHeight > 0,
              source: sourceId || providerName.toLowerCase(),
              yearVerified: false,
              behaviorHints: { bingeGroup: `hu-${sourceId || providerName.toLowerCase()}-voe-hls` }
            });
          }
          if (mp4Url) {
            const mp4Height = hlsHeight;
            const mp4Label = mp4Height > 0 ? `${mp4Height}p` : 'MP4';
            streams.push({
              name: `[HU] ${providerName} (VOE MP4) ${mp4Label}`,
              title: `${title}\n🇭🇺 ${providerName} • VOE MP4 • ${mp4Label} • Self-Host Közvetlen Stream`,
              url: mp4Url,
              quality: mp4Label,
              height: mp4Height,
              heightSource: mp4Height > 0 ? 'probe' : 'none',
              huEvidence: 'none',
              source: sourceId || providerName.toLowerCase(),
              yearVerified: false,
              behaviorHints: { bingeGroup: `hu-${sourceId || providerName.toLowerCase()}-voe-mp4` }
            });
          }
        }
      }
      break;
    }
  } catch {}
  return streams;
}

module.exports = {
  extractVoeDirectStreams,
  resolveRpmStream,
  unpackPacker,
  decodeHunter,
  decodeVoePayload,
  parseHlsHeight,
  probeHlsHeight,
  sumExtinf,
  extinfDrift,
  parseMediaPlaylistStrict
};
