'use strict';
/**
 * Phase 11 discovery: separate site / hoster / relationship matrices +
 * candidate report. Scores in {site,hoster,relationship}Score() are
 * recomputed from registry evidence fields each render; missing
 * evidence is printed, never hidden behind a total.
 */
const { HOSTERS, getHoster } = require('./hosterRegistry');
const { SITES } = require('./siteRegistry');
const { siteScore, hosterScore, relationshipScore, maturity } = require('./score');
const { classifyHosterUrl } = require('./hosterRegistry');

// Site -> hoster relationships from site-hoster-relationships.md (code-path
// evidence, live columns UNMEASURED unless noted). stage flags are evidence-based.
const KNOWN_RELATIONSHIPS = [
  { site: 'sorozatcc', hoster: 'voe', note: 'hlsVerified dropped by normalizer (matrix); prod path' },
  { site: 'sorozatcc', hoster: 'videa', note: 'shared RC4 extractor' },
  { site: 'sorozatcc', hoster: 'indavideo', note: 'shared AMFPHP extractor' },
  { site: 'sorozatcc', hoster: 'dtube', note: 'fixture-verified shape (mocked tests)' },
  { site: 'sorozatcc', hoster: 'streamruby', note: 'passes hostUrl; PTS proxy or fallback', mediaValidated: true, huVerified: true },
  { site: 'sorozatcc', hoster: 'vidmoly', note: 'journal FAILED server-side (real=bogus shell)' },
  { site: 'sorozatcc', hoster: 'bigwarp', note: 'fail-closed decoy, zero fetch' },
  { site: 'sorozatcc', hoster: 'sbot', note: 'journal diag x5 CONFIRMED; prod skip-listed', resolved: true },
  { site: 'sorozatcc', hoster: 'minochinos', note: 'journal structure x5; no prod branch; PNG-wrapped TS' },
  { site: 'sorozatcc', hoster: 'filemoon', note: 'packer branch (generic)' },
  { site: 'sorozatoknet', hoster: 'voe', note: 'post-Hunter redirect; first 4 hosters only' },
  { site: 'sorozatoknet', hoster: 'videa', note: 'listed finals only' },
  { site: 'sorozatoknet', hoster: 'okru', note: 'listed finals only' },
  { site: 'netmozi', hoster: 'streamruby', note: 'Mindjart path does NOT pass hostUrl (gap)', mediaValidated: true, huVerified: true },
  { site: 'netmozi', hoster: 'vtube' }, { site: 'netmozi', hoster: 'luluvid' },
  { site: 'netmozi', hoster: 'mixdrop' }, { site: 'netmozi', hoster: 'vidara' },
  { site: 'netmozi', hoster: 'byse', note: 'filemoon.* shadowed by packer in prod' },
  { site: 'netmozi', hoster: 'voe' }, { site: 'netmozi', hoster: 'vidmoly', note: 'journal-failed' },
  { site: 'netmozi', hoster: 'okru', note: 'simple impl (not filmezek locked-tracks)' },
  { site: 'netmozi', hoster: 'rpmstream' },
  { site: 'dmdamedia', hoster: 'videa', note: 'only Videa/Inda implemented; other tabs dropped' },
  { site: 'dmdamedia', hoster: 'indavideo' },
  { site: 'onlinefilmek', hoster: 'videa' }, { site: 'onlinefilmek', hoster: 'indavideo' },
  { site: 'onlinefilmek', hoster: 'okru' }, { site: 'onlinefilmek', hoster: 'voe', note: 'VOE branch returns even when empty' },
  { site: 'filmezek', hoster: 'videa' }, { site: 'filmezek', hoster: 'okru', note: 'locked-tracks canonical impl' },
  { site: 'filmvilag2', hoster: 'videa', note: '3-host iframe filter; no episode discrimination' },
  { site: 'filmvilag2', hoster: 'okru' },
  { site: 'jobbmintatv', hoster: 'videa', note: '3-host iframe filter' },
  { site: 'jobbmintatv', hoster: 'okru' },
  { site: 'hdmozi', hoster: 'rpmstream', note: 'rpm.js copy (divergent)' },
  { site: 'hdmozi', hoster: 'videa' },
  { site: 'mesefilm', hoster: 'videa', note: 'episode-checked' },
  { site: 'mesefilm', hoster: 'indavideo', note: 'P0: no episode check on Inda branch' },
  { site: 'videakid-site', hoster: 'videa' },
  { site: 'videa-site', hoster: 'videa', note: 'self (site+hoster dual role)' },
  { site: 'indavideo-site', hoster: 'indavideo', note: 'self (site+hoster dual role)' },
  { site: 'mediaklikk', hoster: 'direct-media', note: 'MTVA CDN, no 3rd-party hoster' },
];

