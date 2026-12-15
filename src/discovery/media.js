'use strict';
/**
 * Phase 11 discovery: media validation engine (Stages 1-3 offline;
 * Stage 4/5 recorded as not-tested unless real evidence supplied).
 * Reuses exported helpers: crypto_decoders.parseHlsHeight /
 * parseMediaPlaylistStrict / sumExtinf / extinfDrift,
 * streamruby.parseMasterPlaylists (variants only — rendition HU
 * classification here is STRICTER than streamruby's: NAME="magyar"
 * without LANGUAGE is never audio proof, and SUBTITLES renditions
 * never count as audio).
 * Ceiling without ffprobe (absent, verified): well-formed playlist /
 * manifest text + container signatures — never decode claims.
 */
const { parseHlsHeight, parseMediaPlaylistStrict, sumExtinf, extinfDrift } = require('../utils/crypto_decoders');
const { expiryShape } = require('./canonical');
const net = require('node:net');
const { isProhibitedIp } = require('../utils/safeFetch');

/**
 * Phase 11H (Agent F #6/#7): a manifest ref is unsafe when it is not a
 * plain http(s) reference, or an absolute URL to a prohibited literal
 * IP. Relative refs are same-origin by construction (the manifest's own
 * origin, validated at fetch time by safeFetch) and are not flagged.
 * Returns a problem id or null. Values are never echoed into problems.
 */
function unsafeMediaRef(ref) {
  const r = String(ref || '').trim();
  if (!r) return null;
  const clean = r.replace(/\$\w+\$/g, '');
  if (/^(data|javascript|vbscript|file):/i.test(clean)) return 'unsafe-ref-scheme';
  let u;
  try { u = new URL(clean, 'https://placeholder.invalid/'); } catch { return 'unsafe-ref-unparseable'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'unsafe-ref-scheme';
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(h) && isProhibitedIp(h)) return 'unsafe-ref-prohibited-ip';
  return null;
}

const HU_TAGS = new Set(['hu', 'hun', 'magyar', 'hungarian']);
const EN_TAGS = new Set(['en', 'eng', 'english']);

function classifyLangTag(tag) {
  const t = String(tag || '').trim().toLowerCase().split(/[-_]/)[0];
  if (HU_TAGS.has(t)) return 'hu';
  if (EN_TAGS.has(t)) return 'en';
  return t ? 'other' : 'unknown';
}

function attr(line, name) {
  const m = line.match(new RegExp(`${name}="([^"]*)"`)) || line.match(new RegExp(`${name}=([^,\\s]+)`));
  return m ? m[1] : '';
}

