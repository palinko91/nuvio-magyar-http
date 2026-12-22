const { combineSignal } = require('../utils/deadline');
const { extractVoeDirectStreams } = require('../utils/crypto_decoders');
/**
 * NetMozi Scraper (Kodi NetMozi Addon Port for Nuvio & Stremio)
 * Scrapes netmozi.com with full Cloudflare TLS bypass (OP_NO_TICKET) and linkpayload unpacking.
 * Extracts direct MP4 streams for Videa, Indavideo, OK.ru, frdl.io, and supported hosters.
 */

const tls = require('tls');
const crypto = require('crypto');
const { URL } = require('url');
const { unpack, resolveContent } = require('../utils/linkpayload');
const { getStatusContext } = require('../utils/scraper_status');
const { createNetMoziSession } = require('../utils/netmozi_session');
const { isDownloadOnlyHost, isUrlIpLocked } = require('../utils/netmozi_hosters');
const { extractVideaStreams } = require('./videa');
const { extractIndavideoStreams } = require('./indavideo');
const { extractOkRuStreams } = require('./filmezek');
const { createBoundedMap } = require('../cache');
const net = require('node:net');
const { resolveValidated, isProhibitedIp, isLoopbackHost, safeFetchText, isCertificateError, orderValidatedAddresses } = require('../utils/safeFetch');
const { registerHlsProxySession } = require('../utils/hlsSessionProxy');
const { noteReason: noteScraperReason } = require('../utils/scraper_status');

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isLocalHostUrl(hostUrl) {
  if (!hostUrl || typeof hostUrl !== 'string') return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(hostUrl);
}

/**
 * Zero-proxy mode: this server NEVER proxies video segments/playlists.
 * External proxying is disabled unless process.env.EXTERNAL_PROXY_URL is explicitly configured.
 */