function hosterMaturity(h) {
  const implemented = h.id === 'streamruby-clones' ? false : !!(h.extractor && h.extractor.module && h.extractor.fn); // clones: code exists, NOT routed
  const understood = implemented || /journal|CONFIRMED|diag/i.test((h.notes || '') + JSON.stringify(h.evidence || [])) || ['sbot', 'minochinos'].includes(h.id);
  const ev = {
    discovered: true, analyzed: true,
    extractionUnderstood: understood,
    extractorImplemented: implemented,
    mediaValidated: h.id === 'streamruby', // verified modes only; see notes
    huVerified: h.id === 'streamruby',     // PTS verified-modes only
    lgVerified: h.id === 'streamruby',     // remux LG-V per journal (scoped)
  };
  return maturity(ev);
}

function hosterEvidenceForScore(h) {
  return {
    urlRecognition: true,
    extractionReliability: h.status === 'impl_verified' ? 'verified' : (h.extractor && h.extractor.module ? 'sampled' : false),
    directMedia: !!(h.media && (h.media.mp4 || h.media.hls || h.media.hlsTs || h.media.hlsFmp4 || h.media.hlsWrappedTs)),
    manifestQuality: ['dtube', 'streamruby'].includes(h.id),
    videoEvidence: ['dtube', 'streamruby', 'voe'].includes(h.id),
    audioEvidence: ['streamruby', 'voe', 'minochinos'].includes(h.id),
    huAudioEvidence: h.id === 'streamruby' ? 'pts' : (h.id === 'voe' || h.id === 'minochinos' ? 'none-journal-only' : 'none'),
    rangeProxySupport: ['streamruby', 'voe'].includes(h.id),
    tokenReliability: ['streamruby', 'videa', 'voe', 'rpmstream'].includes(h.id),
    compatibility: ['streamruby', 'dtube'].includes(h.id),
    lgVerified: h.id === 'streamruby',
  };
}

function relationshipEvidence(r) {
  const h = getHoster(r.hoster);
  return {
    discovered: true, extracted: !!(h && h.extractor && h.extractor.module),
    resolved: !!r.resolved || !!(h && h.extractor && h.extractor.module),
    mediaValidated: !!r.mediaValidated,
    huVerified: !!r.huVerified,
    lgVerified: false, // per-relationship LG never claimed from code presence
    contentIdentityVerified: false,
    sourceLinkQuality: 1,
  };
}

function esc(s) { return String(s == null ? '' : s).replace(/\|/g, '\\|'); }

