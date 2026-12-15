'use strict';
/**
 * Phase 11 discovery: three SEPARATE explainable scores.
 * Never one combined number; missing evidence is listed, not hidden.
 * Each dimension: {earned, max, evidence} — total is sum/max with breakdown.
 */

function dim(earned, max, evidence) { return { earned: Math.min(earned, max), max, evidence }; }
function total(dims) {
  const earned = Object.values(dims).reduce((s, d) => s + d.earned, 0);
  const max = Object.values(dims).reduce((s, d) => s + d.max, 0);
  const missing = Object.entries(dims).filter(([, d]) => d.earned < d.max).map(([k, d]) => `${k} ${d.earned}/${d.max}`);
  return { score: earned, max, ratio: max ? +(earned / max).toFixed(2) : 0, breakdown: dims, missingEvidence: missing };
}

/**
 * Site score from analyzeSitePage-shaped evidence + proof state.
 * input: {search, detail, episodeDiscovery, linkExtraction, completeness,
 *         stability, metadata, languageMeta, bogusControl, provenExample}
 * (booleans or counts; counts are thresholded, never raw-weighted).
 */
function siteScore(ev = {}) {
  const n = (v) => (typeof v === 'number' ? v : v ? 1 : 0);
  return total({
    usefulCatalogContent: dim(n(ev.search) > 0 ? 1 : 0, 1, 'search mechanism observed'),
    movieOrSeriesExample: dim(ev.provenExample ? 2 : n(ev.detail) > 0 ? 1 : 0, 2, 'reproducible example page'),
    episodeDiscovery: dim(ev.episodeDiscovery ? 2 : 0, 2, 'site-side season/episode enumeration (not blind URL guess)'),
    linkExtraction: dim(n(ev.linkExtraction) > 0 ? 2 : 0, 2, 'outbound video links extracted'),
    bogusControl: dim(ev.bogusControl ? 2 : 0, 2, 'bogus title/id returns no-results (not soft-200)'),
    completeness: dim(ev.completeness === 'complete-contract' ? 2 : n(ev.completeness) > 0 ? 1 : 0, 2, 'explicit complete/failedSeasons handling'),
    stability: dim(n(ev.stability) > 0 ? 1 : 0, 1, 'repeat probe stability'),
    metadataQuality: dim(n(ev.metadata) > 0 ? 1 : 0, 1, 'year/runtime/imdb metadata on detail pages'),
    languageMetadata: dim(n(ev.languageMeta) > 0 ? 1 : 0, 1, 'language hints (row tier max without media evidence)'),
  });
}

/**
 * Hoster score from registry-ish evidence.
 * input booleans: urlRecognition, extractionReliability, directMedia,
 * manifestQuality, videoEvidence, audioEvidence, huAudioEvidence,
 * rangeProxySupport, tokenReliability, compatibility, liveVerified, lgVerified
 */
function hosterScore(ev = {}) {
  const b = (v) => (v ? 1 : 0);
  return total({
    urlRecognition: dim(b(ev.urlRecognition), 1, 'canonical URL match'),
    extractionReliability: dim(ev.extractionReliability === 'verified' ? 3 : ev.extractionReliability ? 1 : 0, 3, 'reproducible extraction (verified/sampled/none)'),
    directMediaAvailability: dim(b(ev.directMedia), 1, 'media URL/manifest reachable'),
    manifestQuality: dim(b(ev.manifestQuality), 1, 'well-formed HLS/DASH/MP4 evidence'),
    videoEvidence: dim(b(ev.videoEvidence), 1, 'video track/pass evidence (playlist/TS level max offline)'),
    audioEvidence: dim(b(ev.audioEvidence), 1, 'audio track/rendition evidence'),
    huAudioEvidence: dim(ev.huAudioEvidence === 'pts' || ev.huAudioEvidence === 'inband' ? 2 : ev.huAudioEvidence === 'rendition' ? 1 : 0, 2, 'Hungarian audio: pts/inband=2 rendition=1 row/label=0'),
    rangeProxySupport: dim(b(ev.rangeProxySupport), 1, 'Range/HEAD/proxy behavior tested'),
    tokenReliability: dim(b(ev.tokenReliability), 1, 'expiry/binding understood'),
    compatibility: dim(b(ev.compatibility), 1, 'playback-path compatibility (non-LG)'),
    lgPlayback: dim(b(ev.lgVerified) ? 2 : 0, 2, 'REAL LG device test only — never inferred'),
  });
}

/**
 * Relationship score (site+hoster+correct media together).
 * input: {discovered, extracted, resolved, mediaValidated, huVerified, lgVerified,
 *         contentIdentityVerified, sourceLinkQuality:0..2}
 */
function relationshipScore(ev = {}) {
  const b = (v) => (v ? 1 : 0);
  return total({
    discovered: dim(b(ev.discovered), 1, 'link discovered on site'),
    extracted: dim(b(ev.extracted), 1, 'embed extracted from site page'),
    resolved: dim(b(ev.resolved), 1, 'hoster resolved to media URL'),
    contentIdentity: dim(b(ev.contentIdentityVerified) ? 2 : 0, 2, 'correct episode/content identity (not title-only)'),
    mediaValidated: dim(b(ev.mediaValidated) ? 2 : 0, 2, 'Stage2 media validation passed'),
    huVerified: dim(b(ev.huVerified) ? 2 : 0, 2, 'Hungarian audio verified (PTS/inband/rendition)'),
    lgVerified: dim(b(ev.lgVerified) ? 2 : 0, 2, 'real LG playback'),
    sourceLinkQuality: dim(Math.max(0, Math.min(2, ev.sourceLinkQuality || 0)), 2, 'source row/link quality 0..2'),
  });
}

/** Maturity ladder — claims never exceed evidence. */
function maturity(ev = {}) {
  const ladder = [
    ['discovered', !!ev.discovered],
    ['structurallyAnalyzed', !!ev.analyzed],
    ['extractionUnderstood', !!ev.extractionUnderstood],
    ['extractorImplemented', !!ev.extractorImplemented],
    ['mediaValidated', !!ev.mediaValidated],
    ['hungarianAudioVerified', !!ev.huVerified],
    ['lgPlaybackVerified', !!ev.lgVerified],
  ];
  let reached = 'not-discovered';
  for (const [name, ok] of ladder) { if (ok) reached = name; }
  return { reached, ladder: Object.fromEntries(ladder) };
}

module.exports = { siteScore, hosterScore, relationshipScore, maturity };
