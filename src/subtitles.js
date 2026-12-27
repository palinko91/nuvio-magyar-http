/**
 * Hungarian Subtitles Provider (OpenSubtitles v3 + TMDB->IMDb Bridge)
 * Returns direct .srt subtitle URLs with zero proxying. The upstream
 * subs5 URLs under `/subencoding-stremio-utf8/` are already transcoded
 * to UTF-8 by Stremio's server (verified live: valid UTF-8 bytes,
 * `Content-Type: …; charset=utf-8`), so the wire encoding we declare
 * must be UTF-8 there — see resolveWireSubEncoding. Declaring the
 * upstream *source* encoding (e.g. CP1250 for Hungarian files) makes
 * clients that honor SubEncoding decode UTF-8 bytes as CP1250 and
 * show mojibake (elvégre → elvĂ©gre family).
 */

const { safeFetchText } = require('./utils/safeFetch');
const TMDB_API_KEY = process.env.TMDB_API_KEY || 'ffe7ef8916c61835264d2df68276ddc2';
const SUBTITLES_CACHE = new Map();
const IMDB_FROM_TMDB_CACHE = new Map();
const CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 150;

/**
 * Encoding of the bytes actually served at `url`.
 *
 * - subs5 `/subencoding-stremio-utf8/` URLs: Stremio's server transcodes
 *   the source file to UTF-8 (the `senc=` query only tells it the source
 *   encoding; output verified UTF-8 for CP1250/CP1252/UTF-8/Unknown
 *   sources). Declaring the source encoding here corrupts decoding in
 *   clients that honor SubEncoding, so always declare UTF-8.
 * - Any other URL: pass the upstream declaration through; missing or
 *   `Unknown` falls back to UTF-8 (the historical default).
 * Pure; never throws.
 */
function resolveWireSubEncoding(url, declared) {
  const d = typeof declared === 'string' ? declared.trim() : '';
  try {
    const u = new URL(String(url || ''));
    if (u.pathname.includes('/subencoding-stremio-utf8/')) return 'UTF-8';
  } catch {}
  if (!d || /^unknown$/i.test(d)) return 'UTF-8';
  return d;
}

function setBoundedCache(map, key, val) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, val);
}

/**
 * Resolves a `tmdb:<id>` (optional `:season:episode`) identifier into an IMDb `tt...` identifier.
 */
const { combineSignal } = require('./utils/deadline');
const { subtitlesLimiter } = require('./utils/limiter');

async function resolveImdbIdForSubtitles(type, rawId, signal = null) {
  const clean = String(rawId || '').trim();
  if (clean.startsWith('tt')) return clean;
  if (!clean.startsWith('tmdb:')) return null;

  const parts = clean.split(':');
  const tmdbNum = parts[1];
  if (!tmdbNum || !/^\d+$/.test(tmdbNum)) return null;

  const suffix = parts.length >= 4 ? `:${parts[2]}:${parts[3]}` : '';
  const mapKey = `${type}:${tmdbNum}`;
  let imdbBase = IMDB_FROM_TMDB_CACHE.get(mapKey);

  if (!imdbBase) {
    const kind = type === 'series' ? 'tv' : 'movie';
    try {
      const url = `https://api.themoviedb.org/3/${kind}/${tmdbNum}/external_ids?api_key=${TMDB_API_KEY}`;
      const res = await safeFetchText(url, { signal, timeoutMs: 3000, maxBytes: 1024 * 1024, allowedHosts: ['themoviedb.org'] });
      if (res.ok) {
        const data = JSON.parse(await res.text());
        if (data?.imdb_id && String(data.imdb_id).startsWith('tt')) {
          imdbBase = String(data.imdb_id);
          setBoundedCache(IMDB_FROM_TMDB_CACHE, mapKey, imdbBase);
        }
      }
    } catch {}
  }

  return imdbBase ? `${imdbBase}${suffix}` : null;
}

/**
 * Fetches Hungarian subtitles (`lang === 'hun'`) from OpenSubtitles v3 Stremio addon.
 * @param {string} type 'movie' or 'series'
 * @param {string} rawId IMDb (`tt...` or `tt...:S:E`) or TMDB (`tmdb:...`) ID
 * @returns {Promise<Array>} Normalized Hungarian subtitle objects
 */
async function getSubtitles(type, rawId, opts = {}) {
  const callerSignal = opts && opts.signal ? opts.signal : null;
  let cleanId = String(rawId || '').replace(/\.json$/i, '').trim();
  try {
    cleanId = decodeURIComponent(cleanId);
  } catch {}
  if (!cleanId) return [];

  const stremioType = type === 'series' ? 'series' : 'movie';
  const cacheKey = `${stremioType}:${cleanId}`;
  const cached = SUBTITLES_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.subtitles;
  }

  // Phase 10 (D1/D2): bounded concurrency inside the loader (cache
  // hits above never consume a slot); overload propagates so the HTTP
  // layer can degrade to {subtitles:[]} + Retry-After. No inflight
  // dedup exists here, so the caller's own signal is safe to thread.
  let releaseSubtitles = null;
  try {
    releaseSubtitles = await subtitlesLimiter.acquire({ signal: callerSignal });
  } catch (e) {
    if (callerSignal && callerSignal.aborted) return [];
    throw e;
  }
  try {
  const targetId = await resolveImdbIdForSubtitles(stremioType, cleanId, callerSignal);
  if (!targetId || !targetId.startsWith('tt')) {
    return [];
  }

  try {
    const url = `https://opensubtitles-v3.strem.io/subtitles/${stremioType}/${encodeURIComponent(targetId)}.json`;
    const res = await safeFetchText(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json'
      },
      signal: callerSignal, timeoutMs: 4500, maxBytes: 2 * 1024 * 1024,
      allowedHosts: ['opensubtitles-v3.strem.io']
    });
    if (!res.ok) return [];

    const data = JSON.parse(await res.text());
    const rawList = Array.isArray(data?.subtitles) ? data.subtitles : [];
    const seenUrls = new Set();
    const hunSubtitles = [];

    for (const s of rawList) {
      if (!s || !s.url) continue;
      const lang = String(s.lang || '').toLowerCase().trim();
      if (lang !== 'hun' && lang !== 'hu') continue;
      if (seenUrls.has(s.url)) continue;
      seenUrls.add(s.url);

      hunSubtitles.push({
        id: String(s.id || `hu-${hunSubtitles.length + 1}`),
        url: String(s.url),
        lang: 'hun',
        SubEncoding: resolveWireSubEncoding(s.url, s.SubEncoding),
        movieReleaseName: s.movieReleaseName || s.subtitleFileName || 'Magyar felirat'
      });
    }

    setBoundedCache(SUBTITLES_CACHE, cacheKey, { ts: Date.now(), subtitles: hunSubtitles });
    return hunSubtitles;
  } catch {
    return [];
  }
  } finally {
    if (releaseSubtitles) { try { releaseSubtitles(); } catch {} }
  }
}

module.exports = { getSubtitles, resolveWireSubEncoding };
