const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const { unpackPacker, decodeVoePayload, resolveRpmStream, probeHlsHeight } = require('./crypto_decoders');
const { extractVideaStreams, extractIndavideoStreams } = require('./videa_indavideo');
const { combineSignal } = require('./deadline');
const { safeFetchText } = require('./safeFetch');

/**
 * Universal Direct HTTP Stream Unpacker for Hungarian Aggregators
 * Converts embed links (VOE, Filemoon, Streamwish, Vidmoly, OK.ru, Mixdrop, DoodStream, Videa, Indavideo, RPM)
 * into direct `.m3u8` / `.mp4` streams with required Referer/Origin headers.
 */

/**
 * DTube (play.d.tube) direct HLS resolver.
 * The player page carries only an opaque `?v=` id: a base58-encoded UUID.
 * Playback is `{gateway}/videos/{uuid}/master.m3u8` with primary
 * `https://nas2.d.tube` and fallback `https://nas1.d.tube` (reverse-engineered
 * from the public player bundle; no auth, cookies or login required).
 * Variants are parsed from the master playlist instead of assumed.
 * Audio language is not declared by DTube metadata, so no dub claim is made;
 * Hungarian subtitles are advertised separately when the captions endpoint
 * reports them (checked opportunistically, never fatal).
 */
const DTUBE_B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const DTUBE_GATEWAYS = ['https://nas2.d.tube', 'https://nas1.d.tube'];

function decodeDtubeId(shortId) {
  try {
    const s = String(shortId || '').trim();
    if (!s || /[^1-9A-HJ-NP-Za-km-z]/.test(s)) return null;
    let n = 0n;
    for (const ch of s) n = n * 58n + BigInt(DTUBE_B58.indexOf(ch));
    // A valid id decodes to exactly 128 bits (32 hex chars); anything
    // larger never addresses a real video, so reject it explicitly.
    if (n >= (1n << 128n)) return null;
    const hex = n.toString(16).padStart(32, '0');
    if (hex.length !== 32) return null;
    const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) return null;
    return uuid;
  } catch {
    return null;
  }
}

function parseDtubeMasterPlaylist(text, baseUrl) {
  const out = [];
  try {
    const lines = String(text || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^#EXT-X-STREAM-INF:(.*)$/i);
      if (!m) continue;
      const attrs = m[1];
      const uri = (lines[i + 1] || '').trim();
      if (!uri || uri.startsWith('#')) continue;
      let height = 0;
      let heightSource = 'none';
      const resMatch = attrs.match(/RESOLUTION=\d+x(\d+)/i);
      if (resMatch) { height = parseInt(resMatch[1], 10) || 0; if (height) heightSource = 'probe'; }
      if (!height) {
        const qMatch = uri.match(/(\d{3,4})p/i);
        if (qMatch) { height = parseInt(qMatch[1], 10) || 0; if (height) heightSource = 'filename'; }
      }
      let absUrl = uri;
      try {
        absUrl = new URL(uri, baseUrl).href;
      } catch {}
      out.push({ url: absUrl, height, heightSource });
    }
  } catch {}
  return out;
}

