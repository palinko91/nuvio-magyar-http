const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const { unpackPacker, unpackPackerAll, decodeVoePayload, resolveRpmStream, probeHlsHeight, probeHlsMaster, probeMp4Signature } = require('./crypto_decoders');
const { noteReason, diagFromErr, reasonForHttpStatus } = require('./scraper_status');
const { extractVideaStreams, extractIndavideoStreams } = require('./videa_indavideo');
const { combineSignal } = require('./deadline');
const { safeFetchText, isLoopbackHost, isProhibitedIp } = require('./safeFetch');
const { voeFamilyHost, voeHopAllowed, isEmittablePayloadUrl, hasPunycodeLabel } = require('./hostMatch'); // Phase 15 F1/F3b shared strict helpers
// Phase 11P: page-derived media URLs must pass the same basic gate
// as dispatcher inputs (no credentials, no loopback/private literal
// hosts) before being emitted to the player.
function isEmittableDecodedUrl(u) {
  try {
    const p = new URL(u);
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return false;
    if (p.username || p.password) return false;
    const h = p.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h || isLoopbackHost(h) || h.endsWith('.local') || h.endsWith('.localhost')) return false; // Phase 15 security repair: *.localhost is loopback-class (parity with isEmittablePayloadUrl/playerExtract gates)
    if (require('node:net').isIP(h) && isProhibitedIp(h)) return false;
    return true;
  } catch { return false; }
}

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
        const capRes = await safeFetchText(`https://api.d.tube/videos/${uuid}/captions`, {
          headers: { 'User-Agent': UA, Referer: 'https://play.d.tube/' },
          signal, timeoutMs: 4000, maxBytes: 1024 * 1024,
          allowedHosts: ['d.tube']
        });
        if (!capRes.ok) return false;
        const capJson = JSON.parse(await capRes.text());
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
        const res = await safeFetchText(masterUrl, { headers, signal, timeoutMs: 6000, maxBytes: 1024 * 1024, allowedHosts: ['d.tube'] });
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
      if (!isEmittablePayloadUrl(v.url)) continue; // Phase 15 security repair: playlist-derived variant URLs pass the payload emit gate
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
  // Phase 15 (F3b): strict registrable-based policy (was a substring
  // regex that accepted 'voe' as any interior label).
  return voeHopAllowed(host, sameHost);
}

/** Validated fetch for VOE pages via the pinned safeFetch transport
 *  (Phase 15 F6): every hop is DNS-validated + connected to the
 *  validated address (SNI/Host preserved), private/loopback/link-local
 *  answers are rejected before connecting, and redirects are
 *  revalidated per hop. The final host must ALSO satisfy the strict
 *  VOE mirror policy (voeHopAllowed) or the body is discarded.
 *  Returns a safeFetch response-like ({ok,status,url,text()}) or null. */
async function voeFetchValidated(startUrl, headers, signal, timeoutMs = 5000) {
  const start = voeParseHop(startUrl, null);
  if (!start) return null;
  let res;
  try {
    res = await safeFetchText(start.href, {
      headers, signal, timeoutMs, maxBytes: 2 * 1024 * 1024, maxRedirects: VOE_MAX_HTTP_REDIRECTS,
    });
  } catch { return null; }
  if (!res) return null;
  let finalHost = null;
  try { finalHost = new URL(res.url || start.href).hostname.toLowerCase(); } catch {}
  if (finalHost && !voeHostAllowed(finalHost, start.hostname.toLowerCase())) return null;
  return res;
}

