/**
 * Sorozat.cc Scraper (Hungarian series provider for Nuvio & Stremio).
 *
 * Sorozat.cc is a Laravel + Livewire site. Series, season and episode data
 * are server-rendered; per-episode source links are loaded through the
 * public `series.episode-links` Livewire component:
 *
 *   season page  ->  getLinks(ep, episodeId, seriesId)  ->  link ids
 *                ->  setIframeUrl(episodeId, linkId)     ->  iframeVideo | embedUrl
 *
 * All calls use a fresh anonymous session (cookies auto-issued by the site,
 * never persisted); no login is required. Embeds are resolved through the
 * shared hoster resolvers (`resolveAnyEmbed`, incl. the DTube extractor).
 */
const { cfRequest } = require('../utils/http');
const { safeFetchText } = require('../utils/safeFetch');
const { resolveAnyEmbed, extractDtube } = require('../utils/hosters');
const { decodeHunter } = require('../utils/crypto_decoders');
const { combineSignal } = require('../utils/deadline');
// Phase 12: stage diagnostics through the closed scraper_status allowlist.
// No-op outside an ALS diagnostic context; never throws.
function diag(code, stage) {
  try { require('../utils/scraper_status').noteReason(code, stage); } catch {}
}

const BASE = 'https://sorozat.cc';
// Phase 12: link attempts are batched and stop at the first playable
// batch (see resolveLinkTargetsInBatches). The attempt cap only bounds
// failure paths — unlike the old fixed first-4 slice, supported links
// ranked after several unsupported/dead ones are still reached.
// Phase 13: measured episodes carry ~14 hoster links; a cap of 10
// silently discarded ranks 11-14 even when every earlier link failed
// unsupported/dead. The cap is now 16 (still bounded) with batch size
// 4 at the call site: ceil(16/4)=4 waves, no worse than the old
// ceil(10/2)=5 (adversarial E correction — 16-at-3 would be 6).
// Per-link work is additionally bounded by the extractor aggregate
// deadline (playerExtract totalBudgetMs) and the caller signal; the
// Phase 12A evidence-aware early stop is unchanged: search still
// stops as soon as a media-proven HU stream at known height >= 720
// settles, and settled siblings survive the provider race abort.
const MAX_LINK_ATTEMPTS_PER_EPISODE = 16;
// Phase 12A: hoster resolutions abandoned by an abort/early-stop keep
// running detached (their own internal timeouts bound them). Count them
// process-wide and refuse to start new batches while too many are in
// flight, so repeated aborted scrapes cannot accumulate unbounded work.
let detachedResolveCount = 0;
const MAX_DETACHED_RESOLUTIONS = 8;
const PAGE_TIMEOUT_MS = 7000;
const LW_TIMEOUT_MS = 7000;
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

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

// Query -> series candidates (6h, bounded). Series ids/slugs are stable.
const searchCache = new Map();
const SEARCH_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SEARCH_CACHE = 50;

// `seriesId:season` -> { html, ts } (10 min, bounded). Stores parsed HTML
// only; Livewire snapshots are re-extracted per call and stale snapshots
// are retried once against a freshly fetched page (never cached blindly).
const seasonPageCache = new Map();
const seasonPageInflight = new Map();
let seasonFetchSeq = 0;
const PAGE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_PAGE_CACHE = 64;

const sorozatccTitleCache = new Map();
const sorozatccSlugCache = new Map();
// Title/slug values are stored as { v, ts } with a TTL so a slug the site
// has since changed (or a mis-parsed first sighting) expires instead of
// poisoning the series until process restart. Plain-string values (set by
// older code/tests) are tolerated as non-expiring.
const SLUG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TITLE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function timedCacheGet(map, key, ttlMs) {
  const entry = map.get(String(key));
  if (entry == null) return '';
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry.v === 'string') {
    if (Date.now() - (entry.ts || 0) < ttlMs) return entry.v;
    map.delete(String(key));
  }
  return '';
}
function timedCacheSet(map, key, value) {
  setBoundedCache(map, String(key), { v: value, ts: Date.now() }, 5000);
}

function getSorozatCcTitle(seriesId) {
  return timedCacheGet(sorozatccTitleCache, seriesId, TITLE_CACHE_TTL_MS);
}

function getSorozatCcSlug(seriesId) {
  return timedCacheGet(sorozatccSlugCache, seriesId, SLUG_CACHE_TTL_MS);
}

function setBoundedSlugCache(map, key, value) {
  timedCacheSet(map, key, value);
}

/**
 * Validates a canonical Sorozat.cc slug (`rick-es-morty`).
 * Slugs are lowercase-hyphenated ASCII; anything else (titles with spaces
 * or unicode, encoded blobs) is not a slug. Pure; never throws.
 */
function isSorozatCcSlug(s) {
  return typeof s === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(s);
}

