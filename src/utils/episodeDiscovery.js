'use strict';

/**
 * Shared episode-discovery primitives (Phase 12).
 *
 * One evidence model for the title-pattern scrapers (videa.hu and its
 * consumers indavideo/mesefilm/videakid, plus sorozatok.net), so episode
 * numbering conventions are parsed once instead of per-scraper regex
 * drift. Site-specific parsers (Sorozat.cc Livewire rows, NetMozi loaders,
 * MédiaKlikk lists) keep their own markup handling and only share the
 * row-normalization / confidence vocabulary here.
 *
 * Evidence levels (never promoted silently):
 *   'se'           explicit SxxExx / plausible NxM in the text
 *   'labelled'     explicit season ("N. évad" / "Season N") combined with
 *                  a labelled episode ("M. rész" / "Episode M"), or a
 *                  labelled episode with matching season context
 *   'episode-only' labelled episode number, no season evidence
 *   'season-only'  explicit season, no episode evidence
 *   'none'         no usable numbering evidence
 *
 * Confidence in a match result mirrors the evidence: explicit numbering
 * is 'explicit', a matching episode title alone is 'title', and unknown
 * stays 'none'. A title match never overrides contradicting numbering.
 */

function normalizeEpisodeText(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SEASON_RE = /(?:^|[^0-9])(\d+)\s*\.?\s*(?:[eé]vad)/i;
const SEASON_WORD_RE = /\bseason\s*(\d+)\b/i;
const EPISODE_RE = /(?:^|[^0-9])(\d+)\s*\.?\s*(?:r[eé]sz|fejezet)/i;
const EPISODE_ALT_RE = /(?:^|[^0-9])(\d+)\s*\.?\s*(?:epiz[oó]d)/i;
const EPISODE_AFTER_RE = /\b(?:episode|epiz[oó]d)\s*(\d+)\b/i;
// SxxExx with an optional separator. The s must not be glued to a
// preceding digit (years), but a preceding letter is fine ("ShowS02E04"
// glued titles occur on indexed sites).
const SXEX_RE = /s(\d{1,3})\s*[x.\-]?\s*e(\d{1,4})(?!\d)/i;
// NxM episode form ("2x04", "2 x 04"). Bounded season/episode widths and
// digit guards keep resolutions ("1920x1080") and years out: season
// <= 2 digits is required, which a 4-digit width can never satisfy.
const NXME_RE = /(?<![0-9])(\d{1,2})\s*x\s*(\d{1,3})(?![0-9])/i;

function parseEpisodeEvidence(text) {
  const t = String(text || '');
  const none = { season: null, episode: null, evidence: 'none' };

  const sx = t.match(SXEX_RE);
  if (sx) {
    return { season: parseInt(sx[1], 10), episode: parseInt(sx[2], 10), evidence: 'se' };
  }

  const seasonM = t.match(SEASON_RE) || t.match(SEASON_WORD_RE);
  let season = seasonM ? parseInt(seasonM[1], 10) : null;
  const epM = t.match(EPISODE_RE) || t.match(EPISODE_ALT_RE) || t.match(EPISODE_AFTER_RE);
  let episode = epM ? parseInt(epM[1], 10) : null;

  // Unaccented variants ("4 resz", "2 evad") — and any other diacritic
  // spellings — resolve through the same patterns on normalized text.
  if (season == null || episode == null) {
    const nt = normalizeEpisodeText(t);
    if (season == null) {
      const m = nt.match(/(?:^|\s)(\d+)\s+evad/) || nt.match(/\bseason\s*(\d+)\b/);
      if (m) season = parseInt(m[1], 10);
    }
    if (episode == null) {
      const m = nt.match(/(?:^|\s)(\d+)\s+resz/) || nt.match(/(?:^|\s)(\d+)\s+epizod/) || nt.match(/(?:^|\s)(\d+)\s+fejezet/) || nt.match(/\b(?:episode|epizod)\s*(\d+)\b/);
      if (m) episode = parseInt(m[1], 10);
    }
  }
  // Labelled season+episode evidence wins over a bare NxM fragment
  // elsewhere in the title (aspect ratios like "16x9" must not hijack a
  // correctly labelled "2. évad 4. rész").
  if (season != null && episode != null) return { season, episode, evidence: 'labelled' };

  const nxm = t.match(NXME_RE);
  if (nxm && episode == null) {
    // A bare "NxM" is episode numbering only when it is not a resolution:
    // width guards above already exclude 1920x1080, and a remaining
    // implausible season (>99 impossible by width) needs no extra check.
    return { season: parseInt(nxm[1], 10), episode: parseInt(nxm[2], 10), evidence: 'se' };
  }
  return finishEvidence(season, episode, t);
}

function finishEvidence(season, episode, _t) {
  if (season != null && episode != null) return { season, episode, evidence: 'labelled' };
  if (episode != null) return { season: null, episode, evidence: 'episode-only' };
  if (season != null) return { season, episode: null, evidence: 'season-only' };
  return { season: null, episode: null, evidence: 'none' };
}

/**
 * The labelled season in a title ("N. évad" / "Season N" / unaccented
 * "N evad"), independent of any SxE token. Null when absent. Pure.
 */
function parseLabelledSeason(text) {
  const t = String(text || '');
  const m = t.match(SEASON_RE) || t.match(SEASON_WORD_RE);
  if (m) return parseInt(m[1], 10);
  const nm = normalizeEpisodeText(t).match(/(?:^|\s)(\d+)\s+evad/) || normalizeEpisodeText(t).match(/\bseason\s*(\d+)\b/);
  return nm ? parseInt(nm[1], 10) : null;
}

/**
 * Evaluates one candidate title against a requested season/episode.
 * Returns { match, confidence, reason, evidence } where confidence is
 * 'explicit' | 'labelled' | 'title' | 'none' and reason is a stable
 * machine-readable string. Pure; never throws.
 *
 * Semantics preserved from the established videa matcher (Phase 11K/P/O):
 *  - explicit season contradiction rejects immediately;
 *  - explicit episode-number contradiction beats episode-title similarity;
 *  - season 0 / season > 1 with no season evidence in the text rejects a
 *    bare episode number (an episode title match still rescues);
 *  - a requested episode with no positive evidence never default-accepts;
 *  - season-only requests (episode == null) accept unless contradicted.
 */
function evaluateEpisodeMatch(text, { season = null, episode = null, episodeTitle = '' } = {}) {
  const deny = (reason, evidence) => ({ match: false, confidence: 'none', reason, evidence });
  const allow = (confidence, reason, evidence) => ({ match: true, confidence, reason, evidence });

  // Empty-string season/episode from loose callers means "not requested".
  const reqSeason = season === '' ? null : season;
  const reqEpisode = episode === '' ? null : episode;
  if (reqSeason == null && reqEpisode == null) {
    return allow('none', 'no-request', { season: null, episode: null, evidence: 'none' });
  }
  const sNum = reqSeason != null ? parseInt(reqSeason, 10) : null;
  const eNum = reqEpisode != null ? parseInt(reqEpisode, 10) : null;
  if ((sNum != null && Number.isNaN(sNum)) || (eNum != null && Number.isNaN(eNum))) {
    return deny('unparseable-request', 'none');
  }

  const ev = parseEpisodeEvidence(text);

  const epNorm = episodeTitle && String(episodeTitle).length >= 4 ? normalizeEpisodeText(episodeTitle) : '';
  const epTitleHit = !!epNorm && normalizeEpisodeText(text).includes(epNorm);

  // Explicit season evidence contradicting the request rejects first,
  // even when an episode title also matches (numbering wins). The
  // labelled season ("N. évad" / "Season N") is checked independently of
  // the SxE evidence so a contradicting label cannot be hidden behind a
  // matching SxxExx token in the same title (HEAD videa semantics).
  const labelledSeason = parseLabelledSeason(text);
  if (labelledSeason != null && sNum != null && labelledSeason !== sNum) {
    return deny('season-contradiction', ev.evidence);
  }
  if (ev.season != null && sNum != null && ev.season !== sNum) {
    return deny('season-contradiction', ev.evidence);
  }

  // Explicit SxxExx / NxM evidence decides on its own. For a season-only
  // request (episode == null) an SxE title is episode-specific evidence,
  // not a season listing: HEAD rejected it (e === null never matched), and
  // accepting any-episode-of-season would return arbitrary episodes.
  if (ev.evidence === 'se') {
    if (eNum == null) {
      return deny('episode-present-season-only-request', ev.evidence);
    }
    if (ev.episode !== eNum) return deny('episode-contradiction', ev.evidence);
    if (sNum != null && ev.season !== sNum) return deny('season-contradiction', ev.evidence);
    return allow('explicit', 'explicit-se', ev.evidence);
  }

  // A labelled episode number contradicting the request beats title hits.
  if (eNum != null && ev.episode != null && ev.episode !== eNum) {
    return deny('episode-contradiction', ev.evidence);
  }

  // Season > 1 (or season 0 specials) requires season evidence in the
  // text or a matching episode title; a bare "N. rész" carries none.
  if (sNum != null && sNum !== 1 && ev.season == null) {
    if (epTitleHit) return allow('title', 'episode-title', ev.evidence);
    return deny('missing-season-evidence', ev.evidence);
  }

  if (epTitleHit) return allow('title', 'episode-title', ev.evidence);

  if (ev.episode != null) {
    // Season-only request with episode-specific evidence: HEAD rejected
    // labelled-episode titles here too (reszMatch e===null was false);
    // only an episode-title hit (handled above) rescues.
    if (eNum == null) return deny('episode-present-season-only-request', ev.evidence);
    if (ev.episode === eNum) {
      return allow(ev.season != null ? 'explicit' : 'labelled', 'labelled-episode', ev.evidence);
    }
    return deny('episode-contradiction', ev.evidence);
  }

  if (eNum != null) return deny('no-episode-evidence', ev.evidence);
  if (/\d{3,4}\s*x\s*\d{3,4}/i.test(String(text || ''))) return deny('no-episode-evidence', ev.evidence);
  return allow('none', 'season-only', ev.evidence);
}

/**
 * Normalizes site-parsed episode rows: dedupes by site episode id (when
 * present), reports same-number/different-id conflicts (duplicate or
 * multi-part rows the site lists separately), and sorts by episode
 * number. Rows without a finite episode number are kept last and flagged
 * via evidence 'unknown' — never assigned a positional number.
 * Pure; never mutates its input. Returns { rows, conflicts }.
 */
function normalizeEpisodeRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const byId = new Map();
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const epRaw = r.episode != null ? r.episode : r.ep;
    const epNum = epRaw == null || epRaw === '' ? NaN : Number(epRaw);
    const hasEp = Number.isFinite(epNum);
    const row = { ...r, episode: hasEp ? epNum : null, evidence: hasEp ? (r.evidence || 'explicit') : 'unknown' };
    const idKey = r.epId != null && r.epId !== '' ? `id:${r.epId}` : null;
    if (idKey) {
      if (byId.has(idKey)) continue;
      byId.set(idKey, row);
    }
    out.push(row);
  }
  const byEp = new Map();
  for (const r of out) {
    if (r.episode == null) continue;
    if (!byEp.has(r.episode)) byEp.set(r.episode, []);
    byEp.get(r.episode).push(r);
  }
  const conflicts = [];
  for (const [ep, group] of byEp) {
    if (group.length > 1) {
      conflicts.push({ episode: ep, epIds: group.map(r => (r.epId != null ? String(r.epId) : null)) });
    }
  }
  out.sort((a, b) => {
    if (a.episode == null && b.episode == null) return 0;
    if (a.episode == null) return 1;
    if (b.episode == null) return -1;
    return a.episode - b.episode;
  });
  return { rows: out, conflicts };
}

/**
 * Exact episode lookup over normalized rows. Returns the first row with
 * the requested explicit episode number, or null. Inferred/unknown rows
 * never match by position. Pure; never throws.
 */
function findExplicitEpisodeRow(rows, episode) {
  try {
    const want = Number(episode);
    if (!Number.isFinite(want)) return null;
    const { rows: normalized } = normalizeEpisodeRows(rows);
    return normalized.find(r => r.episode === want && (r.evidence === 'explicit' || r.evidence === 'labelled')) || null;
  } catch {
    return null;
  }
}

module.exports = {
  normalizeEpisodeText,
  parseEpisodeEvidence,
  parseLabelledSeason,
  evaluateEpisodeMatch,
  normalizeEpisodeRows,
  findExplicitEpisodeRow
};