async function extractVoe(embedUrl, sourceLabel = 'VOE', customTitle = '', clientIp = null, signal = null) {
  const streams = [];
  try {
    // Phase 11E: clientIp is intentionally NOT used to mint identity
    // headers. Fabricated/default and caller-forwarded XFF-family
    // headers were removed from the whole VOE request path.
    let currentUrl = embedUrl;

    // Phase 15 (F3b): slug from the parsed pathname only (was a
    // whole-URL substring regex that fired on lookalike hosts).
    let slug = null;
    try {
      const segs = new URL(currentUrl).pathname.split('/').filter(Boolean);
      const cand = (segs[0] === 'e' || segs[0] === 'd') ? segs[1] : segs[0];
      if (cand && /^[a-zA-Z0-9]+$/.test(cand)) slug = cand;
    } catch {}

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
      if (html && (html.includes('DDoS-Guard') || html.includes('ddos-guard'))) noteReason('blocked_or_auth', 'embed');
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
      // Mirror payload must prove it is the requested file: a decoded
      // file_code contradicting the requested slug means the mirror
      // served a different video — never emit its media URLs.
      if (data && slug && data.file_code && String(data.file_code) !== slug) {
        try { require('./scraper_status').noteReason('extraction_failed', 'embed'); } catch {}
        return streams;
      }
      if (data) {
        const mp4Url = data.direct_access_url && typeof data.direct_access_url === 'string' && data.direct_access_url.startsWith('http') && isEmittablePayloadUrl(data.direct_access_url) ? data.direct_access_url : null; // Phase 15 F1: gate BEFORE probe/emission (loopback/credentialed/non-default-port payloads never contacted)
        let hlsHeight = 0;
        // Phase 11E: only probe public https sources (never private/
        // credentialed URLs from an untrusted payload). Probe failure
        // stays non-fatal (height 0 / 'none').
        let probeUrl = null;
        try {
          const pu = new URL(data.source);
          if (pu.protocol === 'https:' && isEmittablePayloadUrl(pu.href)) probeUrl = pu.href; // Phase 15 F1: same gate before probe
        } catch {}
        let driftMistimed = null;
        if (probeUrl && mp4Url && typeof probeHlsMaster === 'function') {
          // Phase 11K (Agent C): declared height alone does not prove
          // playability — the documented VOE CMAF defect mistimes the
          // video rendition's EXTINF on an otherwise readable master.
          // A proven mistiming strips the verified flag so the MP4
          // sibling (same essence) ranks first.
          const pr = await probeHlsMaster(probeUrl, headers, 2500, signal);
          hlsHeight = pr.height;
          driftMistimed = pr.driftMistimed;
        }
        // Phase 13: payload-derived HLS URLs pass the same emit gate
        // as packer candidates (no credentials/private literals) —
        // startsWith('http') alone let credentialed/private hosts
        // reach the player even though the probe was gated.
        if (data.source && data.source.startsWith('http') && isEmittablePayloadUrl(data.source)) {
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
            hlsVerified: hlsHeight > 0 && driftMistimed !== true,
            hlsDriftMistimed: driftMistimed === true,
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
          // Phase 11M: bounded container-signature probe. Definite
          // invalid drops only the MP4 sibling (HLS stays); unverified
          // keeps it demoted (mp4Verified:false + no borrowed height).
          const sig = await probeMp4Signature(mp4Url, headers, 2500, signal);
          if (sig.verdict === 'invalid') noteReason(sig.reason || 'invalid_media', 'media');
          if (sig.verdict !== 'invalid' && !(signal && signal.aborted)) {
          const mp4Height = hlsHeight;
          const mp4Label = mp4Height > 0 ? `${mp4Height}p MP4` : 'MP4';
          streams.push({
            name: `🇭🇺 ${sourceLabel}\n${mp4Label}`,
            title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Nyelv ismeretlen • 🌐 VOE Direct`,
            url: mp4Url,
            playerUrl: currentUrl,
            quality: mp4Height > 0 ? `${mp4Height}p` : 'MP4',
            height: mp4Height,
            heightSource: mp4Height > 0 ? 'declared' : 'none',
            mp4Verified: sig.verdict === 'valid' ? true : false,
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
    }

    // 2. Classic hls / mp4 variable fallback
    if (streams.length === 0) {
      const hlsMatch = html.match(/['"]hls['"]\s*:\s*['"]([^'"]+)['"]/i);
      if (hlsMatch) {
        let u = hlsMatch[1];
        if (!u.startsWith('http')) {
          try { u = Buffer.from(u, 'base64').toString('utf8'); } catch {}
        }
        if (u.startsWith('http') && isEmittablePayloadUrl(u)) {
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
  // Phase 13: shared static harvesting (playerExtract) replaces the
  // bare absolute-URL regex. Strategies, in order: structured player
  // config values, media tags/meta, absolute/escaped/protocol-relative/
  // relative media URLs, packed-block text (bounded static unpackers),
  // then one level of nested-iframe traversal when the page itself
  // yields no candidates. Emission is probe-gated: HLS candidates must
  // fetch as playlists and MP4s pass the ftyp probe (definite-invalid
  // dropped without shadowing siblings; unverified kept demoted).
  // Phase 11I (2C): pinned safeFetch transport (Tier-2).
  try {
    const { extractFromEmbedPage } = require('./playerExtract');
    const origin = new URL(embedUrl).origin;
    const headers = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };
    const { streams } = await extractFromEmbedPage(embedUrl, {
      signal,
      timeoutMs: 6000,
      maxBytes: 2 * 1024 * 1024,
      unpackText: (html) => {
        const all = unpackPackerAll(html);
        return (all.length ? all.join('\n') : null) || unpackPacker(html) || null;
      },
      buildOpts: { sourceLabel, customTitle, hosterName: hostName, headers },
    });
    return streams;
  } catch {}
  return [];
}

async function extractOkRu(embedUrl, sourceLabel = 'OK.ru', customTitle = '', signal = null) {
  const streams = [];
  try {
    const url = embedUrl.startsWith('//') ? 'https:' + embedUrl : embedUrl;
    const okRes = await safeFetchText(url.replace(/^http:\/\//i, 'https://'), {
      headers: { 'User-Agent': UA, Referer: 'https://ok.ru/' },
      signal, timeoutMs: 6000, maxBytes: 2 * 1024 * 1024,
      allowedHosts: ['ok.ru', 'odnoklassniki.ru']
    });
    if (!okRes.ok) return streams;
    const html = await okRes.text();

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
  if (!rawUrl || typeof rawUrl !== 'string') { noteReason('invalid_url_or_redirect', 'embed'); return []; }
  let url = rawUrl.trim();
  if (url.startsWith('//')) url = 'https:' + url;
  if (!url.startsWith('http')) { noteReason('invalid_url_or_redirect', 'embed'); return []; }

  // Phase 11I (2E): parsed-hostname dispatch. Previously every branch
  // matched substrings of the WHOLE URL, so a trusted name in path,
  // query, fragment, or userinfo — or a suffix host such as
  // `voe.sx.attacker.example` / `notvidea.hu` — routed to the trusted
  // extractor, several of which then fetched the attacker URL as-is.
  // Predicates/order/terminality below are unchanged; only matching
  // moved from substrings to parsed hostname rules (hostMatch.js).
  const { parseEmbedUrl, regIs, segIs, hosterGate, isVoeCandidateHost } = require('./hostMatch');
  const P = parseEmbedUrl(url);
  if (!P) { noteReason('invalid_url_or_redirect', 'embed'); return []; }
  if (P.hasCreds) { noteReason('invalid_url_or_redirect', 'embed'); return []; }
  const lower = url.toLowerCase();

  if (hosterGate(P) && (regIs(P, 'videa.hu') || regIs(P, 'videakid.hu'))) {
    const r = await extractVideaStreams(url, sourceLabel, customTitle, signal);
    if (!r || r.length === 0) noteReason('extraction_failed', 'embed');
    return r;
  }
  if (hosterGate(P) && regIs(P, 'indavideo.hu')) {
    const r = await extractIndavideoStreams(url, sourceLabel, customTitle, signal);
    if (!r || r.length === 0) noteReason('extraction_failed', 'embed');
    return r;
  }
  if (P.host === 'play.d.tube') {
    const dtubeStreams = await extractDtube(url, sourceLabel, customTitle, clientIp, signal);
    if (dtubeStreams && dtubeStreams.length > 0) return dtubeStreams;
    noteReason('extraction_failed', 'embed');
    return [];
  }
  if (hosterGate(P) && ['rpmstream', 'rpmvid', 'rpmhub', 'rpmshare'].some(s => segIs(P, s))) {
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
    noteReason('extraction_failed', 'embed');
    return [];
  }
  const isVoeCandidate = isVoeCandidateHost(P);
  let voeAttempted = false;
  let fallbackUnverified = null;
  if (isVoeCandidate) {
    voeAttempted = true;
    const voeStreams = await extractVoe(url, sourceLabel, customTitle, clientIp, signal);
    if (voeStreams && voeStreams.length > 0) return voeStreams;
    noteReason('extraction_failed', 'embed');
  }
  if (hosterGate(P) && (regIs(P, 'ok.ru') || regIs(P, 'odnoklassniki.ru'))) {
    const r = await extractOkRu(url, sourceLabel, customTitle, signal);
    if (!r || r.length === 0) noteReason('extraction_failed', 'embed');
    return r;
  }
  if (hosterGate(P) && segIs(P, 'vidmoly')) {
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
  if (segIs(P, 'bigwarp')) { noteReason('unsupported_host', 'embed'); return []; }
  if (hosterGate(P) && ['filemoon', 'kerapoxy', 'streamwish', 'wishembed', 'vidoza', 'speedfiles', 'luluvdo', 'goodstream', 'supervideo'].some(s => segIs(P, s))) {
    const hostDomain = new URL(url).hostname.replace(/^www\./, '');
    const packed = await extractPackerHoster(url, sourceLabel, customTitle, hostDomain, signal);
    if (packed.length > 0 && packed.some(x => x.hlsVerified === true || x.mp4Verified === true)) return packed;
    // Phase 15: unverified-only packer results do not shadow secondary
    // adapters (Byse/LuluVid) or passthroughs that may verify; they are
    // the fallback of last resort (returned at the end if nothing
    // verified appears).
    if (packed.length > 0) fallbackUnverified = packed;
    // Phase 11O: packer-empty falls through for the WHOLE packer
    // family (11K had narrowed this to filemoon/luluvdo). A decoded
    // but empty/unusable packer result must not terminally shadow
    // the direct-passthrough / secondary-extractor paths; the
    // VOE-guess exclusion below prevents a duplicate VOE re-fetch
    // of these known non-VOE hosts. Successful packer results keep
    // exactly the previous terminal behavior.
    if (!packed.length) noteReason('extraction_failed', 'embed');
  }

  // Phase 13: specific secondary adapters (StreamRuby clones, vTube,
  // LuluVid, MixDrop, Vidara, Byse) run BEFORE the direct-media
  // passthroughs. Previously a recognized hoster URL ending in .m3u8
  // bypassed session-proxy/AES/API extraction entirely and was emitted
  // raw. A recognized-but-failed secondary now falls through to the
  // probe-gated passthroughs below instead of terminating the search.
  const { resolveExtraNetMoziHoster } = require('./netmozi_hosters');
  const extraStreams = await resolveExtraNetMoziHoster(url, sourceLabel, customTitle, hostUrl, signal);
  let extraRecognized = false;
  let extraRecognizedEmpty = false;
  if (extraStreams !== null) {
    extraRecognized = true;
    if (extraStreams.length === 0) {
      // Phase 15: recognized-but-empty adapters no longer block the
      // generic rescue below (their page may still statically harvest).
      extraRecognizedEmpty = true;
      noteReason('extraction_failed', 'embed');
    } else if (extraStreams.some(x => x.hlsVerified === true || x.mp4Verified === true || x.huEvidence === 'pts')
      || !extraStreams.some(x => x.hlsVerified === false || x.mp4Verified === false)) {
      return extraStreams;
    } else {
      // Phase 15 (B1): explicitly-unverified secondary results (e.g.
      // a 403 MixDrop kept demoted) must not shadow generic rescue —
      // hold as fallback, like unverified packer results.
      fallbackUnverified = fallbackUnverified || extraStreams;
    }
  }

  // Direct .m3u8 passthrough (pathname extension only — a media
  // extension in query/fragment is not a media endpoint), now
  // probe-gated: a .m3u8 pathname alone is not media evidence.
  // Definite-invalid (HTTP error / HTML body) is dropped; unverified
  // (transport/timeout) is kept but demoted via hlsVerified:false.
  // Phase 13 (adversarial A1/A5d): passthrough emission requires the
  // emit gate (no credentials/private literals), a default port, and
  // a non-download-only host — probe transport failures (unverified)
  // must never emit loopback/metadata/non-default-port URLs.
  const passthroughBlocked = (() => {
    try { if (require('./netmozi_hosters').isDownloadOnlyHost(url)) return true; } catch {}
    // Loopback fixture exemption ONLY under a test fetcher that itself
    // allows loopback (offline fixture servers, Phase 11M style);
    // production fetchers never carry the test tag.
    let loopbackFixture = false;
    try { loopbackFixture = require('./safeFetch').testFetcherAllowsLoopback() && isLoopbackHost(P.host); } catch {}
    if (!loopbackFixture && !isEmittableDecodedUrl(url)) return true;
    if (!loopbackFixture && P.u.port && P.u.port !== '443' && P.u.port !== '80') return true;
    return false;
  })();
  if (/\.m3u8$/i.test(P.pathname) && !passthroughBlocked) {
    const origin = new URL(url).origin;
    const reqHeaders = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };
    const { probeHlsCandidate } = require('./playerExtract');
    const pr = await probeHlsCandidate(url, reqHeaders, signal, 2500);
    if (pr.verdict === 'invalid') { noteReason(pr.reason || 'invalid_media', 'media'); /* Phase 15 (D1): definite-invalid input probe falls through — held unverified fallbacks and generic rescue must not be discarded by the input URL's own probe */ }
    else if (signal && signal.aborted) { noteReason('cancelled', 'embed'); return []; }
    else {
    const h = pr.height || 0;
    return [{
      name: `🇭🇺 ${sourceLabel}\n${h ? `${h}p ` : ''}HLS`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 ${h ? `${h}p ` : ''}HLS Stream • 🔊 Nyelv ismeretlen`,
      url,
      quality: h ? `${h}p` : 'HLS',
      height: h,
      heightSource: h ? 'probe' : 'none',
      huEvidence: 'none',
      hlsVerified: pr.verdict === 'valid',
      isHls: true,
      headers: reqHeaders
    }];
    }
  }

  if (/\.mp4$/i.test(P.pathname) && !passthroughBlocked) {
    const origin = new URL(url).origin;
    const reqHeaders = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };
    // Phase 11M: a `.mp4` pathname alone is not media evidence.
    // Definite-invalid (HTML/error/init-segment) is dropped;
    // unverified is kept but flagged for demotion downstream.
    const sig = await probeMp4Signature(url, reqHeaders, 2000, signal);
    if (sig.verdict === 'invalid') { noteReason(sig.reason || 'invalid_media', 'media'); /* Phase 15 (D1): fall through as above */ }
    else if (signal && signal.aborted) { noteReason('cancelled', 'embed'); return []; }
    else
    return [{
      name: `🇭🇺 ${sourceLabel}\nMP4`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Nyelv ismeretlen`,
      url,
      playerUrl: url,
      quality: 'MP4',
      height: 0,
      heightSource: 'none',
      mp4Verified: sig.verdict === 'valid' ? true : false,
      huEvidence: 'none',
      isHls: false,
      headers: reqHeaders,
      behaviorHints: {
        notWebReady: false,
        proxyHeaders: { request: reqHeaders }
      }
    }];
  }

  // Phase 13: generic static player extraction for hosts with no
  // dedicated adapter. One bounded embed fetch (pinned safeFetch),
  // shared candidate harvesting (structured config / media tags /
  // bare + relative + escaped URLs / packed text / one nested-iframe
  // level), probe-gated emission. Excluded: hosts already attempted
  // above (packer family fetched the same page, secondary-recognized
  // hosts, VOE candidates, Vidmoly), download-only and bigwarp hosts,
  // and non-https / gated-out URLs. An unknown host is never declared
  // dead from this alone — failure here means "no statically
  // extractable, probe-valid media on this page". Eligibility is
  // host-gated (embed path shape, no query, no brand smuggling —
  // see below), mirroring the Phase 11I VOE-guess precedent.
    const TRUSTED_SLD_WORDS = ['voe', 'videa', 'videakid', 'indavideo', 'filemoon', 'streamruby', 'rubystm', 'vidmoly', 'bigwarp', 'rpmstream', 'streamwish', 'mxdrop', 'mixdrop', 'luluvid', 'vidara', 'vtbe', 'byse', 'rubystream', 'rubyvidhub', 'sruby', 'rubyvid', 'nuvorel', 'moonmov', 'ok', 'lulustream', 'wishembed', 'vidoza', 'kerapoxy', 'speedfiles', 'goodstream', 'supervideo'];
    const trustedHit = (label) => {
      const l = String(label || '').toLowerCase();
      return TRUSTED_SLD_WORDS.some(w => l === w || (w.length >= 3 && l.endsWith(w)) || (w.length >= 3 && l.startsWith(w))); // Phase 15: startsWith floor 3 (voe-prefixed labels), 'ok' (len 2) still excluded from suffix rules
    };
    const trustedSldHit = (sld) => {
      const l = String(sld || '').toLowerCase();
      // Phase 15: endsWith requires a >=3-char trusted word (the
      // 2-char 'ok' suffix-matched innocents like bok.xyz/look.xyz).
      return TRUSTED_SLD_WORDS.some(w => l !== w && ((w.length >= 3 && l.endsWith(w)) || (w.length >= 3 && l.startsWith(w)))); // Phase 15: startsWith floor 3 (voe-prefixed SLDs), still excluding 2-char 'ok' prefix hits
    };
    const { registrableOf } = require('./hostMatch');
    function hostSuspicious(hostStr) {
      const labels = String(hostStr || '').toLowerCase().split('.').filter(Boolean);
      if (!labels.length) return true;
      const regParts = registrableOf(labels.join('.')).split('.').filter(Boolean);
      const prefix = labels.slice(0, Math.max(0, labels.length - regParts.length));
      const sld = regParts[0] || '';
      return prefix.some(trustedHit) || trustedSldHit(sld);
    }
    let unicodeHost = P.host;
    try { unicodeHost = require('node:url').domainToUnicode(P.host); } catch {}
    const suspiciousHost = hostSuspicious(P.host) || hostSuspicious(unicodeHost);
    const hasPunycode = hasPunycodeLabel(P.host); // Phase 15 (F2): IDN/punycode hosts are never generic-eligible (confusable folding is not a trust basis)
    const pathSegs = P.pathname.split('/').filter(Boolean);
    const segTrusted = pathSegs.some(sg => trustedHit(sg.replace(/\.(html?|php)$/i, '')));
    const EMBED_PREFIXES = ['e', 'f', 'd', 'v', 'embed', 'watch', 'player', 'video', 'stream', 'clip', 'play'];
    const BARE_WORDS = ['watch', 'player', 'video', 'embed', 'stream', 'clip', 'play', 'index', 'home'];
    // Phase 15: query-bearing embeds are eligible unless the query
    // itself smuggles a trusted brand or a nested URL (anti-smuggle
    // rule from Phase 11I, kept precise instead of blanket-banning).
    let queryOk = true;
    if (P.u.search) {
      const rawQ = P.u.search.slice(1);
      let decQ = rawQ;
      for (let di = 0; di < 2; di++) { try { const dn = decodeURIComponent(decQ.replace(/\+/g, ' ')); if (dn === decQ) break; decQ = dn; } catch { break; } } // Phase 15 (F4): bounded double-decode catches %2573-style evasion
      const qLc = decQ.toLowerCase();
      queryOk = rawQ.length <= 512 && !qLc.includes('://')
        && !qLc.split(/[^a-z0-9]+/).filter(Boolean).some(trustedHit);
    }
    let embedShape = false;
    if (queryOk && !segTrusted && pathSegs.length >= 1 && pathSegs.length <= 4) {
      const dottedSeg = pathSegs.some((sg, i) => sg.includes('.') && !(i === pathSegs.length - 1 && /\.(html?|php)$/i.test(sg)));
      if (!dottedSeg) {
        if (pathSegs.length === 1) {
          const sg = pathSegs[0].replace(/\.(html?|php)$/i, '');
          embedShape = /^[A-Za-z0-9_-]{4,24}$/.test(sg) && !BARE_WORDS.includes(sg.toLowerCase());
        } else if (EMBED_PREFIXES.includes(pathSegs[0].toLowerCase())) {
          const codeSeg = pathSegs[1].replace(/\.(html?|php)$/i, '');
          embedShape = /^[A-Za-z0-9_-]{4,}$/.test(codeSeg);
        }
      }
    }
  let genericAttempted = false;
  let genericFallback = null;
  {
    const { isDownloadOnlyHost: isDownloadOnlyHostGeneric } = require('./netmozi_hosters');
    const packerFamily = ['filemoon', 'kerapoxy', 'streamwish', 'wishembed', 'vidoza', 'speedfiles', 'luluvdo', 'goodstream', 'supervideo'];
    // Phase 13 hostgate (Phase 11I contract, strengthened per
    // adversarial A2/A3/A8): the generic fallback fetches an untrusted
    // host, so eligibility requires embed-shaped paths, no query
    // string, and no trusted-brand smuggling anywhere it can be
    // checked: host prefix labels or SLD (exact, suffixed, or
    // prefixed forms, ASCII or unicode-decoded), or path segments.
    const genericEligible = hosterGate(P) && P.u.protocol === 'https:' && (!extraRecognized || extraRecognizedEmpty)
      && embedShape && !suspiciousHost && !hasPunycode
      // Phase 15 (D3): StreamRuby-family hosts are excluded from generic
      // rescue — their media requires the fixed (UA, Accept-Language)
      // mint pair + session re-mint that generic harvesting cannot do;
      // a statically harvested master would be emitted raw/dead.
      && !['rubystm', 'streamruby', 'nuvorel', 'rubyvid', 'rubystream', 'rubyvidhub', 'sruby'].some(x => segIs(P, x))
      && !segIs(P, 'bigwarp') && !segIs(P, 'vidmoly') && !segIs(P, 'sbot') && !segIs(P, 'streambot')
      && !packerFamily.some(s => segIs(P, s))
      && !isDownloadOnlyHostGeneric(url);
    if (genericEligible) {
      genericAttempted = true;
      try {
        const { extractFromEmbedPage } = require('./playerExtract');
        const originG = new URL(url).origin;
        const headersG = { Referer: `${originG}/`, Origin: originG, 'User-Agent': UA };
        const { streams: genericStreams } = await extractFromEmbedPage(url, {
          signal,
          timeoutMs: 6000,
          maxBytes: 2 * 1024 * 1024,
          unpackText: (htmlG) => {
            const allG = unpackPackerAll(htmlG);
            return (allG.length ? allG.join('\n') : null) || unpackPacker(htmlG) || null;
          },
          buildOpts: { sourceLabel, customTitle, hosterName: P.host.replace(/^www\./, ''), headers: headersG },
        });
        if (genericStreams.length > 0) {
          // Phase 15 (D5): verified generic results return now;
          // unverified-only generic results are held so the VOE-guess
          // payload path can still produce a verified result first.
          if (genericStreams.some(x => x.hlsVerified === true || x.mp4Verified === true)) return genericStreams;
          genericFallback = genericStreams;
        }
      } catch (e) {}
    }
  }

  // Smart fallback: check if unknown URL might be an unlisted VOE mirror.
  // Phase 11I: evaluated on the parsed URL behind the same hard gate
  // (https, no creds — checked above — default port, ASCII host), and
  // never for download-only/bigwarp hosts. Residual accepted trade-off:
  // unknown mirrors cannot be host-trusted by construction; the fetched
  // page must still speak the VOE payload shape to emit anything.
  const { isDownloadOnlyHost } = require('./netmozi_hosters');
  if (hosterGate(P) && P.u.protocol === 'https:' && !P.u.search
    && !require('node:net').isIP(P.host) // Phase 15: IP-literal hosts never reach speculative VOE guessing (mirror-slug fetch on path alone)
    && !extraRecognized && !voeAttempted && !suspiciousHost && !hasPunycode // Phase 15 (F5): suspicious/punycode hosts never reach speculative VOE guessing
    && !segIs(P, 'bigwarp') && !segIs(P, 'vidmoly')
    && !['filemoon', 'kerapoxy', 'streamwish', 'wishembed', 'vidoza', 'speedfiles', 'luluvdo', 'goodstream', 'supervideo'].some(s => segIs(P, s))
    && !isDownloadOnlyHost(url)
    && /^\/(?:[a-zA-Z0-9]{8,20}|e\/[a-zA-Z0-9]+|d\/[a-zA-Z0-9]+)\/?$/.test(P.pathname)) {
    try {
      const voeFallback = await extractVoe(url, sourceLabel, customTitle, clientIp, signal);
      if (voeFallback && voeFallback.length > 0) return voeFallback;
    } catch (e) {}
  }

  // Phase 15: unverified fallbacks are the last resort when no
  // verified secondary/passthrough/generic/VOE result appeared —
  // and never after caller abort (D7).
  if (!(signal && signal.aborted)) {
    if (fallbackUnverified && fallbackUnverified.length > 0) return fallbackUnverified;
    if (genericFallback && genericFallback.length > 0) return genericFallback;
  }

  // Phase 11P: only claim unsupported when no earlier stage recorded
  // a more specific cause (extraction_failed etc. outrank by being
  // the sole note; priority order would otherwise mask them).
  try {
    const ctx = require('./scraper_status').getStatusContext();
    if (!ctx || !Array.isArray(ctx.events) || ctx.events.length === 0) noteReason('unsupported_host', 'embed');
  } catch { noteReason('unsupported_host', 'embed'); }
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