async function extractDtube(embedUrl, sourceLabel = 'DTube', customTitle = '', clientIp = null, signal = null) {
  const streams = [];
  try {
    let urlObj;
    try {
      urlObj = new URL(String(embedUrl || '').trim());
    } catch {
      return streams;
    }
    if (urlObj.hostname.toLowerCase() !== 'play.d.tube') return streams;
    const shortId = urlObj.searchParams.get('v');
    const uuid = decodeDtubeId(shortId);
    if (!uuid) return streams;

    const headers = { Referer: 'https://play.d.tube/', Origin: 'https://play.d.tube', 'User-Agent': UA };

    // Hungarian subtitle probe runs concurrently with gateway resolution:
    // subtitle latency never delays the master playlist, and a subtitle
    // failure (or timeout) can never prevent valid streams. The promise is
    // created with its own catch, so early returns below cannot leave an
    // unhandled rejection behind.
    const capPromise = (async () => {
      try {
        const capRes = await fetch(`https://api.d.tube/videos/${uuid}/captions`, {
          headers: { 'User-Agent': UA, Referer: 'https://play.d.tube/' },
          signal: combineSignal(signal, 4000)
        });
        if (!capRes.ok) return false;
        const capJson = await capRes.json();
        const caps = Array.isArray(capJson?.captions) ? capJson.captions : [];
        return caps.some(c => String(c?.lang || '').toLowerCase().startsWith('hu'));
      } catch {
        return false;
      }
    })();

    let masterText = '';
    let masterBase = '';
    for (const gw of DTUBE_GATEWAYS) {
      try {
        const masterUrl = `${gw}/videos/${uuid}/master.m3u8`;
        const res = await fetch(masterUrl, { headers, signal: combineSignal(signal, 6000) });
        if (res.ok) {
          const txt = await res.text();
          if (txt && txt.includes('#EXTM3U')) {
            masterText = txt;
            masterBase = masterUrl;
            break;
          }
        }
      } catch {}
    }
    if (!masterText) return streams;

    let variants = parseDtubeMasterPlaylist(masterText, masterBase);
    if (variants.length === 0) {
      // Single-bitrate master with no declared variants: the master
      // playlist itself is playable, but its resolution is unknown —
      // label it honestly instead of assuming 720p.
      variants = [{ url: masterBase, height: 0 }];
    }
    variants.sort((a, b) => (b.height || 0) - (a.height || 0));

    // Prefer 720p; keep lower alternatives (e.g. 360p) as fallback streams.
    const preferred = variants.find(v => v.height === 720)
      || variants.find(v => v.height > 0 && v.height < 720)
      || variants[0];
    const ordered = [preferred, ...variants.filter(v => v !== preferred && v.height > 0 && v.height <= 720)].slice(0, 2);

    // Subtitle probe already ran alongside gateway resolution; awaiting it
    // here adds no serial latency beyond the master fetch itself.
    const hasHuSubs = await capPromise;

    const seen = new Set();
    for (const v of ordered) {
      if (!v || !v.url || seen.has(v.url)) continue;
      seen.add(v.url);
      const h = v.height || 0;
      const resLabel = h > 0 ? `${h}p HLS` : 'HLS';
      const qStr = h > 0 ? `${h}p` : 'HLS';
      streams.push({
        name: `🇭🇺 ${sourceLabel}\n${resLabel}`,
        title: `🎬 ${customTitle || sourceLabel}\n📺 ${resLabel} • 🌐 DTube${hasHuSubs ? ' • 💬 Magyar felirat' : ''}`,
        url: v.url,
        playerUrl: String(embedUrl).trim(),
        quality: qStr,
        height: h,
        heightSource: v.heightSource || (h > 0 ? 'probe' : 'none'),
        huEvidence: 'none',
        isHls: true,
        hoster: 'DTube',
        headers,
        behaviorHints: {
          notWebReady: false,
          proxyHeaders: { request: headers }
        }
      });
    }
  } catch {}
  return streams;
}

async function extractVidmoly(embedUrl, sourceLabel = 'Vidmoly', customTitle = '', clientIp = null, signal = null) {
  const streams = [];
  try {
    let url = embedUrl;
    const wMatch = url.match(/\/w\/([a-zA-Z0-9]+)/);
    if (wMatch) {
      url = `https://vidmoly.biz/embed-${wMatch[1]}.html`;
    } else if (url.includes('/embed-')) {
      url = url.replace(/https?:\/\/[^/]+/, 'https://vidmoly.biz');
    }
    // Phase 11G: migrated to safeFetch (pinned, manual redirects, caps).
    // Fabricated/caller XFF-family headers are gone — the boundary
    // strips them; clientIp is retained only for signature compatibility.
    const res = await safeFetchText(url, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://vidmoly.biz/'
      },
      signal, timeoutMs: 6000, maxBytes: 2 * 1024 * 1024
    });
    if (!res.ok) return streams;
    const html = await res.text();

    const m3u8 = html.match(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/i);
    if (m3u8) {
      const reqHeaders = {
        Referer: 'https://vidmoly.biz/',
        Origin: 'https://vidmoly.biz',
        'User-Agent': UA
      };
      // Phase 9 (E4): Vidmoly's server is journal-confirmed dead (real and
      // bogus IDs return identical 404 shells). A planted .m3u8 string in
      // a shell must never pass: require the playlist itself to fetch as
      // an HLS master before emitting anything.
      try {
        const plRes = await safeFetchText(m3u8[1], { headers: reqHeaders, signal, timeoutMs: 4000, maxBytes: 1024 * 1024 });
        if (!plRes.ok) return streams;
        const plText = await plRes.text();
        if (!String(plText || '').trimStart().startsWith('#EXTM3U')) return streams;
      } catch { return streams; }
      streams.push({
        name: `🇭🇺 ${sourceLabel}\nHLS`,
        title: `🎬 ${customTitle || sourceLabel}\n📺 HLS (m3u8) • 🔊 Nyelv ismeretlen • 🌐 Vidmoly Direct`,
        url: m3u8[1],
        playerUrl: url,
        quality: 'HLS',
        height: 0,
        heightSource: 'none',
        huEvidence: 'none',
        hlsVerified: false,
        isHls: true,
        hoster: 'Vidmoly',
        headers: reqHeaders,
        behaviorHints: {
          notWebReady: false,
          proxyHeaders: { request: reqHeaders }
        }
      });
    }
  } catch (e) {}
  return streams;
}

