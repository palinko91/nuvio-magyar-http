/**
 * Phase 11M (Batch 2): backend-owned HLS session proxy for
 * Referer-gated / IP-locked streams (the `/proxy/hls` 302 redirector
 * cannot carry a Referer — a Location header cannot inject one).
 *
 * Trust model: target URL and Referer are validated ONCE at mint
 * time by backend code and stored server-side under a random sid.
 * The handler never reads client-supplied url/ref params and never
 * forwards client headers (except Range, handled locally). All
 * upstream fetches go through the pinned safeFetch boundary, so
 * redirects are re-validated per hop and Authorization/Cookie/
 * X-Forwarded-* are stripped by cleanHeaders.
 */

const net = require('node:net');
const crypto = require('node:crypto');
const { safeFetchText, safeFetchBytes, isLoopbackHost, isProhibitedIp } = require('./safeFetch');

const PROXY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const FETCH_TIMEOUT_MS = 8000;

const sessions = new Map();

function pruneSessions() {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.created > SESSION_TTL_MS) sessions.delete(k);
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

function validatePublicHttpUrl(raw) {
  let u = null;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  // Phase 11N: mint policy must match fetch policy — safeFetch is
  // HTTPS + default-port only, so http/non-default-port targets
  // would mint a sid that 502s forever. Reject here; callers fall
  // back to the legacy redirector for those.
  if (!u || u.protocol !== 'https:') return null;
  if (u.port && u.port !== '443') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return null;
  if (isLoopbackHost(host) || host.endsWith('.local')) return null;
  if (net.isIP(host) && isProhibitedIp(host)) return null;
  return u;
}

function sanitizeReferer(raw) {
  // Strip CR/LF and other control characters, cap length, require a
  // credential-free http(s) URL, drop the fragment (never sent).
  const cleaned = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 2048);
  if (!cleaned) return '';
  let u = null;
  try { u = new URL(cleaned); } catch { return ''; }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
  u.hash = '';
  return u.href;
}

function registerHlsProxySession({ targetUrl, referer } = {}) {
  const target = validatePublicHttpUrl(targetUrl);
  if (!target) return null;
  pruneSessions();
  const sid = crypto.randomBytes(6).toString('hex');
  const headers = { 'User-Agent': PROXY_UA };
  const ref = sanitizeReferer(referer);
  if (ref) headers.Referer = ref;
  sessions.set(sid, {
    targetUrl: target.href,
    headers,
    urls: [],
    created: Date.now()
  });
  return sid;
}

// Phase 11T: same private-prefix + media-signature rules as the
// StreamRuby proxy (see streamruby.js). Duplicated deliberately to
// keep the two proxy modules decoupled.
function sanitizePrivatePrefix(v) {
  const s = String(v || '').trim();
  return /^\/p\/[A-Za-z0-9_-]+$/.test(s) ? s : '';
}
function classifyMediaBytes(buf) {
  if (!buf || !buf.length) return 'empty';
  const head = buf.subarray(0, Math.min(buf.length, 32));
  if (head.toString('utf8').trimStart().startsWith('#EXTM3U')) return 'playlist';
  if (buf[0] === 0x47 && (buf.length < 188 || buf[188] === 0x47)) return 'media';
  if (buf.length >= 8) {
    const box = head.subarray(4, 8).toString('latin1');
    if (box === 'ftyp' || box === 'styp' || box === 'moof' || box === 'mdat' || box === 'free' || box === 'skip') return 'media';
  }
  return 'other';
}

function rewritePlaylist(body, baseUrl, sess, sid, uriPrefix = '') {
  if (!(sess._index instanceof Map)) sess._index = new Map();
  const push = (uri) => {
    const abs = new URL(uri, baseUrl);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') throw new Error('scheme');
    const href = abs.href;
    if (sess._index.has(href)) return `${uriPrefix}/proxy-hls-seg/${sid}/${sess._index.get(href)}`;
    if (sess.urls.length >= 20000) throw new Error('urls-cap');
    sess.urls.push(href);
    const idx = sess.urls.length - 1;
    sess._index.set(href, idx);
    return `${uriPrefix}/proxy-hls-seg/${sid}/${idx}`;
  };
  return body.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      try { return push(trimmed); } catch { return ''; }
    }
    if (line.startsWith('#') && /URI="[^"]+"/.test(line)) {
      return line.replace(/URI="([^"]+)"/g, (m, uri) => {
        try { return `URI="${push(uri)}"`; } catch { return 'URI=""'; }
      });
    }
    return line;
  }).join('\n');
}

