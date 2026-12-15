'use strict';
/**
 * Production StreamRuby integration (generalized from the S28E01/S28E03
 * diagnostic investigations; see docs/research/hoster-findings.md).
 *
 * StreamRuby signs media URLs bound to the exact (User-Agent,
 * Accept-Language) pair presented when the embed page is minted. All
 * upstream fetches here therefore use one fixed pair (RUBY_HEADERS).
 * Clients never see the signed URLs for verified-Hungarian streams:
 * those are served through the /proxy-ruby/ session proxy in server.js.
 *
 * Classification (performed fresh on every resolution, never cached
 * across requests by this module) is evidence-scored from segment-0
 * audio PES timestamps (see classifyAudioPts): all renditions start
 * segment 0 at a common presentation origin, so index-corresponding
 * PES timestamps are compared across the variant and both renditions.
 *  - "muxed-hu": the variant is a clear Hungarian PTS winner.
 *  - "remux": the variant is a clear English PTS winner, a Hungarian
 *    rendition exists aligned segment-for-segment (equal count, or
 *    exactly one segment shorter ending at a genuine tail segment —
 *    see finalSegmentTailAllowance), and a trial segment-0 remux
 *    validates (sync, continuity, single PCR pid, HU audio PTS).
 *  - "fallback": anything else — legacy master-playlist behaviour.
 * The remux transplants Hungarian audio PES packets into variant TS
 * segments (PCR stripped on the transplanted pid, continuity counters
 * renumbered, video/PAT/PMT untouched). For a missing final Hungarian
 * segment the variant audio is dropped for that segment (never
 * substituted with English). It fails closed: on any doubt the caller
 * falls back to the plain master, never a mislabeled stream.
 */
const { Readable } = require('node:stream');
const { combineSignal } = require('./deadline');
const { safeFetchText, safeFetchBytes, getSafeFetcher } = require('./safeFetch');

const RUBY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const RUBY_HEADERS = { 'User-Agent': RUBY_UA, 'Accept-Language': '*' };
const FETCH_TIMEOUT_MS = 8000;

