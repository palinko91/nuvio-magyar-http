const { combineSignal } = require('../utils/deadline');
/**
 * DMDAMedia Scraper (dmdamedia.hu)
 * Scrapes movies and series from dmdamedia.hu and resolves direct streams and hosters.
 * Supports Videa and Indavideo embeds (resolved via the scraper extractors).
 */

const {
  extractVideaStreams,
  isTitleMatch,
  isValidRuntime,
  checkPageMetadata,
  extractCandidateYears
} = require('./videa');
const { extractIndavideoStreams } = require('./indavideo');
const { netmoziTlsRequest } = require('./netmozi');
const { safeFetchText } = require('../utils/safeFetch');

function normalize(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const EXCLUDED_PATHS = new Set([
  '/filmek', '/sorozatok', '/hirek', '/kapcsolat', '/belepes',
  '/regisztracio', '/kereses', '/top-filmek', '/top-sorozatok',
  '/rolunk', '/kategoria', '/szineszek', '/cdn-cgi'
]);

/**
 * Cloudflare-bypassing request for DMDAMedia using TLS session ticket suppression
 */
async function dmdaRequest(targetUrl, options = {}, clientIp = null, signal = null) {
  try {
    const res = await netmoziTlsRequest(targetUrl, { ...options, clientIp, signal: options.signal || signal || null });
    if (res && res.statusCode === 200 && res.body && res.body.length > 50) {
      return res.body;
    }
  } catch (e) {}

  // Standard fallback — Phase 11I: pinned safeFetch on the fixed host
  // (fallback leg only; the TLS primary above is unchanged).
  try {
    const fRes = await safeFetchText(targetUrl, {
      method: options.method || 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        ...(options.headers || {})
      },
      body: options.body || null,
      signal: options.signal || signal || null,
      timeoutMs: 5000, maxBytes: 4 * 1024 * 1024,
      allowedHosts: ['dmdamedia.hu']
    });
    if (fRes.ok) return await fRes.text();
  } catch (e) {}

  return null;
}