function safeDecodeURIComponent(v) {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/**
 * Single source of truth for the provider ID scheme.
 *
 * Canonical (emitted) formats, slug always at a fixed position:
 *   series:  sorozatcc:series:{seriesId}:{slug}
 *   episode: sorozatcc:series:{seriesId}:{slug}:{season}:{episode}[:{title}]
 *
 * Legacy formats (accepted for backward compatibility):
 *   sorozatcc:series:{seriesId}[:{season}[:{episode}[:{title}]]]
 * where a numeric 4th part means season. Some slugs ARE purely numeric
 * (e.g. the series "1923" -> slug "1923"): a numeric 4th part is treated
 * as a slug when the slug registry confirms it, when it is implausible
 * as a season number (>200), or when the id has the canonical 4-segment
 * shape slug:season:episode:title (three numerics then a title part).
 *
 * Returns { seriesId, slug, season, episode, title } or null for malformed
 * ids. Never throws. Never mistakes an episode title for a slug.
 */
function parseSorozatCcId(rawId) {
  try {
    const parts = String(rawId || '').split(':');
    if (parts[0] !== 'sorozatcc' || parts[1] !== 'series' || !parts[2]) return null;
    const out = { seriesId: parts[2], slug: '', season: null, episode: null, title: '' };
    const p3 = parts[3] || '';
    const p4 = parts[4] || '';
    const p5 = parts[5] || '';
    const p6 = parts[6] || '';
    if (!p3) return out;
    if (/^\d+$/.test(p3)) {
      const n3 = parseInt(p3, 10);
      let registrySlug = '';
      try { registrySlug = getSorozatCcSlug(parts[2]); } catch {}
      const tripleNumericWithTitle = /^\d+$/.test(p4) && /^\d+$/.test(p5) && !!p6;
      const p3IsSlug = registrySlug === p3 || n3 > 200 || tripleNumericWithTitle;
      if (!p3IsSlug) {
        out.season = n3;
        if (p4 && !/^\d+$/.test(p4)) return null;
        if (p4) out.episode = parseInt(p4, 10);
        if (p5) out.title = safeDecodeURIComponent(p5);
        return out;
      }
      // Purely numeric slug: fall through to the slug branch below.
    }
    if (!isSorozatCcSlug(p3)) return null;
    out.slug = p3;
    if (p4) {
      if (!/^\d+$/.test(p4)) return null;
      out.season = parseInt(p4, 10);
      if (p5) {
        if (!/^\d+$/.test(p5)) return null;
        out.episode = parseInt(p5, 10);
        if (p6) out.title = safeDecodeURIComponent(p6);
      }
    }
    return out;
  } catch {
    return null;
  }
}

function setBoundedCache(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Extracts a Livewire component snapshot + CSRF token + session cookies
 * from a rendered page. Pure; never throws. Only name=value cookie pairs
 * are kept; values are never logged.
 */
function extractLivewireState(html, componentName) {
  try {
    const h = String(html || '');
    let snapshot = null;
    // Attribute-encoded JSON never contains a raw quote (all quotes are
    // entity-encoded, in either named or numeric form), so the value runs
    // to the closing quote before the next wire: attribute.
    const re = /wire:snapshot="([\s\S]*?)"\s+wire:(?:effects|id)/g;
    let m;
    while ((m = re.exec(h)) !== null) {
      let decoded = m[1]
        .replace(/&quot;/g, '"')
        .replace(/&#34;/g, '"')
        .replace(/&#x22;/gi, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#38;/g, '&')
        .replace(/&#x26;/gi, '&')
        .replace(/&#039;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&#x27;/gi, "'")
        .replace(/&lt;/g, '<')
        .replace(/&#60;/g, '<')
        .replace(/&#x3c;/gi, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#62;/g, '>')
        .replace(/&#x3e;/gi, '>');
      try {
        const parsed = JSON.parse(decoded);
        if (parsed && parsed.memo && parsed.memo.name === componentName) {
          snapshot = decoded;
          break;
        }
      } catch {}
    }
    if (!snapshot) return null;
    const csrfMatch = h.match(/name="csrf-token" content="([^"]+)"/);
    return { snapshot, csrf: csrfMatch ? csrfMatch[1] : '' };
  } catch {
    return null;
  }
}

/**
 * Splits a cfRequest set-cookie header into request-safe name=value pairs
 * plus the decoded XSRF token value for the X-XSRF-TOKEN header.
 * Pure; never throws.
 */
function parseCookieHeader(setCookieValue) {
  let cookie = '';
  let xsrf = '';
  try {
    const parts = String(setCookieValue || '').split(';');
    const pairs = [];
    for (const part of parts) {
      const seg = part.trim();
      if (!seg || /^(path|domain|expires|max-age|secure|httponly|samesite)=/i.test(seg)) continue;
      if (!seg.includes('=')) continue;
      const eq = seg.indexOf('=');
      const name = seg.slice(0, eq).trim();
      const val = seg.slice(eq + 1).trim();
      if (!name || pairs.some(p => p.startsWith(name + '='))) continue;
      pairs.push(`${name}=${val}`);
      if (name.toLowerCase() === 'xsrf-token' && !xsrf) {
        try {
          xsrf = decodeURIComponent(val);
        } catch {
          xsrf = val;
        }
      }
    }
    cookie = pairs.join('; ');
  } catch {}
  return { cookie, xsrf };
}

/**
 * Builds a Livewire v3 `/livewire/update` JSON body for one method call
 * (or a `updates` sync such as the live search input). Pure; never throws.
 */
function buildLivewireBody(snapshot, { method = null, params = [], updates = {} } = {}) {
  const calls = method ? [{ path: '', method, params }] : [];
  return JSON.stringify({ components: [{ snapshot, updates, calls }] });
}

/**
 * Parses a Livewire update JSON response into the refreshed snapshot plus
 * the rendered HTML fragment. Pure; never throws.
 */
function parseLivewireResponse(text) {
  try {
    const data = JSON.parse(String(text || ''));
    const comp = data && data.components && data.components[0];
    if (!comp || !comp.snapshot) return null;
    const snapshot = typeof comp.snapshot === 'string' ? comp.snapshot : JSON.stringify(comp.snapshot);
    const html = (comp.effects && comp.effects.html) || '';
    return { snapshot, html };
  } catch {
    return null;
  }
}

/**
 * Normalizes a Livewire session context for reuse across calls.
 * Accepts only a complete state object ({ snapshot, cookie, xsrf, csrf,
 * pageUrl }); anything else (including a raw snapshot string, which cannot
 * carry cookies/headers) is rejected so malformed calls fail closed into a
 * fresh-page retry instead of sending a snapshot-less payload.
 * Pure; never throws. Never mutates its input.
 */
function normalizeLivewireSession(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const snapshot = typeof input.snapshot === 'string' && input.snapshot ? input.snapshot : null;
    if (!snapshot) return null;
    JSON.parse(snapshot);
    return {
      snapshot,
      cookie: typeof input.cookie === 'string' ? input.cookie : '',
      xsrf: typeof input.xsrf === 'string' ? input.xsrf : '',
      csrf: typeof input.csrf === 'string' ? input.csrf : '',
      pageUrl: typeof input.pageUrl === 'string' ? input.pageUrl : ''
    };
  } catch {
    return null;
  }
}

/**
 * Builds Livewire update request headers from an explicit session state.
 * Pure; never throws. Only name=value cookie pairs travel; values are
 * never logged (this module emits no logs at all).
 */
function buildLivewireHeaders(state, pageUrl) {
  const s = state || {};
  return {
    'Content-Type': 'application/json',
    Accept: 'text/html, application/xhtml+xml',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Livewire': 'true',
    ...(s.csrf ? { 'X-CSRF-TOKEN': s.csrf } : {}),
    ...(s.xsrf ? { 'X-XSRF-TOKEN': s.xsrf } : {}),
    ...(s.cookie ? { Cookie: s.cookie } : {}),
    Referer: s.pageUrl || pageUrl,
    Origin: BASE
  };
}

/**
 * Performs one Livewire component call against a page URL. Accepts an
 * optional previously returned `session` object and reuses its exact
 * snapshot/cookies/headers without refetching; the shared object is only
 * ever read, never mutated, so concurrent calls may safely share it.
 * On any failure (HTTP error, 419, unparsable response) retries once with
 * a freshly fetched page before giving up. Returns
 * { snapshot, html, session } or null. Never throws.
 */
async function livewireCall(pageUrl, componentName, { method = null, params = [], updates = {}, session = null, maxAttempts = 2, signal = null } = {}) {
  let state = normalizeLivewireSession(session);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal && signal.aborted) return null;
    try {
      if (!state) {
        const pageRes = await cfRequest(pageUrl, { timeoutMs: PAGE_TIMEOUT_MS, signal });
        if (!pageRes || !pageRes.text) return null;
        const extracted = extractLivewireState(pageRes.text, componentName);
        if (!extracted) return null;
        const ck = parseCookieHeader(pageRes.headers && pageRes.headers['set-cookie']);
        state = { snapshot: extracted.snapshot, cookie: ck.cookie, xsrf: ck.xsrf, csrf: extracted.csrf, pageUrl };
      }
      const body = buildLivewireBody(state.snapshot, { method, params, updates });
      const postRes = await cfRequest(`${BASE}/livewire/update`, {
        method: 'POST',
        body,
        timeoutMs: LW_TIMEOUT_MS,
        signal,
        headers: buildLivewireHeaders(state, pageUrl)
      });
      if (postRes && postRes.status === 200 && postRes.text) {
        const parsed = parseLivewireResponse(postRes.text);
        if (parsed && parsed.snapshot) {
          return { snapshot: parsed.snapshot, html: parsed.html, session: { ...state, snapshot: parsed.snapshot } };
        }
      }
    } catch {}
    // Stale snapshot / expired session: drop everything and refetch fresh.
    state = null;
  }
  return null;
}

/**
 * Parses the Sorozatok-section of a Livewire search response into
 * [{ seriesId, slug, title, year, poster }]. Pure; never throws.
 */
function parseSeriesSearchResults(html) {
  const out = [];
  try {
    const h = String(html || '');
    const sectionMatch = h.match(/aria-label="Sorozatok"[\s\S]*?<\/section>/i);
    const scope = sectionMatch ? sectionMatch[0] : h;
    const re = /<a[^>]+href="(\/sorozat\/(\d+)\/([^"]+))"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    const seen = new Set();
    while ((m = re.exec(scope)) !== null) {
      const seriesId = m[2];
      if (!seriesId || seen.has(seriesId)) continue;
      const block = m[4] || '';
      const titleMatch = block.match(/<h6[^>]*>([^<]+)<\/h6>/i);
      const title = (titleMatch ? titleMatch[1] : '').trim();
      if (!title) continue;
      seen.add(seriesId);
      const yearMatch = block.match(/<p[^>]*>(\d{4})?<\/p>/i);
      const imgMatch = block.match(/<img[^>]+src="([^"]+)"/i);
      const imgSrc = imgMatch ? imgMatch[1] : '';
      out.push({
        seriesId,
        slug: m[3],
        title,
        year: (yearMatch && yearMatch[1]) || '',
        poster: imgSrc.startsWith('http') ? imgSrc : (imgSrc ? `${BASE}${imgSrc}` : '')
      });
    }
  } catch {}
  return out;
}

/**
 * Builds the ordered, normalized-deduplicated list of raw search queries
 * from the available titles. Each query is tried independently until a
 * reliable match is found; duplicates never cause repeat requests.
 * Pure; never throws.
 */
function buildTitleQueries(cleanTitle, englishTitle) {
  try {
    const seen = new Set();
    const out = [];
    for (const t of [cleanTitle, englishTitle]) {
      const s = String(t || '').trim();
      if (!s) continue;
      const key = normalizeTitle(s);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Public series search. Returns [{ seriesId, slug, title, year, poster }]
 * for series-type queries; [] for anything else or on failure.
 * Never throws; no login required.
 */
async function searchSorozatCc(query, type = null, opts = {}) {
  try {
    if (type && type !== 'series' && type !== 'tv') return [];
    const clean = String(query || '').trim();
    if (clean.length < 2) return [];
    const cacheKey = normalizeTitle(clean);
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < (cached.ttlMs || SEARCH_CACHE_TTL_MS)) return cached.results;
    const res = await livewireCall(`${BASE}/`, 'search', { updates: { searchkeyword: clean }, signal: (opts && opts.signal) || null });
    if (!res) diag('provider_request_failed', 'site');
    const results = res && res.html ? parseSeriesSearchResults(res.html) : [];
    // Empty results may be a transient Livewire failure: cache them only
    // briefly so a failure cannot suppress discovery for hours. Results
    // of an aborted fetch are never cached (detached late writes must
    // not poison later requests).
    const ttlMs = results.length ? SEARCH_CACHE_TTL_MS : 2 * 60 * 1000;
    if (!((opts && opts.signal && opts.signal.aborted))) {
      setBoundedCache(searchCache, cacheKey, { ts: Date.now(), results, ttlMs }, MAX_SEARCH_CACHE);
    }
    return results;
  } catch {
    diag('provider_request_failed', 'site');
    return [];
  }
}

/**
 * Picks the best series candidate for normalized HU/EN query titles.
 * Exact normalized match wins; the anime-spinoff style suffixes
 * (e.g. "Rick és Morty: Anime") never equal the bare query. Pure.
 */
function pickSeriesCandidate(candidates, normTargets, targetYear = null) {
  try {
    const list = Array.isArray(candidates) ? candidates : [];
    const targets = (Array.isArray(normTargets) ? normTargets : []).filter(Boolean);
    if (list.length === 0 || targets.length === 0) return null;
    for (const c of list) {
      const normTitle = normalizeTitle(c.title);
      if (targets.some(t => t === normTitle)) {
        if (targetYear && c.year && Math.abs(parseInt(c.year, 10) - targetYear) > 2) continue;
        return c;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Public sitemap slug index (last resort for legacy bare series ids that
 * carry neither slug nor title). The sitemap is a verified public route
 * listing /sorozat/{id}/{slug} for every series; fetched at most once per
 * day and parsed into an in-memory map. Never throws.
 */
let slugIndexCache = null;
let slugIndexTime = 0;
const SLUG_INDEX_TTL_MS = 24 * 60 * 60 * 1000;
const SLUG_INDEX_MAX_BYTES = 15 * 1024 * 1024;

async function fetchSorozatCcSlugIndex() {
  try {
    if (slugIndexCache && Date.now() - slugIndexTime < SLUG_INDEX_TTL_MS) return slugIndexCache;
    // Phase 11H: migrated to safeFetch — the streamed byte cap replaces
    // the post-buffer 15 MiB check (whole sitemap held in memory first).
    const res = await safeFetchText(`${BASE}/sitemap.xml`, {
      headers: { 'User-Agent': BROWSER_UA },
      timeoutMs: 25000, maxBytes: SLUG_INDEX_MAX_BYTES,
      allowedHosts: ['sorozat.cc']
    });
    if (!res || !res.ok) return slugIndexCache || new Map();
    const text = await res.text();
    if (!text || text.length > SLUG_INDEX_MAX_BYTES) return slugIndexCache || new Map();
    const map = new Map();
    const re = /\/sorozat\/(\d+)\/([a-z0-9]+(?:-[a-z0-9]+)*)/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!map.has(m[1])) map.set(m[1], m[2]);
    }
    if (map.size > 0) {
      slugIndexCache = map;
      slugIndexTime = Date.now();
    }
    return map.size > 0 ? map : (slugIndexCache || new Map());
  } catch {
    return slugIndexCache || new Map();
  }
}

/**
 * Resolves a canonical slug for a series id through every verified public
 * route, cheapest first: in-memory caches, exact title search, then the
 * public sitemap index. Used for legacy bare ids; canonical new-format ids
 * never reach the network here. Returns '' when unresolvable. Never throws.
 */
async function resolveSeriesSlug(seriesId, cachedTitle = '') {
  try {
    const sid = String(seriesId || '');
    if (!sid) return '';
    const cached = getSorozatCcSlug(sid);
    if (cached) return cached;
    if (cachedTitle) {
      const found = await searchSorozatCc(cachedTitle, 'series');
      const exact = (found || []).find(c => String(c.seriesId) === String(sid));
      if (exact && exact.slug) {
        setBoundedSlugCache(sorozatccSlugCache, sid, exact.slug);
        return exact.slug;
      }
    }
    const index = await fetchSorozatCcSlugIndex();
    const slug = index.get(sid) || '';
    if (slug) setBoundedSlugCache(sorozatccSlugCache, sid, slug);
    return slug;
  } catch {
    return '';
  }
}

/**
 * Fetches a season page (HTML only). The bundled Livewire snapshot is NOT
 * trusted across calls: every Livewire interaction re-extracts state from
 * HTML and retries once with a fresh fetch on failure.
 */
const PAGE_PARTIAL_TTL_MS = 60 * 1000;
async function fetchSeasonPageRaw(seriesId, slug, season, { force = false, signal = null, cfRequestFn = null } = {}) {
  const key = `${seriesId}:${slug}:${season}`;
  if (signal && signal.aborted) return { status: null, html: null, completeness: 'aborted' };
  if (!force) {
    const cached = seasonPageCache.get(key);
    if (cached && Date.now() - cached.ts < (cached.ttlMs || PAGE_CACHE_TTL_MS)) {
      return { status: 200, html: cached.html, completeness: cached.completeness || 'partial' };
    }
  }
  let promise = seasonPageInflight.get(key);
  if (!promise) {
    const seq = ++seasonFetchSeq;
    // Deferred start (Promise.resolve().then) so the finally cleanup can
    // never observe an uninitialized binding if the fetch fn throws
    // synchronously; the rejected promise is always removed from the
    // inflight map. The shared fetch runs WITHOUT any single caller's
    // signal (cfRequest's own timeoutMs bounds it) so one caller's abort
    // cannot poison joiners; per-caller abort is applied by racing below.
    promise = Promise.resolve().then(async () => {
      try {
        const url = `${BASE}/sorozat/${seriesId}/${slug}/evad/${season}`;
        const doFetch = typeof cfRequestFn === 'function' ? cfRequestFn : cfRequest;
        let res = null;
        try { res = await doFetch(url, { timeoutMs: PAGE_TIMEOUT_MS, signal: null }); } catch { res = null; }
        const status = res && Number.isFinite(res.status) ? res.status : null;
        const html = status === 200 && res && res.text ? res.text : null;
        if (!html) return { status, html: null, completeness: 'failed' };
        const cls = classifySeasonPageHtml(html);
        // Write-order guard: a slow fetch that started earlier must not
        // overwrite the entry written by a fetch that started later.
        const existing = seasonPageCache.get(key);
        const newerAlreadyWrote = existing && Number.isFinite(existing.fetchedSeq) && existing.fetchedSeq > seq;
        if (!newerAlreadyWrote && (cls.completeness === 'complete' || cls.completeness === 'partial' || cls.completeness === 'empty')) {
          const existingFreshComplete = existing && existing.completeness === 'complete' && Date.now() - existing.ts < (existing.ttlMs || PAGE_CACHE_TTL_MS);
          if (!(existingFreshComplete && cls.completeness !== 'complete')) {
            setBoundedCache(seasonPageCache, key, {
              ts: Date.now(), html, completeness: cls.completeness, fetchedSeq: seq,
              ttlMs: cls.completeness === 'complete' ? PAGE_CACHE_TTL_MS : PAGE_PARTIAL_TTL_MS,
            }, MAX_PAGE_CACHE);
          }
        }
        return { status, html, completeness: cls.completeness };
      } finally {
        if (seasonPageInflight.get(key) === promise) seasonPageInflight.delete(key);
      }
    });
    seasonPageInflight.set(key, promise);
  }
  if (!signal) return promise;
  // Per-caller abort: this caller stops waiting (its own deadline), the
  // shared fetch continues for joiners and may still populate the cache.
  if (typeof signal.addEventListener !== 'function') return promise;
  let onAbort = null;
  const abortedP = new Promise(res => { onAbort = () => res('__aborted__'); signal.addEventListener('abort', onAbort, { once: true }); });
  try {
    const raced = await Promise.race([promise.then(() => '__done__', () => '__done__'), abortedP]);
    if (raced === '__aborted__') return { status: null, html: null, completeness: 'aborted' };
    return await promise;
  } finally {
    try { signal.removeEventListener('abort', onAbort); } catch {}
  }
}

async function fetchSeasonPage(seriesId, slug, season, opts = {}) {
  const r = await fetchSeasonPageRaw(seriesId, slug, season, opts);
  return r.html;
}

/**
 * Season numbers linked from a page's HTML (`/sorozat/{id}/{slug}/evad/<n>`).
 * Scoped to this series id when such links exist (recommendation widgets
 * link other series); falls back to all matches. Pure; never throws.
 */
function extractSeasonLinks(html, seriesId) {
  const scoped = new Set();
  const all = new Set();
  try {
    for (const m of String(html || '').matchAll(/\/sorozat\/(\d+)\/[^\"]*?\/evad\/(\d+)/gi)) {
      const n = parseInt(m[2], 10);
      if (!Number.isFinite(n)) continue;
      all.add(n);
      if (!seriesId || m[1] === String(seriesId)) scoped.add(n);
    }
  } catch {}
  return scoped.size ? scoped : all;
}

/**
 * Extracts the IMDb id linked from a season/series page for cross-checking.
 * Pure; never throws.
 */
function extractImdbId(html) {
  try {
    const m = String(html || '').match(/imdb\.com\/title\/(tt\d+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Parses episode identity from Livewire `getLinks(ep, episodeId, seriesId)`
 * call sites. Each episode row carries exactly one such call, so this is
 * robust against the nested expandable link tables that break naive
 * `<tr>…</tr>` row matching (the `N. epizód` label cell itself lives outside
 * the episode-{id} row). Returns [{ ep, epId, seriesId }]. Pure; never throws.
 */
function parseEpisodeRows(html) {
  const out = [];
  try {
    const h = String(html || '');
    const re = /getLinks\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)\)/g;
    let m;
    const seen = new Set();
    while ((m = re.exec(h)) !== null) {
      const epId = m[2];
      if (seen.has(epId)) continue;
      seen.add(epId);
      out.push({ ep: parseInt(m[1], 10), epId, seriesId: m[3] });
    }
  } catch {}
  return out;
}

/**
 * Secondary episode-identity parser for pages where the primary
 * `getLinks(...)` call sites are absent (e.g. link-less placeholder rows
 * still carry `<tr id="episode-{id}">` with an "N. rész" number cell).
 * Extracts only real episode ids/numbers present in the markup — never
 * invents source links. Returns [{ ep, epId, seriesId }]. Pure.
 */
function parseEpisodeRowsFallback(html, seriesId) {
  const out = [];
  try {
    const h = String(html || '');
    const rowRe = /<tr[^>]*\bid=["']episode-(\d+)["']/gi;
    const starts = [];
    let m;
    while ((m = rowRe.exec(h)) !== null) starts.push({ epId: m[1], index: m.index, end: rowRe.lastIndex });
    const seen = new Set();
    for (let i = 0; i < starts.length; i++) {
      const { epId, end } = starts[i];
      if (seen.has(epId)) continue;
      const chunkEnd = i + 1 < starts.length ? starts[i + 1].index : Math.min(h.length, end + 6000);
      const chunk = h.slice(end, Math.min(chunkEnd, end + 6000));
      const nm = chunk.match(/(\d+)\s*\.?\s*(?:r[eé]sz|epiz[oó]d)/i);
      if (!nm) continue;
      seen.add(epId);
      out.push({ ep: parseInt(nm[1], 10), epId, seriesId: String(seriesId || '') });
    }
  } catch {}
  return out;
}

function hasEpisodeMarkers(html) {
  try {
    return /<tr[^>]*\bid=["']episode-\d+["']/i.test(String(html || ''));
  } catch {
    return false;
  }
}

/**
 * Phase 12: a season page is cacheable as a complete-season snapshot
 * only when it carries episode evidence (episode row markers or parsed
 * getLinks rows). Marker-less 200 responses are returned to the caller
 * but never cached. Pure; never throws.
 */
function isCacheableSeasonHtml(html) {
  try {
    if (!html) return false;
    return hasEpisodeMarkers(html) || parseEpisodeRows(html).length > 0;
  } catch {
    return false;
  }
}

/**
 * Phase 12A season-page completeness classification. Evidence, in order:
 * anti-bot/challenge markup -> 'invalid'; episode evidence (row markers
 * or parsed getLinks rows) plus a closed document (</html> at end) and
 * balanced table tags -> 'complete'; episode evidence without document
 * closure -> 'partial' (truncated render — the requested episode may be
 * present, but the season as a whole is not proven retrieved); a closed
 * document with no episode evidence -> 'empty'; a structurally unusable
 * fragment -> 'invalid'. Sorozat.cc season pages are single-page
 * enumerations (no pagination/lazy-load controls observed), so document
 * closure + tag balance is the completeness evidence available; sites
 * without such evidence must stay conservative ('partial').
 * Pure; never throws.
 */
function classifySeasonPageHtml(html) {
  try {
    const raw = String(html || '');
    if (!raw.trim()) return { completeness: 'invalid', hasEpisodeEvidence: false, closedDocument: false };
    // Evidence and structural counts must come from markup, not from
    // comments or script strings (Livewire payloads embed markup text).
    const h = raw
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '');
    const hasEpisodeEvidence = isCacheableSeasonHtml(h);
    // Anti-bot interstitials are 'invalid' only when they carry no real
    // episode evidence (a genuine page may ship a Turnstile widget).
    if (/just a moment|cf-challenge|_cf_chl|challenge-platform/i.test(h) && !hasEpisodeEvidence) {
      return { completeness: 'invalid', hasEpisodeEvidence: false, closedDocument: false };
    }
    if (/captcha|turnstile/i.test(h) && !hasEpisodeEvidence && !/<table[\s>]/i.test(h)) {
      return { completeness: 'invalid', hasEpisodeEvidence: false, closedDocument: false };
    }
    const closedDocument = /<\/html>/i.test(h.slice(-2000));
    const opens = (h.match(/<table[\s>]/gi) || []).length;
    const closes = (h.match(/<\/table>/gi) || []).length;
    const balancedTables = opens === closes;
    // Pagination / load-more controls mean this page is one slice of a
    // larger enumeration: never 'complete' regardless of closure.
    const paginated = /[?&]page=\d+/.test(h)
      || /page\s+\d+\s+(?:of|\/)\s*\d+/i.test(h)
      || /load[-_ ]?more/i.test(h)
      || /class="[^"]*pagination/i.test(h);
    if (hasEpisodeEvidence) {
      const complete = closedDocument && balancedTables && !paginated;
      return { completeness: complete ? 'complete' : 'partial', hasEpisodeEvidence: true, closedDocument };
    }
    const looksLikeDocument = /<html[\s>]/i.test(h) || /<body[\s>]/i.test(h);
    if (!looksLikeDocument) return { completeness: 'invalid', hasEpisodeEvidence: false, closedDocument };
    return { completeness: closedDocument ? 'empty' : 'partial', hasEpisodeEvidence: false, closedDocument };
  } catch {
    return { completeness: 'invalid', hasEpisodeEvidence: false, closedDocument: false };
  }
}

/**
 * Exact episode lookup within parsed rows. Pure; never throws.
 */
function pickEpisode(rows, episode) {
  // Phase 12: shared exact lookup semantics — dedupes by site episode id
  // and only ever matches an explicit episode number, never by row
  // position. Returns the original row object (callers/tests rely on the
  // parsed row shape); findExplicitEpisodeRow is the normalized variant.
  try {
    const want = Number(episode);
    if (!Number.isFinite(want)) return null;
    const seen = new Set();
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || typeof r !== 'object') continue;
      if (r.epId != null && r.epId !== '') {
        if (seen.has(String(r.epId))) continue;
        seen.add(String(r.epId));
      }
      const epRaw = r.episode != null ? r.episode : r.ep;
      const epNum = epRaw == null || epRaw === '' ? NaN : Number(epRaw);
      if (Number.isFinite(epNum) && epNum === want) return r;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Phase 12: resolves ranked episode link targets in bounded parallel
 * batches, stopping when the caller's shouldStop predicate accepts
 * the accumulated results (default: first non-empty batch).
 * Previously every one of the first 4 links was resolved before the
 * provider returned, so a slow/dead later link could push the whole
 * scrape past the addon race budget and discard a stream already found;
 * and links ranked after the first 4 were never attempted even when all
 * 4 were unsupported. Now: stop on first playable batch, otherwise keep
 * trying subsequent targets up to `maxAttempts`. Aborts mid-batch
 * keep already-settled sibling results. `resolveOne(target)`
 * must return a Promise of a stream list (possibly empty). Returns
 * { batches: [{list, lang}], attempted, stoppedEarly }. Never throws.
 */
async function resolveLinkTargetsInBatches(targets, resolveOne, { batchSize = 2, maxAttempts = MAX_LINK_ATTEMPTS_PER_EPISODE, signal = null, shouldStop = null, canStart = null, batchDeadlineMs = 0 } = {}) {
  const out = { batches: [], attempted: 0, stoppedEarly: false, aborted: false, refused: false, waveTimeouts: 0 };
  try {
    const list = Array.isArray(targets) ? targets : [];
    const cap = Math.max(1, Math.floor(Number(maxAttempts) || 0));
    const bs = Math.max(1, Math.floor(Number(batchSize) || 2));
    for (let i = 0; i < list.length && out.attempted < cap; i += bs) {
      if (signal && signal.aborted) { out.stoppedEarly = true; out.aborted = true; break; }
      if (typeof canStart === 'function') {
        let ok = true;
        try { ok = !!canStart(); } catch { ok = false; }
        if (!ok) { out.stoppedEarly = true; out.refused = true; break; }
      }
      const batch = list.slice(i, Math.min(i + bs, list.length, cap - out.attempted + i));
      if (!batch.length) break;
      // Track per-target settlement so a signal abort mid-batch keeps any
      // stream already resolved instead of waiting on a hanging sibling.
      // shouldStop is also evaluated on EVERY sibling settle: a strong
      // stream settles the batch immediately without waiting for a slow
      // sibling (the sibling keeps running detached, bounded by the
      // caller's detached-work counter in scrapeSorozatCc).
      const settled = new Array(batch.length).fill(null);
      let stopResolve = null;
      const stopP = new Promise(res => { stopResolve = res; });
      const allDone = Promise.all(batch.map(async (t, idx) => {
        try {
          const r = await resolveOne(t);
          settled[idx] = { list: Array.isArray(r) ? r : [], lang: (t && t.lang) || '' };
        } catch {
          settled[idx] = { list: [], lang: (t && t.lang) || '' };
        }
        if (typeof shouldStop === 'function') {
          try {
            const soFar = out.batches.concat(settled.filter(Boolean).filter(r => r.list.length));
            if (soFar.length && shouldStop(soFar, out.attempted)) stopResolve('__settled__');
          } catch {}
        }
        return settled[idx];
      }));
      let results;
      const racers = [allDone.then(() => '__done__'), stopP];
      let onAbort = null;
      if (signal && typeof signal.addEventListener === 'function') {
        racers.push(new Promise(res => { onAbort = () => res('__aborted__'); signal.addEventListener('abort', onAbort, { once: true }); }));
      }
      // Phase 15: per-wave soft deadline — a slow sibling must not
      // stall later waves until the caller signal fires. On timeout
      // the wave closes with settled siblings kept; unsettled work
      // continues detached (bounded by the caller's detached counter).
      let waveTimer = null;
      if (batchDeadlineMs && Number.isFinite(batchDeadlineMs) && batchDeadlineMs > 0) {
        racers.push(new Promise(res => { waveTimer = setTimeout(() => res('__wave_timeout__'), batchDeadlineMs); if (waveTimer.unref) waveTimer.unref(); }));
      }
      const raced = await Promise.race(racers);
      if (waveTimer) { try { clearTimeout(waveTimer); } catch {} }
      if (onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} }
      if (raced === '__aborted__') { out.aborted = true; out.stoppedEarly = true; }
      if (raced === '__wave_timeout__') {
        out.waveTimeouts++;
        // Phase 15 (E-M1): short grace so children that settle just
        // past the deadline are retained instead of silently lost.
        const graceMs = Math.min(200, Math.max(0, Math.floor(batchDeadlineMs) || 0));
        if (graceMs > 0) {
          let graceTimer = null;
          try {
            await Promise.race([allDone, new Promise(res => { graceTimer = setTimeout(res, graceMs); if (graceTimer.unref) graceTimer.unref(); })]);
          } catch {}
          if (graceTimer) { try { clearTimeout(graceTimer); } catch {} }
        }
      }
      results = settled.filter(Boolean);
      out.attempted += batch.length;
      for (const r of results) if (r.list.length) out.batches.push(r);
      if (out.aborted) break;
      // Stop decision is caller-defined (shouldStop over accumulated raw
      // batches): Sorozat.cc only stops early on strong final evidence,
      // so a weak none/en or known-low stream never suppresses later links.
      let stop = out.batches.length > 0;
      if (typeof shouldStop === 'function' && out.batches.length > 0) {
        // A throwing predicate must never settle the search on weak data.
        try { stop = !!shouldStop(out.batches, out.attempted); } catch { stop = false; }
      }
      if (stop) {
        out.stoppedEarly = out.attempted < Math.min(cap, list.length);
        break;
      }
    }
  } catch {}
  return out;
}

/**
 * Collects `setIframeUrl(epId, linkId)` targets for one episode from an
 * expanded-links HTML fragment. Pure; never throws.
 */
function parseLinkButtons(html, epId) {
  const out = [];
  try {
    const h = String(html || '');
    const re = /setIframeUrl\((\d+),\s*(\d+)\)/g;
    let m;
    const seen = new Set();
    while ((m = re.exec(h)) !== null) {
      if (String(m[1]) !== String(epId)) continue;
      if (seen.has(m[2])) continue;
      seen.add(m[2]);
      out.push({ epId: m[1], linkId: m[2] });
    }
  } catch {}
  return out;
}

/**
 * Parses `episode-links-{ep}` direct outbound-link tables from an expanded
 * getLinks response into [{ ep, url, host, quality, lang }].
 * Newer uploads list plain `<a href target=_blank>` rows
 * (# | Megnyitás | Tárhely | Minőség | Nyelv | Jelentés) instead of
 * `setIframeUrl` buttons; both formats may coexist in one response.
 * The episode number comes from the table id itself, so rows can never be
 * attributed to the wrong episode. Pure; never throws.
 */
function parseDirectLinkTables(html) {
  const out = [];
  try {
    const h = String(html || '');
    const tableRe = /<tr[^>]+id="episode-links-(\d+)"[^>]*>([\s\S]*?)<\/tbody>\s*<\/table>/gi;
    let tm;
    while ((tm = tableRe.exec(h)) !== null) {
      const ep = parseInt(tm[1], 10);
      if (!Number.isFinite(ep)) continue;
      const body = tm[2] || '';
      const rowRe = /<tr>([\s\S]*?)<\/tr>/gi;
      let rm;
      const seen = new Set();
      while ((rm = rowRe.exec(body)) !== null) {
        const row = rm[1] || '';
        const hrefMatch = row.match(/<a[^>]+href="([^"]+)"/i);
        if (!hrefMatch) continue;
        const url = hrefMatch[1].trim();
        if (!url || seen.has(url)) continue;
        let host = '';
        try {
          host = new URL(url, BASE).hostname.replace(/^www\./i, '').toLowerCase();
        } catch {
          continue;
        }
        const cells = [];
        const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
        let cm;
        while ((cm = cellRe.exec(row)) !== null) {
          const txt = String(cm[1] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (txt) cells.push(txt);
        }
        // Cells run [Megnyitás?, host, quality, lang, report?]; the link
        // itself is authoritative for the host, cells for quality/language.
        const rest = cells.filter(c => !/^megnyit/i.test(c) && !/^bejelent/i.test(c) && !/^jelent/i.test(c));
        let quality = '';
        let lang = '';
        if (rest.length >= 3) {
          quality = rest[1] || '';
          lang = rest[2] || '';
        } else if (rest.length === 2) {
          quality = rest[1] || '';
        }
        seen.add(url);
        out.push({ ep, url, host, quality, lang });
      }
    }
  } catch {}
  return out;
}

/**
 * Merges setIframeUrl targets and direct-table links for one episode.
 * Hungarian-dubbed rows go first; unknown-language links are kept (never
 * dropped for missing metadata); explicitly foreign rows go last.
 * Duplicates are removed by URL; output is capped with discovery order
 * preserved within each tier (tables in row order, then setIframeUrl
 * buttons in DOM order). Pure; never throws.
 */
function selectEpisodeLinks(iframeLinks, tableLinks, targetEpisode, maxLinks) {
  try {
    const rankOf = (t) => {
      if (t && t.lang && classifyLangHint(t.lang) === 'dub') return 0;
      if (t && t.lang) return 2;
      return 1;
    };
    const normIframe = (Array.isArray(iframeLinks) ? iframeLinks : [])
      .map(l => ({ kind: 'iframe', epId: l.epId, linkId: l.linkId }));
    const normTable = (Array.isArray(tableLinks) ? tableLinks : [])
      .filter(r => Number(r.ep) === Number(targetEpisode) && r.url)
      .map(r => ({ kind: 'direct', url: r.url, host: r.host || '', lang: r.lang || '' }));
    const seen = new Set();
    const combined = [];
    for (const t of [...normTable, ...normIframe]) {
      const key = t.kind === 'direct' ? `u:${t.url}` : `i:${t.epId}:${t.linkId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(t);
    }
    // Array.prototype.sort is stable: equal ranks keep discovery order.
    combined.sort((a, b) => rankOf(a) - rankOf(b));
    return combined.slice(0, Math.max(1, maxLinks || 0));
  } catch {
    return [];
  }
}

/**
 * Reads the playable URL from a setIframeUrl Livewire snapshot
 * (prefers iframeVideo, falls back to embedUrl). Pure; never throws.
 */
function extractEmbedUrl(snapshotStr) {
  try {
    const data = JSON.parse(String(snapshotStr || ''));
    const url = data?.data?.iframeVideo || data?.data?.embedUrl || '';
    return typeof url === 'string' ? url.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Hosts that must never be fetched or resolved. Bigwarp watch pages
 * expose no episode media server-side — their sole `sources` MP4 is a
 * ~1MB ad clip while the player declares the real episode duration.
 * resolveAnyEmbed would already fail closed, but an explicit skip avoids
 * wasted requests and states the policy.
 *
 * Sbot/Streambot (Phase 11B, live-verified 2026-12-15 + journal x5):
 * `sbot.cf/?k=<row>` 302s to a `streambot.click` landing whose statically
 * Hunter-obfuscated script decodes (decodeHunter, no JS execution) to a
 * `videoplayback.php?hash=<rotating>` URL, which 302s to a VOE slug.
 * resolveSbotToVoeUrl follows exactly that chain (max 3 fetches) and the
 * VOE URL is delegated to the existing VOE extractor. The rotating hash
 * is used immediately in the same request flow and never persisted.
 * Challenge pages fail closed. No XFF spoofing is added here.
 */
const UNSUPPORTED_DIRECT_HOSTS = ['bigwarp'];

// Phase 11C hardening: every hop of the sbot chain is validated BEFORE
// fetching (https only, no credentials, no private/loopback hosts, no
// non-default ports, per-hop host allowlists). DNS rebinding cannot be
// solved at this layer and is a documented residual risk.
const SBOT_ENTRY_HOSTS = ['sbot.cf', 'streambot.click'];
const VOE_FINAL_MIRROR_WORDS = ['shanelocaldog', 'walterprettytheir', 'yodelswart', 'launchreliant', 'diananatureforeign', 'susanexpectcare', 'jilliandeborah', 'reputationsicklyheavily', 'tupacpreston', 'cloudwindow', 'generousdiscipline', 'audaciouscarpenter'];

function isPrivateHostName(host) {
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|::1$|.*\.local$)/i.test(String(host || ''));
}

function sbotHopUrl(rawUrl, baseUrl, hostAllowed) {
  let u;
  try { u = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  const host = u.hostname.toLowerCase();
  if (!host || isPrivateHostName(host)) return null;
  if (!hostAllowed(host)) return null;
  return u;
}

function isSbotEntryHost(host) {
  return SBOT_ENTRY_HOSTS.some(h => host === h || host.endsWith('.' + h));
}

function isStreambotHost(host) {
  return host === 'streambot.click' || host.endsWith('.streambot.click');
}

function isVoeFinalHost(host) {
  // Phase 11I (2E): SLD-scoped matching — `voe.sx.attacker.example` and
  // `shanelocaldog.attacker.example` no longer pass via substring.
  const { parseEmbedUrl, segIs, segHas } = require('../utils/hostMatch');
  const P = parseEmbedUrl(`https://${host}/`);
  if (!P) return false;
  if (segIs(P, 'voe') || P.sld.startsWith('voe-')) return true;
  return VOE_FINAL_MIRROR_WORDS.some(w => segHas(P, w));
}

async function cancelBody(res) {
  try { if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch {}
}

/**
 * Landing-episode identity (Phase 11C): when both the requested label
 * (SseasonEepisode) and the landing <h1> («<n>. Évad <m>. Epizód»)
 * parse, they must match or the chain fails closed. Unparseable h1
 * keeps the getLinks epId-chain identity (journal principle); the h1
 * is corroboration, never the sole identity source.
 */
function sbotLandingEpisodeOk(landingText, epLabel) {
  const want = String(epLabel || '').match(/\bS(\d+)E(\d+)\b/i);
  if (!want) return true;
  const h1 = (String(landingText || '').match(/<h1[^>]*>([^<]*)<\/h1>/i) || [])[1] || '';
  const got = h1.match(/(\d+)\.\s*Évad\s+(\d+)\.\s*Epizód/i) || h1.match(/(\d+)\.\s*Evad\s+(\d+)\.\s*Epizod/i);
  if (!got) return true;
  return Number(got[1]) === Number(want[1]) && Number(got[2]) === Number(want[2]);
}

async function resolveSbotToVoeUrl(embedUrl, signal = null, epLabel = '') {
  try {
    const entry = sbotHopUrl(embedUrl, null, isSbotEntryHost);
    if (!entry) return null;
    const first = await fetch(entry.href, {
      redirect: 'manual',
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'hu-HU,hu;q=0.9,en-US;q=0.8' },
      signal: combineSignal(signal, 8000),
    });
    let landingText = '';
    let landingHost = entry.hostname.toLowerCase();
    if (first.status >= 300 && first.status < 400) {
      const loc = first.headers.get('location');
      await cancelBody(first);
      if (!loc) return null;
      const landing = sbotHopUrl(loc, entry.href, isStreambotHost);
      if (!landing) return null;
      landingHost = landing.hostname.toLowerCase();
      const landingRes = await fetch(landing.href, {
        redirect: 'manual',
        headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'hu-HU,hu;q=0.9,en-US;q=0.8' },
        signal: combineSignal(signal, 8000),
      });
      if (landingRes.status !== 200) { await cancelBody(landingRes); return null; }
      landingText = await landingRes.text();
    } else if (first.status === 200) {
      if (!isStreambotHost(landingHost)) return null;
      landingText = await first.text();
    } else {
      await cancelBody(first);
      return null;
    }
    if (!landingText || landingText.length > 1024 * 1024) return null;
    if (/captcha|turnstile|just a moment|cf-challenge|_cf_chl/i.test(landingText)) return null;
    if (!sbotLandingEpisodeOk(landingText, epLabel)) return null;
    const hunterRegex = /decodeURIComponent\(escape\(r\)\)\}\(\s*"([^"]+)",\s*(\d+),\s*"([^"]+)",\s*(\d+),\s*(\d+),\s*(\d+)\s*\)/g;
    let vpUrl = null;
    let hm;
    while ((hm = hunterRegex.exec(landingText)) !== null) {
      const decoded = decodeHunter(hm[1], Number(hm[2]), hm[3], Number(hm[4]), Number(hm[5]), Number(hm[6]));
      const m = decoded.match(/https:\/\/[^\s"'<>]+\/videoplayback\.php\?hash=[a-zA-Z0-9]+/);
      if (m) { vpUrl = m[0]; break; }
    }
    if (!vpUrl) return null;
    // Hunter-decoded URL is attacker-influenced input: same host as the
    // validated landing, https only, before any fetch.
    const vp = sbotHopUrl(vpUrl, null, (h) => h === landingHost);
    if (!vp) return null;
    const vpRes = await fetch(vp.href, {
      redirect: 'manual',
      headers: { 'User-Agent': BROWSER_UA },
      signal: combineSignal(signal, 8000),
    });
    if (vpRes.status < 300 || vpRes.status >= 400) { await cancelBody(vpRes); return null; }
    const loc2 = vpRes.headers.get('location');
    await cancelBody(vpRes);
    if (!loc2) return null;
    const voeFinal = sbotHopUrl(loc2, vp.href, isVoeFinalHost);
    if (!voeFinal) return null;
    return voeFinal.href;
  } catch {
    return null;
  }
}

/**
 * Resolves one Sorozat.cc embed URL through the shared resolvers
 * (DTube extractor or the generic hoster dispatcher). Never throws.
 */
async function resolveSorozatCcEmbed(embedUrl, epLabel, clientIp, hostUrl = null, signal = null) {
  try {
    const url = String(embedUrl || '').trim();
    if (!url) return [];
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return [];
    }
    if (UNSUPPORTED_DIRECT_HOSTS.some(h => host === h || host.includes(h))) { try { require('../utils/scraper_status').noteReason('unsupported_host', 'embed'); } catch {} return []; }
    if (isSbotEntryHost(host)) {
      const voeUrl = await resolveSbotToVoeUrl(url, signal, epLabel);
      if (!voeUrl) { try { require('../utils/scraper_status').noteReason('extraction_failed', 'embed'); } catch {} return []; }
      return await resolveAnyEmbed(voeUrl, 'Sorozat.cc', epLabel, clientIp, hostUrl, signal);
    }
    if (host === 'play.d.tube') {
      return await extractDtube(url, 'Sorozat.cc', epLabel, clientIp, signal);
    }
    return await resolveAnyEmbed(url, 'Sorozat.cc', epLabel, clientIp, hostUrl, signal);
  } catch (e) {
    try { require('../utils/scraper_status').noteReason(require('../utils/scraper_status').diagFromErr(e, signal), 'embed'); } catch {}
    return [];
  }
}

/**
 * Normalizes a raw resolver result into the exact stream shape Nuvio
 * displays (same contract as the established Videa/OK.ru providers):
 * string `quality` ("720p"), numeric `height`, `isHls` only when true,
 * no resolver-internal fields. Host-specific extractors disagree on types
 * (numeric quality, missing height), so every field is derived defensively
 * from quality/name/URL instead of trusting the raw shape. Pure; never
 * throws. A `langHint` from the site's own Nyelv column may add a
 * Hungarian-dub tag; nothing is ever invented from a bare embed URL.
 */
/**
 * Phase 9 (B3): classify a site Nyelv hint token-wise. Subtitle-only,
 * negated and mixed hints are NOT dub claims: 'Magyar felirat',
 * 'Nem magyar szinkron', 'Szinkron nélkül' previously promoted to a
 * 'row' Hungarian-dub claim via a bare substring test.
 * Returns 'dub' | 'sub' | 'en' | 'none'.
 */
function classifyLangHint(langHint) {
  if (typeof langHint !== 'string' || !langHint.trim()) return 'none';
  const h = langHint;
  const negated = /\bnem\b[^a-z0-9]{0,24}\b(magyar|szinkron)\b/i.test(h)
    || /szinkron\s*n[eé]lk[eü]l/i.test(h)
    || /nincs\s+(magyar\s+)?szinkron/i.test(h);
  if (negated) return 'en';
  const hasMagyar = /magyar|hungarian/i.test(h);
  const hasSzinkron = /szinkron/i.test(h);
  if (hasMagyar && hasSzinkron) return 'dub';
  if (/szinkronos/i.test(h)) return 'dub';
  if (/felirat/i.test(h)) return 'sub';
  return 'en';
}

function normalizeSorozatCcStream(s, epLabel, langHint = '') {
  try {
    if (!s || !s.url || !String(s.url).trim()) return null;
    const urlStr = String(s.url);
    // Builders that honestly report unknown height (heightSource none/
    // invented or unverified HLS) must not have a height resurrected from
    // legacy name/quality digits here (Phase 6).
    const noHeightEvidence = s.heightSource === 'none' || s.heightSource === 'invented' || s.hlsVerified === false;
    let h = Number.isFinite(s.height) ? s.height : 0;
    if (!h && !noHeightEvidence && typeof s.quality === 'number' && Number.isFinite(s.quality)) h = s.quality;
    if (!h && !noHeightEvidence) {
      const qm = String(s.quality || '').match(/(\d{3,4})/);
      if (qm) h = parseInt(qm[1], 10);
    }
    if (!h && !noHeightEvidence) {
      const nm = String(s.name || '').match(/(\d{3,4})\s*p/i) || urlStr.match(/\/w?(\d{3,4})p[\/.?]/i);
      if (nm) h = parseInt(nm[1], 10);
    }
    if (noHeightEvidence) h = 0;
    const qStr = h > 0 ? `${h}p` : (typeof s.quality === 'string' && s.quality ? s.quality : 'HD');
    const isHls = s.isHls === true || /\.m3u8(\?|$)/i.test(urlStr);
    // Evidence composition (Phase 5 + Phase 9 B3/B4): media evidence
    // (pts/inband/rendition/en from the resolver) beats the site row
    // claim; a genuine HU-dub hint is 'row'; sub/other hints are 'en'
    // (non-HU audio); no hint is 'none' — never inferred from stamps.
    const hintClass = classifyLangHint(langHint);
    let huEvidence;
    if (['pts', 'inband', 'rendition', 'en'].includes(s.huEvidence)) huEvidence = s.huEvidence;
    else if (hintClass === 'dub') huEvidence = 'row';
    else if (hintClass === 'sub' || hintClass === 'en') huEvidence = 'en';
    else huEvidence = 'none';
    let title = s.title || `🎬 ${epLabel || 'Sorozat.cc'}\n🇭🇺 Sorozat.cc`;
    if (['pts', 'inband', 'rendition'].includes(huEvidence)) {
      // B6: repair stale unknown-language stamps on proven streams.
      title = title.replace(/🔊 Nyelv ismeretlen/g, '🔊 Magyar szinkron');
      if (!/magyar|szinkron|felirat|hungarian/i.test(title)) {
        title = `${title} • 🔊 Magyar szinkron`;
      }
    } else if (huEvidence === 'row' && !/magyar|szinkron|felirat|hungarian/i.test(title)) {
      // Phase 11N: row is a site claim — label it as such (the
      // suffix was previously on the proven-PTS branch by mistake).
      title = `${title} • 🔊 Magyar szinkron (forrás szerint)`;
    } else if (huEvidence === 'none' || huEvidence === 'en') {
      const replacement = huEvidence === 'en' ? '🔊 Nem magyar szinkron' : '🔊 Nyelv ismeretlen';
      title = title.replace(/🔊 Magyar szinkron/g, replacement).replace(/🔊 Magyar/g, replacement);
    }
    const out = {
      name: s.name || `🇭🇺 Sorozat.cc\n${h > 0 ? `${h}p` : 'HLS'}`,
      title,
      url: s.url,
      quality: qStr,
      source: 'sorozatcc'
    };
    if (h > 0) out.height = h;
    if (isHls) out.isHls = true;
    if (typeof s.playerUrl === 'string' && s.playerUrl) out.playerUrl = s.playerUrl;
    if (typeof s.hoster === 'string' && s.hoster) out.hoster = s.hoster;
    if (s.yearVerified !== undefined) out.yearVerified = s.yearVerified;
    if (s.hlsVerified !== undefined) out.hlsVerified = s.hlsVerified;
    if (s.hlsDriftMistimed !== undefined) out.hlsDriftMistimed = s.hlsDriftMistimed;
    if (s.mp4Verified !== undefined) out.mp4Verified = s.mp4Verified;
    if (s.heightSource !== undefined) out.heightSource = s.heightSource;
    out.huEvidence = huEvidence;
    // Only the sanctioned per-request header channel is kept (used by the
    // DTube HLS path); top-level resolver internals never reach Nuvio.
    const prevHints = (s.behaviorHints && typeof s.behaviorHints === 'object') ? s.behaviorHints : {};
    const keptHints = {};
    // Phase 11T: drop present-but-empty proxyHeaders (proxied
    // backend-session streams) — it triggers the player's local
    // /proxy/ route, which breaks relative HLS segment paths,
    // while injecting no headers. Non-empty requests (DTube) stay.
    const phReq = prevHints.proxyHeaders && prevHints.proxyHeaders.request;
    if (phReq && typeof phReq === 'object' && Object.keys(phReq).length > 0) keptHints.proxyHeaders = prevHints.proxyHeaders;
    out.behaviorHints = {
      notWebReady: false,
      ...keptHints,
      bingeGroup: `hu-sorozatcc-${String(out.hoster || 'embed').toLowerCase().replace(/[^a-z0-9_-]/g, '')}-${h}`
    };
    return out;
  } catch {
    return null;
  }
}

function finalizeSorozatCcStream(s, epLabel, langHint = '') {
  return normalizeSorozatCcStream(s, epLabel, langHint);
}

// Phase 12/12A (adversarial D/C): early-stop predicate for batched link
// attempts. Only a FINALIZED stream with media-proven Hungarian evidence
// (pts/inband/rendition) at a known height >= 720 settles the search; a
// site 'row' hint alone, unknown/invented height, or weak none/en
// evidence keeps trying later links up to the attempt cap (weak streams
// are retained as fallback), so a proven stream later in the ranking is
// never suppressed by an early hint. Pure.
const HU_EVIDENCE_RANK = { pts: 0, inband: 1, rendition: 2, row: 3, none: 4, en: 5 };
function hasSettledEpisodeEvidence(batches, epLabel) {
  try {
    for (const b of Array.isArray(batches) ? batches : []) {
      for (const raw of (b && b.list) || []) {
        const fin = finalizeSorozatCcStream(raw, epLabel, (b && b.lang) || '');
        if (!fin) continue;
        const rank = HU_EVIDENCE_RANK[fin.huEvidence];
        if (rank != null && rank <= 2 && fin.height >= 720) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Scrapes Sorozat.cc for one series episode.
 * Supports the addon-engine meta object ({ hungarianTitle, englishTitle,
 * year, season, episode, imdbId/id, clientIp }). Series-only.
 */
async function scrapeSorozatCc(metaOrTitle, year = null, season = null, episode = null) {
  let cleanTitle = '';
  let targetYear = year;
  let targetSeason = season;
  let targetEpisode = episode;
  let englishTitle = '';
  let clientIp = null;
  let hostUrl = null;
  let signal = null;
  let imdbId = '';
  let seams = {};

  if (typeof metaOrTitle === 'object' && metaOrTitle !== null) {
    cleanTitle = metaOrTitle.hungarianTitle || metaOrTitle.englishTitle || '';
    englishTitle = metaOrTitle.englishTitle || '';
    targetYear = metaOrTitle.year || null;
    targetSeason = metaOrTitle.season ?? null;
    targetEpisode = metaOrTitle.episode ?? null;
    clientIp = metaOrTitle.clientIp || null;
    hostUrl = metaOrTitle.hostUrl || null;
    signal = metaOrTitle.signal || null;
    imdbId = metaOrTitle.imdbId || metaOrTitle.id || '';
    seams = (metaOrTitle.__testSeams && typeof metaOrTitle.__testSeams === 'object') ? metaOrTitle.__testSeams : {};
  } else {
    cleanTitle = String(metaOrTitle || '').trim();
  }

  // Direct Sorozat.cc id fast-path: sorozatcc:series:{seriesId}[:{slug}|{season}...]
  // (canonical new format carries the slug; legacy formats are parsed
  // leniently but never mistake an episode title for a slug).
  let directSeriesId = '';
  let directSlug = '';
  let directTitle = '';
  if (imdbId && String(imdbId).startsWith('sorozatcc:')) {
    const parsed = parseSorozatCcId(imdbId);
    if (parsed) {
      directSeriesId = parsed.seriesId;
      directSlug = parsed.slug || '';
      directTitle = parsed.title || '';
      if (targetSeason == null && parsed.season != null) targetSeason = parsed.season;
      if (targetEpisode == null && parsed.episode != null) targetEpisode = parsed.episode;
    }
  }

  // Series-only provider: without S/E there is no episode to look up.
  // Record a definitive no_episode outcome (not a silent return that
  // the orchestrator would misreport as no_links for a never-searched
  // provider).
  if (targetSeason == null || targetEpisode == null) { diag('no_episode', 'site'); return []; }
  if (!cleanTitle && !directSeriesId) { diag('no_episode', 'site'); return []; }

  const titles = [...new Set([cleanTitle, englishTitle, directTitle].filter(Boolean))];
  const normTargets = titles.map(normalizeTitle).filter(Boolean);
  const queries = buildTitleQueries(cleanTitle, englishTitle);
  if (directTitle && !queries.some(q => normalizeTitle(q) === normalizeTitle(directTitle))) {
    queries.unshift(directTitle);
  }

  const throwIfAborted = () => {
    if (signal && signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
  };
  const seamSearch = typeof seams.searchFn === 'function' ? seams.searchFn : (q) => searchSorozatCc(q, 'series', { signal });
  const seamFetchPage = typeof seams.fetchSeasonPageFn === 'function' ? seams.fetchSeasonPageFn : fetchSeasonPage;
  const seamLivewire = typeof seams.livewireFn === 'function' ? seams.livewireFn : livewireCall;
  const seamResolveEmbed = typeof seams.resolveEmbedFn === 'function' ? seams.resolveEmbedFn : resolveSorozatCcEmbed;

  try {
    let seriesId = directSeriesId;
    let slug = directSlug || getSorozatCcSlug(seriesId);

    if (!seriesId) {
      // Try each distinct title independently; stop at the first reliable
      // (exact, year-consistent) match. Never merges unrelated results.
      for (const q of queries.length > 0 ? queries : [cleanTitle]) {
        if (signal && signal.aborted) break;
        const candidates = await seamSearch(q, 'series');
        const matched = pickSeriesCandidate(candidates, normTargets, targetYear ? parseInt(targetYear, 10) : null);
        if (matched) {
          seriesId = matched.seriesId;
          slug = matched.slug;
          break;
        }
      }
      if (!seriesId) { diag('no_episode', 'site'); throwIfAborted(); return []; }
    }
    if (!seriesId) { diag('no_episode', 'site'); throwIfAborted(); return []; }
    if (!slug) slug = getSorozatCcSlug(seriesId);

    // Season page also carries the IMDb link: cross-check when available.
    let seasonHtml = slug ? await seamFetchPage(seriesId, slug, targetSeason, { signal }) : null;
    if (!seasonHtml && seriesId) {
      // Slug unknown (e.g. cold id-only lookup): recover it through verified
      // public routes — exact title search, then the sitemap index.
      // (The bare /sorozat/{id} URL is a 404, not a redirect.)
      slug = await resolveSeriesSlug(seriesId, cleanTitle || titles[0] || '');
      if (slug) seasonHtml = await seamFetchPage(seriesId, slug, targetSeason, { force: true, signal });
    }
    if (!seasonHtml) { diag('provider_request_failed', 'site'); throwIfAborted(); return []; }
    if (classifySeasonPageHtml(seasonHtml).completeness === 'invalid') {
      diag('provider_request_failed', 'site'); throwIfAborted(); return [];
    }

    if (imdbId && /^tt\d+/.test(String(imdbId))) {
      const pageImdb = extractImdbId(seasonHtml);
      if (pageImdb && pageImdb !== String(imdbId).split(':')[0]) { diag('no_episode', 'site'); throwIfAborted(); return []; }
    }

    const titleMatch = seasonHtml.match(/<h1[^>]*>\s*([^<]+?)\s*(?:<span|<\/h1>)/i);
    const pageTitle = titleMatch ? titleMatch[1].replace(/—.*$/, '').trim() : '';
    if (pageTitle) timedCacheSet(sorozatccTitleCache, String(seriesId), pageTitle);
    if (slug) timedCacheSet(sorozatccSlugCache, String(seriesId), slug);

    let rows = parseEpisodeRows(seasonHtml);
    if (rows.length === 0) rows = parseEpisodeRowsFallback(seasonHtml, seriesId);
    rows = rows.filter(r => !r.seriesId || String(r.seriesId) === String(seriesId));
    // Phase 12: a 200 page whose parsed rows lack the requested episode
    // may be a partial/truncated render. Retry once against a freshly
    // fetched page before declaring the episode absent (single bounded
    // refetch; the short-TTL partial cache cannot loop); adopt the fresh
    // parse when it contains the target, or when the first parse had none.
    if (!pickEpisode(rows, targetEpisode) && slug && !(signal && signal.aborted)) {
      const freshHtml = await seamFetchPage(seriesId, slug, targetSeason, { force: true, signal }).catch(() => null);
      if (freshHtml && freshHtml !== seasonHtml) {
        let freshRows = parseEpisodeRows(freshHtml);
        if (freshRows.length === 0) freshRows = parseEpisodeRowsFallback(freshHtml, seriesId);
        freshRows = freshRows.filter(r => !r.seriesId || String(r.seriesId) === String(seriesId));
        if (pickEpisode(freshRows, targetEpisode) || rows.length === 0) {
          if (freshRows.length > 0) { rows = freshRows; seasonHtml = freshHtml; }
        }
      }
    }
    const target = pickEpisode(rows, targetEpisode);
    if (!target) { diag('no_episode', 'site'); throwIfAborted(); return []; }

    const seasonUrl = `${BASE}/sorozat/${seriesId}/${slug}/evad/${targetSeason}`;
    const linksRes = await seamLivewire(seasonUrl, 'series.episode-links', {
      signal,
      method: 'getLinks',
      params: [Number(targetEpisode), Number(target.epId), Number(seriesId)]
    });
    if (!linksRes || !linksRes.html) { diag('provider_request_failed', 'site'); throwIfAborted(); return []; }
    // Both link formats are merged: setIframeUrl buttons (older uploads) and
    // direct outbound-link tables (newer uploads). Hungarian-dubbed rows go
    // first; unknown-language links are kept. Phase 12: targets are ranked
    // without the old first-4 slice and direct links on hosts that can
    // never yield media (bigwarp ad decoys) are dropped before attempting,
    // so they cannot consume the bounded attempt budget.
    const iframeTargets = parseLinkButtons(linksRes.html, target.epId);
    const tableRows = parseDirectLinkTables(linksRes.html);
    const allTargets = selectEpisodeLinks(iframeTargets, tableRows, targetEpisode, 999);
    // Phase 13: direct links on download-only file hosts (katfile,
    // savefiles, … — the shared fail-closed DOWNLOAD_ONLY list) can
    // never yield playable media by design; drop them before the
    // attempt budget like bigwarp decoys, so playable hosters ranked
    // after them are still attempted. Unknown-but-plausible hosts are
    // never pre-filtered: they reach the generic extractor.
    const { isDownloadOnlyHost: sorozatIsDownloadOnly } = require('../utils/netmozi_hosters');
    const rankedTargets = allTargets
      .filter(t => !(t.kind === 'direct' && t.host && UNSUPPORTED_DIRECT_HOSTS.some(h => String(t.host).toLowerCase().includes(h))))
      .filter(t => !(t.kind === 'direct' && t.url && sorozatIsDownloadOnly(t.url)));
    if (rankedTargets.length === 0) {
      if (allTargets.length > 0) diag('unsupported_host', 'embed'); else diag('no_links', 'site');
      return [];
    }

    const epLabel = `${pageTitle || cleanTitle || 'Sorozat.cc'} S${targetSeason}E${targetEpisode}`;
    const streams = [];

    // Link targets are independent: resolve in parallel batches (sharing
    // the getLinks session, read-only; never mutated) and stop at the
    // first batch that yields playable streams. A stream already found
    // must never be discarded because a later batch outlived the race.
    const linkSession = (linksRes && linksRes.session) || null;
    // Phase 15: detached-slot lease covering the WHOLE per-target work
    // (including the setIframeUrl Livewire phase, previously uncounted),
    // force-released after 30 s so a signal-ignoring resolver cannot
    // hold a slot forever (E-M6).
    const acquireDetachedSlot = () => {
      detachedResolveCount++;
      let released = false;
      const timer = setTimeout(() => release(), 30000);
      if (timer.unref) timer.unref();
      const release = () => {
        if (released) return;
        released = true;
        try { clearTimeout(timer); } catch {}
        detachedResolveCount = Math.max(0, detachedResolveCount - 1);
      };
      return release;
    };
    const resolved = await resolveLinkTargetsInBatches(rankedTargets, async (t) => {
      const releaseDetached = acquireDetachedSlot();
      try {
        if (t.kind === 'direct') {
          return await seamResolveEmbed(t.url, epLabel, clientIp, hostUrl, signal);
        }
        const embedRes = await seamLivewire(
          seasonUrl,
          'series.episode-links',
          {
            signal,
            method: 'setIframeUrl',
            params: [Number(t.epId), Number(t.linkId)],
            session: linkSession
          }
        );
        if (!embedRes) return [];
        const embedUrl = extractEmbedUrl(embedRes.snapshot);
        if (!embedUrl) return [];
        return await seamResolveEmbed(embedUrl, epLabel, clientIp, hostUrl, signal);
      } catch {
        return [];
      } finally {
        releaseDetached();
      }
    }, { batchSize: 4, maxAttempts: MAX_LINK_ATTEMPTS_PER_EPISODE, signal, shouldStop: (b) => hasSettledEpisodeEvidence(b, epLabel), canStart: () => detachedResolveCount < MAX_DETACHED_RESOLUTIONS, batchDeadlineMs: 1200 });
    // Dedupe by URL keeping the BEST-evidence instance: the same media
    // reached via a direct row (none) and an iframe (pts) must surface
    // with its strongest evidence, not whichever target ranked first.
    const byUrl = new Map();
    for (const { list, lang } of resolved.batches) {
      for (const s of list || []) {
        if (!s || !s.url || !String(s.url).trim()) continue;
        const fin = finalizeSorozatCcStream(s, epLabel, lang || '');
        if (!fin) continue;
        const prev = byUrl.get(fin.url);
        if (!prev) { byUrl.set(fin.url, fin); continue; }
        const rank = (x) => { const r = HU_EVIDENCE_RANK[x.huEvidence]; return r == null ? 9 : r; };
        if (rank(fin) < rank(prev) || (rank(fin) === rank(prev) && (fin.height || 0) > (prev.height || 0))) byUrl.set(fin.url, fin);
      }
    }
    streams.push(...byUrl.values());
    if (resolved.aborted && streams.length === 0) {
      diag('timeout', 'provider_race');
      throwIfAborted();
    }
    if (streams.length === 0 && resolved && resolved.refused) {
      // Phase 15: detached-work saturation refused attempts —
      // explicit provider-failure diagnostic (terminal-reason log;
      // the scrape still returns [] per its contract).
      diag('provider_request_failed', 'embed');
    } else if (streams.length === 0 && resolved && resolved.waveTimeouts > 0) {
      diag('timeout', 'provider_race');
    } else if (streams.length === 0) diag('extraction_failed', 'embed');
    return streams;
  } catch (e) {
    if (signal && signal.aborted) throw e;
    diag('provider_request_failed', 'embed');
    return [];
  }
}

/**
 * Searches Sorozat.cc for catalog browsing. Returns parsed media items.
 */
async function searchSorozatCcCatalog(query, type = null) {
  if (!query || query.trim().length < 2) return [];
  if (type && type !== 'series' && type !== 'tv') return [];
  try {
    const clean = query.trim();
    const candidates = await searchSorozatCc(clean, 'series');
    return candidates.map(c => {
      if (c.seriesId && c.title) timedCacheSet(sorozatccTitleCache, String(c.seriesId), c.title);
      if (c.seriesId && c.slug) timedCacheSet(sorozatccSlugCache, String(c.seriesId), c.slug);
      return {
        id: `sorozatcc:series:${c.seriesId}:${c.slug}`,
        name: c.title,
        type: 'series',
        poster: c.poster || '',
        year: c.year || '',
        description: `Sorozat.cc sorozat: ${c.title}`,
        sorozatccLink: `/sorozat/${c.seriesId}/${c.slug}`
      };
    });
  } catch {
    return [];
  }
}

// IMDb id -> Sorozat.cc {seriesId, slug} mapping (6h, incl. negatives).
// A mapping is trusted only when the candidate's own season-1 page links
// that exact IMDb id — title similarity alone never merges.
const imdbMappingCache = new Map();
const IMDB_MAPPING_TTL_MS = 6 * 60 * 60 * 1000;
const IMDB_MAPPING_NEGATIVE_TTL_MS = 10 * 60 * 1000;
async function findSorozatCcSeriesByImdb(imdbId, titleHints, opts = {}) {
  const tt = String(imdbId || '').trim();
  if (!/^tt\d+$/i.test(tt)) return null;
  const cacheKey = `${tt}|${(titleHints || []).filter(Boolean).join('|')}`;
  const hit = imdbMappingCache.get(cacheKey);
  // Negative results (no verified mapping) may be a transient search/page
  // failure: expire them quickly so they cannot suppress merging for 6h.
  const hitTtl = hit && hit.value ? IMDB_MAPPING_TTL_MS : IMDB_MAPPING_NEGATIVE_TTL_MS;
  if (hit && Date.now() - hit.ts < hitTtl) return hit.value;
  const searchFn = typeof opts.searchFn === 'function' ? opts.searchFn : searchSorozatCc;
  const fetchPageFn = typeof opts.fetchPageFn === 'function' ? opts.fetchPageFn : fetchSeasonPage;
  let result = null;
  try {
    const hints = [...new Set((titleHints || []).filter(Boolean))];
    const seenCandidates = new Set();
    let fetches = 0;
    for (const hint of hints) {
      if (result || fetches >= 4) break;
      const candidates = await searchFn(hint, 'series');
      const normHint = normalizeTitle(hint);
      const titled = candidates.filter(c => c && normalizeTitle(c.title) === normHint);
      const pool = titled.length ? titled : candidates.slice(0, 2);
      for (const c of pool) {
        if (result || fetches >= 4) break;
        if (!c || !c.seriesId || seenCandidates.has(String(c.seriesId))) continue;
        seenCandidates.add(String(c.seriesId));
        const slug = c.slug || await resolveSeriesSlug(c.seriesId, hint);
        if (!slug) continue;
        fetches++;
        const html = await fetchPageFn(c.seriesId, slug, 1);
        if (html && extractImdbId(html) === tt) {
          result = { seriesId: String(c.seriesId), slug };
          break;
        }
      }
    }
  } catch {}
  setBoundedCache(imdbMappingCache, cacheKey, { ts: Date.now(), value: result }, 500);
  return result;
}

/**
 * Fetches episode structure for a Sorozat.cc series (sorozatcc:series:{id}).
 * Crawls season pages (bounded) for exact episode rows.
 *
 * Discovery is multi-source: season nav from the S1 page and from the
 * series landing page, plus bounded sequential probing beyond the
 * highest discovered season (stops at the first definitive 404). There
 * is deliberately no fixed season ceiling. The result carries explicit
 * completeness: `complete` is false when any expected season failed to
 * fetch/parse or probing could not terminate definitively, and
 * `failedSeasons` lists [{season, reason}] (fetch|not-found|parse|empty)
 * so callers can cache partial results only briefly. `opts.fetchRaw` /
 * `opts.fetchSeriesHtml` are injectable for offline tests.
 */
async function getSorozatCcSeriesEpisodes(sorozatccId, opts = {}) {
  if (!sorozatccId) return null;
  const parsed = parseSorozatCcId(sorozatccId);
  if (!parsed) return null;
  const seriesId = parsed.seriesId;

  try {
    let slug = parsed.slug || getSorozatCcSlug(seriesId);
    if (!slug) {
      const cachedTitle = parsed.title || getSorozatCcTitle(seriesId);
      slug = await resolveSeriesSlug(seriesId, cachedTitle);
    }
    if (!slug) return null;

    const crawlStart = Date.now();
    const fetchRaw = typeof opts.fetchRaw === 'function'
      ? opts.fetchRaw
      : (sid, sl, s) => fetchSeasonPageRaw(sid, sl, s, { signal: opts.signal || null });
    const fetchSeriesHtml = typeof opts.fetchSeriesHtml === 'function'
      ? opts.fetchSeriesHtml
      : async (sid, sl) => {
          const r = await cfRequest(`${BASE}/sorozat/${sid}/${sl}`, { timeoutMs: PAGE_TIMEOUT_MS, signal: opts.signal || null }).catch(() => null);
          return r && r.status === 200 && r.text ? r.text : null;
        };
    const parseRows = (html) => {
      let rows = parseEpisodeRows(html);
      if (rows.length === 0) rows = parseEpisodeRowsFallback(html, seriesId);
      rows = rows.filter(r => !r.seriesId || String(r.seriesId) === String(seriesId));
      // Phase 12: one catalog entry per episode number. Duplicate rows
      // (site re-uploads listing the same episode under two epIds) must
      // not emit duplicate sorozatcc video ids.
      const seenEp = new Set();
      return rows.filter(r => {
        const epNum = Number(r.ep);
        if (!Number.isFinite(epNum)) return false;
        if (seenEp.has(epNum)) return false;
        seenEp.add(epNum);
        return true;
      });
    };

    const s1raw = await fetchRaw(seriesId, slug, 1).catch(() => ({ status: null, html: null }));
    const firstHtml = s1raw && s1raw.status === 200 ? s1raw.html : null;
    let seriesHtml = null;
    try { seriesHtml = await fetchSeriesHtml(seriesId, slug); } catch {}

    const sources = [];
    const expected = new Set();
    if (firstHtml) { sources.push('nav-s1'); for (const n of extractSeasonLinks(firstHtml, seriesId)) expected.add(n); }
    if (seriesHtml) { sources.push('nav-series'); for (const n of extractSeasonLinks(seriesHtml, seriesId)) expected.add(n); }
    if (!firstHtml && !seriesHtml) return null;
    if (firstHtml) expected.add(1);
    let confirmedMax = expected.size ? Math.max(...[...expected].filter(n => n >= 1), 1) : 1;

    // Bounded probing beyond the highest discovered season: a nav that
    // lags the newest season must not hide it. Stops at the first
    // definitive 404; fetch/parse trouble stops probing and is recorded
    // as incomplete rather than treated as "season does not exist".
    const PROBE_BUDGET = 5;
    const failedSeasons = [];
    let probeDefinitive404 = false;
    let probeUsed = false;
    for (let budget = PROBE_BUDGET; budget > 0; budget--) {
      const probeSeason = confirmedMax + 1;
      const pr = await fetchRaw(seriesId, slug, probeSeason).catch(() => ({ status: null, html: null }));
      if (pr && pr.status === 404) { probeDefinitive404 = true; break; }
      if (pr && pr.status === 200 && pr.html) {
        const rows = parseRows(pr.html);
        if (rows.length > 0) {
          expected.add(probeSeason);
          confirmedMax = probeSeason;
          probeUsed = true;
          continue;
        }
        failedSeasons.push({ season: probeSeason, reason: classifySeasonPageHtml(pr.html).completeness === 'invalid' || hasEpisodeMarkers(pr.html) ? 'parse' : 'empty' });
        break;
      }
      failedSeasons.push({ season: probeSeason, reason: 'fetch' });
      break;
    }
    if (probeUsed && !sources.includes('probe')) sources.push('probe');

    const metaHtml = firstHtml || seriesHtml || '';
    let title = parsed.title || getSorozatCcTitle(seriesId) || '';
    const titleMatch = metaHtml.match(/<h1[^>]*>\s*([^<]+?)\s*(?:<span|<\/h1>)/i);
    if (titleMatch && titleMatch[1].replace(/—.*$/, '').trim()) {
      title = titleMatch[1].replace(/—.*$/, '').trim();
    }
    if (!title) title = 'Sorozat.cc Sorozat';
    timedCacheSet(sorozatccTitleCache, String(seriesId), title);
    timedCacheSet(sorozatccSlugCache, String(seriesId), slug);

    let poster = '';
    const ogMatch = metaHtml.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
    if (ogMatch) poster = ogMatch[1];

    const minSeason = expected.has(0) ? 0 : 1;
    const seasonNums = [];
    for (let s = minSeason; s <= confirmedMax; s++) seasonNums.push(s);

    const seasonsMap = {};
    // Bounded parallel batches (3): preserves season order via keyed map,
    // tolerates individual season failures, avoids unlimited concurrency.
    for (let i = 0; i < seasonNums.length; i += 3) {
      const batch = seasonNums.slice(i, i + 3);
      const batchRows = await Promise.all(batch.map(async (sNum) => {
        try {
          let html = null;
          let status = null;
          if (sNum === 1 && firstHtml) {
            html = firstHtml;
            status = 200;
          } else {
            const raw = await fetchRaw(seriesId, slug, sNum).catch(() => ({ status: null, html: null }));
            status = raw ? raw.status : null;
            html = raw ? raw.html : null;
          }
          if (!html) {
            return { sNum, failed: status === 404 ? 'not-found' : 'fetch' };
          }
          const rows = parseRows(html);
          const completeness = classifySeasonPageHtml(html).completeness;
          if (rows.length === 0) {
            return { sNum, failed: completeness === 'empty' ? 'empty' : 'parse' };
          }
          // Phase 12A: rows on a non-complete page (truncated/paginated)
          // are usable for this crawl but the season is NOT complete —
          // recorded so the crawl verdict (and its 6h meta TTL) stays honest.
          return { sNum, rows, completeness };
        } catch {
          return { sNum, failed: 'fetch' };
        }
      }));
      for (const entry of batchRows) {
        if (!entry) continue;
        if (entry.failed) {
          failedSeasons.push({ season: entry.sNum, reason: entry.failed });
          continue;
        }
        if (entry.completeness && entry.completeness !== 'complete') {
          failedSeasons.push({ season: entry.sNum, reason: 'partial' });
        }
        const encTitle = encodeURIComponent(title);
        seasonsMap[String(entry.sNum)] = [...entry.rows]
          .sort((a, b) => a.ep - b.ep)
          .map(r => ({
            id: `sorozatcc:series:${seriesId}:${slug}:${entry.sNum}:${r.ep}:${encTitle}`,
            season: entry.sNum,
            episode: r.ep,
            name: `${r.ep}. Rész`,
            overview: `${title} - ${entry.sNum}. Évad ${r.ep}. Rész`,
            thumbnail: poster
          }));
      }
    }

    const complete = failedSeasons.length === 0 && probeDefinitive404;
    console.log(`[sorozatcc] crawl series=${seriesId} slug=${slug} sources=${sources.join('+') || 'none'} expected=${minSeason}..${confirmedMax} okSeasons=${Object.keys(seasonsMap).length} failed=${JSON.stringify(failedSeasons)} complete=${complete} ms=${Date.now() - crawlStart}`);

    if (Object.keys(seasonsMap).length === 0) return null;

    return {
      id: `sorozatcc:series:${seriesId}`,
      name: title,
      englishName: title,
      year: '',
      poster,
      background: poster,
      description: `Sorozat.cc sorozat: ${title}`,
      genres: ['Sorozat'],
      seasons: seasonsMap,
      complete,
      expectedSeasons: [...expected].sort((a, b) => a - b),
      failedSeasons,
      discoverySources: sources
    };
  } catch {
    return null;
  }
}

module.exports = {
  scrapeSorozatCc,
  searchSorozatCc,
  searchSorozatCcCatalog,
  getSorozatCcSeriesEpisodes,
  getSorozatCcTitle,
  getSorozatCcSlug,
  sorozatccTitleCache,
  sorozatccSlugCache,
  normalizeLivewireSession,
  buildLivewireHeaders,
  buildTitleQueries,
  isSorozatCcSlug,
  parseSorozatCcId,
  resolveSeriesSlug,
  normalizeSorozatCcStream,
  classifyLangHint,
  normalizeTitle,
  extractLivewireState,
  parseCookieHeader,
  buildLivewireBody,
  parseLivewireResponse,
  extractEmbedUrl,
  parseSeriesSearchResults,
  pickSeriesCandidate,
  extractImdbId,
  fetchSeasonPageRaw,
  extractSeasonLinks,
  parseEpisodeRows,
  parseEpisodeRowsFallback,
  findSorozatCcSeriesByImdb,
  pickEpisode,
  isCacheableSeasonHtml,
  classifySeasonPageHtml,
  resolveLinkTargetsInBatches,
  hasSettledEpisodeEvidence,
  parseLinkButtons,
  parseDirectLinkTables,
  selectEpisodeLinks,
  resolveSorozatCcEmbed,
  resolveSbotToVoeUrl
};
