const { combineSignal } = require('../utils/deadline');
const { safeFetchText } = require('../utils/safeFetch');
/**
 * Videa.hu Scraper & Direct Stream Extractor
 * Extracts 1080p, 720p, etc. direct MP4 streams using native RC4 XML decryption.
 * Features strict duration, category, and title matching so only real, full movies/episodes are returned.
 */

// (STATIC_SECRET lives in src/utils/videa_indavideo.js, its only user;
// an unused duplicate constant previously sat here.)

function rc4Decrypt(cipherBuf, keyStr) {
  const key = Buffer.from(keyStr, 'utf-8');
  const S = [];
  for (let i = 0; i < 256; i++) S[i] = i;

  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) % 256;
    const tmp = S[i];
    S[i] = S[j];
    S[j] = tmp;
  }

  let i = 0;
  j = 0;
  const out = Buffer.alloc(cipherBuf.length);
  for (let m = 0; m < cipherBuf.length; m++) {
    i = (i + 1) % 256;
    j = (j + S[i]) % 256;
    const tmp = S[i];
    S[i] = S[j];
    S[j] = tmp;
    out[m] = cipherBuf[m] ^ S[(S[i] + S[j]) % 256];
  }
  return out.toString('utf-8');
}

/**
 * Extracts streams using fcode (Videa's internal format used to bypass noembed blocks).
 */
async function extractVideaFCodeStreams(fcode, signal = null) {
  try {
    const playerUrl = `https://videa.hu/player?f=${encodeURIComponent(fcode)}&s=%7B%22loc%22%3A1%7D`;
    const resp = await safeFetchText(playerUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Referer': 'https://videa.hu/'
      },
      signal, timeoutMs: 6000, maxBytes: 2 * 1024 * 1024,
      allowedHosts: ['videa.hu']
    });
    if (!resp.ok) return null;

    const html = await resp.text();
    const nonceMatch = html.match(/_xt\s*=\s*"([^"]+)"/);
    if (!nonceMatch) return null;

    const _xt = nonceMatch[1];
    const e = _xt.split('');
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let t = '';
    for (let i = 0; i < 8; i++) t += chars.charAt(Math.floor(Math.random() * chars.length));

    const c = {};
    const o = "xHb0ZvME5q8CBcoQi6AngerDu3FGO9fkUlwPmLVY_RTzj2hJIS4NasXWKy1td7p";
    let r = ["e", "a", "g", "j", "d", "c", "h", "i", "b", "f"];

    for (let i = 0; i < e.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += e[i];
    }
    c[r[0]] = t;

    const d = c.a + c.g + c.j + c.d;
    const u = c.c + c.h + c.i + c.b;
    let m = "";
    for (let i = 0; i < d.length; i++) {
      m += u.charAt(i - (o.indexOf(d.charAt(i)) - 31));
    }

    r = ["f", "h", "c", "b", "i"];
    for (let i = 0; i < m.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += m.charAt(i);
    }
    c[r[0]] = "";

    const _s = c.e;
    const _t = c.h + c.c;

    const xmlUrl = `https://videa.hu/player/xml?f=${encodeURIComponent(fcode)}&s=%7B%22loc%22%3A1%7D&_s=${encodeURIComponent(_s)}&_t=${encodeURIComponent(_t)}`;
    const xmlResp = await safeFetchText(xmlUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Referer': 'https://videa.hu/'
      },
      signal, timeoutMs: 6000, maxBytes: 4 * 1024 * 1024,
      allowedHosts: ['videa.hu']
    });
    const xs = xmlResp.headers.get('x-videa-xs') || '';
    c.f = xs;
    const raw = await xmlResp.text();

    let xmlStr = '';
    if (raw.startsWith('<?xml')) {
      xmlStr = raw;
    } else {
      const key = c.b + c.i + c.e + c.f;
      const cipherBuf = Buffer.from(raw, 'base64');
      xmlStr = rc4Decrypt(cipherBuf, key);
    }

    if (!xmlStr.includes('<video_source')) return null;

    const titleMatch = xmlStr.match(/<title>([^<]+)<\/title>/);
    const durationMatch = xmlStr.match(/<duration>(\d+)<\/duration>/);
    const videoTitle = titleMatch ? titleMatch[1].trim() : 'Videa Stream';
    const duration = durationMatch ? parseInt(durationMatch[1], 10) : 0;
    const uploadYear = extractUploadYearFromText(xmlStr) || extractUploadYearFromText(html);

    const sources = [];
    const sourceRegex = /<video_source\s+([^>]+)>([^<]+)<\/video_source>/g;
    let match;
    while ((match = sourceRegex.exec(xmlStr)) !== null) {
      const attrs = match[1];
      let url = match[2];
      if (url.startsWith('//')) url = 'https:' + url;

      const nameMatch = attrs.match(/name="([^"]+)"/);
      const heightMatch = attrs.match(/height="([^"]+)"/);
      const expMatch = attrs.match(/exp="([^"]+)"/);

      const name = nameMatch ? nameMatch[1] : 'unknown';
      const height = heightMatch ? heightMatch[1] : '';
      const exp = expMatch ? expMatch[1] : '';

      const hashMatch = xmlStr.match(new RegExp(`<hash_value_${name}>([^<]+)<\\/hash_value_${name}>`));
      if (hashMatch && exp) {
        const sep = url.includes('?') ? '&' : '?';
        url = `${url}${sep}md5=${hashMatch[1]}&expires=${exp}`;
      }

      const hNum = parseInt(height, 10) || (name.includes('1080') ? 1080 : name.includes('720') ? 720 : 480);
      sources.push({
        name,
        height: hNum,
        url,
        videoTitle,
        duration,
        uploadYear
      });
    }

    return { videoTitle, duration, uploadYear, sources };
  } catch (e) {
    return null;
  }
}