async function scrapeDMDAMedia(meta) {
  const streams = [];
  const hu = meta.hungarianTitle || meta.englishTitle;
  if (!hu) return streams;
  const clientIp = meta.clientIp || null;

  const searchQueries = new Set();
  searchQueries.add(hu.trim());

  if (meta.englishTitle) {
    searchQueries.add(meta.englishTitle.trim());
  }

  // If title has a dash, e.g. "Wild Wild West - Vadiúj vadnyugat"
  if (hu.includes(' - ')) {
    const parts = hu.split(' - ').map(p => p.trim()).filter(Boolean);
    for (const part of parts) {
      if (part.length >= 3) searchQueries.add(part);
    }
  }

  for (const q of searchQueries) {
    try {
      const body = new URLSearchParams({ search: q }).toString();
      const html = await dmdaRequest('https://dmdamedia.hu/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
      }, clientIp, meta.signal);

      if (!html) continue;

      const links = [...html.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
        .map(m => ({
          url: m[1].split('?')[0],
          title: m[2].replace(/<[^>]+>/g, '').trim()
        }))
        .filter(l => {
          if (!l.url.startsWith('/') || l.url.length <= 2) return false;
          if (EXCLUDED_PATHS.has(l.url.toLowerCase())) return false;
          if (l.url.startsWith('/kategoria') || l.url.startsWith('/szineszek') || l.url.startsWith('/cdn-cgi')) return false;
          return true;
        });

      if (links.length === 0) continue;

      // Prefer links containing _film or _sorozat, or matching target title + ±1 year
      const normTarget = normalize(hu);
      const isSeries = meta.season != null && meta.episode != null;
      const targetYear = meta.year ? parseInt(meta.year, 10) : null;

      const scored = [];
      for (const item of links) {
        if (!isSeries && targetYear) {
          const candYears = extractCandidateYears(item.title, hu);
          if (candYears.length > 0 && !candYears.some(cy => Math.abs(cy - targetYear) <= 1)) {
            continue;
          }
        }

        let score = 0;
        const cleanCand = item.title
          .replace(/^(?:Film|Sorozat)\s+(?:[0-9.]+\s+)?/i, '')
          .replace(/\s+\d{4}$/, '')
          .trim();
        const normItem = normalize(cleanCand || item.title);
        if (normItem === normTarget) score += 100;
        else if (isTitleMatch(hu, cleanCand || item.title, meta.year, isSeries)) score += 50;

        if (!isSeries && targetYear) {
          const candYears = extractCandidateYears(item.title, hu);
          if (candYears.some(cy => Math.abs(cy - targetYear) <= 1)) score += 40;
        }

        if (isSeries && item.url.includes('_sorozat')) score += 30;
        if (!isSeries && item.url.includes('_film')) score += 30;

        if (score >= 50) {
          scored.push({ ...item, score });
        }
      }

      if (scored.length === 0) continue;
      scored.sort((a, b) => b.score - a.score);
      const candidates = scored.slice(0, 3);

      await Promise.all(candidates.map(async (item) => {
        let targetUrl = `https://dmdamedia.hu${item.url}`;

        // If series, navigate to specific season & episode
        if (meta.season != null && meta.episode != null) {
          const s = meta.season;
          const e = meta.episode;
          targetUrl = `https://dmdamedia.hu${item.url}/${s}.evad/${e}.resz`;
        }

        try {
          const pageHtml = await dmdaRequest(targetUrl, {}, clientIp, meta.signal);
          if (!pageHtml) return;

          let pageVerified = false;
          // Phase 11M: series pages get the IMDb-mismatch reject too.
          {
            const pageCheck = checkPageMetadata(pageHtml, meta);
            if (!pageCheck.match) return;
            pageVerified = pageCheck.verified === true;
          }

          const iframes = [...pageHtml.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]);

          // Also check server tabs (?a=filemoon#lejatszo, ?a=inda#lejatszo, ?a=videa#lejatszo, etc.)
          const tabMatches = [...pageHtml.matchAll(/href=["'](\?a=[^"'#]+)(?:#[^"']*)?["']/gi)].map(m => m[1]);
          const uniqueTabs = [...new Set(tabMatches)].slice(0, 3);

          if (uniqueTabs.length > 0) {
            await Promise.all(uniqueTabs.map(async (tab) => {
              try {
                const tabUrl = targetUrl + tab;
                const tHtml = await dmdaRequest(tabUrl, {}, clientIp, meta.signal);
                if (tHtml) {
                  const tIframes = [...tHtml.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]);
                  for (const ti of tIframes) {
                    if (!iframes.includes(ti)) iframes.push(ti);
                  }
                }
              } catch (e) {}
            }));
          }

          const seenUrls = new Set();
          let cleanItemTitle = (item.title || hu)
            .replace(/\r?\n/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(/^(?:Film|Sorozat)\s+(?:[0-9.]+\s+)?/i, '')
            .replace(/\s+\d{4}$/, '')
            .trim();
          if (!cleanItemTitle || cleanItemTitle.length < 2) cleanItemTitle = hu;

          for (const ifr of iframes) {
            let iframeSrc = ifr.startsWith('//') ? 'https:' + ifr : ifr;
            if (seenUrls.has(iframeSrc)) continue;
            seenUrls.add(iframeSrc);

            // 1. Videa embed (Direct MP4 extraction)
            if (iframeSrc.includes('videa.hu/player?v=')) {
              const vcodeMatch = iframeSrc.match(/v=([a-zA-Z0-9]{16})/);
              if (vcodeMatch) {
                const vcode = vcodeMatch[1];
                const vData = await extractVideaStreams(vcode);
                if (vData && !isValidRuntime(vData.duration, meta)) continue;
                const vStreams = vData?.sources || [];
                for (const vs of vStreams) {
                  const qualLabel = vs.height >= 1080 ? '1080p FHD' : vs.height >= 720 ? '720p HD' : `${vs.height}p`;
                  streams.push({
                    name: `[HU] DMDAMedia ${qualLabel}`,
                    title: `${cleanItemTitle}\n🇭🇺 DMDAMedia (Videa) • ${qualLabel} • 🔊 Nyelv ismeretlen`,
                    url: vs.url,
                    quality: vs.height >= 1080 ? '1080p' : vs.height >= 720 ? '720p' : '480p',
                    height: vs.height,
                    source: 'dmdamedia',
                    yearVerified: pageVerified
                  });
                }
                continue;
              }
            }

            // 2. Indavideo embed (Direct MP4 extraction)
            if (iframeSrc.includes('embed.indavideo.hu/player/video/') || iframeSrc.includes('indavideo.hu/player/video/')) {
              const ihashMatch = iframeSrc.match(/video\/([a-zA-Z0-9]+)/);
              if (ihashMatch) {
                const ihash = ihashMatch[1];
                const iData = await extractIndavideoStreams(ihash);
                if (iData && !isValidRuntime(iData.duration, meta)) continue;
                const iStreams = iData?.streams || iData?.sources || [];
                for (const is of iStreams) {
                  const qualLabel = is.height >= 1080 ? '1080p FHD' : is.height >= 720 ? '720p HD' : `${is.height}p`;
                  streams.push({
                    name: `[HU] DMDAMedia ${qualLabel}`,
                    title: `${cleanItemTitle}\n🇭🇺 DMDAMedia (Indavideo) • ${qualLabel} • 🔊 Nyelv ismeretlen`,
                    url: is.url,
                    quality: is.height >= 1080 ? '1080p' : is.height >= 720 ? '720p' : '480p',
                    height: is.height,
                    source: 'dmdamedia',
                    yearVerified: pageVerified
                  });
                }
                continue;
              }
            }
          }
        } catch (e) {}
      }));

      if (streams.length > 0) break;
    } catch (e) {}
  }

  return streams;
}

module.exports = {
  scrapeDMDAMedia
};