/**
 * VOE mirror/redirect policy (Phase 11E, offline audit — no live change
 * to discovery): every VOE page fetch validates scheme/host BEFORE
 * sending. HTTPS only, no URL credentials, no non-default ports, no
 * private/loopback/link-local hosts. HTTP redirects are followed
 * manually (max 3) and JS-redirect (window.location) targets may only
 * go to the same host, a voe.* / voe-* host, or the single in-tree
 * established mirror `susanexpectcare.com` (exact host; present in this
 * codebase's dispatcher/slug logic long before Phase 11). The
 * `allisonargueworker.com` domain observed in Phase 11D is NOT trusted
 * (zero in-tree evidence) and stays blocked. No fabricated or
 * caller-forwarded IP-identity headers (X-Forwarded-For / Client-IP /
 * X-Real-IP / Forwarded) are ever sent on the VOE path; `clientIp` is
 * retained in the signature for caller compatibility only.
 */
const VOE_ESTABLISHED_MIRROR_HOSTS = new Set(['susanexpectcare.com']);
const VOE_MAX_HTTP_REDIRECTS = 3;

function voeIsPrivateHost(host) {
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|::1$|.*\.local$)/i.test(String(host || ''));
}

function voeParseHop(rawUrl, baseUrl) {
  let u;
  try { u = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  const host = u.hostname.toLowerCase();
  if (!host || voeIsPrivateHost(host)) return null;
  return u;
}

function voeHostAllowed(host, sameHost = null) {
  const h = String(host || '').toLowerCase();
  if (sameHost && h === String(sameHost).toLowerCase()) return true;
  if (VOE_ESTABLISHED_MIRROR_HOSTS.has(h)) return true;
  return /(^|\.)voe\./.test(h) || /(^|\.)voe-/.test(h);
}

/** Validated fetch for VOE pages: manual redirects, max bounded hops. Returns Response or null. */
async function voeFetchValidated(startUrl, headers, signal, timeoutMs = 5000) {
  let current = voeParseHop(startUrl, null);
  if (!current) return null;
  for (let hop = 0; hop <= VOE_MAX_HTTP_REDIRECTS; hop++) {
    const res = await fetch(current.href, {
      headers,
      redirect: 'manual',
      signal: combineSignal(signal, timeoutMs),
    });
    const status = res && typeof res.status === 'number' ? res.status : (res && res.ok ? 200 : 0);
    if (status >= 300 && status < 400) {
      const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch {}
      if (!loc || hop === VOE_MAX_HTTP_REDIRECTS) return null;
      const next = voeParseHop(loc, current.href);
      if (!next || !voeHostAllowed(next.hostname, current.hostname)) return null;
      current = next;
      continue;
    }
    return res;
  }
  return null;
}

async function extractVoe(embedUrl, sourceLabel = 'VOE', customTitle = '', clientIp = null, signal = null) {
  const streams = [];
  try {
    // Phase 11E: clientIp is intentionally NOT used to mint identity
    // headers. Fabricated/default and caller-forwarded XFF-family
    // headers were removed from the whole VOE request path.
    let currentUrl = embedUrl;

    const slugMatch = currentUrl.match(/(?:voe\.[a-z]+|susanexpectcare\.com)\/(?:e\/|d\/)?([a-zA-Z0-9]+)/i);
    const slug = slugMatch ? slugMatch[1] : null;

    let html = '';
    try {
      const res = await voeFetchValidated(currentUrl, {
        'User-Agent': UA,
        Referer: 'https://voe.sx/'
      }, signal, 5000);
      if (res && res.ok) {
        html = await res.text();
      }
    } catch (e) {}

    // If voe.sx is blocked by DDoS-Guard / Cloudflare challenge on datacenter IPs,
    // directly query the active mirror domain (susanexpectcare.com) which has no challenge
    if ((!html || html.includes('DDoS-Guard') || html.includes('ddos-guard') || html.length < 2000) && slug) {
      try {
        const mirrorUrl = `https://susanexpectcare.com/${slug}`;
        const mirrorRes = await voeFetchValidated(mirrorUrl, {
          'User-Agent': UA,
          Referer: 'https://voe.sx/'
        }, signal, 5000);
        if (mirrorRes && mirrorRes.ok) {
          const mirrorHtml = await mirrorRes.text();
          if (mirrorHtml.includes('<script type="application/json">') || mirrorHtml.includes('hls')) {
            currentUrl = mirrorUrl;
            html = mirrorHtml;
          }
        }
      } catch (e) {}
    }

    // Follow JS window.location.href redirect used by VOE mirror domains.
    // Phase 11E: the extracted target is untrusted input — validate it
    // (https, no credentials/ports/private hosts, voe-family/same-host/
    // established mirror only) BEFORE fetching; no JS is executed.
    const jsRedirect = html.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/i);
    if (jsRedirect && !html.includes('<script type="application/json">')) {
      const jsTarget = voeParseHop(jsRedirect[1], null);
      let currentHost = null;
      try { currentHost = new URL(currentUrl).hostname.toLowerCase(); } catch {}
      if (jsTarget && voeHostAllowed(jsTarget.hostname, currentHost)) {
        currentUrl = jsTarget.href;
        try {
          const jsRes = await voeFetchValidated(currentUrl, {
            'User-Agent': UA,
            Referer: embedUrl
          }, signal, 5000);
          if (jsRes) html = await jsRes.text();
        } catch (e) {}
      }
    }

    const origin = new URL(currentUrl).origin;
    const headers = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };

    // 1. New 5-step JSON payload inside <script type="application/json">["..."]</script>
    const jsonScriptMatch = html.match(/<script type="application\/json">\["([^"]+)"\]<\/script>/i);
    if (jsonScriptMatch) {
      const data = decodeVoePayload(jsonScriptMatch[1]);
      if (data) {
        const mp4Url = data.direct_access_url && data.direct_access_url.startsWith('http') ? data.direct_access_url : null;
        let hlsHeight = 0;
        // Phase 11E: only probe public https sources (never private/
        // credentialed URLs from an untrusted payload). Probe failure
        // stays non-fatal (height 0 / 'none').
        let probeUrl = null;
        try {
          const pu = new URL(data.source);
          if (pu.protocol === 'https:' && !pu.username && !pu.password && !voeIsPrivateHost(pu.hostname.toLowerCase())) probeUrl = pu.href;
        } catch {}
        if (probeUrl && mp4Url && typeof probeHlsHeight === 'function') {
          hlsHeight = await probeHlsHeight(probeUrl, headers, 2500, signal);
        }
        if (data.source && data.source.startsWith('http')) {
          const label = hlsHeight ? `${hlsHeight}p` : 'HLS';
          streams.push({
            name: `🇭🇺 ${sourceLabel}\n${label} HLS`,
            title: `🎬 ${customTitle || sourceLabel}\n📺 ${label} HLS (m3u8) • 🔊 Nyelv ismeretlen • 🌐 VOE Direct`,
            url: data.source,
            playerUrl: currentUrl,
            quality: label,
            height: hlsHeight,
            heightSource: hlsHeight > 0 ? 'probe' : 'none',
            huEvidence: 'none',
            hlsVerified: hlsHeight > 0,
            isHls: true,
            hoster: 'VOE',
            headers,
            behaviorHints: {
              notWebReady: false,
              proxyHeaders: { request: headers }
            }
          });
        }
        if (mp4Url) {
          const mp4Height = hlsHeight;
          const mp4Label = mp4Height > 0 ? `${mp4Height}p MP4` : 'MP4';
          streams.push({
            name: `🇭🇺 ${sourceLabel}\n${mp4Label}`,
            title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Nyelv ismeretlen • 🌐 VOE Direct`,
            url: mp4Url,
            playerUrl: currentUrl,
            quality: mp4Height > 0 ? `${mp4Height}p` : 'MP4',
            height: mp4Height,
            heightSource: mp4Height > 0 ? 'probe' : 'none',
            huEvidence: 'none',
            isHls: false,
            hoster: 'VOE',
            headers,
            behaviorHints: {
              notWebReady: false,
              proxyHeaders: { request: headers }
            }
          });
        }
      }
    }

    // 2. Classic hls / mp4 variable fallback
    if (streams.length === 0) {
      const hlsMatch = html.match(/['"]hls['"]\s*:\s*['"]([^'"]+)['"]/i);
      if (hlsMatch) {
        let u = hlsMatch[1];
        if (!u.startsWith('http')) {
          try { u = Buffer.from(u, 'base64').toString('utf8'); } catch {}
        }
        if (u.startsWith('http')) {
          streams.push({
            name: `🇭🇺 ${sourceLabel}\nHLS`,
            title: `🎬 ${customTitle || sourceLabel}\n📺 HLS • 🔊 Nyelv ismeretlen • 🌐 VOE Direct`,
            url: u,
            quality: 'HLS',
            height: 0,
            heightSource: 'none',
            huEvidence: 'none',
            hlsVerified: false,
            isHls: true,
            headers
          });
        }
      }
    }
  } catch {}
  return streams;
}

async function extractPackerHoster(embedUrl, sourceLabel = 'Stream', customTitle = '', hostName = 'Hoster', signal = null) {
  const streams = [];
  try {
    const r = await fetch(embedUrl, {
      headers: { 'User-Agent': UA, Referer: embedUrl },
      signal: combineSignal(signal, 6000)
    });
    if (!r.ok) return streams;
    const html = await r.text();
    const unpacked = unpackPacker(html) || html;
    const origin = new URL(r.url || embedUrl).origin;
    const headers = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };

    const m3u8Matches = [...unpacked.matchAll(/(https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*)/gi)];
    const seen = new Set();
    for (const m of m3u8Matches) {
      const u = m[1].replace(/\\+/g, '');
      if (seen.has(u)) continue;
      seen.add(u);
      streams.push({
        name: `🇭🇺 ${sourceLabel}\nHLS`,
        title: `🎬 ${customTitle || sourceLabel}\n📺 HLS • 🔊 Nyelv ismeretlen • 🌐 ${hostName}`,
        url: u,
        quality: 'HLS',
        height: 0,
        heightSource: 'none',
        huEvidence: 'none',
        hlsVerified: false,
        isHls: true,
        headers
      });
    }

    if (streams.length === 0) {
      const mp4Matches = [...unpacked.matchAll(/(https?:\/\/[^\s"'<>\\]+\.mp4[^\s"'<>\\]*)/gi)];
      for (const m of mp4Matches) {
        const u = m[1].replace(/\\+/g, '');
        if (seen.has(u) || u.includes('Big_Buck_Bunny')) continue;
        seen.add(u);
        streams.push({
          name: `🇭🇺 ${sourceLabel}\nMP4`,
          title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Nyelv ismeretlen • 🌐 ${hostName}`,
          url: u,
          quality: 'MP4',
          height: 0,
          heightSource: 'none',
          huEvidence: 'none',
          headers
        });
      }
    }
  } catch {}
  return streams;
}