const VIDEA_EXTRACT_CACHE = new Map();
const VIDEA_INFLIGHT = new Map();
const VIDEA_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_VIDEA_CACHE = 80;

/**
 * Extracts streams and metadata (including duration in seconds) from a Videa video code
 * with in-memory TTL caching and concurrent request deduplication.
 */
async function extractVideaStreams(vcode, signal = null) {
  if (!vcode) return null;
  const cached = VIDEA_EXTRACT_CACHE.get(vcode);
  if (cached && Date.now() - cached.ts < VIDEA_CACHE_TTL_MS) {
    return cached.data;
  }
  if (VIDEA_INFLIGHT.has(vcode)) {
    return VIDEA_INFLIGHT.get(vcode);
  }
  const promise = _extractVideaStreamsUncached(vcode, signal)
    .then(data => {
      VIDEA_INFLIGHT.delete(vcode);
      if (data) {
        if (VIDEA_EXTRACT_CACHE.size >= MAX_VIDEA_CACHE) {
          const oldest = VIDEA_EXTRACT_CACHE.keys().next().value;
          if (oldest !== undefined) VIDEA_EXTRACT_CACHE.delete(oldest);
        }
        VIDEA_EXTRACT_CACHE.set(vcode, { ts: Date.now(), data });
      }
      return data;
    })
    .catch(() => {
      VIDEA_INFLIGHT.delete(vcode);
      return null;
    });
  VIDEA_INFLIGHT.set(vcode, promise);
  return promise;
}