function serveSlice(req, res, buf, contentType) {
  const range = req.headers.range;
  let start = 0, end = buf.length - 1, partial = false;
  if (range) {
    const rm = String(range).match(/^bytes=(\d*)-(\d*)$/);
    if (rm && (rm[1] !== '' || rm[2] !== '')) {
      partial = true;
      if (rm[1] === '' && rm[2] !== '') start = Math.max(0, buf.length - parseInt(rm[2], 10));
      else { start = parseInt(rm[1], 10); if (rm[2] !== '') end = Math.min(buf.length - 1, parseInt(rm[2], 10)); }
      if (!Number.isFinite(start) || !Number.isFinite(end)) { start = 0; end = buf.length - 1; partial = false; }
    }
  }
  if (buf.length === 0) {
    res.writeHead(200, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
    res.end(); return true;
  }
  if (start > end || start >= buf.length) {
    res.writeHead(416, { 'Content-Range': `bytes */${buf.length}`, 'Cache-Control': 'no-store' });
    res.end(); return true;
  }
  const slice = partial ? buf.subarray(start, end + 1) : buf;
  const outH = {
    'Content-Type': contentType || 'video/MP2T',
    'Content-Length': String(slice.length),
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes'
  };
  if (partial) outH['Content-Range'] = `bytes ${start}-${end}/${buf.length}`;
  res.writeHead(partial ? 206 : 200, outH);
  if (req.method === 'HEAD') { res.end(); return true; }
  res.end(slice);
  return true;
}

async function handleHlsProxy(req, res) {
  const u = new URL(req.url, 'http://x');
  const pm = u.pathname.match(/^\/proxy-hls\/([0-9a-f]+)\.m3u8$/);
  const sm = u.pathname.match(/^\/proxy-hls-seg\/([0-9a-f]+)\/(\d+)$/);
  if (!pm && !sm) return false;
  const sendText = (code, text) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.writeHead(code, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end(text);
    } catch {}
  };
  const sid = (pm || sm)[1];
  const sess = sessions.get(sid);
  if (!sess || Date.now() - sess.created > SESSION_TTL_MS) {
    sendText(410, 'diag session expired - refresh stream list');
    return true;
  }
  sess.created = Date.now();
  sessions.delete(sid); sessions.set(sid, sess);
  const ctrl = new AbortController();
  res.on('close', () => { try { ctrl.abort(); } catch {} });
  req.on('aborted', () => { try { ctrl.abort(); } catch {} });

  try {
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    if (pm) {
      const up = await safeFetchText(sess.targetUrl, { method, headers: sess.headers, signal: ctrl.signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 }).catch(() => null);
      if (!up || (up.status !== 200 && up.status !== 206)) { sendText(502, 'upstream playlist failed - refresh stream list'); return true; }
      if (method === 'HEAD') {
        const oh = { 'Content-Type': up.headers.get('content-type') || 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' };
        if (up.headers.get('content-length')) oh['Content-Length'] = up.headers.get('content-length');
        res.writeHead(up.status, oh); res.end(); return true;
      }
      const body = await up.text();
      // Phase 11T: HTTP-200 error pages (expired signed target) must
      // fail closed, never be rewritten and served as a playlist.
      // This proxy has no re-mint context (target+Referer only), so
      // there is no positional retry here — see streamruby.js.
      if (!body.trimStart().startsWith('#EXTM3U')) { sendText(502, 'upstream playlist failed - refresh stream list'); return true; }
      const rewritten = rewritePlaylist(body, up.url || sess.targetUrl, sess, sid, sanitizePrivatePrefix(req._privatePrefix));
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(rewritten);
      return true;
    }
    const idx = Number(sm[2]);
    const target = sess.urls[idx];
    if (!target) { sendText(410, 'diag session expired - refresh stream list'); return true; }
    const r = await safeFetchBytes(target, { headers: sess.headers, signal: ctrl.signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 16 * 1024 * 1024 });
    if (r.status !== 200 && r.status !== 206) { sendText(502, 'upstream segment failed'); return true; }
    const buf = Buffer.from(await r.arrayBuffer());
    const kind = classifyMediaBytes(buf);
    if (kind === 'playlist') {
      const rewritten = rewritePlaylist(buf.toString('utf8'), r.url || target, sess, sid, sanitizePrivatePrefix(req._privatePrefix));
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') { res.end(); return true; }
      res.end(rewritten);
      return true;
    }
    // Phase 11T: anything that is not TS/fMP4 media (e.g. an HTML-200
    // error page from an expired signed segment URL) fails closed.
    if (kind !== 'media') { sendText(502, 'upstream segment failed'); return true; }
    return serveSlice(req, res, buf, r.headers.get('content-type'));
  } catch {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) sendText(502, 'hls proxy failed');
    return true;
  }
}

module.exports = {
  registerHlsProxySession,
  handleHlsProxy,
  sanitizeReferer,
  validatePublicHttpUrl,
  _sessions: sessions
};