function parseHlsFull(text) {
  const body = String(text || '');
  const lines = body.split(/\r?\n/);
  const first = lines.find(l => l.trim() !== '');
  const hasHeader = !!first && first.trim() === '#EXTM3U';
  const variants = [];
  const renditions = []; // {type, language, langClass, name, groupId, uri, isDefault, autoselect}
  let hasMap = false, mapUri = '', keyUri = '';
  let streamInfCount = 0, extinfCount = 0;
  const segExts = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      streamInfCount++;
      const res = line.match(/RESOLUTION=(\d+)x(\d+)/i);
      const uriLine = (lines[i + 1] || '').trim();
      variants.push({
        width: res ? Number(res[1]) : 0, height: res ? Number(res[2]) : 0,
        bandwidth: Number(attr(line, 'BANDWIDTH')) || 0,
        codecs: attr(line, 'CODECS'), audioGroup: attr(line, 'AUDIO'),
        uri: uriLine && !uriLine.startsWith('#') ? uriLine : '',
      });
      if (uriLine && !uriLine.startsWith('#')) i++;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const type = (attr(line, 'TYPE') || '').toUpperCase();
      const language = attr(line, 'LANGUAGE');
      renditions.push({
        type, language, langClass: classifyLangTag(language),
        name: attr(line, 'NAME'), groupId: attr(line, 'GROUP-ID'),
        uri: attr(line, 'URI'),
        isDefault: /DEFAULT=YES/i.test(line), autoselect: /AUTOSELECT=YES/i.test(line),
      });
    } else if (line.startsWith('#EXT-X-MAP:')) {
      hasMap = true; mapUri = attr(line, 'URI');
    } else if (line.startsWith('#EXT-X-KEY:')) {
      if (!keyUri) keyUri = attr(line, 'URI');
    } else if (line.startsWith('#EXTINF:')) {
      extinfCount++;
    } else if (line && !line.startsWith('#')) {
      const ext = (line.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1];
      if (ext) segExts.add(ext.toLowerCase());
    }
  }
  const isMaster = streamInfCount > 0;
  const isMedia = extinfCount > 0 && streamInfCount === 0;
  const segTypes = [...segExts].filter(e => ['ts', 'm4s', 'mp4', 'aac', 'vtt', 'cmfv', 'cmfa'].includes(e));
  const format = hasMap || segTypes.includes('m4s') ? 'hls-fmp4' : (segTypes.includes('ts') ? 'hls-ts' : null);
  return {
    hasHeader, isMaster, isMedia, variants, renditions,
    maxHeightDeclared: parseHlsHeight(body),
    extinf: sumExtinf(body),
    strictMedia: isMedia ? parseMediaPlaylistStrict(body) : null,
    hasMap, mapUri, keyUri, streamInfCount, segmentExtCount: extinfCount,
    segmentExts: segTypes, suspectedFormat: format,
    // Hungarian AUDIO evidence (rendition tier at most; PTS/inband need segment bytes elsewhere)
    audioHu: renditions.filter(r => r.type === 'AUDIO' && r.langClass === 'hu'),
    audioEn: renditions.filter(r => r.type === 'AUDIO' && r.langClass === 'en'),
    subtitleHu: renditions.filter(r => r.type === 'SUBTITLES' && r.langClass === 'hu'),
    // NAME-only magyar (no LANGUAGE hu) — explicitly NOT proof
    nameOnlyMagyar: renditions.filter(r => r.type === 'AUDIO' && r.langClass === 'unknown' && /magyar|hungarian/i.test(r.name)),
  };
}

/** Stage 2 (media text) + Stage 3 (Hungarian audio) verdict for an HLS body. */
function validateHls(text) {
  const p = parseHlsFull(text);
  const problems = [];
  if (!p.hasHeader) problems.push('missing-#EXTM3U');
  if (!p.isMaster && !p.isMedia) problems.push('neither-master-nor-media-playlist');
  if (p.isMedia && !p.strictMedia) problems.push('media-playlist-not-strict-vod');
  if (p.isMaster && !p.variants.some(v => v.uri)) problems.push('master-without-variant-uri');
  // Phase 11H: master/media confusion is a tested verdict, not silent
  // tolerance — a body with both STREAM-INF variants and EXTINF
  // segments is neither a clean master nor a clean media playlist.
  if (p.streamInfCount > 0 && p.segmentExtCount > 0) problems.push('mixed-master-media-playlist');
  if (p.isMaster && p.variants.some(v => !v.uri)) problems.push('variant-without-uri');
  // Unsafe external refs (MEDIA/MAP/KEY/variant URIs) — classification
  // only; nothing is fetched here. A future fetcher must not follow these.
  {
    const refs = [
      ...p.renditions.map(r => r.uri), p.mapUri, p.keyUri,
      ...p.variants.map(v => v.uri),
    ];
    const bad = new Set();
    for (const r of refs) { const b = unsafeMediaRef(r); if (b) bad.add(b); }
    for (const b of bad) problems.push(`unsafe-hls-ref:${b}`);
  }
  const verdict = problems.length ? 'invalid' : (p.isMaster || p.isMedia ? 'plausible-playlist' : 'invalid');
  return {
    stage2: verdict, problems, parsed: p,
    mediaEvidence: verdict === 'plausible-playlist' ? ['playlist-text'] : [],
    hu: {
      // rendition tier only when an AUDIO rendition carries LANGUAGE hu/hun.
      evidence: p.audioHu.length ? 'rendition' : 'none',
      subtitleHuOnly: !!p.subtitleHu.length && !p.audioHu.length,
      nameOnlyMagyar: !!p.nameOnlyMagyar.length,
      note: 'LANGUAGE on AUDIO rendition = rendition tier at most; subtitle/name-only never proves dubbing. PTS/inband need segment analysis (streamruby).',
    },
    decodeVerified: false, // no ffprobe — never claimed
  };
}