async function _extractVideaStreamsUncached(vcode, signal = null) {
  try {
    const playerUrl = `https://videa.hu/player?v=${vcode}`;
    const resp = await safeFetchText(playerUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      signal, timeoutMs: 6000, maxBytes: 2 * 1024 * 1024,
      allowedHosts: ['videa.hu']
    });
    if (!resp.ok) return null;

    const html = await resp.text();
    const nonceMatch = html.match(/_xt\s*=\s*"([^"]+)"/);
    if (!nonceMatch) return null;

    const _xt = nonceMatch[1];
    const e = _xt.split('');
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let t = '';
    for (let i = 0; i < 8; i++) t += chars.charAt(Math.floor(Math.random() * chars.length));

    const c = {};
    const o = "xHb0ZvME5q8CBcoQi6AngerDu3FGO9fkUlwPmLVY_RTzj2hJIS4NasXWKy1td7p";
    let r = ["e", "a", "g", "j", "d", "c", "h", "i", "b", "f"];

    for (let i = 0; i < e.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += e[i];
    }
    c[r[0]] = t;

    const d = c.a + c.g + c.j + c.d;
    const u = c.c + c.h + c.i + c.b;
    let m = "";
    for (let i = 0; i < d.length; i++) {
      m += u.charAt(i - (o.indexOf(d.charAt(i)) - 31));
    }

    r = ["f", "h", "c", "b", "i"];
    for (let i = 0; i < m.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += m.charAt(i);
    }
    c[r[0]] = "";

    const _s = c.e;
    const _t = c.h + c.c;

    const xmlUrl = `https://videa.hu/player/xml?v=${vcode}&_s=${encodeURIComponent(_s)}&_t=${encodeURIComponent(_t)}`;
    const xmlResp = await safeFetchText(xmlUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      },
      signal, timeoutMs: 6000, maxBytes: 4 * 1024 * 1024,
      allowedHosts: ['videa.hu']
    });
    const xs = xmlResp.headers.get('x-videa-xs') || '';
    c.f = xs;
    const raw = await xmlResp.text();

    let xmlStr = '';
    if (raw.startsWith('<?xml')) {
      xmlStr = raw;
    } else {
      const key = c.b + c.i + c.e + c.f;
      const cipherBuf = Buffer.from(raw, 'base64');
      xmlStr = rc4Decrypt(cipherBuf, key);
    }

    if (xmlStr.includes('panelstyle="noembed"')) {
      const pageUrlMatch = xmlStr.match(/<error[^>]*>(https?:\/\/videa\.hu\/videok\/[^<]+)<\/error>/);
      if (pageUrlMatch) {
        try {
          const pageRes = await safeFetchText(pageUrlMatch[1], {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            timeoutMs: 5000, maxBytes: 2 * 1024 * 1024,
            allowedHosts: ['videa.hu'],
          });
          if (pageRes.ok) {
            const pageHtml = await pageRes.text();
            const fMatch = pageHtml.match(/\/player\?f=([a-zA-Z0-9_\.]+)/);
            if (fMatch) {
              const fData = await extractVideaFCodeStreams(fMatch[1]);
              if (fData && fData.sources && fData.sources.length > 0) {
                return fData;
              }
            }
          }
        } catch (e) {}
      }
      return null;
    }

    if (xmlStr.includes('<error') || !xmlStr.includes('<video_source')) {
      return null;
    }

    const titleMatch = xmlStr.match(/<title>([^<]+)<\/title>/);
    const durationMatch = xmlStr.match(/<duration>(\d+)<\/duration>/);
    const videoTitle = titleMatch ? titleMatch[1].trim() : 'Videa Stream';
    const duration = durationMatch ? parseInt(durationMatch[1], 10) : 0;
    const uploadYear = extractUploadYearFromText(xmlStr) || extractUploadYearFromText(html);

    const sources = [];
    const sourceRegex = /<video_source\s+([^>]+)>([^<]+)<\/video_source>/g;
    let match;
    while ((match = sourceRegex.exec(xmlStr)) !== null) {
      const attrs = match[1];
      let url = match[2];
      if (url.startsWith('//')) url = 'https:' + url;

      const nameMatch = attrs.match(/name="([^"]+)"/);
      const widthMatch = attrs.match(/width="([^"]+)"/);
      const heightMatch = attrs.match(/height="([^"]+)"/);
      const expMatch = attrs.match(/exp="([^"]+)"/);

      const name = nameMatch ? nameMatch[1] : 'unknown';
      const width = widthMatch ? widthMatch[1] : '';
      const height = heightMatch ? heightMatch[1] : '';
      const exp = expMatch ? expMatch[1] : '';

      const hashMatch = xmlStr.match(new RegExp(`<hash_value_${name}>([^<]+)<\\/hash_value_${name}>`));
      if (hashMatch && exp) {
        const sep = url.includes('?') ? '&' : '?';
        url = `${url}${sep}md5=${hashMatch[1]}&expires=${exp}`;
      }

      const hNum = parseInt(height, 10) || (name.includes('1080') ? 1080 : name.includes('720') ? 720 : 480);
      sources.push({
        name,
        width,
        height: hNum,
        url,
        videoTitle,
        duration,
        uploadYear
      });
    }

    return { videoTitle, duration, uploadYear, sources };
  } catch (err) {
    return null;
  }
}