function hasExternalProxy() {
  return Boolean(process.env.EXTERNAL_PROXY_URL && /^https?:\/\//i.test(process.env.EXTERNAL_PROXY_URL));
}

function shouldProxyNetMoziUrl(mediaUrl, _hostUrl) {
  if (!mediaUrl || !isUrlIpLocked(mediaUrl)) return false;
  return hasExternalProxy();
}

function isRemoteHostContext(hostUrl) {
  if (process.env.VERCEL || process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.NETMOZI_REMOTE === '1') return true;
  return Boolean(hostUrl && !isLocalHostUrl(hostUrl));
}

const netmoziTitleCache = createBoundedMap(350);
const netmoziSlugCache = createBoundedMap(350);

function getNetMoziTitle(mid) {
  return netmoziTitleCache.get(String(mid)) || '';
}

function getNetMoziSlug(mid) {
  return netmoziSlugCache.get(String(mid)) || '';
}

function normalize(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Conjunction-insensitive canonical form for title matching.
 * Hungarian `és`, English `and` and `&` (already stripped to a space by
 * normalize) carry no distinguishing meaning, so `Rick and Morty`,
 * `Rick és Morty` and `Rick & Morty` all canonicalize to `rick morty`.
 * The original (non-canonical) strings are still used for website searches.
 */
function canonicalTitle(normed) {
  return String(normed || '')
    .split(' ')
    .filter(t => t && t !== 'es' && t !== 'and')
    .join(' ');
}

/**
 * Scores a normalized item title against a normalized search target.
 * Returns 100 (exact), 80 (canonical whole-phrase match, e.g. és/and/&
 * equivalence), 75 (legacy whole-phrase word match), 60 (token-overlap
 * fallback: every significant target token is contained in the item or
 * vice versa, with at least 2 shared tokens), or 0 (no match).
 * Canonical matches outrank legacy partials so a true cross-language title
 * always beats an unrelated single-word subset of the query.
 * The token floor avoids matching unrelated titles on a single common word.
 */
function scoreTitleMatch(normItem, normTarget) {
  if (!normItem || !normTarget) return 0;
  if (normItem === normTarget) return 100;

  const safeTarget = escapeRegex(normTarget);
  const safeItem = escapeRegex(normItem);
  const wholePhrase = (hay, needle) =>
    new RegExp(`(?:^|\\s)${needle}(?:\\s|$)`, 'i').test(hay);
  const isWordMatch = normTarget.length <= 3
    ? wholePhrase(normItem, safeTarget)
    : (wholePhrase(normItem, safeTarget) ||
      (normItem.length > 3 && wholePhrase(normTarget, safeItem)));
  if (isWordMatch) return 75;

  const canonItem = canonicalTitle(normItem);
  const canonTarget = canonicalTitle(normTarget);
  if (canonItem && canonTarget) {
    if (canonItem === canonTarget) return 80;
    const safeCanonTarget = escapeRegex(canonTarget);
    const safeCanonItem = escapeRegex(canonItem);
    if (wholePhrase(canonItem, safeCanonTarget) ||
      wholePhrase(canonTarget, safeCanonItem)) return 80;

    // Token-overlap fallback: require at least 2 shared significant tokens
    // and full containment of one side's token set in the other.
    // Numeric tokens are always significant so numbered sequels
    // (e.g. John Wick 4 vs John Wick 3) stay distinguishable.
    const sigTokens = s => s.split(' ').filter(t => t.length > 2 || /\d/.test(t));
    const itemTokens = sigTokens(canonItem);
    const targetTokens = sigTokens(canonTarget);
    if (itemTokens.length >= 2 && targetTokens.length >= 2) {
      const itemSet = new Set(itemTokens);
      const targetSet = new Set(targetTokens);
      const shared = targetTokens.filter(t => itemSet.has(t)).length;
      const allTargetInItem = targetTokens.every(t => itemSet.has(t));
      const allItemInTarget = itemTokens.every(t => targetSet.has(t));
      if (shared >= 2 && (allTargetInItem || allItemInTarget)) return 60;
    }
  }

  return 0;
}

function decodeChunkedBuffer(buf) {
  let pos = 0;
  const chunks = [];
  while (pos < buf.length) {
    let crlf = -1;
    for (let i = pos; i < buf.length - 1; i++) {
      if (buf[i] === 0x0D && buf[i + 1] === 0x0A) {
        crlf = i;
        break;
      }
    }
    if (crlf === -1) break;

    const sizeStr = buf.slice(pos, crlf).toString('ascii').trim().split(';')[0];
    const chunkSize = parseInt(sizeStr, 16);
    if (isNaN(chunkSize) || chunkSize === 0) break;

    const start = crlf + 2;
    const end = start + chunkSize;
    if (end > buf.length) {
      chunks.push(buf.slice(start));
      break;
    }

    chunks.push(buf.slice(start, end));
    pos = end + 2;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Phase 11I (2B, Agent B): caller-supplied headers that may never be
 * passed through verbatim on the raw socket — transport-controlled
 * headers plus the forwarding/credential family. The fabricated XFF
 * trio below remains server-controlled (options.clientIp or the
 * documented default); caller values in this set are dropped, never
 * forwarded, so an untrusted caller cannot inject identity/auth state.
 */
const NETMOZI_STRIP_CALLER_HEADERS = new Set([
  'host', 'user-agent', 'accept', 'connection', 'referer', 'cookie',
  'content-type', 'content-length', 'authorization', 'x-forwarded-for',
  'x-real-ip', 'client-ip', 'forwarded', 'true-client-ip', 'cf-connecting-ip',
]);
function isNetmoziStrippedCallerHeader(name) {
  return NETMOZI_STRIP_CALLER_HEADERS.has(String(name || '').toLowerCase());
}
function sanitizeNetmoziHeaderValue(v) {
  return String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
}
function isValidRawHeaderName(name) {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(String(name || ''));
}

// Phase 11J: warn once per process while certificate verification is
// off, so the unauthenticated mode is operationally visible. The
// default itself is unchanged (see rejectUnauthorized note below) —
// flipping it requires the controlled live chain check.
let netmoziTlsVerifyWarned = false;
function warnNetmoziTlsVerifyOff() {
  if (netmoziTlsVerifyWarned) return;
  netmoziTlsVerifyWarned = true;
  console.warn('[netmozi] TLS certificate verification is DISABLED (NETMOZI_TLS_VERIFY unset): peer is DNS-pinned but NOT authenticated');
}

/**
 * Cloudflare TLS bypass request using SSL_OP_NO_TICKET and no ALPN
 */
function netmoziTlsRequest(targetUrl, options = {}, cookieJar = new Map()) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const host = parsed.hostname;
    const port = parsed.port ? parseInt(parsed.port, 10) : 443;
    const method = options.method || 'GET';
    const postBody = options.body ? Buffer.from(options.body) : null;

    // Phase 10 (D3): honor caller abort — destroy socket and settle
    // with AbortError; plus an absolute lifetime cap so a trickling
    // socket (resetting the idle timer) cannot live unboundedly.
    const extSignal = options.signal || null;
    let onExtAbort = null;
    let absoluteTimer = null;
    const cleanupExt = () => {
      if (absoluteTimer) { clearTimeout(absoluteTimer); absoluteTimer = null; }
      if (extSignal && onExtAbort) { try { extSignal.removeEventListener('abort', onExtAbort); } catch {} onExtAbort = null; }
    };
    // Phase 11H: DNS-pin in place (Agent B: behavior-neutral — the
    // ClientHello is unchanged, tls.connect dials the validated IP with
    // SNI = original host). This prevents private-IP rebinding/SSRF via
    // hostile DNS; it does NOT authenticate the peer while
    // NETMOZI_TLS_VERIFY is off (see rejectUnauthorized note below).
    // Options (wrapper/test use): suppressCookies, noFabricatedXff,
    // dnsLookup, allowLoopbackHttp (test-only seam).
    (async () => {
    let validatedAddrs;
    try {
      const hLc = String(host).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (parsed.protocol !== 'https:') throw new Error('netmoziTlsRequest: https only');
      if (parsed.username || parsed.password) throw new Error('netmoziTlsRequest: URL credentials rejected');
      if (net.isIP(hLc) && isProhibitedIp(hLc) && !(options.allowLoopbackHttp === true && isLoopbackHost(hLc))) {
        throw new Error('netmoziTlsRequest: prohibited literal destination');
      }
      validatedAddrs = await resolveValidated(hLc, {
        signal: extSignal,
        dnsLookup: options.dnsLookup,
        allowLoopbackHttp: options.allowLoopbackHttp === true,
      });
    } catch (e) {
      cleanupExt();
      return reject(e instanceof Error ? e : new Error('DNS validation failed'));
    }
    // Phase 11H fallback (Agent B caveat): pinning to only the first
    // validated address loses the resolver's Happy-Eyeballs fallback —
    // a stalling first route previously fell through to the next answer
    // via tls.connect(hostname). Try validated addresses in order
    // (IPv4 first, resolver order within family); each attempt uses the
    // identical ClientHello, and the request is written only on the
    // successful attempt. Connect-attempt timeout is 3s.
    const writeRequest = (socket) => {
      let pathAndQuery = parsed.pathname || '/';
      if (parsed.search) pathAndQuery += parsed.search;

      let reqHeaders = `${method} ${pathAndQuery} HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36\r\n` +
        `Accept: ${options.headers?.Accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'}\r\n` +
        `Accept-Language: hu-HU,hu;q=0.9,en-US;q=0.8,en;q=0.7\r\n` +
        `Connection: close\r\n`;

      if (options.referer) {
        reqHeaders += `Referer: ${sanitizeNetmoziHeaderValue(options.referer)}\r\n`;
      }
      if (options.headers) {
        for (const [hk, hv] of Object.entries(options.headers)) {
          if (isNetmoziStrippedCallerHeader(hk) || !isValidRawHeaderName(hk)) continue;
          reqHeaders += `${hk}: ${sanitizeNetmoziHeaderValue(hv)}\r\n`;
        }
      }

      const hasXff = options.headers && Object.keys(options.headers).some(k => k.toLowerCase() === 'x-forwarded-for');
      if (!hasXff && !options.noFabricatedXff) {
        const huIp = sanitizeNetmoziHeaderValue(options.clientIp) || '185.112.156.1';
        reqHeaders += `X-Forwarded-For: ${huIp}\r\n`;
        reqHeaders += `Client-IP: ${huIp}\r\n`;
        reqHeaders += `X-Real-IP: ${huIp}\r\n`;
      }

      if (!options.suppressCookies && cookieJar && cookieJar.size > 0) {
        const cookieStr = Array.from(cookieJar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
        reqHeaders += `Cookie: ${cookieStr}\r\n`;
      }

      if (postBody) {
        reqHeaders += `Content-Type: ${options.headers?.['Content-Type'] || 'application/x-www-form-urlencoded'}\r\n`;
        reqHeaders += `Content-Length: ${postBody.length}\r\n`;
      }

      reqHeaders += '\r\n';

      socket.write(reqHeaders);
      if (postBody) {
        socket.write(postBody);
      }
    };
    const connectOnce = (ip) => new Promise((resC, rejC) => {
      let settledC = false;
      let attemptTimer = null;
      let onAttemptAbort = null;
      const s = tls.connect({
        host: ip,
        port: port,
        servername: host,
        secureOptions: crypto.constants.SSL_OP_NO_TICKET,
        // Phase 11G: certificate verification stays OFF by default — the
        // exact obstacle is that compatibility with netmozi.com's chain
        // through this custom TLS stack cannot be proven offline (no live
        // requests this phase). Set NETMOZI_TLS_VERIFY=1 to opt into
        // verification for a future controlled live check; default
        // behavior is unchanged. Phase 11J: verification is independent
        // of the ClientHello (post-handshake check only) — enabling it
        // does not alter SNI/ALPN/ciphers. options.ca is a test seam
        // (offline fixtures); production passes none.
        rejectUnauthorized: process.env.NETMOZI_TLS_VERIFY === '1',
        ca: options.ca
      }, () => {
        if (settledC) return;
        settledC = true;
        if (attemptTimer) clearTimeout(attemptTimer);
        s.removeListener('error', fail);
        if (extSignal && onAttemptAbort) { try { extSignal.removeEventListener('abort', onAttemptAbort); } catch {} }
        writeRequest(s);
        resC(s);
      });
      const fail = (e) => {
        if (settledC) return;
        settledC = true;
        if (attemptTimer) clearTimeout(attemptTimer);
        if (extSignal && onAttemptAbort) { try { extSignal.removeEventListener('abort', onAttemptAbort); } catch {} }
        try { s.destroy(); } catch {}
        rejC(e instanceof Error ? e : new Error('NetMozi TLS connect failed'));
      };
      s.once('error', fail);
      attemptTimer = setTimeout(() => fail(new Error('NetMozi TLS connect timeout')), 3000);
      if (attemptTimer.unref) attemptTimer.unref();
      if (extSignal) {
        if (extSignal.aborted) fail(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        else { onAttemptAbort = () => fail(Object.assign(new Error('Aborted'), { name: 'AbortError' })); extSignal.addEventListener('abort', onAttemptAbort, { once: true }); }
      }
    });
    let socket = null;
    let lastConnectErr = null;
    const orderedAddrs = orderValidatedAddresses(validatedAddrs);
    const tlsVerifyOn = process.env.NETMOZI_TLS_VERIFY === '1';
    if (!tlsVerifyOn) warnNetmoziTlsVerifyOff();
    for (const cand of orderedAddrs) {
      try { socket = await connectOnce(cand.address); break; }
      catch (e) {
        lastConnectErr = e;
        if (extSignal && extSignal.aborted) break;
        // Phase 11J: when verification is ON, a certificate failure is
        // an authentication failure — fail fast, never retry the next
        // address, never retry with weaker verification. (While OFF no
        // certificate error can occur; behavior is unchanged.)
        if (tlsVerifyOn && isCertificateError(e)) break;
      }
    }
    if (!socket) {
      cleanupExt();
      return reject(lastConnectErr || new Error('NetMozi TLS connect failed'));
    }

    const MAX_TLS_BODY_BYTES = 4 * 1024 * 1024;
    const chunks = [];
    let totalBytes = 0;
    socket.on('data', d => {
      totalBytes += d.length;
      if (totalBytes > MAX_TLS_BODY_BYTES) {
        chunks.length = 0;
        socket.destroy();
        return reject(new Error('NetMozi TLS response too large'));
      }
      chunks.push(d);
    });

    if (extSignal) {
      if (extSignal.aborted) {
        try { socket.destroy(); } catch {}
        return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }
      onExtAbort = () => { cleanupExt(); try { socket.destroy(); } catch {} reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); };
      extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
    absoluteTimer = setTimeout(() => { cleanupExt(); try { socket.destroy(); } catch {} reject(new Error('NetMozi TLS timeout (absolute)')); }, 25000);
    if (absoluteTimer.unref) absoluteTimer.unref();

    socket.on('end', () => {
      cleanupExt();
      const fullBuf = Buffer.concat(chunks);
      chunks.length = 0;
      let headerEnd = -1;
      for (let i = 0; i < fullBuf.length - 3; i++) {
        if (fullBuf[i] === 0x0D && fullBuf[i + 1] === 0x0A && fullBuf[i + 2] === 0x0D && fullBuf[i + 3] === 0x0A) {
          headerEnd = i;
          break;
        }
      }

      if (headerEnd === -1) {
        return resolve({ statusCode: 0, headers: {}, body: '' });
      }

      const headerText = fullBuf.slice(0, headerEnd).toString('latin1');
      const rawBody = fullBuf.slice(headerEnd + 4);

      const headerLines = headerText.split('\r\n');
      const statusLine = headerLines[0] || '';
      const statusCode = parseInt(statusLine.split(' ')[1] || '0', 10);

      const headers = {};
      for (let i = 1; i < headerLines.length; i++) {
        const colon = headerLines[i].indexOf(':');
        if (colon > 0) {
          const key = headerLines[i].slice(0, colon).trim().toLowerCase();
          const val = headerLines[i].slice(colon + 1).trim();
          headers[key] = val;

          if (key === 'set-cookie' && cookieJar && !options.suppressCookies) {
            const parts = val.split(';')[0].split('=');
            if (parts.length >= 2) {
              cookieJar.set(parts[0].trim(), parts.slice(1).join('=').trim());
            }
          }
        }
      }

      let bodyStr = '';
      if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
        bodyStr = decodeChunkedBuffer(rawBody);
      } else {
        bodyStr = rawBody.toString('utf8');
      }

      if (options.debug) {
        // debug log removed
      }

      if (options.binary) {
        // Binary mode (e.g. CAPTCHA images): return the raw bytes untouched.
        let buf;
        if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
          const parts = [];
          let pos = 0;
          while (pos < rawBody.length) {
            let crlf = -1;
            for (let i = pos; i < rawBody.length - 1; i++) {
              if (rawBody[i] === 0x0D && rawBody[i + 1] === 0x0A) { crlf = i; break; }
            }
            if (crlf === -1) break;
            const sizeStr = rawBody.slice(pos, crlf).toString('ascii').trim().split(';')[0];
            const chunkSize = parseInt(sizeStr, 16);
            if (isNaN(chunkSize) || chunkSize === 0) break;
            const start = crlf + 2;
            const end = start + chunkSize;
            if (end > rawBody.length) { parts.push(rawBody.slice(start)); break; }
            parts.push(rawBody.slice(start, end));
            pos = end + 2;
          }
          buf = Buffer.concat(parts);
        } else {
          buf = rawBody;
        }
        return resolve({ statusCode, headers, body: buf });
      }

      resolve({ statusCode, headers, body: bodyStr });
    });

    socket.on('error', (e) => { cleanupExt(); reject(e); });
    socket.setTimeout(6500, () => {
      cleanupExt();
      socket.destroy();
      reject(new Error('NetMozi TLS timeout'));
    });
    })().catch((e) => { cleanupExt(); reject(e instanceof Error ? e : new Error('NetMozi TLS request failed')); });
  });
}

/**
 * Follows HTTP 301/302 redirects automatically (used for details & episode pages)
 */
async function netmoziFetchWithRedirects(targetUrl, options = {}, cookieJar = new Map(), maxRedirects = 3) {
  let currentUrl = targetUrl;
  let currentOptions = { ...options };

  // Phase 11H: validate every hop before following — https only, no URL
  // credentials, no prohibited literal destinations (per-hop DNS
  // answers are pinned/validated inside netmoziTlsRequest). On a
  // cross-host hop the session jar and fabricated XFF are suppressed
  // and caller XFF-family headers stripped, so neither leaks to the
  // redirect target. Previously any-host Location was followed with
  // jar + XFF intact.
  for (let i = 0; i <= maxRedirects; i++) {
    let cur;
    try { cur = new URL(currentUrl); } catch { return { statusCode: 0, headers: {}, body: '' }; }
    if (cur.protocol !== 'https:' || cur.username || cur.password) return { statusCode: 0, headers: {}, body: '' };
    // Phase 11I (Agent B/C): the INITIAL hop must be on an evidenced
    // NetMozi/Mindjart host — previously a page-extracted absolute URL
    // (e.g. detail-page best.link, token listing) received the session
    // jar + fabricated XFF on hop 1 before any redirect logic engaged.
    // Redirect hops may still go cross-host (with suppression below).
    if (i === 0) {
      const ih = cur.hostname.toLowerCase().replace(/\.$/, '');
      const initialOk = ih === 'netmozi.com' || ih.endsWith('.netmozi.com')
        || ih === 'megnezed.com' || ih.endsWith('.megnezed.com');
      if (!initialOk) return { statusCode: 0, headers: {}, body: '' };
    }
    const res = await netmoziTlsRequest(currentUrl, currentOptions, cookieJar);
    if ((res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) && res.headers['location']) {
      let next;
      try { next = new URL(res.headers['location'], currentUrl); } catch { return { statusCode: 0, headers: {}, body: '' }; }
      const nh = next.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (next.protocol !== 'https:' || next.username || next.password
        || (net.isIP(nh) && isProhibitedIp(nh))) {
        return { statusCode: 0, headers: {}, body: '' };
      }
      currentOptions = { ...currentOptions, referer: currentUrl, method: 'GET' };
      delete currentOptions.body;
      if (nh !== cur.hostname.toLowerCase()) {
        const cleanHeaders = {};
        for (const [k, v] of Object.entries(currentOptions.headers || {})) {
          if (!/^(authorization|cookie|x-forwarded-for|x-real-ip|client-ip|forwarded|true-client-ip|cf-connecting-ip)$/i.test(k)) cleanHeaders[k] = v;
        }
        currentOptions.headers = cleanHeaders;
        currentOptions.suppressCookies = true;
        currentOptions.noFabricatedXff = true;
      }
      currentUrl = next.href;
      continue;
    }
    return res;
  }
  return { statusCode: 0, headers: {}, body: '' };
}

/**
 * Parses search candidates from either Modern SSR HTML (<article class="movie-card">)
 * or Classic AJAX HTML (<div class="col-12">).
 */
function parseCandidatesFromHtml(html, isSeries, normTarget, targetYear) {
  const candidates = [];

  // Check 1: Modern SSR Cards (<article class="movie-card" ...>)
  const articleMatches = [...html.matchAll(/<article[^>]*class=["'][^"']*movie-card[^"']*["'][\s\S]*?<\/article>/gi)];
  for (const match of articleMatches) {
    const cardStr = match[0];
    const linkMatch = cardStr.match(/href=["'](\/(?:adatlap|sorozatok|filmek|film)\/[^"']+)["']/i);
    const titleMatch = cardStr.match(/<h3[^>]*class=["']movie-title["'][^>]*>([\s\S]*?)<\/h3>/i);
    const yearMatch = cardStr.match(/Év:[\s\S]*?([0-9]{4})/i);
    const posterMatch = cardStr.match(/src=["']([^"']+)["']/i);
    const descMatch = cardStr.match(/<p[^>]*class=["']movie-description["'][^>]*>([\s\S]*?)<\/p>/i);
    const itemIsSeries = cardStr.includes('(sorozat)') || cardStr.includes('/sorozatok/') || cardStr.includes('évad');

    if (linkMatch && titleMatch) {
      const itemTitle = titleMatch[1].replace(/<[^>]+>/g, '').replace('(sorozat)', '').trim();
      const itemYear = yearMatch ? yearMatch[1] : '';
      const itemLink = linkMatch[1];
      const midMatch = itemLink.match(/\/(?:sorozatok|adatlap|filmek|film)\/(\d+)/i);
      const itemMid = midMatch ? midMatch[1] : '';

      let itemPoster = '';
      if (posterMatch) {
        itemPoster = posterMatch[1].startsWith('//') ? 'https:' + posterMatch[1] : (posterMatch[1].startsWith('http') ? posterMatch[1] : 'https://netmozi.com' + posterMatch[1]);
      }
      const itemDesc = descMatch ? descMatch[1].replace(/<[^>]+>/g, '').trim() : '';

      const normItem = normalize(itemTitle);
      const matchScore = scoreTitleMatch(normItem, normTarget);
      if (isSeries === false && targetYear && itemYear && Math.abs(parseInt(targetYear, 10) - parseInt(itemYear, 10)) > 1) {
        continue;
      }
      const yearScore = (targetYear && itemYear && Math.abs(parseInt(targetYear, 10) - parseInt(itemYear, 10)) <= 1) ? 40 : 0;
      let typeScore = 0;
      if (isSeries === true) {
        typeScore = itemIsSeries ? 30 : -20;
      } else if (isSeries === false) {
        typeScore = !itemIsSeries ? 20 : -10;
      }

      if (matchScore > 0) {
        candidates.push({
          title: itemTitle,
          year: itemYear,
          link: itemLink,
          poster: itemPoster,
          description: itemDesc,
          isSeries: itemIsSeries,
          mid: itemMid,
          score: matchScore + yearScore + typeScore
        });
      }
    }
  }

  if (candidates.length > 0) return candidates;

  // Check 2: Classic Cards (<div class="col-12" ...)
  const cardBlocks = [...html.matchAll(/<div[^>]*class=["']col-12[\s\S]*?(?=<div[^>]*class=["']col-12|$)/gi)];
  for (const c of cardBlocks) {
    const cardStr = c[0];
    const titleMatch = cardStr.match(/class=["']col_name["'][^>]*>([\s\S]*?)<\/div>/i);
    const linkMatch = cardStr.match(/href=["']([^"']+)["'][^>]*class=["']col_a["']/i);
    const yearMatch = cardStr.match(/Év:[\s\S]*?([0-9]{4})/i);
    const posterMatch = cardStr.match(/src=["']([^"']+)["']/i);
    const descMatch = cardStr.match(/title=["']([^"']{15,})["']/i);
    const itemIsSeries = cardStr.includes('(sorozat)') || (linkMatch && linkMatch[1].includes('/sorozatok/'));

    if (titleMatch && linkMatch) {
      const itemTitle = titleMatch[1].replace(/<[^>]+>/g, '').replace('(sorozat)', '').trim();
      const itemYear = yearMatch ? yearMatch[1] : '';
      const itemLink = linkMatch[1];
      const midMatch = itemLink.match(/\/(?:sorozatok|adatlap|filmek|film)\/(\d+)/i);
      const itemMid = midMatch ? midMatch[1] : '';

      let itemPoster = '';
      if (posterMatch) {
        itemPoster = posterMatch[1].startsWith('//') ? 'https:' + posterMatch[1] : (posterMatch[1].startsWith('http') ? posterMatch[1] : 'https://netmozi.com' + posterMatch[1]);
      }
      const itemDesc = descMatch ? descMatch[1].replace(/<[^>]+>/g, '').trim() : '';

      const normItem = normalize(itemTitle);
      const matchScore = scoreTitleMatch(normItem, normTarget);
      if (isSeries === false && targetYear && itemYear && Math.abs(parseInt(targetYear, 10) - parseInt(itemYear, 10)) > 1) {
        continue;
      }
      const yearScore = (targetYear && itemYear && Math.abs(parseInt(targetYear, 10) - parseInt(itemYear, 10)) <= 1) ? 40 : 0;
      let typeScore = 0;
      if (isSeries === true) {
        typeScore = itemIsSeries ? 30 : -20;
      } else if (isSeries === false) {
        typeScore = !itemIsSeries ? 20 : -10;
      }

      if (matchScore > 0) {
        candidates.push({
          title: itemTitle,
          year: itemYear,
          link: itemLink,
          poster: itemPoster,
          description: itemDesc,
          isSeries: itemIsSeries,
          mid: itemMid,
          score: matchScore + yearScore + typeScore
        });
      }
    }
  }

  return candidates;
}

/**
 * Parses every available AJAX result variant (classic / modern / tv) and
 * merges the candidates, deduplicated by stable content ID (numeric mid when
 * present, otherwise the exact result link). The exact opaque slug returned
 * by the search is always preserved; nothing is synthesized or rewritten.
 * Ranking (score) of each surviving candidate is left untouched.
 */
function parseAjaxVariants(dataHtml, isSeries, normTarget, targetYear) {
  const merged = [];
  if (!dataHtml || typeof dataHtml !== 'object') return merged;
  for (const key of ['classic', 'modern', 'tv']) {
    const raw = dataHtml[key];
    if (!raw || typeof raw !== 'string') continue;
    const resolved = resolveContent(raw);
    const parsed = parseCandidatesFromHtml(resolved, isSeries, normTarget, targetYear);
    for (const c of parsed) {
      const idKey = c.mid
        ? `mid:${c.isSeries ? 's' : 'm'}:${c.mid}`
        : `link:${c.link}`;
      const existing = merged.find(m =>
        (m.key === idKey) ||
        (m.candidate.link && m.candidate.link === c.link));
      if (existing) {
        if (c.score > existing.candidate.score) existing.candidate = c;
      } else {
        merged.push({ key: idKey, candidate: c });
      }
    }
  }
  return merged.map(m => m.candidate);
}

/**
 * Terminal-state tracking for NetMozi scraping.
 * The public scraper functions keep returning plain stream arrays; this
 * status object lets diagnostics (e.g. /api/provider-test) distinguish
 * `captcha_required` / `missing_token` from ordinary `no_results`.
 * Only safe metadata (provider, mid, season, episode) is recorded —
 * never cookies, tokens, or response bodies.
 */
const NETMOZI_STATUS_PRIORITY = {
  ok: 0,
  no_results: 1,
  error: 2,
  missing_token: 3,
  expired_token: 3,
  captcha_required: 4
};

/**
 * Shared persistent guest session (website-issued cookies + verification
 * timestamp). One session is reused across all episodes until it lapses;
 * per-request diagnostic status stays independent via AsyncLocalStorage.
 */
let netmoziSessionStore = null;

function getNetMoziSession() {
  if (!netmoziSessionStore) netmoziSessionStore = createNetMoziSession();
  return netmoziSessionStore;
}

function getSessionJar() {
  return getNetMoziSession().checkoutJar();
}

let netmoziFallbackStatus = { code: 'ok', provider: 'netmozi', mid: '', season: null, episode: null };

/**
 * Returns the status object to write to: the current diagnostic request's
 * private context when inside `/api/provider-test`, otherwise the
 * module-level fallback used by normal `/stream` traffic (unchanged).
 */
function activeNetMoziState() {
  const ctx = getStatusContext();
  if (ctx && ctx.provider === 'netmozi') return ctx;
  return netmoziFallbackStatus;
}

function setNetMoziStatus(code, info = {}) {
  const target = activeNetMoziState();
  const next = String(code || 'ok');
  const curPriority = NETMOZI_STATUS_PRIORITY[target.code] ?? 0;
  const nextPriority = NETMOZI_STATUS_PRIORITY[next] ?? 0;
  if (nextPriority < curPriority) return { ...target };
  target.code = next;
  target.provider = 'netmozi';
  if (info.mid !== undefined && info.mid !== null) target.mid = String(info.mid);
  if (info.season !== undefined) target.season = info.season;
  if (info.episode !== undefined) target.episode = info.episode;
  return { ...target };
}

function getNetMoziStatus() {
  return { ...activeNetMoziState() };
}

function resetNetMoziStatus() {
  const target = activeNetMoziState();
  target.code = 'ok';
  target.provider = 'netmozi';
  target.mid = '';
  target.season = null;
  target.episode = null;
  return { ...target };
}

/**
 * Pure classifier for a /details/loadLinks response body.
 * Returns 'captcha_required' only when the endpoint explicitly reports
 * `{"success":0,"captcha":1,...}`; 'ok' when success is truthy;
 * 'no_results' otherwise. Never throws.
 */
function classifyLoadLinksBody(bodyStr) {
  try {
    const data = JSON.parse(String(bodyStr || ''));
    if (data && data.success) return 'ok';
    if (data && (data.captcha === 1 || data.captcha === true || data.captcha === '1')) return 'captcha_required';
    return 'no_results';
  } catch (e) {
    return 'no_results';
  }
}

/**
 * Pure detector for the Mindjart missing-token gate page
 * ("A hivatkozás lejárt vagy érvénytelen … Nem érkezett token …").
 * Never throws.
 */
function isMindjartMissingTokenPage(statusCode, html) {
  if (Number(statusCode) !== 403) return false;
  const body = String(html || '');
  return body.includes('Nem érkezett token') ||
    body.includes('hivatkozás lejárt vagy érvénytelen') ||
    body.includes('Tokenazonosító: Nincs token');
}

/**
 * Classifies a Mindjart link-listing response.
 * Returns 'missing_token' when the website reports no token was supplied,
 * 'expired_token' when a previously issued token has lapsed, or null when
 * the response is not a token-gate page. Never throws. Reads only the
 * machine-readable diagnostic fields (Hibakód/Eredmény), never any secret.
 */
function classifyMindjartGate(statusCode, html) {
  const body = String(html || '');
  if (!body) return null;
  const codeMatch = body.match(/Hibakód:\s*([^\s<]+)/i);
  const code = codeMatch ? codeMatch[1].toLowerCase() : '';
  if (code === 'missing') return 'missing_token';
  if (code === 'expired' || /lej[aá]rt/i.test(code)) return 'expired_token';
  if (isMindjartMissingTokenPage(statusCode, body)) return 'missing_token';
  if (Number(statusCode) === 403 && /lej[aá]rt/i.test(body)) return 'expired_token';
  return null;
}

/**
 * Returns true when a previous direct Mindjart attempt in this request
 * already established the missing-token gate for the exact same target.
 * Lets callers skip re-requesting the identical token-less listing URL.
 * Pure; never throws. Season/episode default to 1, mirroring the
 * `s = season || 1` / `e = episode || 1` URL defaults in
 * scrapeMindjartDirect, so only truly identical targets match.
 */
function isSameMissingTokenTarget(status, mid, season, episode) {
  if (!status || status.code !== 'missing_token') return false;
  if (!status.mid || mid === undefined || mid === null || String(mid) === '') return false;
  if (String(status.mid) !== String(mid)) return false;
  return Number(status.season ?? 1) === Number(season ?? 1) &&
    Number(status.episode ?? 1) === Number(episode ?? 1);
}

/**
 * Builds a `Cookie:` header value from a session jar.
 * Returns '' when the jar is empty. Only name=value pairs are joined;
 * the result is used as a request header and never logged.
 */
function buildCookieHeader(jar) {
  try {
    if (!jar) return '';
    const entries = jar instanceof Map ? [...jar.entries()] : Object.entries(jar);
    const parts = [];
    for (const [k, v] of entries) {
      if (typeof k === 'string' && k && typeof v === 'string') parts.push(`${k}=${v}`);
    }
    return parts.join('; ');
  } catch (e) {
    return '';
  }
}

/**
 * Last observed terminal outcomes (safe metadata only: result codes, mid,
 * season, episode, request path, timestamp — never cookies, tokens or
 * response bodies). Surfaced read-only through getNetMoziDiagnostics() for
 * the verification status API so operators can tell a NetMozi `loadLinks`
 * CAPTCHA apart from a Mindjart token gate without reading logs.
 */
let lastLoadLinksOutcome = null;
let lastMindjartGateInfo = null;
let lastDetailFlow = null;

function recordLoadLinksOutcome(result, info = {}, requestPath = 'scrape:detail/loadLinks') {
  lastLoadLinksOutcome = {
    result: String(result || 'unknown'),
    ...(info.mid !== undefined && info.mid !== null && String(info.mid) !== '' ? { mid: String(info.mid) } : {}),
    ...(info.season !== undefined && info.season !== null ? { season: info.season } : {}),
    ...(info.episode !== undefined && info.episode !== null ? { episode: info.episode } : {}),
    path: String(requestPath || ''),
    at: new Date().toISOString()
  };
}

function recordMindjartGate(gate, info = {}, requestPath = 'scrape:direct') {
  lastMindjartGateInfo = {
    gate: String(gate || 'unknown'),
    ...(info.mid !== undefined && info.mid !== null && String(info.mid) !== '' ? { mid: String(info.mid) } : {}),
    ...(info.season !== undefined && info.season !== null ? { season: info.season } : {}),
    ...(info.episode !== undefined && info.episode !== null ? { episode: info.episode } : {}),
    path: String(requestPath || ''),
    at: new Date().toISOString()
  };
}

function getNetMoziDiagnostics() {
  return {
    lastLoadLinks: lastLoadLinksOutcome ? { ...lastLoadLinksOutcome } : null,
    lastMindjartGate: lastMindjartGateInfo ? { ...lastMindjartGateInfo } : null,
    lastDetailFlow: lastDetailFlow ? { ...lastDetailFlow } : null
  };
}

/**
 * Records the last completed stage of one episode's authenticated detail
 * flow (mid/season/episode/stage/outcome/timestamp plus safe numeric
 * counts). Read-only diagnostics: never alters scraping decisions.
 * Only scalar metadata is stored — counts keep finite numbers, labels keep
 * short strings; URLs, tokens, cookies, CSRF values and response bodies can
 * never enter this record. Never throws.
 */
function recordDetailStage(stage, outcome, info = {}, counts = {}, extra = {}) {
  try {
    const safeCounts = {};
    for (const [k, v] of Object.entries(counts || {})) {
      if (typeof k === 'string' && k && Number.isFinite(Number(v))) safeCounts[k] = Number(v);
    }
    const safeExtra = {};
    for (const [k, v] of Object.entries(extra || {})) {
      if (typeof k === 'string' && k && typeof v === 'string' && v) safeExtra[k] = v.slice(0, 80);
    }
    lastDetailFlow = {
      ...(info.mid !== undefined && info.mid !== null && String(info.mid) !== '' ? { mid: String(info.mid) } : {}),
      ...(info.season !== undefined && info.season !== null ? { season: info.season } : {}),
      ...(info.episode !== undefined && info.episode !== null ? { episode: info.episode } : {}),
      stage: String(stage || 'unknown'),
      outcome: String(outcome || 'unknown'),
      ...safeCounts,
      ...safeExtra,
      at: new Date().toISOString()
    };
  } catch (e) {}
}

/**
 * Clears a token-gate status recorded for the token-less direct listing once
 * the authenticated detail flow succeeds for the same episode. Without this,
 * a request whose later stages worked would still end labelled
 * `missing_token` (the priority-only status tracker never downgrades).
 * Historical gate detail stays intact in lastMindjartGate. Only clears when
 * the recorded gate belongs to the same target; captcha_required and other
 * states are never touched. Returns true when superseded. Never throws.
 */
function supersedeNetMoziGate(info = {}) {
  try {
    const target = activeNetMoziState();
    if (!target) return false;
    if (target.code !== 'missing_token' && target.code !== 'expired_token') return false;
    const mid = info.mid !== undefined && info.mid !== null ? String(info.mid) : '';
    if (mid && target.mid && target.mid !== mid) return false;
    const numEq = (a, b) => (a === undefined || a === null || b === undefined || b === null)
      ? true
      : Number(a) === Number(b);
    if (!numEq(target.season, info.season) || !numEq(target.episode, info.episode)) return false;
    target.code = 'ok';
    target.provider = 'netmozi';
    // Also supersede the ALS diagnostic events: the early token-less
    // direct gate must not remain the terminal reason once the
    // authenticated loadLinks flow has succeeded for this target.
    try { require('../utils/scraper_status').clearReasonEvents(['blocked_or_auth', 'expired_token']); } catch (e) {}
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Searches and scrapes NetMozi for a specific title candidate.
 */
async function searchAndScrapeNetMozi(cleanTitle, targetYear, isSeries, season, episode, optsOrClientIp = null) {
  const opts = (typeof optsOrClientIp === 'object' && optsOrClientIp !== null)
    ? optsOrClientIp
    : { clientIp: optsOrClientIp };
  const clientIp = opts.clientIp || null;
  const streams = [];
  const cookieJar = getSessionJar();
  const reqOpts = { clientIp, signal: opts.signal || null };

  try {
    const normTarget = normalize(cleanTitle);

    // Step 1: Initial Search Request
    const searchUrl = `https://netmozi.com/?search=${encodeURIComponent(cleanTitle)}`;
    const searchRes = await netmoziTlsRequest(searchUrl, reqOpts, cookieJar);
    if (!searchRes.body) return streams;

    // Step 2: Extract Candidates (Modern SSR mode or Classic AJAX mode)
    let candidates = parseCandidatesFromHtml(searchRes.body, isSeries, normTarget, targetYear);

    // If no candidates found in initial HTML, check if classic async search is used (data-results-url)
    if (candidates.length === 0) {
      const m = searchRes.body.match(/data-results-url="([^"]+)"\s+data-results-token="([^"]+)"/);
      if (m) {
        const resultsUrl = 'https://netmozi.com' + m[1];
        const resultsToken = m[2];

        const resultsRes = await netmoziTlsRequest(resultsUrl, {
          method: 'POST',
          body: 'token=' + encodeURIComponent(resultsToken),
          referer: searchUrl,
          clientIp,
          headers: {
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest'
          }
        }, cookieJar);

        try {
          const data = JSON.parse(resultsRes.body);
          if (data && data.success) {
            candidates = parseAjaxVariants(data.html, isSeries, normTarget, targetYear);
          }
        } catch (e) {}
      }
    }

    if (candidates.length === 0) {
      getNetMoziSession().checkinJar(cookieJar);
      setNetMoziStatus('no_results', { season, episode });
      return streams;
    }

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const yearVerified = Boolean(!targetYear || !best.year || Math.abs(parseInt(best.year, 10) - parseInt(targetYear, 10)) <= 1);
    const scrapeOpts = {
      ...opts,
      mid: best.mid || '',
      yearVerified
    };

    // Authenticated fast-path: the token-less direct Mindjart listing is
    // gated (HTTP 403 `missing_token`) without a verified guest session, so
    // only attempt it when the shared session is verified — and then with
    // the session jar attached. Unverified traffic goes straight to the
    // detail page + authenticated loadLinks flow below, which is the only
    // path that can yield a server-issued token-bearing Mindjart URL.
    if (best && best.mid && getNetMoziSession().isVerified()) {
      const s = season ?? 1;
      const e = episode ?? 1;
      const directStreams = await scrapeMindjartDirect(best.mid, best.isSeries, s, e, cleanTitle, scrapeOpts, cookieJar);
      if (directStreams && directStreams.length > 0) {
        getNetMoziSession().checkinJar(cookieJar);
        return directStreams;
      }
    }

    // Step 3: Fetch details/episode page with automatic 301/302 redirect following
    let targetPageUrl = best.link.startsWith('http') ? best.link : (`https://netmozi.com${best.link}`);
    if (best.isSeries) {
      const s = season ?? 1;
      const e = episode ?? 1;
      targetPageUrl += `/s${s}/e${e}`;
    }

    return await scrapeNetMoziDetailPage(targetPageUrl, cleanTitle, scrapeOpts, cookieJar, season, episode);
  } catch (err) {
    console.warn('[NetMozi] Scraping error:', err.message);
    try { getNetMoziSession().checkinJar(cookieJar); } catch (e) {}
  }

  return streams;
}

/**
 * Scrapes NetMozi.com for movies and series episodes.
 * Supports both meta object (Addon engine) and positional arguments.
 */
async function scrapeNetMozi(metaOrTitle, year = null, season = null, episode = null) {
  let cleanTitle = '';
  let targetYear = year;
  let targetSeason = season;
  let targetEpisode = episode;
  let englishTitle = '';
  let clientIp = null;
  let hostUrl = null;
  let imdbId = '';
  let metaSignal = null;

  if (typeof metaOrTitle === 'object' && metaOrTitle !== null) {
    cleanTitle = metaOrTitle.hungarianTitle || metaOrTitle.englishTitle || '';
    englishTitle = metaOrTitle.englishTitle || '';
    targetYear = metaOrTitle.year || null;
    targetSeason = metaOrTitle.season ?? null;
    targetEpisode = metaOrTitle.episode ?? null;
    clientIp = metaOrTitle.clientIp || null;
    hostUrl = metaOrTitle.hostUrl || null;
    imdbId = metaOrTitle.imdbId || metaOrTitle.id || '';
    metaSignal = metaOrTitle.signal || null;
  } else {
    cleanTitle = (metaOrTitle || '').trim();
  }

  const scrapeOpts = { clientIp, hostUrl, yearVerified: true, signal: metaSignal };

  // Fast-path: If ID is directly a NetMozi identifier (e.g. netmozi:series:42579:1:1 or netmozi:movie:35134)
  if (imdbId && imdbId.startsWith('netmozi:')) {
    const parts = imdbId.split(':');
    const itemType = parts[1] || 'movie';
    const mid = parts[2] || '';
    let slug = '';
    let s = targetSeason;
    let e = targetEpisode;

    if (parts.length >= 5) {
      if (/^\d+$/.test(parts[3]) && /^\d+$/.test(parts[4])) {
        // netmozi:series:mid:season:episode[:title]
        s = parseInt(parts[3], 10);
        e = parseInt(parts[4], 10);
        if (parts[5]) {
          try { cleanTitle = cleanTitle || decodeURIComponent(parts[5]); } catch (err) {}
        }
      } else {
        // netmozi:series:mid:slug:season:episode
        slug = parts[3];
        s = parseInt(parts[4], 10);
        e = parts[5] ? parseInt(parts[5], 10) : 1;
      }
    } else if (parts.length === 4) {
      if (/^\d+$/.test(parts[3])) {
        s = parseInt(parts[3], 10);
        e = 1;
      } else {
        slug = parts[3];
      }
    }

    const isSer = itemType === 'series';
    if (isSer) {
      if (s == null) s = 1;
      if (e == null) e = 1;
    } else {
      s = null;
      e = null;
    }

    if (!slug) {
      slug = getNetMoziSlug(mid);
    }

    if (!slug && cleanTitle && cleanTitle !== 'NetMozi Média') {
      slug = normalize(cleanTitle).replace(/\s+/g, '-');
    }

    if (mid) {
      // Same ordering as the search flow: prefer the authenticated detail
      // page + loadLinks flow; the direct listing is a verified-only
      // fast-path (with the session jar attached), never the first attempt.
      if (getNetMoziSession().isVerified()) {
        const preJar = getSessionJar();
        const directStreams = await scrapeMindjartDirect(mid, isSer, s, e, cleanTitle || 'NetMozi Média', { ...scrapeOpts, mid }, preJar);
        getNetMoziSession().checkinJar(preJar);
        if (directStreams && directStreams.length > 0) {
          return directStreams;
        }
      }

      if (!slug || slug === 'film' || slug === 'sorozat') {
        try {
          const slugJar = getSessionJar();
          const redirectCheck = await netmoziTlsRequest(`https://netmozi.com/${isSer ? 'sorozatok' : 'adatlap'}/${mid}`, {}, slugJar);
          getNetMoziSession().checkinJar(slugJar);
          const loc = redirectCheck.headers['location'];
          if (loc) {
            const mSlug = loc.match(/\/(?:sorozatok|adatlap|filmek|film)\/\d+\/([^/?#]+)/);
            if (mSlug) {
              slug = mSlug[1];
              netmoziSlugCache.set(String(mid), slug);
            }
          }
        } catch (err) {}
      }

      const finalSlug = slug || (cleanTitle && cleanTitle !== 'NetMozi Média' ? normalize(cleanTitle).replace(/\s+/g, '-') : 'film');
      const pageUrl = isSer
        ? `https://netmozi.com/sorozatok/${mid}/${finalSlug}/s${s}/e${e}`
        : `https://netmozi.com/filmek/${mid}/${finalSlug}`;

      const cookieJar = getSessionJar();
      const fallbackStreams = await scrapeNetMoziDetailPage(pageUrl, cleanTitle || finalSlug.replace(/-/g, ' '), { ...scrapeOpts, mid }, cookieJar, s, e);
      getNetMoziSession().checkinJar(cookieJar);
      return fallbackStreams;
    }
  }

  if (!cleanTitle) return [];

  const isSeries = targetSeason != null && targetEpisode != null;

  // Generate candidate query titles (strip suffixes like "- A film", ": The Movie", etc.)
  const strippedHu = cleanTitle.replace(/\s*[-–:]\s*(a film|the movie|film|sorozat)\s*$/i, '').trim();
  const strippedEn = (englishTitle || '').replace(/\s*[-–:]\s*(a film|the movie|film|sorozat)\s*$/i, '').trim();

  const queryList = [];
  if (strippedHu) queryList.push(strippedHu);
  if (cleanTitle && !queryList.includes(cleanTitle)) queryList.push(cleanTitle);
  if (strippedEn && !queryList.includes(strippedEn)) queryList.push(strippedEn);
  if (englishTitle && !queryList.includes(englishTitle)) queryList.push(englishTitle);

  let streams = [];
  for (const q of queryList) {
    streams = await searchAndScrapeNetMozi(q, targetYear, isSeries, targetSeason, targetEpisode, scrapeOpts);
    if (streams.length > 0) break;
  }

  return streams;
}

/**
 * Directly queries Mindjart link listing by base64-encoded movie ID.
 * Bypasses NetMozi Cloudflare protections and CSRF dependencies completely.
 * E.g. https://mindjart.megnezed.com/links/vv/NDI1Nzk=/2/16 or /links/vv/MzAyOA==
 */
function getHostPriority(host) {
  const h = String(host || '').toLowerCase();
  if (!h || isDownloadOnlyHost(h)) return -1;
  // Skip known Cloudflare-challenged or unresolvable hosts to conserve /links/open requests
  if (/dood\.|doods\.|doodstream\.|savefiles\.|playmogo\.|vidnest\./.test(h)) return -1;
  // Tier 0: Direct open CDNs (zero proxy overhead)
  if (/rubystm\.|streamruby\.|nuvorel\.|vtbe\.to|luluvid\.|luluvdo\.|lulustream\.|mxdrop\.|mixdrop\./.test(h)) return 0;
  // Tier 1: Primary reliable extractors (HLS/MP4, proxied only when IP/ASN-locked)
  if (/voe\.|vidmoly\.|vidara\.to|bysesayeveum\.|byselapuix\.|bysetayico\.|byse\.|filemoon\.|ok\.ru|videa\.|indavideo\./.test(h)) return 1;
  return 2;
}

function getHosterFamily(host) {
  const h = String(host || '').toLowerCase();
  if (/rubystm\.|streamruby\.|nuvorel\./.test(h)) return 'streamruby';
  if (/bysesayeveum\.|byselapuix\.|bysetayico\.|byse\.|filemoon\./.test(h)) return 'filemoon';
  if (/mxdrop\.|mixdrop\./.test(h)) return 'mixdrop';
  if (/luluvid\.|luluvdo\.|lulustream\./.test(h)) return 'luluvid';
  if (/vidmoly\./.test(h)) return 'vidmoly';
  if (/voe\./.test(h)) return 'voe';
  if (/vidara\./.test(h)) return 'vidara';
  if (/vtbe\./.test(h)) return 'vtube';
  return h;
}

function parseMindjartRows(html, opts = {}) {
  const candidates = [];
  if (!html) return candidates;
  const remoteNoProxy = Boolean(opts.remoteNoProxy);

  const rowRe = /<tr\b([^>]*)data-link-row([^>]*)>([\s\S]*?)<\/tr>/gi;
  // Mindjart row links are either plain "/links/open/<id>" or carry a
  // server-issued query token ("/links/open/<id>?token=..."); both forms
  // are followed the same way (the token is never logged or stored).
  const openRouteRe = /href=["'](\/links\/open\/\d+(?:\?[^"']*)?)["']/i;
  for (const m of html.matchAll(rowRe)) {
    const attrStr = `${m[1] || ''} ${m[2] || ''}`;
    const body = m[3] || '';

    if (body.includes('red_mark.png')) continue;
    if (body.includes('Letöltő link') || body.includes('diablo-lang')) continue;

    const linkType = (attrStr.match(/data-link-type=["']([^"']+)["']/i)?.[1] || '').toLowerCase();
    if (linkType === 'download') continue;

    const routeMatch = body.match(openRouteRe);
    if (!routeMatch) continue;

    const linkLang = (attrStr.match(/data-link-language=["']([^"']+)["']/i)?.[1] || '').toLowerCase();
    const linkHost = (attrStr.match(/data-link-host=["']([^"']+)["']/i)?.[1] || '').toLowerCase();
    const rowHostText = body.match(/col-host[^>]*>([^<]+)/i)?.[1]?.trim().toLowerCase() || '';
    const host = linkHost || rowHostText;

    const tier = getHostPriority(host);
    if (tier < 0) continue;

    const family = getHosterFamily(host);
    // In zero-proxy remote mode (e.g. Vercel), skip known IP/ASN-locked hosts upfront
    // so route slots go to open hosters (vTube, StreamRuby, LuluVid, MixDrop, OK.ru, Videa).
    if (remoteNoProxy && /^(voe|vidmoly|vidara|filemoon)$/.test(family)) continue;

    const hasAlert = body.includes('alert_icon.png');
    const colQual = body.match(/col-quality[^>]*>([^<]+)/i)?.[1]?.trim() || '';

    // Phase 9 (B2): absence of a language signal is UNKNOWN, never a
    // positive 'foreign' claim. The old default promoted no-signal rows
    // to huEvidence 'en' in the finalizer and deprioritised them (rank 2)
    // in the 12-row selection.
    let langType = 'unknown';
    let langLabel = 'Nyelv ismeretlen';
    let langRank = 2;
    if (linkLang === 'dubbed' || body.includes('hungary.gif') || /magyar szinkron/i.test(body)) {
      langType = 'dub';
      langLabel = 'Magyar Szinkron';
      langRank = 0;
    } else if (linkLang === 'sub' || body.includes('uk-hu.png') || /felirat/i.test(body)) {
      langType = 'sub';
      langLabel = 'Magyar Felirat';
      langRank = 1;
    }

    candidates.push({
      route: routeMatch[1],
      host,
      family,
      tier,
      langType,
      langLabel,
      langRank,
      tableQuality: colQual,
      hasAlert
    });
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      if (a.langRank !== b.langRank) return a.langRank - b.langRank;
      if (a.hasAlert !== b.hasAlert) return a.hasAlert ? 1 : -1;
      if (a.tier !== b.tier) return a.tier - b.tier;
      return 0;
    });

    const selected = [];
    const familyCounts = new Map();
    const seenRoutes = new Set();
    for (const c of candidates) {
      if (seenRoutes.has(c.route)) continue;
      const count = familyCounts.get(c.family) || 0;
      if (count >= 2) continue;
      seenRoutes.add(c.route);
      familyCounts.set(c.family, count + 1);
      selected.push(c);
      if (selected.length >= 12) break;
    }
    return selected;
  }

  // Fallback for legacy or encrypted payload HTML tables without data-link-row
  const seen = new Set();
  for (const m of html.matchAll(/href=["'](\/links\/open\/\d+(?:\?[^"']*)?)["']/g)) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      candidates.push({
        route: m[1],
        host: '',
        family: 'unknown',
        tier: 2,
        langType: 'unknown',
        langLabel: 'Nyelv ismeretlen',
        langRank: 0,
        tableQuality: '',
        hasAlert: false
      });
    }
  }
  if (candidates.length === 0) {
    const mPayload = html.match(/<script[^>]*data-link-payload[^>]*data-link-context="([^"]+)"[^>]*>(.*?)<\/script>/s);
    if (mPayload) {
      try {
        const routes = unpack(JSON.parse(mPayload[2]).value, mPayload[1]);
        if (Array.isArray(routes)) {
          for (const r of routes) {
            if (!r.startsWith('////diablo') && !r.startsWith('////torrent') && !seen.has(r)) {
              seen.add(r);
              candidates.push({
                route: r,
                host: '',
                family: 'unknown',
                tier: 2,
                langType: 'unknown',
                langLabel: 'Nyelv ismeretlen',
                langRank: 0,
                tableQuality: '',
                hasAlert: false
              });
            }
          }
        }
      } catch (err) {}
    }
  }
  return candidates.slice(0, 10);
}

function finalizeNetMoziStream(s, rowMeta, cleanTitle, opts = {}) {
  if (!s || !s.url) return null;
  const noHeightEvidence = s.heightSource === 'none' || s.heightSource === 'invented' || s.hlsVerified === false;
  // Phase 9 (C-F2): never invent 720 for a stream with no height evidence.
  const h = noHeightEvidence ? 0 : (Number.isFinite(s.height)
    ? s.height
    : (typeof s.quality === 'number' ? s.quality : parseInt(String(s.quality || ''), 10) || 0));
  const kindLabel = (s.isHls || String(s.url).includes('.m3u8')) ? 'HLS' : 'MP4';
  const qStr = h > 0 ? `${h}p` : kindLabel;
  const hosterName = s.hoster || (rowMeta?.host ? rowMeta.host.replace(/^www\./, '') : 'NetMozi');
  // Evidence composition (Phase 5): resolver media evidence (pts/en) beats
  // the site row claim; a dub row is a 'row' claim; sub/foreign rows are
  // positively non-HU-dub ('en'); anything else is honestly 'none'.
  // Phase 9 (B4): inband/rendition are media evidence too (sorter tiers
  // 1/2) — preserve them instead of collapsing to 'none'.
  let huEvidence;
  if (['pts', 'inband', 'rendition', 'en'].includes(s.huEvidence)) huEvidence = s.huEvidence;
  else if (rowMeta?.langType === 'dub') huEvidence = 'row';
  else if (rowMeta?.langType === 'sub' || rowMeta?.langType === 'foreign') huEvidence = 'en';
  else huEvidence = 'none';
  let langLabel; let langShort = ''; let langIcon = '🔊';
  if (['pts', 'inband', 'rendition'].includes(huEvidence)) {
    langLabel = 'Magyar Szinkron';
  } else if (huEvidence === 'row') {
    // Phase 9 (B6): a site-row claim must not display identically to
    // PTS-proven Hungarian audio.
    langLabel = 'Magyar Szinkron (forrás szerint)';
  } else if (rowMeta?.langType === 'sub') {
    langLabel = rowMeta.langLabel || 'Magyar Felirat'; langShort = ' • Felirat'; langIcon = '💬';
  } else if (huEvidence === 'en') {
    langLabel = 'Nem magyar szinkron'; langIcon = '🌐';
    if (rowMeta?.langType === 'foreign') langShort = ' • ENG';
  } else if (rowMeta?.langLabel) {
    langLabel = rowMeta.langLabel;
    if (rowMeta.langType === 'foreign') langShort = ' • ENG';
  } else {
    langLabel = 'Nyelv ismeretlen';
  }
  const rawUrl = String(s.url).trim();
  const reqHeaders = s.behaviorHints?.proxyHeaders?.request || s.headers || {};
  const referer = reqHeaders.Referer || reqHeaders.referer || s.playerUrl || '';

  const isProxied = shouldProxyNetMoziUrl(rawUrl, opts.hostUrl);
  // Zero-proxy remote guard: never return IP/ASN-locked CDN URLs to remote clients (prevents 403 errors)
  if (!isProxied && isRemoteHostContext(opts.hostUrl) && isUrlIpLocked(rawUrl)) {
    return null;
  }

  let finalUrl = rawUrl;
  if (isProxied && hasExternalProxy()) {
    const extBase = process.env.EXTERNAL_PROXY_URL.replace(/\/+$/, '');
    const isHlsKind = kindLabel === 'HLS' || rawUrl.includes('.m3u8');
    // Phase 11M (Batch 2): HLS goes through a backend session so the
    // validated Referer is actually sent upstream (the legacy 302
    // /proxy/hls cannot carry one; its &ref= was a dead parameter).
    // MP4 keeps the legacy redirector path (no buffered proxying).
    const sid = isHlsKind ? registerHlsProxySession({ targetUrl: rawUrl, referer }) : null;
    if (isHlsKind && !sid) noteScraperReason('proxy_session_failed', 'proxy_mint');
    if (sid) {
      finalUrl = `${extBase}/proxy-hls/${sid}.m3u8`;
    } else {
      const ext = isHlsKind ? '.m3u8' : '';
      finalUrl = `${extBase}/proxy/hls${ext}?url=${encodeURIComponent(rawUrl)}&ref=${encodeURIComponent(referer)}`;
    }
  }

  const normalized = { ...s };
  delete normalized.description;
  delete normalized.externalUrl;

  normalized.source = 'netmozi';
  normalized.height = h;
  normalized.quality = qStr;
  normalized.isHls = kindLabel === 'HLS';
  normalized.yearVerified = opts.yearVerified !== false;
  normalized.playerUrl = normalized.playerUrl || rawUrl;
  normalized.url = finalUrl;
  normalized.isProxied = isProxied;
  normalized.huEvidence = huEvidence;
  normalized.name = `🇭🇺 NetMozi${langShort}\n${qStr} ${kindLabel}`;
  const modeTag = isProxied ? ' • 🔒 Proxy' : '';
  normalized.title = `🎬 ${cleanTitle || 'NetMozi'}\n📺 ${qStr} ${kindLabel} • ${langIcon} ${langLabel} • 🌐 ${hosterName}${modeTag}`;

  // Phase 9 (B5): binge token derives from COMPOSED evidence, not the
  // raw row language (media evidence overrides the row claim).
  const bingeLang = ['pts', 'inband', 'rendition', 'row'].includes(huEvidence) ? 'dub'
    : huEvidence === 'en' ? (rowMeta?.langType === 'sub' ? 'sub' : 'foreign')
    : 'unknown';
  const bingeId = opts.mid ? `netmozi-${opts.mid}-${bingeLang}-${rowMeta?.family || hosterName.toLowerCase()}` : undefined;
  normalized.behaviorHints = {
    notWebReady: false,
    ...(normalized.behaviorHints || {}),
    ...(bingeId ? { bingeGroup: bingeId } : {}),
    ...(!isProxied && Object.keys(reqHeaders).length > 0 ? { proxyHeaders: { request: reqHeaders } } : {})
  };
  if (isProxied && normalized.behaviorHints.proxyHeaders) {
    delete normalized.behaviorHints.proxyHeaders;
  }

  return normalized;
}

async function resolveMindjartHtml(html, mindjartUrl, cleanTitle, opts = {}, cookieJar = new Map(), useTlsRedirect = false) {
  const remoteNoProxy = isRemoteHostContext(opts.hostUrl) && !hasExternalProxy();
  // Episode attribution for diagnostics (read-only; no filtering impact).
  const stageInfo = { mid: opts.mid, season: opts.season ?? null, episode: opts.episode ?? null };
  const stageVia = useTlsRedirect ? 'detail' : 'direct';
  const rowCandidates = parseMindjartRows(html, { remoteNoProxy });
  if (rowCandidates.length === 0) {
    let rowsExamined = 0;
    try {
      rowsExamined = (String(html || '').match(/<tr\b[^>]*data-link-row/gi) || []).length;
    } catch (e) {}
    recordDetailStage('mindjart_rows_rejected', 'empty', stageInfo, { rows: rowsExamined, acceptedRows: 0 }, { via: stageVia });
    return [];
  }
  recordDetailStage('mindjart_rows_found', 'success', stageInfo, { rows: rowCandidates.length, acceptedRows: rowCandidates.length }, { via: stageVia });

  const resolvedTargets = [];
  const seenEmbeds = new Set();

  for (let i = 0; i < rowCandidates.length; i += 4) {
    const batch = rowCandidates.slice(i, i + 4);
    const batchRes = await Promise.all(batch.map(async (item) => {
      try {
        const fullUrl = item.route.startsWith('http') ? item.route : ('https://mindjart.megnezed.com' + item.route);
        // Phase 11H (Agent A T4): an absolute route naming any host other
        // than the Mindjart host is skipped — previously the verified
        // session jar cookies were sent to whatever host the parsed page
        // named. Legitimate routes are Mindjart-relative or on-host.
        try {
          const fu = new URL(fullUrl);
          if (fu.hostname.toLowerCase() !== 'mindjart.megnezed.com') return null;
        } catch { return null; }
        let loc = '';
        if (useTlsRedirect) {
          const r = await netmoziTlsRequest(fullUrl, { referer: mindjartUrl, clientIp: opts.clientIp }, cookieJar);
          loc = r.headers?.location || '';
        } else {
          // Same session jar as the TLS branch: the verified guest cookies
          // travel with every Mindjart link request, not just the listing.
          const openHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
            Referer: mindjartUrl
          };
          const jarCookies = buildCookieHeader(cookieJar);
          if (jarCookies) openHeaders.Cookie = jarCookies;
          const r = await fetch(fullUrl, {
            redirect: 'manual',
            headers: openHeaders,
            signal: combineSignal(opts.signal, 4500)
          });
          loc = r.headers.get('location') || '';
        }
        if (loc && !seenEmbeds.has(loc) && !isDownloadOnlyHost(loc)) {
          seenEmbeds.add(loc);
          return { embedUrl: loc, rowMeta: item };
        }
      } catch {}
      return null;
    }));
    for (const r of batchRes) {
      if (r) resolvedTargets.push(r);
    }
  }

  if (resolvedTargets.length === 0) {
    recordDetailStage('open_redirects_empty', 'empty', stageInfo, { routes: rowCandidates.length, resolvedRedirects: 0 }, { via: stageVia });
    return [];
  }
  recordDetailStage('open_redirects_resolved', 'success', stageInfo, { routes: rowCandidates.length, resolvedRedirects: resolvedTargets.length }, { via: stageVia });

  const { resolveAnyEmbed } = require('../utils/hosters');
  const streams = [];
  await Promise.all(resolvedTargets.map(async ({ embedUrl, rowMeta }) => {
    try {
      let targetEmbed = embedUrl;
      const vidmolyWatchMatch = targetEmbed.match(/^https?:\/\/(?:www\.)?vidmoly\.[a-z]+\/(?:v|w)\/([a-zA-Z0-9]+)/i);
      if (vidmolyWatchMatch) {
        targetEmbed = `https://vidmoly.biz/embed-${vidmolyWatchMatch[1]}.html`;
      }
      // Phase 11K (Agent D): pass the configured host URL through —
      // null silently degraded StreamRuby verified modes (muxed-hu/
      // remux proxy) to the unverified direct master on this path.
      const embeddedStreams = await resolveAnyEmbed(targetEmbed, 'NetMozi', cleanTitle, opts.clientIp, opts.hostUrl || null, opts.signal || null);
      if (Array.isArray(embeddedStreams)) {
        for (const s of embeddedStreams) {
          const fin = finalizeNetMoziStream(s, rowMeta, cleanTitle, opts);
          if (fin) streams.push(fin);
        }
      }
    } catch {}
  }));

  if (streams.length === 0) {
    recordDetailStage('streams_empty', 'empty', stageInfo, { extractedStreams: 0 }, { via: stageVia });
  } else {
    recordDetailStage('streams_extracted', 'success', stageInfo, { extractedStreams: streams.length }, { via: stageVia });
  }
  return streams;
}

// Phase 11K consolidation (Agent C): Mindjart listing fetch with
// manual same-host redirects + capped body read. Was plain fetch()
// auto-following up to 20 hops to arbitrary hosts (carrying the
// session Cookie header) with an uncapped text() read. Only
// https://mindjart.megnezed.com hops are followed (same exact-host
// gate as the /links/open follow at resolveMindjartHtml); anything
// else resolves as a rejected pseudo-response (status 0, not ok),
// preserving the caller's gate/error classification. Cookie stays
// same-host by construction. Body capped at 2 MiB via reader.
const MINDJART_LISTING_MAX_BODY = 2 * 1024 * 1024;
async function fetchMindjartListingPage(startUrl, headers, signal) {
  let u = startUrl;
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(u, { headers, redirect: 'manual', signal: combineSignal(signal, 5000) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      try { if (res.body) await res.body.cancel(); } catch {}
      if (!loc) return { status: res.status, ok: false, _text: '' };
      let nu; try { nu = new URL(loc, u); } catch { return { status: 0, ok: false, _text: '', _rejected: true }; }
      if (nu.protocol !== 'https:' || nu.username || nu.password || nu.hostname.toLowerCase() !== 'mindjart.megnezed.com') {
        return { status: 0, ok: false, _text: '', _rejected: true };
      }
      u = nu.href;
      continue;
    }
    let text = '';
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const chunks = []; let total = 0; let oversize = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MINDJART_LISTING_MAX_BODY) { oversize = true; try { await reader.cancel(); } catch {} break; }
        chunks.push(Buffer.from(value));
      }
      text = oversize ? '' : Buffer.concat(chunks).toString('utf8');
      if (oversize) return { status: 0, ok: false, _text: '', _rejected: true };
    } else {
      text = await res.text();
    }
    return { status: res.status, ok: res.ok, _text: text };
  }
  return { status: 0, ok: false, _text: '', _rejected: true };
}

async function scrapeMindjartDirect(movieId, isSeries = false, season = null, episode = null, cleanTitle = 'NetMozi', optsOrClientIp = null, cookieJarInput = null) {
  const opts = (typeof optsOrClientIp === 'object' && optsOrClientIp !== null)
    ? optsOrClientIp
    : { clientIp: optsOrClientIp };
  try {
    if (!movieId) return [];
    if (isSameMissingTokenTarget(getNetMoziStatus(), movieId, season, episode)) {
      // This exact token-less listing URL already returned the missing-token
      // gate earlier in this request; re-requesting it cannot succeed.
      // Fall through to the detail-page + loadLinks flow instead.
      return [];
    }
    const b64 = Buffer.from(String(movieId)).toString('base64');
    const s = season ?? 1;
    const e = episode ?? 1;
    const mindjartUrl = (isSeries && season != null && episode != null)
      ? `https://mindjart.megnezed.com/links/vv/${b64}/${s}/${e}`
      : `https://mindjart.megnezed.com/links/vv/${b64}`;

    // Reuse the verified guest session instead of going out anonymous.
    // Priority: explicit jar arg, then opts.cookieJar/opts.jar, then a
    // checkout of the shared session. Never logged, only sent as a header.
    let listingJar = null;
    if (cookieJarInput instanceof Map) listingJar = cookieJarInput;
    else if (opts.cookieJar instanceof Map) listingJar = opts.cookieJar;
    else if (opts.jar instanceof Map) listingJar = opts.jar;
    if (!listingJar) {
      try { listingJar = getSessionJar(); } catch (e) { listingJar = null; }
    }
    const listingHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      Referer: 'https://netmozi.com/'
    };
    const listingCookies = buildCookieHeader(listingJar);
    if (listingCookies) listingHeaders.Cookie = listingCookies;

    const pageRes = await fetchMindjartListingPage(mindjartUrl, listingHeaders, opts.signal);
    if (!pageRes.ok) {
      const errBody = pageRes._text || '';
      const gate = classifyMindjartGate(pageRes.status, errBody);
      if (gate) {
        // Token gate page: the direct Mindjart bypass requires a
        // session token now. Report it distinctly; do NOT retry or forge one.
        recordMindjartGate(gate, { mid: movieId, season, episode }, 'scrape:direct');
        setNetMoziStatus(gate, { mid: movieId, season, episode });
        noteScraperReason(gate === 'expired_token' ? 'expired_token' : 'blocked_or_auth', 'site');
        console.warn(`[NetMozi] Mindjart ${gate === 'expired_token' ? 'expired-token' : 'missing-token'} gate (mid=${movieId} s=${season || 1} e=${episode || 1})`);
      } else {
        setNetMoziStatus('error', { mid: movieId, season, episode });
        noteScraperReason('provider_request_failed', 'site');
      }
      return [];
    }
    const html = pageRes._text || '';
    const bodyGate = classifyMindjartGate(pageRes.status, html);
    if (bodyGate) {
      recordMindjartGate(bodyGate, { mid: movieId, season, episode }, 'scrape:direct');
      setNetMoziStatus(bodyGate, { mid: movieId, season, episode });
      noteScraperReason(bodyGate === 'expired_token' ? 'expired_token' : 'blocked_or_auth', 'site');
      console.warn(`[NetMozi] Mindjart ${bodyGate === 'expired_token' ? 'expired-token' : 'missing-token'} gate (mid=${movieId} s=${season || 1} e=${episode || 1})`);
      return [];
    }
    // Forward the same session jar to the /links/open follows (no fresh
    // empty Map): the verified cookies travel with every Mindjart request.
    let resolveJar = null;
    if (cookieJarInput instanceof Map) resolveJar = cookieJarInput;
    else if (opts.cookieJar instanceof Map) resolveJar = opts.cookieJar;
    else if (opts.jar instanceof Map) resolveJar = opts.jar;
    if (!resolveJar) resolveJar = listingJar;
    return await resolveMindjartHtml(html, mindjartUrl, cleanTitle, { ...opts, mid: opts.mid || movieId, season, episode }, resolveJar || new Map(), false);
  } catch (err) {
    console.warn('[NetMozi] scrapeMindjartDirect error:', err.message);
    noteScraperReason('provider_request_failed', 'site');
    return [];
  }
}

/**
 * Scrapes a specific NetMozi detail page URL (e.g. /sorozatok/42579/.../s1/e1 or /adatlap/1234/...)
 */
async function scrapeNetMoziDetailPage(targetPageUrl, cleanTitle, optsOrClientIp = null, cookieJar = new Map(), targetSeason = null, targetEpisode = null) {
  const opts = (typeof optsOrClientIp === 'object' && optsOrClientIp !== null)
    ? optsOrClientIp
    : { clientIp: optsOrClientIp };
  const clientIp = opts.clientIp || null;
  const streams = [];
  // Guard for conditional session invalidation: a `captcha:1` that arrives
  // for a request started *before* a manual verification completed is a
  // stale snapshot and must not wipe the fresh verification (the captcha is
  // still reported, just not applied). See markUnverifiedUnlessReverified.
  const captchaGuardMs = getNetMoziSession().now();
  try {
    const urlMidMatch = targetPageUrl.match(/\/(?:sorozatok|adatlap|filmek|film)\/(\d+)/i);
    const urlSMatch = targetPageUrl.match(/\/s(\d+)\/e(\d+)/i);
    const urlMid = urlMidMatch ? urlMidMatch[1] : null;
    const urlS = targetSeason ?? (urlSMatch ? parseInt(urlSMatch[1], 10) : null);
    const urlE = targetEpisode ?? (urlSMatch ? parseInt(urlSMatch[2], 10) : null);
    const urlIsSeries = (urlS != null && urlE != null) || targetPageUrl.includes('/sorozatok/');

    // Last-resort direct attempt, sharing this request's session jar. Used
    // only when the authenticated detail flow below yields nothing (and the
    // exact target was not already gated in this request, to avoid repeat
    // 403s). Never after an explicit guest CAPTCHA: without a verified
    // session the token-less listing cannot succeed.
    let directPreTried = false;
    const directFallback = async () => {
      if (directPreTried || !urlMid) return streams;
      // The token-less direct listing cannot succeed without a verified
      // guest session (live: HTTP 403 missing-token for every episode).
      // Firing it anyway overwrites the recorded status with
      // missing_token and masks the real detail/loadLinks outcome.
      if (!getNetMoziSession().isVerified()) return streams;
      if (isSameMissingTokenTarget(getNetMoziStatus(), urlMid, urlS, urlE)) return streams;
      directPreTried = true;
      const fb = await scrapeMindjartDirect(urlMid, urlIsSeries, urlS, urlE, cleanTitle, { ...opts, mid: opts.mid || urlMid }, cookieJar);
      if (fb && fb.length > 0) return fb;
      return streams;
    };

    // Verified-only fast-path with the session jar attached. Unverified
    // traffic skips straight to the authenticated detail + loadLinks flow,
    // which is the only path that can yield a token-bearing Mindjart URL.
    if (urlMid && getNetMoziSession().isVerified()) {
      directPreTried = true;
      const directStreams = await scrapeMindjartDirect(urlMid, urlIsSeries, urlS, urlE, cleanTitle, { ...opts, mid: opts.mid || urlMid }, cookieJar);
      if (directStreams && directStreams.length > 0) {
        return directStreams;
      }
    }

    const detailPageRes = await netmoziFetchWithRedirects(targetPageUrl, { referer: 'https://netmozi.com/', clientIp }, cookieJar);
    if (!detailPageRes.body) {
      recordDetailStage('detail_page_empty', 'empty', { mid: urlMid, season: urlS, episode: urlE });
      noteScraperReason('provider_request_failed', 'site');
      return await directFallback();
    }

    const attrs = {};
    for (const mMatch of detailPageRes.body.matchAll(/(data-movie-id|data-token|data-csrf|data-season|data-episode)="([^"]*)"/g)) {
      attrs[mMatch[1]] = mMatch[2];
    }

    const movieId = attrs['data-movie-id'];
    const csrf = attrs['data-csrf'];
    const token = attrs['data-token'] || '';

    if (!movieId || !csrf) {
      // The detail page carries no link loader: the authenticated flow has
      // nothing to post, so the direct listing is the only remaining hope.
      recordDetailStage('detail_page_missing_loader', 'empty', { mid: urlMid, season: urlS, episode: urlE });
      noteScraperReason('provider_request_failed', 'site');
      return await directFallback();
    }

    const s = targetSeason ?? attrs['data-season'];
    const e = targetEpisode ?? attrs['data-episode'];
    const isSeries = s != null && s !== '' && e != null && e !== '';

    const postBody = isSeries
      ? `token=${encodeURIComponent(token)}&season=${s}&episode=${e}`
      : `token=${encodeURIComponent(token)}`;

    const loadLinksUrl = `https://netmozi.com/details/loadLinks/${movieId}${csrf}`;
    const loadLinksRes = await netmoziTlsRequest(loadLinksUrl, {
      method: 'POST',
      body: postBody,
      referer: targetPageUrl,
      clientIp,
      headers: {
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
      }
    }, cookieJar);

    let linksData;
    try {
      linksData = JSON.parse(loadLinksRes.body);
    } catch (e) {
      getNetMoziSession().checkinJar(cookieJar);
      recordLoadLinksOutcome('no_results', { mid: movieId, season: targetSeason, episode: targetEpisode });
      recordDetailStage('loadLinks_invalid_response', 'error', { mid: movieId, season: targetSeason, episode: targetEpisode });
      setNetMoziStatus('no_results', { mid: movieId, season: targetSeason, episode: targetEpisode });
      noteScraperReason('provider_request_failed', 'site');
      return await directFallback();
    }

    if (!linksData || !linksData.success) {
      getNetMoziSession().checkinJar(cookieJar);
      const classification = classifyLoadLinksBody(loadLinksRes.body);
      if (classification === 'captcha_required') {
        // Explicit guest CAPTCHA gate: report it as a terminal state; do
        // NOT retry, solve, or bypass it. Verification happens through the
        // genuine website flow. The shared session is cleared only when no
        // newer verification happened since this request started — a stale
        // `captcha:1` for a pre-verification snapshot must not wipe a fresh
        // manual verification completed concurrently.
        recordLoadLinksOutcome('captcha_required', { mid: movieId, season: targetSeason, episode: targetEpisode });
        recordDetailStage('loadLinks_captcha_required', 'captcha', { mid: movieId, season: targetSeason, episode: targetEpisode });
        getNetMoziSession().markUnverifiedUnlessReverified(captchaGuardMs);
        setNetMoziStatus('captcha_required', { mid: movieId, season: targetSeason, episode: targetEpisode });
        noteScraperReason('blocked_or_auth', 'site');
        console.warn(`[NetMozi] Guest CAPTCHA required (provider=netmozi mid=${movieId} season=${targetSeason} episode=${targetEpisode})`);
      } else {
        recordLoadLinksOutcome('no_results', { mid: movieId, season: targetSeason, episode: targetEpisode });
        recordDetailStage('loadLinks_no_results', 'empty', { mid: movieId, season: targetSeason, episode: targetEpisode });
        setNetMoziStatus('no_results', { mid: movieId, season: targetSeason, episode: targetEpisode });
        return await directFallback();
      }
      return streams;
    }

    // A successful link load means the guest session is currently authorized.
    // It also supersedes any token gate recorded for the token-less direct
    // listing earlier in this request: the final provider status must not
    // stay stuck at `missing_token` once the authenticated flow worked.
    // The historical gate stays visible in lastMindjartGate.
    recordLoadLinksOutcome('ok', { mid: movieId, season: targetSeason, episode: targetEpisode });
    supersedeNetMoziGate({ mid: movieId, season: targetSeason, episode: targetEpisode });
    // Note: no VOD cache invalidation here by design. This is the per-scrape
    // hot path — rolling the generation on every successful scrape would
    // defeat the cache entirely. Only genuine verification transitions
    // (start/submit success) invalidate; a working session keeps serving
    // from cache as before.
    getNetMoziSession().markVerified();
    getNetMoziSession().checkinJar(cookieJar);

    let mindjartUrl = null;
    let mindjartUrlSource = null;
    if (linksData.html) {
      const match = linksData.html.match(/href="([^"]+)"/);
      if (match) {
        mindjartUrl = match[1].replace(/\\/g, '');
      }
    }

    if (mindjartUrl && !mindjartUrlSource) mindjartUrlSource = 'html';
    if (!mindjartUrl && linksData.linkPayload?.value) {
      const redirectPages = unpack(linksData.linkPayload.value, token);
      if (Array.isArray(redirectPages) && redirectPages.length > 0) {
        mindjartUrl = redirectPages[0];
        mindjartUrlSource = 'linkPayload';
      }
    }

    if (!mindjartUrl) {
      recordDetailStage('loadLinks_success_no_url', 'empty', { mid: movieId, season: targetSeason, episode: targetEpisode });
      return await directFallback();
    }
    recordDetailStage('loadLinks_payload_url_extracted', 'success', { mid: movieId, season: targetSeason, episode: targetEpisode }, {}, { source: mindjartUrlSource || 'html' });

    const mindjartRes = await netmoziFetchWithRedirects(mindjartUrl, { referer: 'https://netmozi.com/', clientIp }, cookieJar);
    if (!mindjartRes.body) {
      recordDetailStage('mindjart_listing_empty', 'empty', { mid: opts.mid || movieId, season: targetSeason, episode: targetEpisode });
      return await directFallback();
    }

    // The token-bearing listing itself can report an expired (or missing)
    // token; distinguish that from ordinary empty results. No direct
    // fallback here: when even the token-bearing URL is gated, the
    // token-less direct listing cannot succeed either.
    const listingGate = classifyMindjartGate(mindjartRes.statusCode, mindjartRes.body);
    if (listingGate) {
      recordMindjartGate(listingGate, { mid: opts.mid || movieId, season: targetSeason, episode: targetEpisode }, 'scrape:detail/listing');
      recordDetailStage('mindjart_listing_gate', 'gate', { mid: opts.mid || movieId, season: targetSeason, episode: targetEpisode }, {}, { gate: listingGate });
      setNetMoziStatus(listingGate, { mid: opts.mid || movieId, season: targetSeason, episode: targetEpisode });
      console.warn(`[NetMozi] Mindjart ${listingGate === 'expired_token' ? 'expired-token' : 'missing-token'} listing (mid=${opts.mid || movieId} s=${targetSeason || 1} e=${targetEpisode || 1})`);
      return streams;
    }
    recordDetailStage('mindjart_listing_loaded', 'success', { mid: opts.mid || movieId, season: targetSeason, episode: targetEpisode }, { statusCode: mindjartRes.statusCode });

    const _resolvedStreams = await resolveMindjartHtml(
      mindjartRes.body,
      mindjartUrl,
      cleanTitle,
      { ...opts, mid: opts.mid || movieId, season: targetSeason, episode: targetEpisode },
      cookieJar,
      true
    );
    return _resolvedStreams;
  } catch (err) {
    console.warn('[NetMozi] scrapeNetMoziDetailPage error:', err.message);
  }
  return streams;
}

/**
 * Extracts [data-link-loader] blocks from an episode/details page.
 * Each loader carries the movie id, page token, CSRF query and (for series)
 * the season/episode it belongs to. Pure; never throws.
 */
function extractLoaders(html) {
  const out = [];
  try {
    for (const m of String(html || '').matchAll(/<div[^>]*data-link-loader[^>]*>/gi)) {
      const tag = m[0];
      const get = n => {
        const mm = tag.match(new RegExp(`data-${n}="([^"]*)"`));
        return mm ? mm[1] : null;
      };
      out.push({
        movieId: get('movie-id'),
        token: get('token'),
        csrf: get('csrf'),
        season: get('season'),
        episode: get('episode')
      });
    }
  } catch (e) {}
  return out;
}

/**
 * Picks the loader matching the requested season/episode. Phase 11M:
 * when S/E is requested but no loader matches exactly, fail closed
 * (null) instead of posting the requested S/E against loaders[0]'s
 * token — that silently produced wrong-episode streams. The
 * loaders[0] fallback remains only for S/E-less (movie) requests.
 * Pure; never throws.
 */
function pickLoader(loaders, season, episode) {
  if (!Array.isArray(loaders) || loaders.length === 0) return null;
  // Phase 11N: numeric-normalize so zero-padded loader values
  // ("01") match numeric requests (1); non-numeric values unchanged.
  const key = v => {
    if (v === null || v === undefined || v === '') return '';
    const n = Number(v);
    return Number.isFinite(n) ? String(n) : String(v);
  };
  const wantedS = key(season);
  const wantedE = key(episode);
  if (wantedS !== '' || wantedE !== '') {
    const match = loaders.find(l => key(l.season) === wantedS && key(l.episode) === wantedE);
    return match || null;
  }
  return loaders[0];
}

/**
 * Parses a guest link-CAPTCHA form (as returned by details/loadLinks with
 * {"success":0,"captcha":1,...}) into the fields needed to display the
 * challenge image and to submit the human-typed code. Returns null when the
 * form is not usable. Pure; never throws; extracts no secrets beyond the
 * single-use challenge hidden fields, which callers must never log.
 */
function parseCaptchaForm(html) {
  try {
    const h = String(html || '');
    const formM = h.match(/<form[^>]*data-link-captcha[^>]*>/i);
    if (!formM) return null;
    const endpoint = (formM[0].match(/data-endpoint="([^"]+)"/i) || [])[1] || null;
    const inputs = {};
    for (const im of h.matchAll(/<input[^>]*>/gi)) {
      const tag = im[0];
      const name = (tag.match(/name="([^"]+)"/i) || [])[1];
      if (!name) continue;
      if (!(name in inputs)) inputs[name] = (tag.match(/value="([^"]*)"/i) || [])[1] || '';
    }
    let imageSrc = null;
    const imgM = h.match(/<img[^>]*src="([^"]+)"[^>]*data-link-captcha-image/i) ||
      h.match(/<img[^>]*data-link-captcha-image[^>]*src="([^"]+)"/i);
    if (imgM) imageSrc = imgM[1].replace(/&amp;/g, '&');
    if (!endpoint || !imageSrc) return null;
    if (!inputs.csrf_token || !inputs.captcha_context) return null;
    return {
      endpoint,
      imageSrc,
      csrf_token: inputs.csrf_token,
      captcha_context: inputs.captcha_context,
      token: inputs.token || ''
    };
  } catch (e) {
    return null;
  }
}

// Pending human verifications: id -> {mid, season, episode, endpoint,
// imageSrc, csrf_token, captcha_context, token, createdAt}. Single-use and
// short-lived; only random ids ever leave the process.
const pendingVerifications = new Map();
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 50;

function sweepPendingVerifications(now = Date.now()) {
  for (const [k, v] of pendingVerifications) {
    if (!v || now - v.createdAt > PENDING_TTL_MS) pendingVerifications.delete(k);
  }
}

/**
 * Default network transport for the verification flow (real website calls).
 * Tests inject fakes with the same shape.
 */
const defaultVerificationTransport = {
  fetchPage: (url, jar) => netmoziFetchWithRedirects(url, { referer: 'https://netmozi.com/' }, jar),
  postForm: (url, body, referer, jar) => netmoziTlsRequest(url, {
    method: 'POST',
    body,
    referer,
    headers: {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
    }
  }, jar),
  fetchImage: (url, jar) => netmoziTlsRequest(url, {
    referer: 'https://netmozi.com/',
    binary: true,
    headers: { Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' }
  }, jar)
};

/**
 * Starts a guest verification for one episode (or movie).
 * - Reuses the stored session when still valid (no network needed).
 * - Otherwise performs the genuine loadLinks request; on captcha:1 it
 *   stores the single-use challenge and returns a local image URL.
 * Forges or bypasses nothing: only a human-confirmed code submitted
 * via submitNetMoziVerification can complete verification (an optional
 * OCR suggestion may prefill the operator's input for proofreading;
 * it is never submitted automatically).
 */
async function startNetMoziVerificationUncached(input = {}, deps = {}) {
  const session = deps.session || getNetMoziSession();
  const transport = deps.transport || defaultVerificationTransport;
  const mid = String(input.mid || '');
  if (!/^\d+$/.test(mid)) return { ok: false, error: 'Érvénytelen NetMozi azonosító.' };
  const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
  const s = num(input.season);
  const e = num(input.episode);
  if ((s !== null && (!Number.isInteger(s) || s < 0)) || (e !== null && (!Number.isInteger(e) || e < 0))) {
    return { ok: false, error: 'Érvénytelen évad- vagy epizódszám.' };
  }
  if (session.isVerified()) {
    const desc = session.describeForStatus();
    return {
      ok: true, verified: true, alreadyVerified: true,
      validUntil: desc.validUntil,
      mid, season: s, episode: e,
      persisted: desc.persisted,
      ...(desc.persisted ? {} : { persistWarning: desc.persistError || 'A munkamenet nincs fájlba mentve.' })
    };
  }

  // Guard for conditional invalidation below: only a session older than this
  // request may be cleared by its stale `captcha:1`.
  const requestStartMs = session.now();

  const jar = session.checkoutJar();
  let page;
  try {
    page = await transport.fetchPage(`https://netmozi.com/details/${mid}`, jar);
  } catch (err) {
    return { ok: false, error: 'Az adatlap nem érhető el.' };
  }
  session.checkinJar(jar);
  if (!page || Number(page.statusCode) < 200 || Number(page.statusCode) >= 300 || !page.body) {
    return { ok: false, error: 'Az adatlap nem érhető el.' };
  }

  let csrf = null;
  let pageToken = '';
  const loader = pickLoader(extractLoaders(page.body), s, e);
  // Phase 11M: S/E requested but no matching loader — fail closed
  // instead of posting the requested S/E with an empty token.
  if (!loader && (s !== null || e !== null)) {
    return { ok: false, error: 'A kért évad/epizód nem található az oldalon.' };
  }
  if (loader) {
    csrf = loader.csrf || null;
    pageToken = loader.token || '';
  }
  if (!csrf) {
    const m = String(page.body).match(/data-csrf="(\?c=[a-f0-9]{40})"/i) ||
      String(page.body).match(/(\?c=[a-f0-9]{40})/i);
    if (m) csrf = m[1].startsWith('?') ? m[1] : `?${m[1]}`;
  }
  if (!csrf) return { ok: false, error: 'Az ellenőrzés most nem indítható.' };

  const isSeries = s != null && e != null;
  const postBody = isSeries
    ? `token=${encodeURIComponent(pageToken)}&season=${s}&episode=${e}`
    : `token=${encodeURIComponent(pageToken)}`;
  let res;
  try {
    res = await transport.postForm(
      `https://netmozi.com/details/loadLinks/${mid}${csrf}`,
      postBody,
      `https://netmozi.com/details/${mid}`,
      jar
    );
  } catch (err) {
    return { ok: false, error: 'Az ellenőrzés most nem indítható.' };
  }
  session.checkinJar(jar);

  let data;
  try {
    data = JSON.parse(res.body);
  } catch (err) {
    return { ok: false, error: 'Érvénytelen válasz érkezett.' };
  }

  if (data && data.success) {
    const persisted = session.markVerified();
    // Fresh verification (the session was unverified on entry — the verified
    // case returns early above): VOD results cached while gated are now
    // stale, so roll the VOD cache generation. Lazy require avoids a
    // top-level addon <-> netmozi cycle; never throws.
    try { require('../addon').invalidateVodCacheOnVerification('netmozi-start'); } catch (e) {}
    return {
      ok: true, verified: true, alreadyVerified: false,
      validUntil: new Date(session.verifiedUntil()).toISOString(),
      mid, season: s, episode: e,
      persisted: persisted.ok === true,
      ...(persisted.ok ? {} : { persistWarning: persisted.error })
    };
  }

  if (data && data.captcha === 1 && typeof data.html === 'string') {
    session.markUnverifiedUnlessReverified(requestStartMs);
    const form = parseCaptchaForm(data.html);
    if (!form) return { ok: false, error: 'Az ellenőrző űrlap nem dolgozható fel.' };
    let imageAbs;
    try {
      const resolved = new URL(form.imageSrc, 'https://netmozi.com');
      // Host allowlist: the image is fetched with the session cookie jar
      // attached, so an off-host imageSrc (compromised/MITM response)
      // must never be followed. Fail closed.
      if (resolved.hostname !== 'netmozi.com') {
        return { ok: false, error: 'Az ellenőrző kép nem érhető el.' };
      }
      imageAbs = resolved.toString();
    } catch (err) {
      return { ok: false, error: 'Az ellenőrző kép nem érhető el.' };
    }
    // A sibling verification may have completed while this request was
    // in flight: never spawn a useless challenge for a verified session.
    if (session.isVerified()) {
      const desc = session.describeForStatus();
      return {
        ok: true, verified: true, alreadyVerified: true,
        validUntil: desc.validUntil,
        mid, season: s, episode: e,
        persisted: desc.persisted,
        ...(desc.persisted ? {} : { persistWarning: desc.persistError || 'A munkamenet nincs fájlba mentve.' })
      };
    }
    sweepPendingVerifications(session.now());
    if (pendingVerifications.size >= MAX_PENDING) {
      return { ok: false, error: 'Túl sok függő ellenőrzés, próbáld később.' };
    }
    const id = crypto.randomBytes(16).toString('hex');
    pendingVerifications.set(id, {
      mid, season: s, episode: e,
      endpoint: form.endpoint,
      imageSrc: imageAbs,
      csrf_token: form.csrf_token,
      captcha_context: form.captcha_context,
      token: form.token,
      createdAt: session.now()
    });
    return {
      ok: true, verificationRequired: true, pendingId: id,
      imageUrl: `/api/netmozi/verify/image?id=${id}`,
      mid, season: s, episode: e, expiresInSec: Math.floor(PENDING_TTL_MS / 1000)
    };
  }

  const siteError = typeof data?.error === 'string' && data.error.length > 0 && data.error.length <= 200
    ? data.error
    : 'Az ellenőrzés most nem indítható.';
  return { ok: false, error: siteError };
}

// Single-flight on concurrent starts for the same target+session: two
// simultaneous clicks share one network flow (and one pending challenge)
// instead of spawning duplicates. Keyed per session object via WeakMap;
// entries are removed on settle, so sequential starts are unaffected.
const startInflightBySession = new WeakMap();
async function startNetMoziVerification(input = {}, deps = {}) {
  const session = deps.session || getNetMoziSession();
  const key = `${input.mid}|${input.season ?? ''}|${input.episode ?? ''}`;
  let byKey = startInflightBySession.get(session);
  if (!byKey) { byKey = new Map(); startInflightBySession.set(session, byKey); }
  const existing = byKey.get(key);
  if (existing) return existing;
  const promise = startNetMoziVerificationUncached(input, { ...deps, session });
  byKey.set(key, promise);
  const cleanup = () => { if (byKey.get(key) === promise) byKey.delete(key); };
  promise.then(cleanup, cleanup);
  return promise;
}

/**
 * Submits the human-read CAPTCHA code for a pending verification, using the
 * exact fields of the genuine website form. Single-use: the pending entry is
 * consumed regardless of outcome; a wrong code requires starting over with a
 * fresh challenge image (same as the website itself behaves).
 */
async function submitNetMoziVerification(input = {}, deps = {}) {
  const session = deps.session || getNetMoziSession();
  const transport = deps.transport || defaultVerificationTransport;
  sweepPendingVerifications(session.now());
  const id = String(input.pendingId || '');
  if (!/^[a-f0-9]{32}$/.test(id)) return { ok: false, code: 'pending_expired', error: 'Érvénytelen vagy lejárt kérelem.' };
  const pending = pendingVerifications.get(id);
  if (!pending) return { ok: false, code: 'pending_expired', error: 'A kérelem lejárt, kérj új ellenőrző képet.' };
  pendingVerifications.delete(id);

  const code = String(input.captcha || '').trim();
  if (!/^[A-Za-z0-9]{4,8}$/.test(code)) {
    return { ok: false, code: 'invalid_format', error: 'A kód 4–8 alfanumerikus karakter legyen.' };
  }

  const jar = session.checkoutJar();
  const parts = [
    `captcha=${encodeURIComponent(code)}`,
    `csrf_token=${encodeURIComponent(pending.csrf_token)}`,
    `captcha_context=${encodeURIComponent(pending.captcha_context)}`,
    `token=${encodeURIComponent(pending.token)}`
  ];
  if (pending.season != null && pending.episode != null) {
    parts.push(`season=${pending.season}`, `episode=${pending.episode}`);
  }
  let res;
  try {
    res = await transport.postForm(
      `https://netmozi.com${pending.endpoint}`,
      parts.join('&'),
      `https://netmozi.com/details/${pending.mid}`,
      jar
    );
  } catch (err) {
    return { ok: false, code: 'network_error', error: 'Az ellenőrzés nem sikerült (hálózati hiba).' };
  }
  session.checkinJar(jar);

  let data;
  try {
    data = JSON.parse(res.body);
  } catch (err) {
    return { ok: false, code: 'invalid_response', error: 'Érvénytelen válasz érkezett.' };
  }
  if (data && data.success) {
    const persisted = session.markVerified();
    // Manual verification succeeded: VOD results cached while the session was
    // gated are now stale, so roll the VOD cache generation. Lazy require
    // avoids a top-level addon <-> netmozi cycle; never throws.
    try { require('../addon').invalidateVodCacheOnVerification('netmozi-submit'); } catch (e) {}
    return {
      ok: true, verified: true, code: 'verified',
      validUntil: new Date(session.verifiedUntil()).toISOString(),
      mid: pending.mid, season: pending.season, episode: pending.episode,
      persisted: persisted.ok === true,
      ...(persisted.ok ? {} : { persistWarning: persisted.error })
    };
  }
  // A failed submit proves only that *this* challenge code was rejected. It
  // proves the shared session invalid only when no newer verification
  // happened since this challenge was issued (pending.createdAt): a sibling
  // verification completed concurrently must survive this failure.
  session.markUnverifiedUnlessReverified(pending.createdAt);
  const siteError = typeof data?.error === 'string' && data.error.length > 0 && data.error.length <= 200
    ? data.error
    : 'Hibás kód, kérj új ellenőrző képet.';
  return { ok: false, code: 'rejected', error: siteError };
}

/**
 * Proxies the pending challenge image through the session cookie jar.
 * Returns {ok, contentType, data} with raw bytes, or {ok:false}.
 */
async function fetchNetMoziCaptchaImage(pendingId, deps = {}) {
  const session = deps.session || getNetMoziSession();
  const transport = deps.transport || defaultVerificationTransport;
  sweepPendingVerifications(session.now());
  const id = String(pendingId || '');
  if (!/^[a-f0-9]{32}$/.test(id)) return { ok: false, error: 'Ismeretlen kérelem.' };
  const pending = pendingVerifications.get(id);
  if (!pending) return { ok: false, error: 'A kérelem lejárt.' };
  const jar = session.checkoutJar();
  let res;
  try {
    res = await transport.fetchImage(pending.imageSrc, jar);
  } catch (err) {
    return { ok: false, error: 'A kép nem tölthető be.' };
  }
  // Read-only callers (benchmark prefetch) pass deps.checkin === false:
  // a snapshot jar must never merge back over a sibling verification's
  // fresher cookies. Default preserves the historical check-in.
  if (deps.checkin !== false) session.checkinJar(jar);
  const contentType = String(res?.headers?.['content-type'] || '').split(';')[0].trim();
  if (!res || Number(res.statusCode) < 200 || Number(res.statusCode) >= 300 ||
    !Buffer.isBuffer(res.body) || res.body.length === 0 || !/^image\//i.test(contentType)) {
    return { ok: false, error: 'A kép nem tölthető be.' };
  }
  return { ok: true, contentType, data: res.body };
}

/**
 * OCR-assisted SUGGESTION for a pending CAPTCHA (user-confirmed only).
 *
 * Runs at most once per pending challenge (one-shot, single-flight):
 * the suggestion is computed in memory, returned to the caller for the
 * operator to proofread against the image, and never persisted, logged,
 * or submitted by this code. Submission remains exclusively the manual
 * submitNetMoziVerification step. Session state is read-only here:
 * no jar check-in, no markVerified/markUnverified — a sibling submit
 * landing mid-OCR drops the suggestion instead of returning it.
 *
 * Gates, in order: pending exists → session NOT verified (never OCR
 * when a valid session already exists) → image host allowlist (defense
 * in depth; start already enforced it) → byte cap inside the OCR
 * helper. deps.ocr(buffer, contentType) is injectable for tests and
 * must resolve {ok, suggestion?} or {ok:false, code}; the default is
 * utils/captchaOcr (system tesseract binary if present, else
 * ocr_unavailable — manual flow untouched).
 */
async function getNetMoziCaptchaSuggestion(pendingId, deps = {}) {
  const session = deps.session || getNetMoziSession();
  const transport = deps.transport || defaultVerificationTransport;
  const genericFail = { ok: false, code: 'pending_unavailable', error: 'A kérelem lejárt.' };
  sweepPendingVerifications(session.now());
  const id = String(pendingId || '');
  if (!/^[a-f0-9]{32}$/.test(id)) return genericFail;
  if (session.isVerified()) {
    return { ok: true, suggestion: null, code: 'already_verified' };
  }
  const pending = pendingVerifications.get(id);
  if (!pending) return genericFail;
  if (pending.suggestionPromise) return pending.suggestionPromise;
  // Benchmark calls pass deps.benchmark: they share the single-flight
  // promise but must NOT consume the plain-suggest one-shot, so both
  // buttons stay usable for the same challenge in any order.
  const benchmarkBypass = deps.benchmark === true;
  if (!benchmarkBypass && pending.suggestionUsed) {
    return { ok: false, code: 'suggestion_unavailable', error: 'Ehhez a képhez már készült javaslat.' };
  }
  if (!benchmarkBypass) pending.suggestionUsed = true;
  const ocrFn = typeof deps.ocr === 'function'
    ? deps.ocr
    : (buf) => require('../utils/captchaOcr').suggestFromImage(buf);
  pending.suggestionPromise = (async () => {
    try {
      let host = '';
      try { host = new URL(pending.imageSrc).hostname; } catch (e) { host = ''; }
      if (host !== 'netmozi.com') {
        return { ok: false, code: 'ocr_unavailable', error: 'A javaslat most nem érhető el.' };
      }
      const jar = session.checkoutJar();
      let res;
      try {
        res = await transport.fetchImage(pending.imageSrc, jar);
      } catch (err) {
        return { ok: false, code: 'ocr_unavailable', error: 'A javaslat most nem érhető el.' };
      }
      // No checkinJar here: suggestion fetching is read-only w.r.t. the
      // shared session (a stale jar must never overwrite a sibling's).
      const contentType = String(res?.headers?.['content-type'] || '').split(';')[0].trim();
      if (!res || Number(res.statusCode) < 200 || Number(res.statusCode) >= 300 ||
        !Buffer.isBuffer(res.body) || res.body.length === 0 || !/^image\//i.test(contentType)) {
        return { ok: false, code: 'ocr_unavailable', error: 'A javaslat most nem érhető el.' };
      }
      let outcome;
      try {
        outcome = await ocrFn(res.body, contentType);
      } catch (e) {
        outcome = { ok: false, code: 'ocr_unavailable' };
      }
      // Drop the suggestion if the world changed underneath the OCR:
      // pending consumed (submit/sweep), session verified by a sibling,
      // or the pending TTL expired while fetch/OCR was in flight.
      if (pendingVerifications.get(id) !== pending || session.isVerified()
        || session.now() - pending.createdAt > PENDING_TTL_MS) return genericFail;
      const suggestion = outcome && outcome.ok && typeof outcome.suggestion === 'string'
        && /^[A-Za-z0-9]{4,8}$/.test(outcome.suggestion)
        ? outcome.suggestion
        : null;
      if (!suggestion) {
        const code = outcome && typeof outcome.code === 'string' && outcome.code ? outcome.code : 'ocr_no_text';
        return { ok: false, code, error: 'Nem sikerült javaslatot készíteni, írd be kézzel.' };
      }
      return { ok: true, suggestion, code: 'suggestion_ready' };
    } finally {
      pending.suggestionPromise = null;
    }
  })();
  return pending.suggestionPromise;
}

/**
 * Searches NetMozi for catalog browsing. Returns parsed media items.
 */
async function searchNetMozi(query, type = null) {
  if (!query || query.trim().length < 2) return [];
  const clean = query.trim();
  const cookieJar = getSessionJar();

  try {
    const searchUrl = `https://netmozi.com/?search=${encodeURIComponent(clean)}`;
    const searchRes = await netmoziTlsRequest(searchUrl, {}, cookieJar);
    if (!searchRes.body) return [];

    const normTarget = normalize(clean);
    const isSeries = type === 'series' ? true : (type === 'movie' ? false : null);
    let candidates = parseCandidatesFromHtml(searchRes.body, isSeries, normTarget, null);

    if (candidates.length === 0) {
      const m = searchRes.body.match(/data-results-url="([^"]+)"\s+data-results-token="([^"]+)"/);
      if (m) {
        const resultsUrl = 'https://netmozi.com' + m[1];
        const resultsToken = m[2];

        const resultsRes = await netmoziTlsRequest(resultsUrl, {
          method: 'POST',
          body: 'token=' + encodeURIComponent(resultsToken),
          referer: searchUrl,
          headers: {
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest'
          }
        }, cookieJar);

        try {
          const data = JSON.parse(resultsRes.body);
          if (data && data.success) {
            candidates = parseAjaxVariants(data.html, isSeries, normTarget, null);
          }
        } catch (e) {}
      }
    }

    const filtered = candidates.filter(c => {
      if (type === 'series' && !c.isSeries) return false;
      if (type === 'movie' && c.isSeries) return false;
      return true;
    });

    getNetMoziSession().checkinJar(cookieJar);
    // Phase 11K (Agent A): a type-filtered search that matches only
    // the other type must return empty — previously the unfiltered
    // list leaked wrong-type items into catalog results.
    return filtered.map(c => {
      const mid = c.mid || (c.link.match(/\d+/) ? c.link.match(/\d+/)[0] : '');
      const itemType = c.isSeries ? 'series' : 'movie';
      if (mid && c.title) {
        netmoziTitleCache.set(String(mid), c.title);
      }
      if (mid && c.link) {
        const slugMatch = c.link.match(/\/(?:sorozatok|adatlap|film)\/\d+\/([^/?#]+)/);
        if (slugMatch) {
          netmoziSlugCache.set(String(mid), slugMatch[1]);
        }
      }
      return {
        id: `netmozi:${itemType}:${mid}`,
        name: c.title,
        type: itemType,
        poster: c.poster || 'https://images.metahub.space/poster/medium/tt8111088/img',
        year: c.year || '',
        description: c.description || `NetMozi ${itemType === 'series' ? 'sorozat' : 'film'}: ${c.title}`,
        netmoziLink: c.link
      };
    });
  } catch (err) {
    return [];
  }
}

/**
 * Fetches episode structure for a NetMozi series (e.g. netmozi:series:42579).
 */
/**
 * Phase 11N: add TVMaze episodes ONLY for seasons NetMozi did not
 * parse (snapshot taken before the loop — checking the live map
 * inside the loop skipped every episode after the first of each
 * new season). Season 0 specials are kept. Returns true if any
 * episode was supplemented. Pure; mutates seasonsMapSets.
 */
function supplementSeasonsFromTvMaze(seasonsMapSets, tvEps) {
  const parsedSeasons = new Set(Object.keys(seasonsMapSets).map(Number));
  let supplemented = false;
  for (const ep of tvEps || []) {
    if (ep.season == null || ep.number == null) continue;
    const sNum = Number(ep.season);
    const eNum = Number(ep.number);
    if (!Number.isFinite(sNum) || !Number.isFinite(eNum) || eNum <= 0) continue;
    if (parsedSeasons.has(sNum)) continue;
    if (!seasonsMapSets[sNum]) seasonsMapSets[sNum] = new Set();
    seasonsMapSets[sNum].add(eNum);
    supplemented = true;
  }
  return supplemented;
}

async function getNetMoziSeriesEpisodes(netmoziId, opts = {}) {
  if (!netmoziId) return null;
  const parts = netmoziId.split(':');
  const mid = parts[2] || parts[1];
  if (!mid) return null;
  const cookieJar = new Map();

  try {
    const titleHint = getNetMoziTitle(mid);
    const slug = getNetMoziSlug(mid) || (titleHint ? normalize(titleHint).replace(/\s+/g, '-') : '') || '_';
    
    // Prefer /adatlap/ which contains the complete series index without redirecting to a single episode
    let res = await netmoziFetchWithRedirects(`https://netmozi.com/adatlap/${mid}/${slug}`, { referer: 'https://netmozi.com/', signal: opts.signal || null }, cookieJar);
    if (!res.body || res.body.length < 500) {
      res = await netmoziFetchWithRedirects(`https://netmozi.com/sorozatok/${mid}/${slug}`, { referer: 'https://netmozi.com/', signal: opts.signal || null }, cookieJar);
    }
    if (!res.body) return null;

    let title = 'NetMozi Sorozat';
    let poster = '';
    let description = '';
    let year = '';

    const jsonLdMatch = res.body.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i);
    if (jsonLdMatch) {
      try {
        const jsonLd = JSON.parse(jsonLdMatch[1]);
        if (jsonLd.name) title = jsonLd.name;
        if (jsonLd.image) poster = jsonLd.image;
        if (jsonLd.description) description = jsonLd.description;
      } catch (e) {}
    }

    const yearMatch = res.body.match(/Év:[\s\S]*?([0-9]{4})/i);
    if (yearMatch) year = yearMatch[1];

    const encTitle = encodeURIComponent(title || 'Sorozat');
    const seasonsMapSets = {};

    // Method 1: href="#season_X_episode_Y" or id="tab_sXeY"
    const tabRegex = /(?:href=["']#season_(\d+)_episode_(\d+)["']|id=["']tab_s(\d+)e(\d+)["'])/gi;
    for (const m of res.body.matchAll(tabRegex)) {
      const s = parseInt(m[1] || m[3], 10);
      const e = parseInt(m[2] || m[4], 10);
      if (!Number.isFinite(s) || !Number.isFinite(e) || e === 0) continue;
      if (!seasonsMapSets[s]) seasonsMapSets[s] = new Set();
      seasonsMapSets[s].add(e);
    }

    // Method 2: data-episodes (progress summary)
    const depMatches = [
      ...res.body.matchAll(/data-season=["'](\d+)["'][^>]*?data-episodes=["']([^"']+)["']/gi),
      ...res.body.matchAll(/data-episodes=["']([^"']+)["'][^>]*?data-season=["'](\d+)["']/gi)
    ];
    for (const dm of depMatches) {
      const s = parseInt(dm[1] || dm[2], 10);
      const epStr = dm[2] && dm[2].includes(',') ? dm[2] : dm[1];
      if (!Number.isFinite(s) || !epStr) continue;
      if (!seasonsMapSets[s]) seasonsMapSets[s] = new Set();
      epStr.split(',').map(n => parseInt(n.trim(), 10)).filter(n => n > 0).forEach(n => seasonsMapSets[s].add(n));
    }

    // Method 3: any tag with data-episode and data-season in either order
    const eitherRegex = /<[^>]+(?:data-episode=["'](\d+)["'][^>]*?data-season=["'](\d+)["']|data-season=["'](\d+)["'][^>]*?data-episode=["'](\d+)["'])[^>]*>/gi;
    for (const em of res.body.matchAll(eitherRegex)) {
      const e = parseInt(em[1] || em[4], 10);
      const s = parseInt(em[2] || em[3], 10);
      if (!Number.isFinite(s) || !Number.isFinite(e) || e === 0) continue;
      if (!seasonsMapSets[s]) seasonsMapSets[s] = new Set();
      seasonsMapSets[s].add(e);
    }

    const totalParsedEps = Object.values(seasonsMapSets).reduce((sum, set) => sum + set.size, 0);

    // Phase 11M: TVMaze may only SUPPLEMENT seasons NetMozi did not
    // parse, and only for a show whose name (and premiere year, when
    // NetMozi parsed one) actually matches this title. The parsed
    // NetMozi structure is never deleted, no ranges are synthesized
    // from global maxima, and a supplemented/incomplete result is
    // flagged complete:false. (Previously: search[0] by popularity
    // replaced the site's own parse, ≥10 fabricated episodes per
    // earlier season, and an S1E1 stub for empty pages.)
    let tvMazeSupplemented = false;
    if (totalParsedEps < 3 && title && title !== 'NetMozi Sorozat') {
      try {
        const tvMazeSearch = await safeFetchText(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`, {
          signal: opts.signal || null, timeoutMs: 3000, maxBytes: 1024 * 1024,
          allowedHosts: ['tvmaze.com']
        }).then(async r => JSON.parse(await r.text()));

        const normTitle = normalize(title);
        const parsedYear = parseInt(year, 10);
        const candidate = (Array.isArray(tvMazeSearch) ? tvMazeSearch : []).find(hit => {
          const show = hit?.show;
          if (!show || !show.id || !/^\d+$/.test(String(show.id))) return false;
          if (normalize(show.name || '') !== normTitle) return false;
          if (Number.isFinite(parsedYear) && show.premiered) {
            const premYear = parseInt(String(show.premiered).slice(0, 4), 10);
            if (Number.isFinite(premYear) && Math.abs(premYear - parsedYear) > 1) return false;
          }
          return true;
        });

        if (candidate) {
          const tvShow = candidate.show;
          const tvEps = await safeFetchText(`https://api.tvmaze.com/shows/${tvShow.id}/episodes`, {
            signal: opts.signal || null, timeoutMs: 3500, maxBytes: 2 * 1024 * 1024,
            allowedHosts: ['tvmaze.com']
          }).then(async r => JSON.parse(await r.text()));

          if (Array.isArray(tvEps) && tvEps.length > 0) {
            if (!poster && (tvShow.image?.original || tvShow.image?.medium)) {
              poster = tvShow.image.original || tvShow.image.medium;
            }
            if (!description && tvShow.summary) {
              description = tvShow.summary.replace(/<[^>]+>/g, '').trim();
            }

            if (supplementSeasonsFromTvMaze(seasonsMapSets, tvEps)) tvMazeSupplemented = true;
          }
        }
      } catch (e) {}
    }

    const seasonsMap = {};
    const sortedSeasons = Object.keys(seasonsMapSets).map(Number).sort((a, b) => a - b);
    for (const sNum of sortedSeasons) {
      const sortedEps = [...seasonsMapSets[sNum]].sort((a, b) => a - b);
      seasonsMap[sNum] = sortedEps.map(eNum => ({
        id: `netmozi:series:${mid}:${sNum}:${eNum}:${encTitle}`,
        season: sNum,
        episode: eNum,
        name: `${eNum}. Rész`,
        overview: `${title} - ${sNum}. Évad ${eNum}. Rész`,
        thumbnail: poster
      }));
    }

    // Phase 11M: no fabricated S1E1 for empty parses — an honest
    // empty/season-less result flagged incomplete instead.
    const episodesComplete = totalParsedEps > 0 && !tvMazeSupplemented;

    if (mid && title && title !== 'NetMozi Sorozat') {
      netmoziTitleCache.set(String(mid), title);
    }

    return {
      id: `netmozi:series:${mid}`,
      name: title,
      englishName: title,
      year,
      poster,
      background: poster,
      description,
      genres: ['Magyar Sorozat'],
      complete: episodesComplete,
      seasons: seasonsMap
    };
  } catch (err) {
    return null;
  }
}

/**
 * Fetches rich metadata for a NetMozi movie (e.g. netmozi:movie:35134).
 */
async function getNetMoziMovieMeta(netmoziId, opts = {}) {
  if (!netmoziId) return null;
  const parts = String(netmoziId).split(':');
  const mid = parts[2] || parts[1] || parts[0];
  if (!mid || !/^\d+$/.test(mid)) return null;

  const cachedTitle = getNetMoziTitle(mid);
  const slug = getNetMoziSlug(mid) || '_';
  const cookieJar = new Map();

  let title = cachedTitle || '';
  let year = '';
  let poster = '';
  let background = '';
  let description = '';
  let imdbId = '';

  try {
    let res = await netmoziFetchWithRedirects(`https://netmozi.com/filmek/${mid}/${slug}`, { referer: 'https://netmozi.com/', signal: opts.signal || null }, cookieJar);
    if (!res.body || res.body.length < 500) {
      res = await netmoziFetchWithRedirects(`https://netmozi.com/adatlap/${mid}/${slug}`, { referer: 'https://netmozi.com/', signal: opts.signal || null }, cookieJar);
    }
    if (res && res.body) {
      const ldMatch = res.body.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i);
      if (ldMatch) {
        try {
          const ld = JSON.parse(ldMatch[1]);
          if (ld.name) title = String(ld.name).trim();
          if (ld.description) description = String(ld.description).trim();
          if (ld.datePublished) {
            const ym = String(ld.datePublished).match(/\b(19|20)\d{2}\b/);
            if (ym) year = ym[0];
          }
          if (ld.image) {
            poster = String(ld.image).startsWith('http') ? ld.image : ('https://netmozi.com' + ld.image);
          }
        } catch {}
      }

      if (!title) {
        const tm = res.body.match(/<title>([^<(]+)(?:\((\d{4})\))?[^<]*<\/title>/i);
        if (tm) {
          title = tm[1].replace(/\s*online\s*film.*$/i, '').replace(/\s*::\s*NetMozi.*$/i, '').trim();
          if (!year && tm[2]) year = tm[2];
        }
      }
      if (!year) {
        const ty = res.body.match(/<title>[^<]*\((\d{4})\)/i);
        if (ty) year = ty[1];
      }
      const imdbMatch = res.body.match(/imdb\.com\/title\/(tt\d+)/i);
      if (imdbMatch) imdbId = imdbMatch[1];

      if (!poster) {
        const pm = res.body.match(/(https?:\/\/netmozi\.com\/pic\/imdb\/[^"'\s]+|\/pic\/imdb\/[^"'\s]+)/i);
        if (pm) {
          poster = pm[1].startsWith('http') ? pm[1] : ('https://netmozi.com' + pm[1]);
        } else if (imdbId) {
          poster = `https://images.metahub.space/poster/medium/${imdbId}/img`;
        }
      }
      if (imdbId) {
        background = `https://images.metahub.space/background/medium/${imdbId}/img`;
      }
      if (!description) {
        const dm = res.body.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i);
        if (dm) description = dm[1].trim();
      }
      if (res.url) {
        const slugM = res.url.match(/\/(?:filmek|adatlap)\/\d+\/([^/?#]+)/);
        if (slugM && slugM[1] !== '_') netmoziSlugCache.set(String(mid), slugM[1]);
      }
    }
  } catch {}

  if (title) {
    netmoziTitleCache.set(String(mid), title);
  }

  return {
    id: `netmozi:movie:${mid}`,
    type: 'movie',
    name: title || 'NetMozi Film',
    ...(year ? { releaseInfo: year, year: parseInt(year, 10) } : {}),
    ...(poster ? { poster } : {}),
    background: background || poster || '',
    description: description || `NetMozi magyar film${title ? `: ${title}` : ''}`,
    ...(imdbId ? { imdb_id: imdbId } : {}),
    genres: ['Magyar Film']
  };
}

module.exports = {
  scrapeNetMozi,
  scrapeMindjartDirect,
  scrapeNetMoziDetailPage,
  resolveMindjartHtml,
  searchNetMozi,
  getNetMoziMovieMeta,
  getNetMoziSeriesEpisodes,
  getNetMoziTitle,
  getNetMoziSlug,
  netmoziTitleCache,
  netmoziSlugCache,
  netmoziTlsRequest,
  isNetmoziStrippedCallerHeader,
  sanitizeNetmoziHeaderValue,
  isValidRawHeaderName,
  netmoziFetchWithRedirects,
  fetchMindjartListingPage,
  normalize,
  canonicalTitle,
  scoreTitleMatch,
  parseCandidatesFromHtml,
  parseAjaxVariants,
  parseMindjartRows,
  finalizeNetMoziStream,
  classifyLoadLinksBody,
  isMindjartMissingTokenPage,
  classifyMindjartGate,
  isSameMissingTokenTarget,
  extractLoaders,
  pickLoader,
  supplementSeasonsFromTvMaze,
  parseCaptchaForm,
  startNetMoziVerification,
  submitNetMoziVerification,
  fetchNetMoziCaptchaImage,
  getNetMoziCaptchaSuggestion,
  getNetMoziSession,
  getNetMoziDiagnostics,
  recordLoadLinksOutcome,
  recordMindjartGate,
  recordDetailStage,
  supersedeNetMoziGate,
  buildCookieHeader,
  setNetMoziStatus,
  getNetMoziStatus,
  resetNetMoziStatus
};