function validateDash(text) {
  const body = String(text || '');
  const problems = [];
  if (!/<MPD[\s>]/i.test(body)) problems.push('no-MPD-element');
  const adaptationSets = [...body.matchAll(/<AdaptationSet\b([^>]*)>/gi)].map(m => m[1]);
  const representations = [...body.matchAll(/<Representation\b([^>]*)>/gi)].map(m => m[1]);
  const videoSets = adaptationSets.filter(a => /video\//i.test(a) || /contentType="video"/i.test(a));
  const audioSets = adaptationSets.filter(a => /audio\//i.test(a) || /contentType="audio"/i.test(a));
  const langs = adaptationSets.map(a => (a.match(/(?:^|\s)lang="?([^"\s>]+)"?/i) || [])[1] || '');
  const hasSegmentTemplate = /<SegmentTemplate\b/i.test(body);
  const hasSegmentList = /<SegmentList\b/i.test(body);
  if (!/<MPD[\s>]/i.test(body)) return { stage2: 'invalid', problems, representations: 0 };
  if (!representations.length) problems.push('no-Representation');
  // Phase 11H: unsafe DASH refs (BaseURL / SegmentTemplate /
  // SegmentURL / XLink) are flagged, never fetched. Template variables
  // ($Number$ etc.) are stripped before the check.
  {
    const refs = [];
    for (const m of body.matchAll(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/gi)) refs.push(m[1]);
    for (const m of body.matchAll(/<SegmentTemplate\b[^>]*\bmedia="([^"]*)"/gi)) refs.push(m[1]);
    for (const m of body.matchAll(/<SegmentURL\b[^>]*\bmedia="([^"]*)"/gi)) refs.push(m[1]);
    for (const m of body.matchAll(/xlink:href="([^"]*)"/gi)) refs.push(m[1]);
    const bad = new Set();
    for (const r of refs) { const b = unsafeMediaRef(r); if (b) bad.add(b); }
    for (const b of bad) problems.push(`unsafe-dash-ref:${b}`);
  }
  // Phase 11H: HU rendition requires lang=hu ON an audio AdaptationSet
  // (previously any set's lang + any audio set sufficed — over-claim).
  const audioSetLangs = adaptationSets
    .filter(a => /audio\//i.test(a) || /contentType="audio"/i.test(a))
    .map(a => (a.match(/(?:^|\s)lang="?([^"\s>]+)"?/i) || [])[1] || '');
  return {
    stage2: problems.length ? 'invalid' : 'plausible-dash-manifest',
    problems,
    adaptationSets: adaptationSets.length, representations: representations.length,
    videoAdaptationSets: videoSets.length, audioAdaptationSets: audioSets.length,
    segmentTemplate: hasSegmentTemplate, segmentList: hasSegmentList,
    hu: {
      evidence: audioSetLangs.some(l => classifyLangTag(l) === 'hu') ? 'rendition' : 'none',
      languagesDeclared: langs.filter(Boolean),
      note: 'AdaptationSet lang on audio sets = rendition tier at most.',
    },
    decodeVerified: false,
  };
}

/** MP4 signature check on a bounded byte sample (ftyp at offset 4). */
function validateMp4Sample(buf) {
  if (!buf || buf.length < 12) return { stage2: 'insufficient-bytes', problems: ['sample-too-small'] };
  const brand = buf.subarray(4, 8).toString('ascii');
  const isFtyp = brand === 'ftyp';
  const isMp4Family = isFtyp || ['styp'].includes(brand);
  // .m4s init segments contain styp/ftyp too — presence proves container family, not full file
  return {
    stage2: isMp4Family ? 'mp4-family-signature' : 'invalid',
    problems: isMp4Family ? [] : [`unexpected-brand:${brand}`],
    brand,
    // Phase 11H: styp is the segment-init brand — an init segment must
    // never be promoted to a full MP4 file on signature alone.
    note: brand === 'styp' ? 'segment-init signature (styp): proves container family of an init segment, not a complete file' : null,
    audioVideoEvidence: 'none — signature only; tracks need box parse/ffprobe (unavailable)',
    decodeVerified: false,
  };
}

/** TS sync evidence on a bounded sample (188-byte packets). */
function validateTsSample(buf) {
  if (!buf || buf.length < 188) return { stage2: 'insufficient-bytes', problems: ['sample-too-small'] };
  let sync = 0, packets = 0;
  for (let i = 0; i + 188 <= buf.length; i += 188) { packets++; if (buf[i] === 0x47) sync++; }
  const ok = packets > 0 && sync === packets;
  return { stage2: ok ? 'ts-sync-ok' : 'invalid', problems: ok ? [] : [`sync:${sync}/${packets}`], packets, decodeVerified: false };
}

/**
 * Combined Stage1-3 candidate verdict. Inputs are shapes/metadata only
 * (signed URL values must already be redacted by caller if persisted).
 * stages.stage4Playback / stage5Lg are ALWAYS not-tested here.
 */
function validateMediaCandidate({ url = '', contentType = '', bodyText = null, bodyBytes = null } = {}) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  const exp = expiryShape(url);
  const lower = String(url).toLowerCase().split(/[?#]/)[0];
  const stage1 = { urlShape: url ? 'present' : 'missing', expiry: exp, contentType: ct || null };
  let result = null, kind = 'unknown';
  if (bodyText !== null && bodyText !== undefined) {
    const t = String(bodyText).trimStart();
    if (t.startsWith('#EXTM3U') || /\.m3u8$/i.test(lower) || ct.includes('mpegurl')) { kind = 'hls'; result = validateHls(bodyText); }
    else if (t.startsWith('<?xml') || t.includes('<MPD') || /\.mpd$/i.test(lower)) { kind = 'dash'; result = validateDash(bodyText); }
  }
  if (!result && bodyBytes) {
    // PNG-wrapped TS (Minochinos): sync at offset 70 after PNG prefix — recorded, not stripped here
    const pngWrappedTs = bodyBytes.length > 70 && bodyBytes[0] === 0x89 && bodyBytes.subarray(70, 71)[0] === 0x47;
    if (pngWrappedTs) { kind = 'hls-ts-png-wrapped'; result = { stage2: 'png-wrapped-ts', problems: [], note: '70-byte PNG prefix before TS sync (Minochinos pattern); needs strip proxy', hu: { evidence: 'none' }, decodeVerified: false }; }
    else if (/\.mp4$/i.test(lower) || ct.includes('video/mp4')) { kind = 'mp4'; result = validateMp4Sample(bodyBytes); }
    else if (/\.ts$/i.test(lower)) { kind = 'ts'; result = validateTsSample(bodyBytes); }
  }
  if (!result && bodyText !== null && /\.m3u8$/i.test(lower)) { kind = 'hls'; result = validateHls(bodyText); }
  return {
    kind,
    stage1,
    stage2: result ? result.stage2 : 'not-evaluated (no body sample supplied)',
    problems: result ? (result.problems || []) : [],
    hu: result && result.hu ? result.hu : { evidence: 'none', note: 'no manifest/rendition evidence evaluated' },
    detail: result || null,
    stage4Playback: 'not-tested',
    stage5Lg: 'not-tested — automatic validation never equals LG playback',
    ffprobeAvailable: false,
  };
}

module.exports = { classifyLangTag, parseHlsFull, validateHls, validateDash, validateMp4Sample, validateTsSample, validateMediaCandidate, unsafeMediaRef, HU_TAGS };