/**
 * Extracts a 4-digit upload year from Videa/Indavideo XML, JSON, or HTML metadata.
 */
function extractUploadYearFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const patterns = [
    /<(?:upload_date|created_at|date|pubDate)>[^<]*?\b(20\d{2})\b/i,
    /["'](?:uploadDate|datePublished|upload_date|created_at)["']\s*:\s*["'](20\d{2})/i,
    /\b(20\d{2})[.\-/](?:0[1-9]|1[0-2])[.\-/](?:0[1-9]|[12]\d|3[01])\b/
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const y = parseInt(m[1], 10);
      if (y >= 2005 && y <= 2030) return y;
    }
  }
  return null;
}

/**
 * Extracts 4-digit candidate release years from a title, ignoring any 4-digit number
 * that is part of the movie's own title (e.g. "1917", "2012", "1984", "2001").
 */
function extractCandidateYears(candidateTitle, targetTitle = '') {
  if (!candidateTitle) return [];
  const titleYears = new Set(
    [...String(targetTitle || '').matchAll(/\b(19\d\d|20\d\d)\b/g)].map(m => parseInt(m[1], 10))
  );
  const found = [];
  for (const m of String(candidateTitle).matchAll(/\b(19\d\d|20\d\d)\b/g)) {
    const y = parseInt(m[1], 10);
    if (!titleYears.has(y)) {
      found.push(y);
    }
  }
  return found;
}

/**
 * Returns true if candidateTitle explicitly contains a 4-digit year within ±1 of targetYear.
 */
function hasVerifiedYearInTitle(candidateTitle, targetYear, targetTitle = '') {
  if (!targetYear || !candidateTitle) return false;
  const tYear = parseInt(targetYear, 10);
  if (isNaN(tYear)) return false;
  const years = extractCandidateYears(candidateTitle, targetTitle);
  return years.some(y => Math.abs(y - tYear) <= 1);
}

/**
 * Validates stream duration against official IMDb/TMDB runtime.
 * For movies with known runtime: ±10 minutes with a 4% PAL speedup allowance on the lower bound.
 */
function isValidRuntime(durationSeconds, meta) {
  if (!durationSeconds || durationSeconds <= 0) return true;
  const isMovie = !meta || !(meta.type === 'series' || meta.type === 'tv' || meta.season != null);

  if (meta && meta.runtimeMinutes && meta.runtimeMinutes > 0) {
    const targetSec = meta.runtimeMinutes * 60;
    if (isMovie) {
      const palAdjustedSec = Math.round(targetSec * 0.96); // 4% PAL 25fps speedup
      const minSec = Math.max(1800, palAdjustedSec - 600); // -10 min
      const maxSec = targetSec + 600;                      // +10 min
      return durationSeconds >= minSec && durationSeconds <= maxSec;
    } else {
      const minSec = Math.max(300, Math.round(targetSec * 0.60) - 300);
      const maxSec = Math.round(targetSec * 1.45) + 600;
      return durationSeconds >= minSec && durationSeconds <= maxSec;
    }
  }

  return isMovie
    ? (durationSeconds >= 2400 && durationSeconds <= 18000)
    : (durationSeconds >= 300 && durationSeconds <= 7200);
}

/**
 * Inspects a scraped movie/series detail page HTML for IMDb ID (tt...) and release year (±1 year).
 * Returns { match: boolean, verified: boolean, reason?: string }.
 */