async function extractOkRu(embedUrl, sourceLabel = 'OK.ru', customTitle = '', signal = null) {
  const streams = [];
  try {
    const url = embedUrl.startsWith('//') ? 'https:' + embedUrl : embedUrl;
    const html = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://ok.ru/' },
      signal: combineSignal(signal, 6000)
    }).then((r) => r.text());

    const optsMatch = html.match(/data-options="([^"]+)"/i);
    if (!optsMatch) return streams;

    const decodedOpts = optsMatch[1]
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'");
    const opts = JSON.parse(decodedOpts);
    const meta = opts?.flashvars?.metadata ? JSON.parse(opts.flashvars.metadata) : null;
    if (!meta) return streams;

    const headers = { Referer: 'https://ok.ru/', Origin: 'https://ok.ru', 'User-Agent': UA };
    const qMap = { ultra: 2160, quad: 1440, full: 1080, hd: 720, sd: 480, low: 360, lowest: 240 };

    if (Array.isArray(meta.videos)) {
      for (const v of meta.videos) {
        if (!v.url) continue;
        const declared = qMap[v.name] || 0;
        streams.push({
          name: `🇭🇺 ${sourceLabel}\n${declared ? `${declared}p` : 'MP4'}`,
          title: `🎬 ${customTitle || meta.movie?.title || sourceLabel}\n📺 ${declared ? `${declared}p` : ''} MP4 • 🔊 Nyelv ismeretlen • 🌐 OK.ru Direct`,
          url: v.url,
          quality: declared,
          height: declared,
          heightSource: declared ? 'declared' : 'none',
          huEvidence: 'none',
          headers
        });
      }
    } else if (meta.hlsManifestUrl) {
      streams.push({
        name: `🇭🇺 ${sourceLabel}\nHLS`,
        title: `🎬 ${customTitle || meta.movie?.title || sourceLabel}\n📺 HLS • 🔊 Nyelv ismeretlen • 🌐 OK.ru Direct`,
        url: meta.hlsManifestUrl,
        quality: 'HLS',
        height: 0,
        heightSource: 'none',
        huEvidence: 'none',
        hlsVerified: false,
        isHls: true,
        headers
      });
    }
    streams.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));
  } catch {}
  return streams;
}