function parseMasterPlaylists(text) {
  const lines = String(text || '').split(/\r?\n/);
  const variants = [];
  const renditions = {};
  for (let i = 0; i < lines.length; i++) {
    const sm = lines[i].match(/^#EXT-X-STREAM-INF:(.*)$/);
    if (sm && lines[i + 1] && !lines[i + 1].startsWith('#')) {
      const res = (sm[1].match(/RESOLUTION=(\d+)x(\d+)/) || []);
      variants.push({
        attrs: sm[1],
        uri: lines[i + 1].trim(),
        width: parseInt(res[1], 10) || 0,
        height: parseInt(res[2], 10) || 0,
        bandwidth: parseInt((sm[1].match(/BANDWIDTH=(\d+)/) || [])[1], 10) || 0
      });
    }
    if (lines[i].startsWith('#EXT-X-MEDIA:')) {
      const type = (lines[i].match(/TYPE=([A-Z]+)/) || [])[1] || '';
      const lang = ((lines[i].match(/LANGUAGE="([^"]+)"/) || [])[1] || '').toLowerCase();
      const name = ((lines[i].match(/NAME="([^"]+)"/) || [])[1] || '').toLowerCase();
      const uri = (lines[i].match(/URI="([^"]+)"/) || [])[1] || '';
      if (type === 'AUDIO' && uri) {
        // Phase 9 (B10): ISO-639-2 codes hun/eng are valid LANGUAGE values.
        const key = (lang === 'hu' || lang === 'hun' || name === 'magyar' || name === 'hungarian') ? 'hu'
          : (lang === 'en' || lang === 'eng' || name === 'english') ? 'en' : null;
        if (key && !renditions[key]) renditions[key] = { uri, lang, name };
      }
    }
  }
  return { variants, renditions };
}

function tsPackets(buf) {
  const pk = [];
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] === 0x47) pk.push(buf.subarray(i, i + 188));
  }
  return pk;
}
function packetSid(p) {
  let off = 4;
  if (p[3] & 0x20) off += 1 + p[4];
  if ((p[3] & 0x10) && (p[1] & 0x40) && p[off] === 0 && p[off + 1] === 0 && p[off + 2] === 1) return p[off + 3];
  return null;
}
function packetPid(p) { return ((p[1] & 0x1f) << 8) | p[2]; }
function packetPts(p) {
  let off = 4;
  if (p[3] & 0x20) off += 1 + p[4];
  if (!((p[3] & 0x10) && (p[1] & 0x40) && p[off] === 0 && p[off + 1] === 0 && p[off + 2] === 1)) return null;
  if ((p[off + 7] & 0xc0) === 0) return null;
  return ((p[off + 9] & 0x0e) * 2 ** 29) + (p[off + 10] * 2 ** 22) + (((p[off + 11] & 0xfe) >> 1) * 2 ** 15) + (p[off + 12] * 2 ** 7) + ((p[off + 13] & 0xfe) >> 1);
}
function tsAudioPts(buf, limit = 32) {
  const out = [];
  let audioPid = null;
  for (const p of tsPackets(buf)) {
    const sid = packetSid(p);
    if (sid === null || sid < 0xc0 || sid > 0xdf) continue;
    if (audioPid === null) audioPid = packetPid(p);
    if (packetPid(p) !== audioPid) continue;
    const pts = packetPts(p);
    if (pts !== null) { out.push(pts); if (out.length >= limit) break; }
  }
  return out;
}
function tsHasAv(buf) {
  let v = false, a = false;
  for (const p of tsPackets(buf)) {
    const sid = packetSid(p);
    if (sid === null) continue;
    if (sid >= 0xe0 && sid <= 0xef) v = true;
    if (sid >= 0xc0 && sid <= 0xdf) a = true;
    if (v && a) break;
  }
  return { v, a };
}
// With huBuf === null there is no Hungarian audio to transplant: the
// variant's own audio packets are dropped instead (video-only tail
// segment). English audio is never substituted for missing Hungarian.
function remuxSegment(variantBuf, huBuf) {
  const vPk = tsPackets(variantBuf);
  const hPk = huBuf ? tsPackets(huBuf) : [];
  let vAudio = null, hAudio = null;
  for (const p of vPk) { const s = packetSid(p); if (s !== null && s >= 0xc0 && s <= 0xdf) { vAudio = packetPid(p); break; } }
  for (const p of hPk) { const s = packetSid(p); if (s !== null && s >= 0xc0 && s <= 0xdf) { hAudio = packetPid(p); break; } }
  if (vAudio === null || (huBuf && hAudio === null)) throw new Error('remux-audio-pid-not-found');
  const groups = [];
  for (const p of hPk) {
    if (packetPid(p) !== hAudio) continue;
    if ((p[1] & 0x40) || groups.length === 0) groups.push([]);
    groups[groups.length - 1].push(p);
  }
  const out = [];
  const cc = new Map();
  const emit = (src, remapPid) => {
    const p = Buffer.from(src);
    const pid = remapPid !== undefined ? remapPid : packetPid(p);
    if (remapPid !== undefined) {
      p[1] = (p[1] & 0xe0) | ((remapPid >> 8) & 0x1f);
      p[2] = remapPid & 0xff;
      const afc = (p[3] >> 4) & 3;
      if (afc === 3 && p[4] >= 1) p[5] = p[5] & ~0x10; // strip PCR flag, keep adaptation field as stuffing
    }
    const afc = (p[3] >> 4) & 3;
    if (afc & 1) {
      const c = (cc.get(pid) || 0) & 15;
      p[3] = (p[3] & 0xf0) | c;
      cc.set(pid, c + 1);
    }
    out.push(p);
  };
  let gi = 0;
  const flushHu = () => { if (gi < groups.length) { for (const hp of groups[gi]) emit(hp, vAudio); gi++; } };
  for (const p of vPk) {
    if (packetPid(p) === vAudio) {
      if ((p[1] & 0x40)) flushHu();
      continue;
    }
    emit(p);
  }
  while (gi < groups.length) flushHu();
  return Buffer.concat(out);
}
function validateRemuxedSegment(buf, huBuf) {
  const pk = tsPackets(buf);
  if (!pk.length) return false;
  let syncOk = 0;
  const pcrPids = new Set();
  const ccNext = new Map();
  for (const p of pk) {
    syncOk++;
    const pid = packetPid(p);
    const afc = (p[3] >> 4) & 3;
    if (afc === 3 && p[4] >= 1 && (p[5] & 0x10)) pcrPids.add(pid);
    if (afc & 1) {
      const c = p[3] & 15;
      const exp = ccNext.get(pid);
      if (exp !== undefined && c !== exp) return false;
      ccNext.set(pid, (c + 1) & 15);
    }
  }
  if (syncOk !== Math.floor(buf.length / 188)) return false;
  if (pcrPids.size !== 1) return false;
  if (!huBuf) {
    // Video-only tail segment: video PES present, no audio PES retained.
    const av = tsHasAv(buf);
    return av.v && !av.a && tsAudioPts(buf).length === 0;
  }
  const a = tsAudioPts(buf), b = tsAudioPts(huBuf);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// --- Scored audio-language classification ---------------------------------
// Segment 0 of every variant/rendition starts at the same presentation
// origin (the first audio PTS is identical across all three in every
// verified episode), so PES index i is the corresponding timestamp in
// each list. Later segments are NOT used: rendition segment boundaries
// drift apart, so index correspondence there compares unrelated times.
//
// Scoring is by exact PTS equality plus a winning margin, deliberately
// with no tolerance window: in E02/E04/S27 the HU and EN rendition grids
// differ by only 15–76 ticks (<1ms) at most samples, so any tolerance
// >=1ms would make the Hungarian track score as well as the English one
// and destroy discrimination. Deviating PES (e.g. S28E05's third PES,
// ~6269 ticks / 70ms from English; E01/E05 later PES, ~2090 ticks) do
// not veto classification — they simply do not score — which is how
// small deviations are tolerated without treating tracks as identical.
//
// Thresholds (validated against the six live episodes, segment-0 exact
// scores HU/EN): a winner needs >=3 exact matches and a margin of >=2
// over the loser, over at least 3 common corresponding pairs.
//  - S28E01 EN 3 vs HU 1 (margin 2) -> remux (works on LG today)
//  - S28E02 EN 7 vs HU 1 -> remux (works today)
//  - S28E03 HU 7 vs EN 1 -> muxed-hu (works today)
//  - S28E04 EN 7 vs HU 1 -> remux (works today)
//  - S28E05 EN 3 vs HU 1 (margin 2) -> remux (the fixed case; the
//    loser's single exact match is the common first PTS at index 0,
//    shared by all renditions, so the margin counts the discriminating
//    PES: EN matches at indices 1 and 3, HU at none beyond index 0)
//  - S27E01 EN 7 vs HU 1 -> EN verdict, but held to fallback by the
//    segment-alignment rules in prepareStreamRuby (see below).
// Ties, near-ties (margin <2) and <3 common pairs are ambiguous or
// insufficient evidence and never classify. Segment 0 carries 7–10
// usable PES per rendition in the verified encodes (cap 32 above), so
// >=8 are sampled whenever the encode provides them.
const PTS_MIN_SAMPLES = 3;
const PTS_WIN_EXACT_MIN = 3;
const PTS_WIN_MARGIN = 2;
const PTS_NEAR_TICKS = 900; // 10ms at 90kHz; diagnostic only, never decisive
function ptsScore(vPts, rPts, n) {
  let exact = 0, near = 0;
  for (let i = 0; i < n; i++) {
    if (vPts[i] === rPts[i]) exact++;
    else if (Math.abs(vPts[i] - rPts[i]) <= PTS_NEAR_TICKS) near++;
  }
  return { exact, near };
}
function classifyAudioPts(vPts, hPts, ePts) {
  if (!Array.isArray(vPts) || !Array.isArray(hPts) || !Array.isArray(ePts)) return null;
  const n = Math.min(vPts.length, hPts.length, ePts.length);
  if (n < PTS_MIN_SAMPLES) return null;
  const hs = ptsScore(vPts, hPts, n);
  const es = ptsScore(vPts, ePts, n);
  if (hs.exact >= PTS_WIN_EXACT_MIN && hs.exact - es.exact >= PTS_WIN_MARGIN) return 'hu';
  if (es.exact >= PTS_WIN_EXACT_MIN && es.exact - hs.exact >= PTS_WIN_MARGIN) return 'en';
  return null;
}

// Segment-count alignment for remux. A one-segment Hungarian shortfall
// is tolerated only when the variant's final segment is a genuine tail
// segment carrying at least 0.5s of programme (S28E05: final EXTINF
// 1.031s, no Hungarian counterpart — the tail-truncation shape this
// allowance exists for). Sub-0.5s final entries (S27E01: 0.05s) mark a
// differently-segmented rendition family, not a tail truncation, and
// keep the legacy fallback; this guard is what preserves S27 behaviour.
const TAIL_MIN_DURATION_S = 0.5;
function finalSegmentTailAllowance(playlistText) {
  const durs = [...String(playlistText || '').matchAll(/#EXTINF:([\d.]+)/g)].map((m) => parseFloat(m[1]));
  if (!durs.length) return false;
  return durs[durs.length - 1] >= TAIL_MIN_DURATION_S;
}

// StreamRuby segment URIs carry their sequence number (seg-<n>-…).
// When both playlists use that shape, Hungarian segment i must carry
// the same number as variant segment i; a missing middle segment
// shifts every later number and is rejected here. The numbers are used
// only as a structural alignment check — never to infer language. When
// the shape is absent the check is unverifiable and passes, leaving
// the segment-count rules above to govern.
function segmentSequenceNumber(uri) {
  const base = String(uri || '').split(/[?#]/)[0].split('/').pop() || '';
  const m = base.match(/^seg-(\d+)(?:-|$)/);
  return m ? parseInt(m[1], 10) : null;
}
function segmentSequenceAligned(variantSegs, huSegs) {
  const vn = variantSegs.map(segmentSequenceNumber);
  const hn = huSegs.map(segmentSequenceNumber);
  if (vn.some((x) => x === null) || hn.some((x) => x === null)) return true;
  for (let i = 0; i < hn.length; i++) if (hn[i] !== vn[i]) return false;
  return true;
}

// --- Proxy sessions (server-side; signed URLs never leave the server) ---
const rubySessions = new Map();
function pruneRubySessions() {
  const now = Date.now();
  for (const [k, s] of rubySessions) if (now - s.created > 2 * 60 * 60 * 1000) rubySessions.delete(k);
  // Phase 9 (soak): prune runs before insert, so bound at >=cap to
  // never exceed 100 sessions (previously stabilized at 101).
  while (rubySessions.size >= 100) rubySessions.delete(rubySessions.keys().next().value);
}
function registerRubySession(session) {
  pruneRubySessions();
  const sid = cryptoRandomHex(6);
  rubySessions.set(sid, { ...session, headers: { ...RUBY_HEADERS }, created: Date.now() });
  return sid;
}
function cryptoRandomHex(bytes) {
  return require('node:crypto').randomBytes(bytes).toString('hex');
}
function resolveProxyBase(hostUrl) {
  const clean = (v) => String(v || '').trim().replace(/\/+$/, '');
  return clean(hostUrl) || clean(process.env.EXTERNAL_PROXY_URL) || clean(process.env.HOST_URL) || '';
}
async function handleRubyProxy(req, res) {
  const u = new URL(req.url, 'http://x');
  const pm = u.pathname.match(/^\/proxy-ruby\/([0-9a-f]+)\.m3u8$/);
  const sm = u.pathname.match(/^\/proxy-ruby-seg\/([0-9a-f]+)\/(\d+)$/);
  if (!pm && !sm) return false;
  const sendText = (code, text) => {
    // Phase 10 (D2): never write after the client is gone.
    if (res.writableEnded || res.destroyed) return;
    try {
      res.writeHead(code, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end(text);
    } catch {}
  };
  if (pm) {
    const sess = rubySessions.get(pm[1]);
    if (!sess || Date.now() - sess.created > 2 * 60 * 60 * 1000) { sendText(410, 'diag session expired - refresh stream list'); return true; }
    sess.created = Date.now();
    rubySessions.delete(pm[1]); rubySessions.set(pm[1], sess);
    const ctrl = new AbortController();
    res.on('close', () => { try { ctrl.abort(); } catch {} });
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const up = await safeFetchText(sess.variantUrl, { method, headers: sess.headers, signal: ctrl.signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 }).catch(() => null);
    if (!up || (up.status !== 200 && up.status !== 206)) { sendText(502, 'upstream playlist failed - refresh stream list'); return true; }
    if (method === 'HEAD') {
      const oh = { 'Content-Type': up.headers.get('content-type') || 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' };
      if (up.headers.get('content-length')) oh['Content-Length'] = up.headers.get('content-length');
      res.writeHead(up.status, oh); res.end(); return true;
    }
    const body = await up.text();
    const rewritten = body.split(/\r?\n/).map((line) => {
      if (line && !line.startsWith('#')) {
        const idx = sess.variantSegs.indexOf(line.trim());
        if (idx >= 0) return `/proxy-ruby-seg/${pm[1]}/${idx}`;
      }
      if (/^#(EXT-X-MAP|EXT-X-KEY)/.test(line)) {
        // Never leak a signed upstream URI from playlist tags.
        return line.replace(/URI="[^"]+"/, 'URI=""');
      }
      return line;
    }).join('\n');
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    res.end(rewritten);
    return true;
  }
  const sess = rubySessions.get(sm[1]);
  const n = Number(sm[2]);
  const vRel = sess && sess.variantSegs[n];
  const hRel = sess && sess.mode === 'remux' ? sess.huSegs[n] : null;
  // Missing final Hungarian segment (remux classified with a one-segment
  // Hungarian shortfall): serve the variant segment video-only — its
  // audio is dropped, never replaced with English audio.
  const huTailMissing = !!sess && sess.mode === 'remux' && !hRel && !!vRel &&
    Array.isArray(sess.huSegs) && n === sess.huSegs.length &&
    sess.variantSegs.length === sess.huSegs.length + 1;
  if (!sess || !vRel || (sess.mode === 'remux' && !hRel && !huTailMissing) || Date.now() - sess.created > 2 * 60 * 60 * 1000) {
    sendText(410, 'diag session expired - refresh stream list'); return true;
  }
  sess.created = Date.now();
  rubySessions.delete(sm[1]); rubySessions.set(sm[1], sess);
  const ctrl = new AbortController();
  res.on('close', () => { try { ctrl.abort(); } catch {} });
  req.on('aborted', () => { try { ctrl.abort(); } catch {} });
  const vUrl = new URL(vRel, sess.variantUrl).href;
  try {
    let out;
    let upstreamType = null;
    if (sess.mode === 'remux') {
      if (huTailMissing) {
        const vr = await safeFetchBytes(vUrl, { headers: sess.headers, signal: ctrl.signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 16 * 1024 * 1024 });
        if (vr.status !== 200) throw new Error(`upstream-${vr.status}`);
        const vBuf = Buffer.from(await vr.arrayBuffer());
        out = remuxSegment(vBuf, null);
        if (!validateRemuxedSegment(out, null)) throw new Error('remux-validation-failed');
      } else {
        const hUrl = new URL(hRel, sess.huUrl).href;
        const [vr, hr] = await Promise.all([
          safeFetchBytes(vUrl, { headers: sess.headers, signal: ctrl.signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 16 * 1024 * 1024 }),
          safeFetchBytes(hUrl, { headers: sess.headers, signal: ctrl.signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 16 * 1024 * 1024 })
        ]);
        if (vr.status !== 200 || hr.status !== 200) throw new Error(`upstream-${vr.status}/${hr.status}`);
        const vBuf = Buffer.from(await vr.arrayBuffer());
        const hBuf = Buffer.from(await hr.arrayBuffer());
        out = remuxSegment(vBuf, hBuf);
        if (!validateRemuxedSegment(out, hBuf)) throw new Error('remux-validation-failed');
      }
    } else {
      // muxed-hu passthrough: stream segment without buffering it whole.
      // Phase 11G: URL+DNS validated via the shared fetcher before the
      // streaming fetch (streaming preserved; fetch re-resolves — the
      // documented residual, unlike the pinned buffered paths above).
      await getSafeFetcher().validateUrlAndDns(vUrl, { signal: ctrl.signal });
      const hh = { ...sess.headers };
      if (req.headers.range) hh.Range = req.headers.range;
      const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
      const up = await fetch(vUrl, { method, headers: hh, signal: combineSignal(ctrl.signal, FETCH_TIMEOUT_MS) });
      if (up.status !== 200 && up.status !== 206) { sendText(502, 'upstream segment failed'); return true; }
      const outH = { 'Cache-Control': 'no-store' };
      const ct = up.headers.get('content-type'); if (ct) outH['Content-Type'] = ct;
      const cl = up.headers.get('content-length'); if (cl) outH['Content-Length'] = cl;
      const cr = up.headers.get('content-range'); if (cr) outH['Content-Range'] = cr;
      const ar = up.headers.get('accept-ranges'); if (ar) outH['Accept-Ranges'] = ar;
      res.writeHead(up.status, outH);
      if (method === 'HEAD' || !up.body) { res.end(); return true; }
      const nodeStream = Readable.fromWeb(up.body);
      nodeStream.on('error', () => { try { res.destroy(); } catch {} });
      // Phase 10 (D2): downstream disconnect destroys the upstream
      // stream explicitly (ctrl.abort above also cancels the fetch).
      res.once('close', () => { try { nodeStream.destroy(); } catch {} });
      nodeStream.pipe(res);
      return true;
    }
    // remux mode: Range slicing over the remuxed segment buffer.
    const range = req.headers.range;
    let start = 0, end = out.length - 1, partial = false;
    if (range) {
      const rm = String(range).match(/^bytes=(\d*)-(\d*)$/);
      if (rm) {
        partial = true;
        if (rm[1] === '' && rm[2] !== '') start = Math.max(0, out.length - parseInt(rm[2], 10));
        else { start = parseInt(rm[1], 10); if (rm[2] !== '') end = Math.min(out.length - 1, parseInt(rm[2], 10)); }
      }
    }
    if (start > end || start >= out.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${out.length}`, 'Cache-Control': 'no-store' });
      res.end(); return true;
    }
    const sliceBuf = partial ? out.subarray(start, end + 1) : out;
    const outH = {
      'Content-Type': upstreamType || 'video/MP2T',
      'Content-Length': String(sliceBuf.length),
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes'
    };
    if (partial) outH['Content-Range'] = `bytes ${start}-${end}/${out.length}`;
    res.writeHead(partial ? 206 : 200, outH);
    if (req.method === 'HEAD') { res.end(); return true; }
    res.end(sliceBuf);
    return true;
  } catch (e) {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) sendText(502, 'upstream segment failed');
    return true;
  }
}

// Phase 11G: all StreamRuby resolution fetches go through the pinned
// safeFetch boundary (validated+pinned DNS, manual redirects, byte
// caps). The fixed (UA, Accept-Language) mint pair is preserved —
// safeFetch only strips Authorization/Cookie/IP-identity/Host.
// PTS classification and remux decisions below are unchanged.
async function rubyFetchText(url, signal) {
  const r = await safeFetchText(url, { headers: RUBY_HEADERS, signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 });
  return { status: r.status, finalUrl: r.url, text: await r.text() };
}
async function rubyFetchSeg0(playlistUrl, signal) {
  const r = await safeFetchText(playlistUrl, { headers: RUBY_HEADERS, signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 });
  const text = await r.text();
  const segs = text.split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
  if (!segs[0]) throw new Error('no-segments');
  const sr = await safeFetchBytes(new URL(segs[0], playlistUrl).href, { headers: RUBY_HEADERS, signal, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: 16 * 1024 * 1024 });
  return { status: sr.status, buf: Buffer.from(await sr.arrayBuffer()), playlistText: text, segs };
}

/**
 * Fresh StreamRuby resolution. Returns one of:
 *  { mode:'muxed-hu', masterUrl, variantUrl, variantSegs, height, pageTitle, refUrl }
 *  { mode:'remux',    masterUrl, variantUrl, variantSegs, huUrl, huSegs, height, pageTitle, refUrl }
 *  { mode:'fallback', masterUrl, height, pageTitle, refUrl }
 * or null when no master playlist could be obtained at all.
 * Never throws.
 */
async function prepareStreamRuby(embedUrl, signal) {
  try {
    const url = String(embedUrl || '').trim();
    if (!url) return null;
    let page = await rubyFetchText(url, signal);
    let refUrl = page.finalUrl || url;
    let masterUrl = (page.text.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i) || [])[0];
    if (!masterUrl) {
      try {
        const code = new URL(refUrl).pathname.replace(/^\/+/, '').replace(/\.html$/i, '').replace(/^embed-/, '');
        if (code) {
          const embedPageUrl = `${new URL(refUrl).origin}/embed-${code}.html`;
          const ep = await rubyFetchText(embedPageUrl, signal);
          const m2 = (ep.text.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i) || [])[0];
          if (m2) { masterUrl = m2; page = ep; refUrl = ep.finalUrl || embedPageUrl; }
        }
      } catch {}
    }
    if (!masterUrl) return null;
    const pageTitle = (page.text.match(/<title>([^<]+)<\/title>/i) || [])[1] || '';
    const mr = await rubyFetchText(masterUrl, signal);
    if (mr.status !== 200) return { mode: 'fallback', masterUrl, height: 0, pageTitle, refUrl };
    const { variants, renditions } = parseMasterPlaylists(mr.text);
    if (!variants.length) return { mode: 'fallback', masterUrl, height: 0, pageTitle, refUrl };
    const top = [...variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
    const base = { masterUrl, height: top.height || 0, pageTitle, refUrl };
    if (!renditions.hu || !renditions.en) return { mode: 'fallback', ...base };
    const variantUrl = new URL(top.uri, masterUrl).href;
    const huUrl = new URL(renditions.hu.uri, masterUrl).href;
    const enUrl = new URL(renditions.en.uri, masterUrl).href;
    // Phase 9 (C-F4): a seg0 fetch failure must degrade to the honest
    // master fallback, not lose the stream entirely via the outer catch.
    let vseg, hseg, eseg;
    try {
      [vseg, hseg, eseg] = await Promise.all([
        rubyFetchSeg0(variantUrl, signal),
        rubyFetchSeg0(huUrl, signal),
        rubyFetchSeg0(enUrl, signal)
      ]);
    } catch {
      if (signal && signal.aborted) return null;
      return { mode: 'fallback', ...base };
    }
    const av = tsHasAv(vseg.buf);
    if (!av.v || !av.a) return { mode: 'fallback', ...base };
    const vPts = tsAudioPts(vseg.buf);
    const hPts = tsAudioPts(hseg.buf);
    const ePts = tsAudioPts(eseg.buf);
    const verdict = classifyAudioPts(vPts, hPts, ePts);
    if (verdict === 'hu') {
      return { mode: 'muxed-hu', ...base, variantUrl, variantSegs: vseg.segs };
    }
    if (verdict === 'en') {
      const vCount = vseg.segs.length;
      const hCount = hseg.segs.length;
      const countOk = vCount > 0 && (hCount === vCount ||
        (hCount === vCount - 1 && finalSegmentTailAllowance(vseg.playlistText)));
      if (countOk && segmentSequenceAligned(vseg.segs, hseg.segs)) {
        try {
          const remux0 = remuxSegment(vseg.buf, hseg.buf);
          if (validateRemuxedSegment(remux0, hseg.buf)) {
            return { mode: 'remux', ...base, variantUrl, variantSegs: vseg.segs, huUrl, huSegs: hseg.segs };
          }
        } catch {}
      }
    }
    return { mode: 'fallback', ...base };
  } catch {
    return null;
  }
}

module.exports = {
  RUBY_UA,
  RUBY_HEADERS,
  parseMasterPlaylists,
  tsAudioPts,
  tsHasAv,
  remuxSegment,
  validateRemuxedSegment,
  classifyAudioPts,
  segmentSequenceAligned,
  finalSegmentTailAllowance,
  registerRubySession,
  handleRubyProxy,
  resolveProxyBase,
  prepareStreamRuby,
  _sessions: rubySessions
};