function buildReport({ generatedAt = new Date().toISOString(), liveRequests = 0, liveNote = 'No live crawl in this run (offline/loopback validation only).' } = {}) {
  const out = [];
  out.push('# Phase 11 — Site Discovery, Hoster Discovery and Relationship Report');
  out.push('');
  out.push(`Generated: ${generatedAt} · Live requests this run: ${liveRequests}. ${liveNote}`);
  out.push('Sites, hosters and relationships are reported SEPARATELY. Scores are evidence grades, not live rates.');
  out.push('Maturity ladder: discovered -> structurally analyzed -> extraction understood -> extractor implemented -> media validated -> Hungarian audio verified -> LG playback verified. Claims never exceed evidence.');
  out.push('');
  out.push('## 1. Sites (separate from hosters)');
  out.push('');
  out.push('| Site | Domains | Status (code-evidence) | Site score | Missing evidence | Gaps / notes |');
  out.push('|---|---|---|---|---|---|');
  for (const s of SITES) {
    const sc = siteScore({
      search: s.fingerprints.some(f => /search|keres|index|Livewire|SSR|ajax/i.test(f)),
      detail: s.fingerprints.length > 0,
      episodeDiscovery: /enumeration|season|evad|data-season|getLinks|index/i.test(s.fingerprints.join(' ')) && !(s.gaps || []).some(g => /blind|URL-constructed|heuristic|no episode/i.test(g)),
      linkExtraction: s.id !== 'mafab' && !s.id.includes('mesefilmek') && s.id !== 'online-filmek-me',
      bogusControl: false, completeness: /complete/i.test(s.fingerprints.join(' ')) ? 'complete-contract' : false,
      stability: false, metadata: /tt|year|runtime|metadata/i.test(s.fingerprints.join(' ')),
      languageMeta: false, provenExample: s.status === 'verified_from_code_tests' ? false : false,
    });
    out.push(`| ${esc(s.name)} | ${esc(s.domains.join(', '))} | ${esc(s.status)}${s.dualRole ? ' (dual: ' + esc(s.dualRole) + ')' : ''} | ${sc.score}/${sc.max} | ${esc(sc.missingEvidence.join('; ') || 'none')} | ${esc((s.gaps || []).join('; ') || s.notes || '')} |`);
  }
  out.push('');
  out.push('Candidate sites (mafab.hu, mesefilmek.hu, online-filmek.me) require the full proof set (movie example + site-side episode enumeration + bogus control + Tier-2 media spot-check) before any integration. None is recommended on current evidence.');
  out.push('');
  out.push('## 2. Hosters (separate from sites)');
  out.push('');
  out.push('| Hoster | Canonical id | Status | Method | Maturity reached | Hoster score | Missing evidence | Conflicts / shadow |');
  out.push('|---|---|---|---|---|---|---|---|');
  for (const h of HOSTERS) {
    const m = hosterMaturity(h);
    const sc = hosterScore(hosterEvidenceForScore(h));
    const conf = (h.conflicts || []).map(c => `${c.withId}: ${c.winnerNow}`).join('; ');
    out.push(`| ${esc(h.displayName)} | ${esc(h.id)} | ${esc(h.status)} | ${esc(h.methodClass || '—')} | ${esc(m.reached)} | ${sc.score}/${sc.max} | ${esc(sc.missingEvidence.join('; ') || 'none')} | ${esc(conf)} |`);
  }
  out.push('');
  out.push('Absent (HQQ, Streamtape, DASH/.mpd handling) is NOT support. Dead-suspected (Vidmoly, Dood, Waaw) stay fail-closed. Intentionally unsupported (Bigwarp decoy, download-only) stay excluded.');
  out.push('StreamRuby HU/LG maturity is scoped to its verified modes (muxed-HU + PTS remux, hoster-findings.md); fallback mode carries no HU evidence. DTube "verified" = mocked-fixture tests, not live.');
  out.push('');
  out.push('## 3. Site -> Hoster relationships (separate matrix)');
  out.push('');
  out.push('| Site | Canonical hoster | Discovered | Extracted | Resolved | Media validated | HU verified | LG verified | Relationship score | Notes |');
  out.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of KNOWN_RELATIONSHIPS) {
    const ev = relationshipEvidence(r);
    const sc = relationshipScore(ev);
    const y = (v) => v ? 'Y' : '—';
    out.push(`| ${esc(r.site)} | ${esc(r.hoster)} | ${y(ev.discovered)} | ${y(ev.extracted)} | ${y(ev.resolved)} | ${y(ev.mediaValidated)} | ${y(ev.huVerified)} | ${y(ev.lgVerified)} | ${sc.score}/${sc.max} | ${esc(r.note || '')} |`);
  }
  out.push('');
  out.push('Live columns (discovered/extracted/working-media counts) are unmeasured until bounded Tier-1/2/3 probes run. A hoster working via one site does not prove it via another site wrapper.');
  out.push('');
  out.push('## 4. Prioritized implementation candidates (evidence-gated)');
  out.push('');
  out.push('1. **Sbot -> VOE** (sorozatcc): IMPLEMENTED Phase 11B, hardened Phase 11C (per-hop validation + episode-identity check). Phase 11D live extraction attempt (4 requests sent): VOE slug page 200 is a JS-redirect shell to a mirror domain; mirror/second-page fetches were out of budget, so NO stream object was returned and payload/media remain unverified-live. `huEvidence` stays none until in-band parser.');
  out.push('2. **Minochinos/Callistanise** (sorozatcc): journal CONFIRMED x5 structure, PNG-wrapped TS needs strip-proxy design. Gate: probe + proxy decision.');
  out.push('3. **Filemoon/Byse shadowing resolution**: 3 sites, two competing extractors, one unreachable. Gate: probe which template real `filemoon.*` serves (packer vs AES-GCM API) + fix Byse mislabel.');
  out.push('4. **StreamRuby clones** (`rubystream./rubyvidhub./sruby.`): possibly one routing line IF template+PTS match. Gate: probe first (do not merge on similar player).');
  out.push('5. **Dood**: classify-only probe (1 static GET, stop on challenge); expected outcome continued rejection.');
  out.push('6. **RPM survivor**: two divergent impls; needs live fixture to decide (dispatcher AES-CBC vs rpm.js token-never-sent).');
  out.push('');
  out.push('## 5. Limitations');
  out.push('');
  out.push('- ffmpeg/ffprobe absent on dev machine: Stage-2 ceiling is playlist/manifest text + container signatures; Stage-3 decode and Stage-5 LG playback cannot be validated here and are reported as not-tested.');
  out.push('- No live crawl in the offline validation run; live probes are separate, bounded (<=12 req/site, bogus control, stop-on-challenge), and never counted from simulated fixtures.');
  out.push('- Extraction learned from a player page is a CANDIDATE pattern; implementing an extractor requires a reproducible public example (hoster-findings.md rules).');
  return out.join('\n') + '\n';
}

module.exports = { buildReport, KNOWN_RELATIONSHIPS, hosterMaturity, hosterEvidenceForScore, relationshipEvidence };
