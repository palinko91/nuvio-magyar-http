const { combineSignal } = require('../utils/deadline');
/**
 * Indavideo.hu Scraper
 * Extracts direct MP4 streams with authenticated CDN tokens from Indavideo.
 */

const { safeFetchText } = require('../utils/safeFetch');
const {
  isTitleMatch,
  isValidRuntime,
  hasVerifiedYearInTitle,
  extractUploadYearFromText,
  matchesEpisode
} = require('./videa');

function normalize(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const INDA_EXTRACT_CACHE = new Map();
const INDA_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_INDA_CACHE = 80;

async function extractIndavideoStreams(embHash, signal = null) {
  if (!embHash) return null;
  const cached = INDA_EXTRACT_CACHE.get(embHash);
  if (cached && Date.now() - cached.ts < INDA_CACHE_TTL_MS) {
    return cached.data;
  }
  try {
    const rnd = Math.floor(Math.random() * 2147483647);
    const dataUrl = `https://amfphp.indavideo.hu/SYm0json.php/player.playerHandler.getVideoData/${embHash}/12/?callback=json&_=${rnd}`;

    const res = await safeFetchText(dataUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://embed.indavideo.hu/'
      },
      signal, timeoutMs: 5000, maxBytes: 1024 * 1024,
      allowedHosts: ['indavideo.hu']
    });

    if (!res.ok) return null;
    let text = await res.text();
    if (text.startsWith('json(')) {
      text = text.slice(5, text.lastIndexOf(')'));
    }
    const json = JSON.parse(text);
    const data = json?.data;
    if (!data) return null;

    const title = data.title || '';
    const duration = parseInt(data.length || '0', 10) || 0;
    const uploadYear = extractUploadYearFromText(String(data.date || '')) || null;
    const filesh = data.filesh || {};
    const videoFiles = [];

    if (Array.isArray(data.video_files)) {
      videoFiles.push(...data.video_files);
    } else if (data.video_files && typeof data.video_files === 'object') {
      videoFiles.push(...Object.values(data.video_files));
    }
    if (data.video_file && !videoFiles.includes(data.video_file)) {
      videoFiles.push(data.video_file);
    }

    const streams = [];
    const seenHeights = new Set();

    for (const vUrl of videoFiles) {
      if (!vUrl || typeof vUrl !== 'string') continue;
      const heightMatch = vUrl.match(/\.(\d{3,4})\.mp4/);
      // Phase 11M: mirror the fixed utils copy — filename height is
      // 'declared'; no match is 0/'none' (never invented 360), and
      // tokens are height-exact only (never borrowed across heights).
      const height = heightMatch ? parseInt(heightMatch[1], 10) : 0;
      const heightSource = height > 0 ? 'declared' : 'none';
      const dedupeKey = height > 0 ? height : 'unknown';

      if (seenHeights.has(dedupeKey)) continue;
      seenHeights.add(dedupeKey);

      const token = height > 0 ? (filesh[height.toString()] || filesh[height] || '') : '';

      let finalUrl = vUrl.replace('??', '?');
      if (token) {
        finalUrl += `&token=${token}`;
      }

      streams.push({
        height,
        heightSource,
        url: finalUrl,
        title
      });
    }

    streams.sort((a, b) => b.height - a.height);
    const result = { title, videoTitle: title, duration, uploadYear, streams };
    if (INDA_EXTRACT_CACHE.size >= MAX_INDA_CACHE) {
      const oldest = INDA_EXTRACT_CACHE.keys().next().value;
      if (oldest !== undefined) INDA_EXTRACT_CACHE.delete(oldest);
    }
    INDA_EXTRACT_CACHE.set(embHash, { ts: Date.now(), data: result });
    return result;
  } catch (err) {
    return null;
  }
}

