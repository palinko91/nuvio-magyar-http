const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const { unpackPacker, decodeVoePayload, resolveRpmStream } = require('./crypto_decoders');
const { extractVideaStreams, extractIndavideoStreams } = require('./videa_indavideo');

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
      const resMatch = attrs.match(/RESOLUTION=\d+x(\d+)/i);
      if (resMatch) height = parseInt(resMatch[1], 10) || 0;
      if (!height) {
        const qMatch = uri.match(/(\d{3,4})p/i);
        if (qMatch) height = parseInt(qMatch[1], 10) || 0;
      }
      let absUrl = uri;
      try {
        absUrl = new URL(uri, baseUrl).href;
      } catch {}
      out.push({ url: absUrl, height });
    }
  } catch {}
  return out;
}

async function extractDtube(embedUrl, sourceLabel = 'DTube', customTitle = '', clientIp = null) {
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
          signal: AbortSignal.timeout(4000)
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
        const res = await fetch(masterUrl, { headers, signal: AbortSignal.timeout(6000) });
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

/**
 * Bigwarp (bigwarp.pro) direct MP4 resolver.
 * The watch page embeds a plain JWPlayer `sources: [{file: "<mp4>"}]`
 * declaration — no packing, no CAPTCHA, no login; a single ordinary GET
 * suffices. Served MP4 URLs are stable across fetches (no per-request
 * tokens observed). Audio/subtitle language is NOT asserted here; the
 * Sorozat.cc table's Nyelv column is the only HU-dub source of truth.
 */
async function extractBigwarp(embedUrl, sourceLabel = 'Bigwarp', customTitle = '') {
  const streams = [];
  try {
    const url = String(embedUrl || '').trim();
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return streams;
    }
    if (!host.includes('bigwarp')) return streams;
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://bigwarp.pro/'
      },
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return streams;
    const pageHtml = await res.text();
    const srcMatch = pageHtml.match(/sources\s*:\s*\[\s*\{\s*file\s*:\s*"([^"]+\.mp4[^"]*)"/i)
      || pageHtml.match(/file\s*:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/i);
    if (!srcMatch) return streams;
    const mediaUrl = srcMatch[1].trim();
    if (!/^https?:\/\//i.test(mediaUrl)) return streams;
    streams.push({
      name: `🇭🇺 ${sourceLabel}\nHD MP4`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 HD MP4 • 🌐 Bigwarp`,
      url: mediaUrl,
      playerUrl: url,
      quality: 'HD',
      isHls: false,
      hoster: 'Bigwarp',
      headers: { Referer: 'https://bigwarp.pro/', Origin: 'https://bigwarp.pro', 'User-Agent': UA }
    });
  } catch {}
  return streams;
}

async function extractVidmoly(embedUrl, sourceLabel = 'Vidmoly', customTitle = '', clientIp = null) {
  const streams = [];
  try {
    let url = embedUrl;
    const wMatch = url.match(/\/w\/([a-zA-Z0-9]+)/);
    if (wMatch) {
      url = `https://vidmoly.biz/embed-${wMatch[1]}.html`;
    } else if (url.includes('/embed-')) {
      url = url.replace(/https?:\/\/[^/]+/, 'https://vidmoly.biz');
    }
    const huIp = clientIp || '185.112.156.1';
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://vidmoly.biz/',
        'X-Forwarded-For': huIp,
        'Client-IP': huIp,
        'X-Real-IP': huIp
      },
      signal: AbortSignal.timeout(6000)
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
      streams.push({
        name: `🇭🇺 ${sourceLabel}\n1080p HLS`,
        title: `🎬 ${customTitle || sourceLabel}\n📺 1080p HLS (m3u8) • 🔊 Magyar • 🌐 Vidmoly Direct`,
        url: m3u8[1],
        playerUrl: url,
        quality: '1080p',
        height: 1080,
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

async function extractVoe(embedUrl, sourceLabel = 'VOE', customTitle = '', clientIp = null) {
  const streams = [];
  try {
    const huIp = clientIp || '185.112.156.1';
    let currentUrl = embedUrl;

    const slugMatch = currentUrl.match(/(?:voe\.[a-z]+|susanexpectcare\.com)\/(?:e\/|d\/)?([a-zA-Z0-9]+)/i);
    const slug = slugMatch ? slugMatch[1] : null;

    let html = '';
    try {
      const res = await fetch(currentUrl, {
        headers: {
          'User-Agent': UA,
          Referer: 'https://voe.sx/',
          'X-Forwarded-For': huIp,
          'Client-IP': huIp,
          'X-Real-IP': huIp
        },
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) {
        html = await res.text();
      }
    } catch (e) {}

    // If voe.sx is blocked by DDoS-Guard / Cloudflare challenge on datacenter IPs,
    // directly query the active mirror domain (susanexpectcare.com) which has no challenge
    if ((!html || html.includes('DDoS-Guard') || html.includes('ddos-guard') || html.length < 2000) && slug) {
      try {
        const mirrorUrl = `https://susanexpectcare.com/${slug}`;
        const mirrorRes = await fetch(mirrorUrl, {
          headers: {
            'User-Agent': UA,
            Referer: 'https://voe.sx/',
            'X-Forwarded-For': huIp,
            'Client-IP': huIp,
            'X-Real-IP': huIp
          },
          signal: AbortSignal.timeout(5000)
        });
        if (mirrorRes.ok) {
          const mirrorHtml = await mirrorRes.text();
          if (mirrorHtml.includes('<script type="application/json">') || mirrorHtml.includes('hls')) {
            currentUrl = mirrorUrl;
            html = mirrorHtml;
          }
        }
      } catch (e) {}
    }

    // Follow JS window.location.href redirect used by VOE mirror domains
    const jsRedirect = html.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/i);
    if (jsRedirect && !html.includes('<script type="application/json">')) {
      currentUrl = jsRedirect[1];
      try {
        html = await fetch(currentUrl, {
          headers: {
            'User-Agent': UA,
            Referer: embedUrl,
            'X-Forwarded-For': huIp,
            'Client-IP': huIp,
            'X-Real-IP': huIp
          },
          signal: AbortSignal.timeout(5000)
        }).then((r) => r.text());
      } catch (e) {}
    }

    const origin = new URL(currentUrl).origin;
    const headers = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };

    // 1. New 5-step JSON payload inside <script type="application/json">["..."]</script>
    const jsonScriptMatch = html.match(/<script type="application\/json">\["([^"]+)"\]<\/script>/i);
    if (jsonScriptMatch) {
      const data = decodeVoePayload(jsonScriptMatch[1]);
      if (data) {
        if (data.source && data.source.startsWith('http')) {
          streams.push({
            name: `🇭🇺 ${sourceLabel}\n1080p HLS`,
            title: `🎬 ${customTitle || sourceLabel}\n📺 1080p HLS (m3u8) • 🔊 Magyar • 🌐 VOE Direct`,
            url: data.source,
            playerUrl: currentUrl,
            quality: '1080p',
            height: 1080,
            isHls: true,
            hoster: 'VOE',
            headers,
            behaviorHints: {
              notWebReady: false,
              proxyHeaders: { request: headers }
            }
          });
        }
        if (data.direct_access_url && data.direct_access_url.startsWith('http')) {
          streams.push({
            name: `🇭🇺 ${sourceLabel}\n720p MP4`,
            title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Magyar • 🌐 VOE Direct`,
            url: data.direct_access_url,
            playerUrl: currentUrl,
            quality: '720p',
            height: 720,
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
            name: `🇭🇺 ${sourceLabel}\nHD HLS`,
            title: `🎬 ${customTitle || sourceLabel}\n📺 HD HLS • 🔊 Magyar • 🌐 VOE Direct`,
            url: u,
            quality: 1080,
            isHls: true,
            headers
          });
        }
      }
    }
  } catch {}
  return streams;
}

async function extractPackerHoster(embedUrl, sourceLabel = 'Stream', customTitle = '', hostName = 'Hoster') {
  const streams = [];
  try {
    const r = await fetch(embedUrl, {
      headers: { 'User-Agent': UA, Referer: embedUrl },
      signal: AbortSignal.timeout(6000)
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
        name: `🇭🇺 ${sourceLabel}\n1080p`,
        title: `🎬 ${customTitle || sourceLabel}\n📺 HD HLS • 🔊 Magyar • 🌐 ${hostName}`,
        url: u,
        quality: 1080,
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
          name: `🇭🇺 ${sourceLabel}\n720p`,
          title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Magyar • 🌐 ${hostName}`,
          url: u,
          quality: 720,
          headers
        });
      }
    }
  } catch {}
  return streams;
}

async function extractOkRu(embedUrl, sourceLabel = 'OK.ru', customTitle = '') {
  const streams = [];
  try {
    const url = embedUrl.startsWith('//') ? 'https:' + embedUrl : embedUrl;
    const html = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://ok.ru/' },
      signal: AbortSignal.timeout(6000)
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
        const height = qMap[v.name] || 480;
        streams.push({
          name: `🇭🇺 ${sourceLabel}\n${height}p`,
          title: `🎬 ${customTitle || meta.movie?.title || sourceLabel}\n📺 ${height}p MP4 • 🔊 Magyar • 🌐 OK.ru Direct`,
          url: v.url,
          quality: height,
          headers
        });
      }
    } else if (meta.hlsManifestUrl) {
      streams.push({
        name: `🇭🇺 ${sourceLabel}\nHD HLS`,
        title: `🎬 ${customTitle || meta.movie?.title || sourceLabel}\n📺 HD HLS • 🔊 Magyar • 🌐 OK.ru Direct`,
        url: meta.hlsManifestUrl,
        quality: 1080,
        isHls: true,
        headers
      });
    }
    streams.sort((a, b) => b.quality - a.quality);
  } catch {}
  return streams;
}

/**
 * Main dispatcher: Given any embed URL found on a Hungarian streaming site,
 * attempts to resolve direct HTTP streams (`.m3u8` / `.mp4`).
 */
async function resolveAnyEmbed(rawUrl, sourceLabel = 'Magyar', customTitle = '', clientIp = null) {
  if (!rawUrl || typeof rawUrl !== 'string') return [];
  let url = rawUrl.trim();
  if (url.startsWith('//')) url = 'https:' + url;
  if (!url.startsWith('http')) return [];

  const lower = url.toLowerCase();

  if (lower.includes('videa.hu') || lower.includes('videakid.hu')) {
    return extractVideaStreams(url, sourceLabel, customTitle);
  }
  if (lower.includes('indavideo.hu')) {
    return extractIndavideoStreams(url, sourceLabel, customTitle);
  }
  if (lower.includes('play.d.tube')) {
    const dtubeStreams = await extractDtube(url, sourceLabel, customTitle, clientIp);
    if (dtubeStreams && dtubeStreams.length > 0) return dtubeStreams;
    return [];
  }
  if (lower.includes('rpmstream') || lower.includes('rpmvid') || lower.includes('rpmhub') || lower.includes('rpmshare')) {
    const rpm = await resolveRpmStream(url);
    if (rpm) {
      return [{
        name: `🇭🇺 ${sourceLabel}\n1080p`,
        title: `🎬 ${customTitle || rpm.title || sourceLabel}\n📺 1080p HLS • 🔊 Magyar • 🌐 RPM Direct`,
        url: rpm.url,
        quality: 1080,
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
    const voeStreams = await extractVoe(url, sourceLabel, customTitle, clientIp);
    if (voeStreams && voeStreams.length > 0) return voeStreams;
  }
  if (lower.includes('ok.ru') || lower.includes('odnoklassniki.ru')) {
    return extractOkRu(url, sourceLabel, customTitle);
  }
  if (lower.includes('vidmoly')) {
    const vidmolyStreams = await extractVidmoly(url, sourceLabel, customTitle, clientIp);
    if (vidmolyStreams.length > 0) return vidmolyStreams;
  }
  if (lower.includes('bigwarp')) {
    const bigwarpStreams = await extractBigwarp(url, sourceLabel, customTitle);
    if (bigwarpStreams.length > 0) return bigwarpStreams;
    return [];
  }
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
    return extractPackerHoster(url, sourceLabel, customTitle, hostDomain);
  }

  // Direct .m3u8 or .mp4 URL
  if (/\.m3u8(\?|$)/i.test(lower)) {
    const origin = new URL(url).origin;
    return [{
      name: `🇭🇺 ${sourceLabel}\nHD HLS`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 HLS Stream • 🔊 Magyar`,
      url,
      quality: 1080,
      isHls: true,
      headers: { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA }
    }];
  }
  const { resolveExtraNetMoziHoster } = require('./netmozi_hosters');
  const extraStreams = await resolveExtraNetMoziHoster(url, sourceLabel, customTitle);
  if (extraStreams !== null) {
    return extraStreams;
  }

  if (/\.mp4(\?|$)/i.test(lower)) {
    const origin = new URL(url).origin;
    const reqHeaders = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };
    return [{
      name: `🇭🇺 ${sourceLabel}\n720p MP4`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Magyar`,
      url,
      playerUrl: url,
      quality: '720p',
      height: 720,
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
      const voeFallback = await extractVoe(url, sourceLabel, customTitle, clientIp);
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
  extractBigwarp,
  decodeDtubeId,
  parseDtubeMasterPlaylist,
  resolveAnyEmbed
};