function checkPageMetadata(pageHtml, meta) {
  if (!pageHtml || !meta) return { match: true, verified: false };
  // Phase 11M: season 0 (specials) is a series — `!meta.season` used
  // to misroute specials into the movie year branch.
  const isMovie = !(meta.type === 'series' || meta.type === 'tv' || meta.season != null);

  // 1. Check explicit IMDb ID on the page (100% authoritative like pengu.uk)
  if (meta.imdbId && /^tt\d+$/.test(meta.imdbId)) {
    const imdbMatches = [
      ...pageHtml.matchAll(/imdb\.com\/title\/(tt\d+)/gi),
      ...pageHtml.matchAll(/\[imdb:(tt\d+)\]/gi)
    ].map(m => m[1].toLowerCase());

    if (imdbMatches.length > 0) {
      const targetImdb = meta.imdbId.toLowerCase();
      if (imdbMatches.includes(targetImdb)) {
        return { match: true, verified: true, reason: 'imdb' };
      }
      return { match: false, verified: true, reason: 'imdb_mismatch' };
    }
  }

  // 2. Check explicit release year on the page for movies (±1 year tolerance)
  if (isMovie && meta.year) {
    const tYear = parseInt(meta.year, 10);
    if (!isNaN(tYear)) {
      const yearPatterns = [
        /<span[^>]*class=["'][^"']*\byear\b[^"']*["'][^>]*>\s*(19\d\d|20\d\d)\s*<\/span>/i,
        /<span[^>]*class=["'][^"']*\bdate\b[^"']*["'][^>]*>[^<]*?\b(19\d\d|20\d\d)\b\s*<\/span>/i,
        /(?:Év|Évjárat|Megjelenés(?:\s+éve)?|Kiadás(?:\s+éve)?)\s*:\s*(?:<[^>]+>\s*)*(19\d\d|20\d\d)\b/i,
        /<h1[^>]*>[^<]*?\((19\d\d|20\d\d)\)/i,
        /<title>[^<]*?\((19\d\d|20\d\d)\)/i
      ];

      for (const re of yearPatterns) {
        const m = pageHtml.match(re);
        if (m && m[1]) {
          const pYear = parseInt(m[1], 10);
          if (Math.abs(pYear - tYear) <= 1) {
            return { match: true, verified: true, reason: 'year' };
          }
          return { match: false, verified: true, reason: 'year_mismatch' };
        }
      }
    }
  }

  return { match: true, verified: false };
}

// Terms indicating music, clips, trailers, or sports/motorsport race broadcasts that should not be treated as a movie/series
const JUNK_TITLE_REGEX = /\b(filmzene|zene|soundtrack|ost|paródia|parodia|főcímdal|focimdal|trailer|előzetes|elozetes|párbaj|parbaj|interjú|interju|dán állami|nagydíj|nagydij|időmérő|idomero|szabadedzés|szabadedzes|futam|sprintkvalifikáció|boxutca|forma-?1|formula-?1|gameplay|végigjátszás|vegigjatszas|összefoglaló|osszefoglalo)\b/i;

function isTitleMatch(targetTitle, candidateTitle, targetYear, isSeries = false) {
  if (!targetTitle || !candidateTitle) return false;
  if (JUNK_TITLE_REGEX.test(candidateTitle)) return false;

  const norm = (s) => s.toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let cleanTarget = targetTitle.replace(/\s*[-–:]\s*(a film|the movie|film|sorozat)\s*$/i, "").trim();
  if (!cleanTarget) cleanTarget = targetTitle;

  const normTarget = norm(cleanTarget);
  const normCand = norm(candidateTitle);

  if (!isSeries) {
    const targetHasNumber = /\b([2-9]|ii|iii|iv|v|vi)\b/i.test(normTarget);
    const candHasNumber = /\b([2-9]|ii|iii|iv|v|vi)\b/i.test(normCand);
    if (!targetHasNumber && candHasNumber) return false;

    if (targetYear) {
      const tYear = parseInt(targetYear, 10);
      if (!isNaN(tYear)) {
        const candYears = extractCandidateYears(normCand, normTarget);
        if (candYears.length > 0 && !candYears.some(cy => Math.abs(cy - tYear) <= 1)) {
          return false;
        }
      }
    }

    // For ultra-short titles (e.g. "F1", "Up", "It"), require movie context or exact year so random F1 races/clips are rejected
    if (normTarget.length <= 3) {
      const hasWord = new RegExp("\\b" + normTarget + "\\b", "i").test(normCand);
      if (!hasWord) return false;
      const hasMovieCue = /\b(film|teljes|mozi|szinkron|szinkronos|magyarul|felirat|feliratos|hd|1080p|720p|brad pitt)\b/i.test(normCand);
      const hasExactYear = targetYear && normCand.includes(String(targetYear));
      return Boolean(hasMovieCue || hasExactYear || normCand === normTarget);
    }
  }

  const stopWords = ["egy", "nem", "mint", "hogy", "the", "and", "film", "teljes", "magyarul", "online", "szinkronos"];
  const targetWords = normTarget.split(" ").filter(w => w.length >= 2 && !stopWords.includes(w));

  if (targetWords.length === 0) {
    const rawWords = normTarget.split(" ").filter(w => w.length >= 2);
    if (rawWords.length === 0) {
      return new RegExp("\\b" + normTarget + "\\b", "i").test(normCand);
    }
    return rawWords.every(w => new RegExp("\\b" + w + "\\b", "i").test(normCand));
  }

  if (targetWords.length === 1 && targetWords[0].length <= 3) {
    return new RegExp("\\b" + targetWords[0] + "\\b", "i").test(normCand);
  }

  const matched = targetWords.filter(w => {
    if (w.length <= 3) return new RegExp("(?:^|\\s)" + w + "(?:\\s|$)", "i").test(normCand);
    return new RegExp("(?:^|\\s)" + w, "i").test(normCand);
  });

  if (targetWords.length <= 2) {
    return matched.length === targetWords.length;
  }
  const ratio = matched.length / targetWords.length;
  return ratio >= 0.6;
}

function matchesEpisode(title, season, episode, epTitle = '') {
  // Phase 11O: season/episode 0 (specials) are real values — missing
  // means null/undefined only, never falsy.
  if (season == null && episode == null) return true;
  const t = title.toLowerCase();
  const sNum = season != null ? parseInt(season, 10) : null;
  const eNum = episode != null ? parseInt(episode, 10) : null;
  // Phase 11K (Agent A): episode-title comparison must use the same
  // diacritic-insensitive form as title matching — raw includes()
  // never matched unaccented candidate titles against accented
  // episode titles (and vice versa).
  const normEp = (s) => String(s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const tNorm = normEp(t);
  const epNorm = epTitle && epTitle.length >= 4 ? normEp(epTitle) : '';
  const epTitleHit = !!epNorm && tNorm.includes(epNorm);

  // Reject immediately if an explicit "X. évad" or "Season X" in the title contradicts the requested season
  const evadMatch = t.match(/(\d+)\s*\.?\s*[eé]vad/i) || t.match(/season\s*(\d+)/i);
  if (evadMatch && sNum != null) {
    const s = parseInt(evadMatch[1], 10);
    if (!isNaN(s) && s !== sNum) {
      return false;
    }
  }

  // Check SxxExx or sxxexx or SxEx
  const seMatch = t.match(/s(\d+)\s*e(\d+)/i) || t.match(/(\d+)x(\d+)/i);
  if (seMatch) {
    const s = parseInt(seMatch[1], 10);
    const e = parseInt(seMatch[2], 10);
    return e === eNum && (sNum == null || s === sNum || isNaN(s));
  }

  // Phase 11P: an explicit episode number contradicts the request —
  // epTitle similarity must not override numeric evidence.
  if (eNum != null) {
    const explicitEp = (t.match(/(\d+)\s*\.?\s*r[eé]sz/i) || t.match(/(\d+)\s*\.?\s*epizód/i) || t.match(/episode\s*(\d+)/i) || [])[1];
    if (explicitEp != null && parseInt(explicitEp, 10) !== eNum) return false;
  }

  // If requesting Season > 1 (or Season 0 specials) and there is no
  // SxxExx / NxM / "X. évad" in the title (unless episode title
  // matches), reject bare "N. rész" — it carries no season evidence.
  if (sNum != null && sNum !== 1 && !evadMatch) {
    if (epTitleHit) {
      return true;
    }
    return false;
  }

  // If episode title is known (e.g. "A vérdíj")
  if (epTitleHit) {
    return true;
  }

  // Check "X. rész" or "X.resz"
  const reszMatch = t.match(/(\d+)\s*\.?\s*r[eé]sz/i);
  if (reszMatch) {
    const e = parseInt(reszMatch[1], 10);
    return e === eNum;
  }

  // Check "X. epizód"
  const epMatch = t.match(/(\d+)\s*\.?\s*epiz[oó]d/i);
  if (epMatch) {
    const e = parseInt(epMatch[1], 10);
    return e === eNum;
  }

  // Check "Episode X" / "Epizód X" (number after the word)
  const epAfterMatch = t.match(/\b(?:episode|epiz[oó]d)\s*(\d+)/i);
  if (epAfterMatch) {
    const e = parseInt(epAfterMatch[1], 10);
    return e === eNum;
  }

  // Phase 11K (Agent A): when an episode was requested and none of the
  // notations above matched, the title carries no positive episode
  // evidence — do not default-accept (a bare show title silently
  // matched every episode). Season-only requests keep accepting here
  // (contradicting seasons were already rejected above).
  if (eNum != null && !isNaN(eNum)) return false;
  return true;
}

/**
 * Phase 11K consolidation (Agent A/E): anchored season-title test for
 * season-page gates (filmezek). The previous substring test
 * `title.includes(season + '.')` matched "11." when season=1 and any
 * incidental "1." in a title. Accepts only explicit season encodings:
 * "N. évad", "Season N", or SxE with matching S. No season requested
 * (or unparseable) keeps the historical accept.
 */
function matchesSeasonTitle(title, season) {
  if (season == null) return true;
  const s = parseInt(season, 10);
  if (!Number.isFinite(s)) return true;
  const t = String(title || '').toLowerCase();
  if (new RegExp('(^|[^0-9])' + s + '\\s*\\.?\\s*(?:évad|evad)\\b').test(t)) return true;
  if (new RegExp('\\bseason\\s*0*' + s + '(?![0-9])').test(t)) return true;
  if (new RegExp('\\bs0*' + s + 'e\\d').test(t)) return true;
  return false;
}

/**
 * Searches Videa.hu for a movie/episode and returns validated full-length streaming links.
 */
async function scrapeVidea(meta) {
  const streams = [];
  const hu = meta.hungarianTitle || meta.englishTitle;
  if (!hu) return streams;

  const isMovie = meta.type === 'movie' || meta.season == null;
  const targetYear = meta.year ? parseInt(meta.year, 10) : null;

  const searchTerms = [];
  if (meta.season != null && meta.episode != null) {
    const s = meta.season;
    const e = meta.episode;
    const sPad = String(s).padStart(2, '0');
    const ePad = String(e).padStart(2, '0');
    if (meta.episodeTitle) {
      searchTerms.push(`${hu} ${meta.episodeTitle}`);
    }
    searchTerms.push(`${hu} S${sPad}E${ePad}`);
    searchTerms.push(`${hu} ${e}. resz`);
    searchTerms.push(`${hu} ${s}x${ePad}`);
  } else {
    // Movies: Prioritize year-specific query first so remakes (e.g. 2016 vs 1960) surface first
    if (meta.year) searchTerms.push(`${hu} ${meta.year}`);
    searchTerms.push(`${hu} teljes film`);
    searchTerms.push(`${hu} teljes film magyarul`);
    searchTerms.push(hu);
  }

  const SKIP_CATEGORIES = new Set([
    'zene', 'emberek-vlogok', 'hirek-politika', 'vicces',
    'sport', 'jarmuvek', 'jatek', 'allatok', 'tudomany-technika'
  ]);
  const seenVideoIds = new Set();
  const candidateItems = [];

  // Parallel search-page fetching drops typical Videa latency from ~5s down to ~1.5s
  const searchHtmlList = await Promise.all(
    searchTerms.slice(0, 4).map(async (term) => {
      try {
        const searchUrl = `https://videa.hu/kereses/${encodeURIComponent(term)}`;
        const res = await safeFetchText(searchUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
          signal: meta.signal, timeoutMs: 4000, maxBytes: 4 * 1024 * 1024,
          allowedHosts: ['videa.hu']
        });
        return res.ok ? await res.text() : '';
      } catch {
        return '';
      }
    })
  );

  const linkRegex = /href=["'](https?:\/\/videa\.hu)?\/videok\/([^/"'\s]+)\/[^"'#\s]+-([A-Za-z0-9]{16})["']/g;
  for (const html of searchHtmlList) {
    if (!html) continue;
    let m;
    let addedForTerm = 0;
    linkRegex.lastIndex = 0;
    while ((m = linkRegex.exec(html)) !== null) {
      const category = m[2];
      const vid = m[3];
      if (SKIP_CATEGORIES.has(category) || seenVideoIds.has(vid)) continue;
      seenVideoIds.add(vid);
      const snippet = html.slice(Math.max(0, (m.index || 0) - 250), Math.min(html.length, (m.index || 0) + 500));
      const cardUploadYear = extractUploadYearFromText(snippet);
      candidateItems.push({ vid, cardUploadYear });
      addedForTerm++;
      if (addedForTerm >= 6 || candidateItems.length >= 22) break;
    }
    if (candidateItems.length >= 22) break;
  }

  // Parallel stream extraction across all top candidates
  const videoDataList = await Promise.all(
    candidateItems.map(async (item) => {
      const data = await extractVideaStreams(item.vid, meta.signal || null).catch(() => null);
      if (data && !data.uploadYear && item.cardUploadYear) {
        data.uploadYear = item.cardUploadYear;
      }
      return data;
    })
  );

  for (const videoData of videoDataList) {
    if (!videoData || !videoData.sources || videoData.sources.length === 0) continue;

    // 1. Strict Duration Filter (±10 min + 4% PAL speedup against official IMDb/TMDB runtime):
    if (!isValidRuntime(videoData.duration, meta)) {
      continue;
    }

    // 2. Upload-year sanity check: a video uploaded before targetYear cannot be that movie
    if (isMovie && targetYear && videoData.uploadYear && videoData.uploadYear < targetYear) {
      continue;
    }

    // 3. Title filter: ignore music / parody / clips / F1 races
    if (JUNK_TITLE_REGEX.test(videoData.videoTitle)) {
      continue;
    }

    // 4. Title relevance match: must match searched title (and ±1 year / sequel rules for movies)
    if (!isTitleMatch(hu, videoData.videoTitle, meta.year, !isMovie) && !isTitleMatch(meta.englishTitle, videoData.videoTitle, meta.year, !isMovie)) {
      continue;
    }

    // 5. Strict episode filter for series:
    if (!isMovie && !matchesEpisode(videoData.videoTitle, meta.season, meta.episode, meta.episodeTitle)) {
      continue;
    }

    const durationMins = Math.round(videoData.duration / 60);
    const yearVerified = !isMovie || !targetYear ||
      hasVerifiedYearInTitle(videoData.videoTitle, targetYear, hu) ||
      hasVerifiedYearInTitle(videoData.videoTitle, targetYear, meta.englishTitle);
    const warnBadge = (!yearVerified && isMovie && targetYear) ? ' [⚠️ Év?]' : '';
    const warnNote = (!yearVerified && isMovie && targetYear) ? ' • ⚠️ Évszám nincs a címben' : '';

    for (const vs of videoData.sources) {
      const qualLabel = vs.height >= 1080 ? '1080p FHD' : vs.height >= 720 ? '720p HD' : `${vs.height}p`;
      streams.push({
        name: `[HU] Videa ${qualLabel}${warnBadge}`,
        title: `${videoData.videoTitle}\n🇭🇺 Videa.hu • ${qualLabel} • ${durationMins} perc • Teljes film${warnNote}`,
        url: vs.url,
        quality: vs.height >= 1080 ? '1080p' : vs.height >= 720 ? '720p' : '480p',
        height: vs.height,
        source: 'videa',
        yearVerified,
        behaviorHints: {
          bingeGroup: `hu-videa-${qualLabel}`
        }
      });
    }

    const verified1080 = streams.filter(s => s.height >= 1080 && s.yearVerified !== false).length;
    if (verified1080 >= 6 || streams.length >= 16) break;
  }

  return streams;
}

module.exports = {
  scrapeVidea,
  extractVideaStreams,
  extractVideaFCodeStreams,
  isTitleMatch,
  isValidRuntime,
  hasVerifiedYearInTitle,
  extractCandidateYears,
  extractUploadYearFromText,
  checkPageMetadata,
  matchesEpisode,
  matchesSeasonTitle
};
