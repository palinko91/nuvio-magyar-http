const { cfRequest } = require('../utils/http');
const { safeFetchText } = require('../utils/safeFetch');
const { decodeHunter, extractVoeDirectStreams } = require('../utils/crypto_decoders');
const { extractVideaStreams } = require('./videa');
const { extractIndavideoStreams } = require('./indavideo');
const { extractOkRuStreams } = require('./filmezek');
const { parseEpisodeEvidence, parseLabelledSeason } = require('../utils/episodeDiscovery');

// Test-only transport seam (mirrors safeFetch's setSafeFetcherForTests):
// lets offline tests stub the fingerprinted transport and observe the
// exact signals handed to each stage. Null = production cfRequest.
let cfRequestForTests = null;
function cfFetch(url, options, redirectCount) {
  const impl = cfRequestForTests || cfRequest;
  return redirectCount === undefined ? impl(url, options) : impl(url, options, redirectCount);
}
function setCfRequestForTests(fn) {
  cfRequestForTests = typeof fn === 'function' ? fn : null;
}

function normalizeTitle(str) {
  if (!str) return '';
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

let searchIndexCache = null;
let searchIndexTime = 0;
const seriesPageCache = new Map();
const PAGE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_PAGE_CACHE = 15;

async function getSorozatokIndex(signal = null) {
  if (searchIndexCache && Date.now() - searchIndexTime < 6 * 3600 * 1000) {
    return searchIndexCache;
  }
  // Pre-aborted callers must not start network work they will never
  // consume; the cached-or-empty result keeps the historical contract.
  if (signal && signal.aborted) return searchIndexCache || [];
  const res = await cfFetch('https://sorozatok.net/api/search.json', { timeoutMs: 7000, signal });
  if (res?.status === 200 && res.text) {
    try {
      const parsed = JSON.parse(res.text);
      if (Array.isArray(parsed) && parsed.length > 100) {
        searchIndexCache = parsed;
        searchIndexTime = Date.now();
        return parsed;
      }
    } catch {}
  }
  return searchIndexCache || [];
}

/**
 * Resolves hoster stream from Sorozatok.net redirect URL.
 * Supports Videa, Videakid, Indavideo, OK.ru (both Vercel & Self-Host)
 * and VOE direct HLS/MP4 (Self-Host only, since VOE tokens are IP-bound).
 */
async function resolveHosterStream(rawUrl, epLabel, signal = null) {
  const streams = [];
  if (signal && signal.aborted) return streams;
  if (!rawUrl || typeof rawUrl !== 'string') return streams;
  const url = rawUrl.startsWith('//') ? 'https:' + rawUrl : rawUrl;
  const lower = url.toLowerCase();

  try {
    // 1. Videa / Videakid (Direct non-IP-bound MP4)
    if (lower.includes('videa.hu') || lower.includes('videakid.hu')) {
      const vMatch = url.match(/[?&]v=([a-zA-Z0-9]{16})/) || url.match(/-([a-zA-Z0-9]{16})(?:$|[/?#])/);
      if (vMatch) {
        const vd = await extractVideaStreams(vMatch[1], signal);
        if (vd && vd.sources) {
          for (const vs of vd.sources) {
            const qualLabel = vs.height >= 1080 ? '1080p FHD' : vs.height >= 720 ? '720p HD' : `${vs.height}p`;
            streams.push({
              name: `[HU] Sorozatok.net ${qualLabel}`,
              title: `${epLabel}\n🇭🇺 Sorozatok.net (Videa) • ${qualLabel}`,
              url: vs.url,
              quality: vs.height >= 1080 ? '1080p' : vs.height >= 720 ? '720p' : '480p',
              height: vs.height,
              source: 'sorozatoknet',
              behaviorHints: { bingeGroup: `hu-sorozatoknet-${qualLabel}` }
            });
          }
        }
      }
      return streams;
    }

    // 2. Indavideo (Direct non-IP-bound MP4)
    if (lower.includes('indavideo.hu')) {
      const iMatch = url.match(/(?:video\/|v\/)([a-zA-Z0-9]+)/);
      if (iMatch) {
        const iData = await extractIndavideoStreams(iMatch[1], signal);
        for (const is of (iData?.streams || [])) {
          const qualLabel = is.height >= 1080 ? '1080p FHD' : is.height >= 720 ? '720p HD' : `${is.height}p`;
          streams.push({
            name: `[HU] Sorozatok.net ${qualLabel}`,
            title: `${epLabel}\n🇭🇺 Sorozatok.net (Indavideo) • ${qualLabel}`,
            url: is.url,
            quality: is.height >= 1080 ? '1080p' : is.height >= 720 ? '720p' : '480p',
            height: is.height,
            source: 'sorozatoknet',
            behaviorHints: { bingeGroup: `hu-sorozatoknet-${qualLabel}` }
          });
        }
      }
      return streams;
    }

    // 3. OK.ru (Direct HLS/MP4)
    if (lower.includes('ok.ru')) {
      // mediaMeta carries only the signal here: its season field gates
      // OK.ru's duration reject, and this call site historically passed
      // none — preserving that behavior exactly.
      const okStreams = await extractOkRuStreams(url, 'Sorozatok.net', { signal });
      for (const os of okStreams) {
        os.source = 'sorozatoknet';
        streams.push(os);
      }
      return streams;
    }

    // 4. VOE (Self-Host Direct HLS/MP4 extraction)
    if (lower.includes('voe.sx') || lower.includes('voe.')) {
      const voeStreams = await extractVoeDirectStreams(url, 'Sorozatok.net', epLabel, 'sorozatoknet', signal);
      streams.push(...voeStreams);
      return streams;
    }
  } catch {}
  return streams;
}

/**
 * Phase 11K consolidation (Agent A/E): extract season/episode numbers
 * from a sorozatok.net episode title. Anchored patterns (SxE, NxM,
 * "N. évad" + "M. rész/epizód", "Episode M") win when present; the
 * historical last-two-integers heuristic remains ONLY as fallback
 * (titles with years/part numbers misattribute under it — anchored
 * forms are unambiguous when the site provides them).
 */
function parseSorozatokEpisodeNums(epTitle) {
  const t = String(epTitle || '');
  // Phase 12: anchored evidence comes from the shared parser (SxE / NxM
  // with resolution guard, labelled évad+rész, unaccented variants). The
  // last-two-integers heuristic remains ONLY as the demoted fallback.
  const ev = parseEpisodeEvidence(t);
  if ((ev.evidence === 'se' || ev.evidence === 'labelled') && ev.season != null && ev.episode != null) {
    // A contradicting labelled season ("3. évad S02E04") demotes the
    // anchored claim: dual numbering evidence is ambiguous, never clean.
    const labelledSeason = parseLabelledSeason(t);
    if (labelledSeason != null && labelledSeason !== ev.season) {
      return { season: labelledSeason, episode: ev.episode, anchored: false };
    }
    return { season: ev.season, episode: ev.episode, anchored: true };
  }
  // Labelled episode without season evidence: a plausible bare season
  // integer directly before it ("Show 2 4. rész") is the demoted
  // fallback; otherwise report season unknown instead of inventing one
  // from a year/resolution fragment ("1920x1080 4. rész").
  if (ev.evidence === 'episode-only' && ev.episode != null) {
    const nums = [...t.matchAll(/\d+/g)].map((n) => parseInt(n[0], 10));
    if (nums.length >= 2 && nums[nums.length - 1] === ev.episode && nums[nums.length - 2] <= 99) {
      return { season: nums[nums.length - 2], episode: ev.episode, anchored: false };
    }
    return { season: null, episode: ev.episode, anchored: false };
  }
  const nums = [...t.matchAll(/\d+/g)].map((n) => parseInt(n[0], 10));
  if (nums.length >= 2) {
    return { season: nums[nums.length - 2], episode: nums[nums.length - 1], anchored: false };
  }
  return null;
}

async function scrapeSorozatokNet(meta) {
  // Caller deadline signal (addon race): every network stage below
  // receives it, and stage boundaries re-check it so a cancelled
  // scrape starts no further work and settles promptly (releasing
  // the provider limiter slot held by the orchestrator).
  const signal = (meta && meta.signal) || null;
  if (signal && signal.aborted) return [];
  const rawTitles = meta.searchTitles || meta.titles || [meta.hungarianTitle, meta.englishTitle];
  const titles = [...new Set(rawTitles.filter(Boolean))];
  const { type, season, episode } = meta;
  if (type !== 'series' || season == null || episode == null) return [];

  const index = await getSorozatokIndex(signal);
  if (signal && signal.aborted) return [];
  const normTargets = titles.map(normalizeTitle).filter(Boolean);
  let matchedSeries = null;

  const targetYear = meta.year ? parseInt(meta.year, 10) : null;
  for (const item of index) {
    // Phase 11M: exact-title loop honors the same ±2yr remake guard
    // as the fallback loop below.
    const itemYear0 = item.year ? parseInt(item.year, 10) : null;
    if (targetYear && itemYear0 && Math.abs(targetYear - itemYear0) > 2) continue;
    const huNorm = normalizeTitle(item.cat_name);
    const enNorm = normalizeTitle(item.cat_eng);
    if (normTargets.some((t) => t === huNorm || t === enNorm)) {
      matchedSeries = item;
      break;
    }
  }

  if (!matchedSeries) {
    for (const item of index) {
      const itemYear = item.year ? parseInt(item.year, 10) : null;
      if (targetYear && itemYear && Math.abs(targetYear - itemYear) > 2) continue;
      const huNorm = normalizeTitle(item.cat_name);
      const enNorm = normalizeTitle(item.cat_eng);
      if (normTargets.some((t) => t.length > 3 && (new RegExp("(?:^|\\s)" + t + "(?:\\s|$)", "i").test(huNorm) || new RegExp("(?:^|\\s)" + t + "(?:\\s|$)", "i").test(enNorm)))) {
        matchedSeries = item;
        break;
      }
    }
  }

  const slug = matchedSeries?.url || normalizeTitle(meta.hungarianTitle || meta.englishTitle).replace(/\s+/g, '-');
  if (!slug) return [];

  const seriesUrl = `https://sorozatok.net/${slug}-online`;
  let seriesHtml = null;
  const cachedPage = seriesPageCache.get(seriesUrl);
  if (cachedPage && Date.now() - cachedPage.ts < PAGE_CACHE_TTL_MS) {
    seriesHtml = cachedPage.html;
  } else {
    const seriesRes = await cfFetch(seriesUrl, { timeoutMs: 5500, signal });
    seriesHtml = seriesRes?.text || null;
    if (signal && signal.aborted) return [];
    if (seriesHtml) {
      if (seriesPageCache.size >= MAX_PAGE_CACHE) {
        const oldest = seriesPageCache.keys().next().value;
        if (oldest !== undefined) seriesPageCache.delete(oldest);
      }
      seriesPageCache.set(seriesUrl, { ts: Date.now(), html: seriesHtml });
    }
  }
  if (!seriesHtml) return [];

  const epBlocks = [...seriesHtml.matchAll(/<a[^>]+class="clip-link"[^>]*>[\s\S]*?<h4[^>]+class="video-title"[^>]*>\s*<a[^>]*>([^<]+)<\/a>/gi)];
  let targetEpHref = null;
  let targetEmbedId = null;
  let targetEpTitle = '';
  // Phase 11M: anchored SxE forms win; the last-two-integers
  // heuristic (anchored:false) is only a fallback and its streams
  // are explicitly demoted below.
  let targetAnchored = true;
  let fallbackHref = null;
  let fallbackId = null;
  let fallbackTitle = '';

  for (const m of epBlocks) {
    const fullTag = m[0];
    const hrefMatch = fullTag.match(/href="([^"]+)"/i);
    const idMatch = fullTag.match(/data-id="(\d+)"/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1];
    const epTitle = m[1].trim();
    const parsedNums = parseSorozatokEpisodeNums(epTitle);
    if (parsedNums) {
      const sNum = parsedNums.season;
      const eNum = parsedNums.episode;
      if (sNum === Number(season) && eNum === Number(episode)) {
        if (parsedNums.anchored) {
          targetEpHref = href;
          targetEmbedId = idMatch ? idMatch[1] : null;
          targetEpTitle = epTitle;
          targetAnchored = true;
          break;
        } else if (!fallbackHref) {
          fallbackHref = href;
          fallbackId = idMatch ? idMatch[1] : null;
          fallbackTitle = epTitle;
        }
      }
    }
  }
  if (!targetEpHref && fallbackHref) {
    targetEpHref = fallbackHref;
    targetEmbedId = fallbackId;
    targetEpTitle = fallbackTitle;
    targetAnchored = false;
  }

  if (!targetEpHref) return [];

  const epUrl = new URL(targetEpHref, 'https://sorozatok.net').href;
  const urlId = (epUrl.match(/watch.*v=([a-zA-Z0-9_-]+)/) || [])[1];
  if (!urlId) return [];

  if (!targetEmbedId) {
    // Phase 11H: episode href was page-extracted and an absolute href
    // kept its host — safeFetch pinned + sorozatok.net allowlist closes
    // that escape (cfRequest fingerprint not needed for this page).
    let epPageText = '';
    try {
      const epRes = await safeFetchText(epUrl, {
        timeoutMs: 6000, maxBytes: 4 * 1024 * 1024,
        allowedHosts: ['sorozatok.net'],
        signal
      });
      if (epRes.ok) epPageText = await epRes.text();
    } catch { return []; }
    if (!epPageText) return [];
    const embedIdMatch =
      epPageText.match(new RegExp(`data-id="([^"]+)"[^>]*${urlId}`)) ||
      epPageText.match(/data-id="(\d+)"/);
    if (!embedIdMatch) return [];
    targetEmbedId = embedIdMatch[1];
  }

  if (signal && signal.aborted) return [];
  const goUrl = `https://sorozatok.net/go.php?id=${targetEmbedId}&key=${urlId}`;
  const sbPage = await cfFetch(goUrl, { timeoutMs: 6500, signal }, 4);
  if ((signal && signal.aborted) || !sbPage?.text) return [];

  const hunterRegex = /decodeURIComponent\(escape\(r\)\)\}\(\s*"([^"]+)",\s*(\d+),\s*"([^"]+)",\s*(\d+),\s*(\d+),\s*(\d+)\s*\)/g;
  const hosterUrls = [];
  let hm;
  while ((hm = hunterRegex.exec(sbPage.text)) !== null) {
    const decoded = decodeHunter(hm[1], Number(hm[2]), hm[3], Number(hm[4]), Number(hm[5]), Number(hm[6]));
    const vpMatch = decoded.match(/https?:\/\/[^\s"'<>]+\/videoplayback\.php\?hash=[a-zA-Z0-9]+/);
    if (vpMatch) hosterUrls.push(vpMatch[0]);
  }

  const streams = [];
  const seen = new Set();

  await Promise.allSettled(
    hosterUrls.slice(0, 4).map(async (vpUrl) => {
      if (signal && signal.aborted) return;
      const vpRes = await cfFetch(vpUrl, { timeoutMs: 5500, signal }, 0);
      if (signal && signal.aborted) return;
      const loc = vpRes?.headers?.location;
      if (!loc || seen.has(loc)) return;
      seen.add(loc);

      const resolved = await resolveHosterStream(loc, targetEpTitle || `${(matchedSeries?.cat_name || meta.hungarianTitle || meta.englishTitle)} S${season}E${episode}`, signal);
      streams.push(...resolved);
    })
  );

  if (!targetAnchored) {
    for (const s of streams) {
      s.episodeIdentityAnchored = false;
      s.yearVerified = false;
    }
  }

  return streams;
}

module.exports = { scrapeSorozatokNet, searchSorozatokNet: scrapeSorozatokNet, getSorozatokIndex, parseSorozatokEpisodeNums, setCfRequestForTests };