async function scrapeIndavideo(meta) {
  const streams = [];
  const hu = meta.hungarianTitle || meta.englishTitle;
  if (!hu) return streams;

  const isSeries = meta.season != null;
  const targetYear = meta.year ? parseInt(meta.year, 10) : null;

  const searchTerms = [];
  if (meta.season != null && meta.episode != null) {
    const s = meta.season;
    const e = meta.episode;
    const ePad = e.toString().padStart(2, '0');
    if (meta.episodeTitle) searchTerms.push(`${hu} ${meta.episodeTitle}`);
    searchTerms.push(`${hu} ${s} evad ${e} resz`);
    searchTerms.push(`${hu} ${e}. resz`);
    searchTerms.push(`${hu} S${s}E${ePad}`);
    searchTerms.push(hu);
  } else {
    searchTerms.push(hu);
    searchTerms.push(`${hu} teljes film`);
    if (meta.year) searchTerms.push(`${hu} ${meta.year}`);
  }

  const seenVideoUrls = new Set();
  const urlsToProcess = [];

  // Parallelize search page requests instead of running sequentially
  const searchHtmls = await Promise.all(
    searchTerms.slice(0, 3).map(async (term) => {
      try {
        const searchUrl = `https://indavideo.hu/search?search=${encodeURIComponent(term)}&view=detailed&sort_mode=magic`;
        const res = await safeFetchText(searchUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          },
          signal: meta.signal, timeoutMs: 4000, maxBytes: 4 * 1024 * 1024,
          allowedHosts: ['indavideo.hu']
        });
        return res.ok ? await res.text() : '';
      } catch {
        return '';
      }
    })
  );

  for (const html of searchHtmls) {
    if (!html) continue;
    const videoLinks = [...html.matchAll(/href=["'](https?:\/\/(?:[a-z0-9-]+\.)?indavideo\.hu\/video\/[^"'#\s]+)["']/gi)].map(m => m[1]);
    for (const vUrl of videoLinks) {
      if (!seenVideoUrls.has(vUrl)) {
        seenVideoUrls.add(vUrl);
        urlsToProcess.push(vUrl);
        if (urlsToProcess.length >= 6) break;
      }
    }
    if (urlsToProcess.length >= 6) break;
  }

  await Promise.all(urlsToProcess.map(async (videoPageUrl) => {
    try {
      const pageRes = await safeFetchText(videoPageUrl.replace(/^http:\/\//i, 'https://'), {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        signal: meta.signal, timeoutMs: 4000, maxBytes: 4 * 1024 * 1024,
        allowedHosts: ['indavideo.hu']
      });
      if (!pageRes.ok) return;

      const pHtml = await pageRes.text();
      const hashMatch = pHtml.match(/id=['"]emb_hash['"][^>]+value=['"]([^'"]+)['"]/i) ||
                        pHtml.match(/value=['"]([^'"]+)['"][^>]+id=['"]emb_hash['"]/i) ||
                        pHtml.match(/embed\.indavideo\.hu\/player\/video\/([a-zA-Z0-9]+)/);

      if (!hashMatch) return;
      const embHash = hashMatch[1];

      const vData = await extractIndavideoStreams(embHash);
      if (!vData || !vData.streams || vData.streams.length === 0) return;

      const uploadYear = vData.uploadYear || extractUploadYearFromText(pHtml);

      // 1. Strict runtime check (±10 min + 4% PAL speedup)
      if (!isValidRuntime(vData.duration, meta)) return;

      // 2. Upload-year sanity check: reject videos uploaded before targetYear
      if (!isSeries && targetYear && uploadYear && uploadYear < targetYear) return;

      // 3. Check title match (±1 year)
      if (!isTitleMatch(hu, vData.title, meta.year, isSeries) && (!meta.englishTitle || !isTitleMatch(meta.englishTitle, vData.title, meta.year, isSeries))) {
        return;
      }

      if (isSeries && !matchesEpisode(vData.title, meta.season, meta.episode, meta.episodeTitle)) {
        return;
      }

      const yearVerified = isSeries || !targetYear ||
        hasVerifiedYearInTitle(vData.title, targetYear, hu) ||
        (meta.englishTitle && hasVerifiedYearInTitle(vData.title, targetYear, meta.englishTitle));
      const warnBadge = (!yearVerified && !isSeries && targetYear) ? ' [⚠️ Év?]' : '';
      const warnNote = (!yearVerified && !isSeries && targetYear) ? ' • ⚠️ Évszám nincs a címben' : '';

      for (const s of vData.streams) {
        const known = s.height > 0 && s.heightSource !== 'none';
        const qualLabel = !known ? 'MP4' : s.height >= 1080 ? '1080p FHD' : s.height >= 720 ? '720p HD' : `${s.height}p`;
        streams.push({
          name: `[HU] Indavideo ${qualLabel}${warnBadge}`,
          title: `${vData.title}\n🇭🇺 Indavideo.hu • ${qualLabel} • Közvetlen MP4${warnNote}`,
          url: s.url,
          quality: !known ? 'MP4' : s.height >= 1080 ? '1080p' : s.height >= 720 ? '720p' : '480p',
          height: known ? s.height : 0,
          heightSource: known ? 'declared' : 'none',
          source: 'indavideo',
          yearVerified
        });
      }
    } catch (e) {
      // ignore
    }
  }));

  return streams;
}

module.exports = {
  scrapeIndavideo,
  extractIndavideoStreams
};