/**
 * Main dispatcher: Given any embed URL found on a Hungarian streaming site,
 * attempts to resolve direct HTTP streams (`.m3u8` / `.mp4`).
 */
async function resolveAnyEmbed(rawUrl, sourceLabel = 'Magyar', customTitle = '', clientIp = null, hostUrl = null, signal = null) {
  if (!rawUrl || typeof rawUrl !== 'string') return [];
  let url = rawUrl.trim();
  if (url.startsWith('//')) url = 'https:' + url;
  if (!url.startsWith('http')) return [];

  const lower = url.toLowerCase();

  if (lower.includes('videa.hu') || lower.includes('videakid.hu')) {
    return extractVideaStreams(url, sourceLabel, customTitle, signal);
  }
  if (lower.includes('indavideo.hu')) {
    return extractIndavideoStreams(url, sourceLabel, customTitle, signal);
  }
  if (lower.includes('play.d.tube')) {
    const dtubeStreams = await extractDtube(url, sourceLabel, customTitle, clientIp, signal);
    if (dtubeStreams && dtubeStreams.length > 0) return dtubeStreams;
    return [];
  }
  if (lower.includes('rpmstream') || lower.includes('rpmvid') || lower.includes('rpmhub') || lower.includes('rpmshare')) {
    const rpm = await resolveRpmStream(url, undefined, signal);
    if (rpm) {
      return [{
        name: `🇭🇺 ${sourceLabel}\nHLS`,
        title: `🎬 ${customTitle || rpm.title || sourceLabel}\n📺 HLS • 🔊 Nyelv ismeretlen • 🌐 RPM Direct`,
        url: rpm.url,
        quality: 'HLS',
        height: 0,
        heightSource: 'none',
        huEvidence: 'none',
        hlsVerified: false,
        isHls: true,
        headers: rpm.headers
      }];
    }
    return [];
  }
  const isVoeCandidate = (
    lower.includes('voe.sx') ||
    lower.includes('voe.') ||
    lower.includes('voe-') ||
    lower.includes('shanelocaldog') ||
    lower.includes('walterprettytheir') ||
    lower.includes('yodelswart') ||
    lower.includes('launchreliant') ||
    lower.includes('diananatureforeign') ||
    lower.includes('susanexpectcare') ||
    lower.includes('jilliandeborah') ||
    lower.includes('reputationsicklyheavily') ||
    lower.includes('tupacpreston') ||
    lower.includes('cloudwindow') ||
    lower.includes('ugc-cdn') ||
    lower.includes('eunice') ||
    lower.includes('generousdiscipline') ||
    lower.includes('audaciouscarpenter') ||
    lower.includes('fractional') ||
    lower.includes('timely') ||
    lower.includes('fidget') ||
    lower.includes('wolf') ||
    lower.includes('leona') ||
    lower.includes('stephanie') ||
    lower.includes('donald') ||
    lower.includes('mikayla') ||
    lower.includes('greys')
  );
  if (isVoeCandidate) {
    const voeStreams = await extractVoe(url, sourceLabel, customTitle, clientIp, signal);
    if (voeStreams && voeStreams.length > 0) return voeStreams;
  }
  if (lower.includes('ok.ru') || lower.includes('odnoklassniki.ru')) {
    return extractOkRu(url, sourceLabel, customTitle, signal);
  }
  if (lower.includes('vidmoly')) {
    const vidmolyStreams = await extractVidmoly(url, sourceLabel, customTitle, clientIp, signal);
    if (vidmolyStreams.length > 0) return vidmolyStreams;
  }
  // Bigwarp (bigwarp.pro) is explicitly unsupported: the watch page's sole
  // `sources` MP4 is a ~1MB ad clip (byte-identical across bare, Referer
  // and cookie contexts) while the player declares the real episode
  // duration — and no episode media URL is exposed anywhere server-side
  // (single player, no iframe/AJAX/API; only thumbnail/counter endpoints).
  // Fail closed here so bigwarp URLs never reach the VOE-guess fallback
  // below (whose path-shape heuristic would otherwise fetch the page).
  if (lower.includes('bigwarp')) return [];
  if (
    lower.includes('filemoon') ||
    lower.includes('kerapoxy') ||
    lower.includes('streamwish') ||
    lower.includes('wishembed') ||
    lower.includes('vidoza') ||
    lower.includes('speedfiles') ||
    lower.includes('luluvdo') ||
    lower.includes('Goodstream'.toLowerCase()) ||
    lower.includes('supervideo')
  ) {
    const hostDomain = new URL(url).hostname.replace(/^www\./, '');
    return extractPackerHoster(url, sourceLabel, customTitle, hostDomain, signal);
  }

  // Direct .m3u8 or .mp4 URL
  if (/\.m3u8(\?|$)/i.test(lower)) {
    const origin = new URL(url).origin;
    return [{
      name: `🇭🇺 ${sourceLabel}\nHLS`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 HLS Stream • 🔊 Nyelv ismeretlen`,
      url,
      quality: 'HLS',
      height: 0,
      heightSource: 'none',
      huEvidence: 'none',
      hlsVerified: false,
      isHls: true,
      headers: { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA }
    }];
  }
  const { resolveExtraNetMoziHoster } = require('./netmozi_hosters');
  const extraStreams = await resolveExtraNetMoziHoster(url, sourceLabel, customTitle, hostUrl, signal);
  if (extraStreams !== null) {
    return extraStreams;
  }

  if (/\.mp4(\?|$)/i.test(lower)) {
    const origin = new URL(url).origin;
    const reqHeaders = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };
    return [{
      name: `🇭🇺 ${sourceLabel}\nMP4`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Nyelv ismeretlen`,
      url,
      playerUrl: url,
      quality: 'MP4',
      height: 0,
      heightSource: 'none',
      huEvidence: 'none',
      isHls: false,
      headers: reqHeaders,
      behaviorHints: {
        notWebReady: false,
        proxyHeaders: { request: reqHeaders }
      }
    }];
  }

  // Smart fallback: check if unknown URL might be an unlisted VOE mirror
  if (/^https?:\/\/[^/]+\/(?:[a-zA-Z0-9]{8,20}|e\/[a-zA-Z0-9]+|d\/[a-zA-Z0-9]+)\/?$/.test(url)) {
    try {
      const voeFallback = await extractVoe(url, sourceLabel, customTitle, clientIp, signal);
      if (voeFallback && voeFallback.length > 0) return voeFallback;
    } catch (e) {}
  }

  return [];
}

module.exports = {
  extractVidmoly,
  extractVoe,
  extractPackerHoster,
  extractOkRu,
  extractDtube,
  decodeDtubeId,
  parseDtubeMasterPlaylist,
  resolveAnyEmbed
};
