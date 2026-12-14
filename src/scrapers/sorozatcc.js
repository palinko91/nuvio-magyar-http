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
const { resolveAnyEmbed, extractDtube } = require('../utils/hosters');

const BASE = 'https://sorozat.cc';
const MAX_LINKS_PER_EPISODE = 4;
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
const PAGE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_PAGE_CACHE = 15;

const sorozatccTitleCache = new Map();
const sorozatccSlugCache = new Map();

function getSorozatCcTitle(seriesId) {
  return sorozatccTitleCache.get(String(seriesId)) || '';
}

function getSorozatCcSlug(seriesId) {
  return sorozatccSlugCache.get(String(seriesId)) || '';
}

function setBoundedSlugCache(map, key, value) {
  setBoundedCache(map, String(key), value, 5000);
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
 * where a numeric 4th part means season (a slug is never purely numeric).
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
      out.season = parseInt(p3, 10);
      if (p4 && !/^\d+$/.test(p4)) return null;
      if (p4) out.episode = parseInt(p4, 10);
      if (p5) out.title = safeDecodeURIComponent(p5);
      return out;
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
async function livewireCall(pageUrl, componentName, { method = null, params = [], updates = {}, session = null, maxAttempts = 2 } = {}) {
  let state = normalizeLivewireSession(session);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      if (!state) {
        const pageRes = await cfRequest(pageUrl, { timeoutMs: PAGE_TIMEOUT_MS });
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
async function searchSorozatCc(query, type = null) {
  try {
    if (type && type !== 'series' && type !== 'tv') return [];
    const clean = String(query || '').trim();
    if (clean.length < 2) return [];
    const cacheKey = normalizeTitle(clean);
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < SEARCH_CACHE_TTL_MS) return cached.results;
    const res = await livewireCall(`${BASE}/`, 'search', { updates: { searchkeyword: clean } });
    const results = res && res.html ? parseSeriesSearchResults(res.html) : [];
    setBoundedCache(searchCache, cacheKey, { ts: Date.now(), results }, MAX_SEARCH_CACHE);
    return results;
  } catch {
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
    const res = await fetch(`${BASE}/sitemap.xml`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(25000)
    });
    if (!res || !res.ok) return slugIndexCache || new Map();
    const len = Number(res.headers.get('content-length') || 0);
    if (len > SLUG_INDEX_MAX_BYTES) return slugIndexCache || new Map();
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
async function fetchSeasonPage(seriesId, slug, season, { force = false } = {}) {
  const key = `${seriesId}:${season}`;
  if (!force) {
    const cached = seasonPageCache.get(key);
    if (cached && Date.now() - cached.ts < PAGE_CACHE_TTL_MS) return cached.html;
  }
  const url = `${BASE}/sorozat/${seriesId}/${slug}/evad/${season}`;
  const res = await cfRequest(url, { timeoutMs: PAGE_TIMEOUT_MS });
  const html = res && res.status === 200 && res.text ? res.text : null;
  if (html) setBoundedCache(seasonPageCache, key, { ts: Date.now(), html }, MAX_PAGE_CACHE);
  return html;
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
 * Exact episode lookup within parsed rows. Pure; never throws.
 */
function pickEpisode(rows, episode) {
  try {
    const want = Number(episode);
    if (!Number.isFinite(want)) return null;
    return (Array.isArray(rows) ? rows : []).find(r => Number(r.ep) === want) || null;
  } catch {
    return null;
  }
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
      if (t && t.lang && /magyar|szinkron|hungarian/i.test(t.lang)) return 0;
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
 * Hosts that must never be fetched or resolved. sbot/streambot are
 * human-gated interstitial pages (no server-side playable URL exists for
 * them); bigwarp watch pages expose no episode media server-side either —
 * their sole `sources` MP4 is a ~1MB ad clip while the player declares the
 * real episode duration. resolveAnyEmbed would already fail closed on all
 * of these, but an explicit skip avoids wasted requests and states the
 * policy.
 */
const UNSUPPORTED_DIRECT_HOSTS = ['bigwarp', 'sbot.cf', 'streambot.click', 'streambot.'];

/**
 * Resolves one Sorozat.cc embed URL through the shared resolvers
 * (DTube extractor or the generic hoster dispatcher). Never throws.
 */
async function resolveSorozatCcEmbed(embedUrl, epLabel, clientIp, hostUrl = null) {
  try {
    const url = String(embedUrl || '').trim();
    if (!url) return [];
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return [];
    }
    if (UNSUPPORTED_DIRECT_HOSTS.some(h => host === h || host.includes(h))) return [];
    if (/play\.d\.tube/i.test(url)) {
      return await extractDtube(url, 'Sorozat.cc', epLabel, clientIp);
    }
    return await resolveAnyEmbed(url, 'Sorozat.cc', epLabel, clientIp, hostUrl);
  } catch {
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
function normalizeSorozatCcStream(s, epLabel, langHint = '') {
  try {
    if (!s || !s.url) return null;
    const urlStr = String(s.url);
    let h = Number.isFinite(s.height) ? s.height : 0;
    if (!h && typeof s.quality === 'number' && Number.isFinite(s.quality)) h = s.quality;
    if (!h) {
      const qm = String(s.quality || '').match(/(\d{3,4})/);
      if (qm) h = parseInt(qm[1], 10);
    }
    if (!h) {
      const nm = String(s.name || '').match(/(\d{3,4})\s*p/i) || urlStr.match(/\/w?(\d{3,4})p[\/.?]/i);
      if (nm) h = parseInt(nm[1], 10);
    }
    const qStr = h > 0 ? `${h}p` : (typeof s.quality === 'string' && s.quality ? s.quality : 'HD');
    const isHls = s.isHls === true || /\.m3u8(\?|$)/i.test(urlStr);
    const siteSaysHungarian = typeof langHint === 'string' && /magyar|szinkron|hungarian/i.test(langHint);
    let title = s.title || `🎬 ${epLabel || 'Sorozat.cc'}\n🇭🇺 Sorozat.cc`;
    if (siteSaysHungarian && !/magyar|szinkron|felirat|hungarian/i.test(title)) {
      title = `${title} • 🔊 Magyar szinkron`;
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
    // Only the sanctioned per-request header channel is kept (used by the
    // DTube HLS path); top-level resolver internals never reach Nuvio.
    const prevHints = (s.behaviorHints && typeof s.behaviorHints === 'object') ? s.behaviorHints : {};
    const keptHints = {};
    if (prevHints.proxyHeaders) keptHints.proxyHeaders = prevHints.proxyHeaders;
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
  let imdbId = '';

  if (typeof metaOrTitle === 'object' && metaOrTitle !== null) {
    cleanTitle = metaOrTitle.hungarianTitle || metaOrTitle.englishTitle || '';
    englishTitle = metaOrTitle.englishTitle || '';
    targetYear = metaOrTitle.year || null;
    targetSeason = metaOrTitle.season ?? null;
    targetEpisode = metaOrTitle.episode ?? null;
    clientIp = metaOrTitle.clientIp || null;
    hostUrl = metaOrTitle.hostUrl || null;
    imdbId = metaOrTitle.imdbId || metaOrTitle.id || '';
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
      if (!targetSeason && parsed.season) targetSeason = parsed.season;
      if (!targetEpisode && parsed.episode) targetEpisode = parsed.episode;
    }
  }

  if (!targetSeason || !targetEpisode) return [];
  if (!cleanTitle && !directSeriesId) return [];

  const titles = [...new Set([cleanTitle, englishTitle, directTitle].filter(Boolean))];
  const normTargets = titles.map(normalizeTitle).filter(Boolean);
  const queries = buildTitleQueries(cleanTitle, englishTitle);
  if (directTitle && !queries.some(q => normalizeTitle(q) === normalizeTitle(directTitle))) {
    queries.unshift(directTitle);
  }

  try {
    let seriesId = directSeriesId;
    let slug = directSlug || getSorozatCcSlug(seriesId);

    if (!seriesId) {
      // Try each distinct title independently; stop at the first reliable
      // (exact, year-consistent) match. Never merges unrelated results.
      for (const q of queries.length > 0 ? queries : [cleanTitle]) {
        const candidates = await searchSorozatCc(q, 'series');
        const matched = pickSeriesCandidate(candidates, normTargets, targetYear ? parseInt(targetYear, 10) : null);
        if (matched) {
          seriesId = matched.seriesId;
          slug = matched.slug;
          break;
        }
      }
      if (!seriesId) return [];
    }
    if (!seriesId) return [];
    if (!slug) slug = getSorozatCcSlug(seriesId);

    // Season page also carries the IMDb link: cross-check when available.
    let seasonHtml = slug ? await fetchSeasonPage(seriesId, slug, targetSeason) : null;
    if (!seasonHtml && seriesId) {
      // Slug unknown (e.g. cold id-only lookup): recover it through verified
      // public routes — exact title search, then the sitemap index.
      // (The bare /sorozat/{id} URL is a 404, not a redirect.)
      slug = await resolveSeriesSlug(seriesId, cleanTitle || titles[0] || '');
      if (slug) seasonHtml = await fetchSeasonPage(seriesId, slug, targetSeason, { force: true });
    }
    if (!seasonHtml) return [];

    if (imdbId && /^tt\d+/.test(String(imdbId))) {
      const pageImdb = extractImdbId(seasonHtml);
      if (pageImdb && pageImdb !== String(imdbId).split(':')[0]) return [];
    }

    const titleMatch = seasonHtml.match(/<h1[^>]*>\s*([^<]+?)\s*(?:<span|<\/h1>)/i);
    const pageTitle = titleMatch ? titleMatch[1].replace(/—.*$/, '').trim() : '';
    if (pageTitle) sorozatccTitleCache.set(String(seriesId), pageTitle);
    if (slug) sorozatccSlugCache.set(String(seriesId), slug);

    const rows = parseEpisodeRows(seasonHtml)
      .filter(r => !r.seriesId || String(r.seriesId) === String(seriesId));
    const target = pickEpisode(rows, targetEpisode);
    if (!target) return [];

    const seasonUrl = `${BASE}/sorozat/${seriesId}/${slug}/evad/${targetSeason}`;
    const linksRes = await livewireCall(seasonUrl, 'series.episode-links', {
      method: 'getLinks',
      params: [Number(targetEpisode), Number(target.epId), Number(seriesId)]
    });
    if (!linksRes || !linksRes.html) return [];
    // Both link formats are merged: setIframeUrl buttons (older uploads) and
    // direct outbound-link tables (newer uploads). Hungarian-dubbed rows go
    // first; unknown-language links are kept; the cap bounds the request
    // count either way.
    const iframeTargets = parseLinkButtons(linksRes.html, target.epId);
    const tableRows = parseDirectLinkTables(linksRes.html);
    const linkTargets = selectEpisodeLinks(iframeTargets, tableRows, targetEpisode, MAX_LINKS_PER_EPISODE);
    if (linkTargets.length === 0) return [];

    const epLabel = `${pageTitle || cleanTitle || 'Sorozat.cc'} S${targetSeason}E${targetEpisode}`;
    const streams = [];
    const seen = new Set();

    // Link targets are independent: resolve in parallel batches,
    // sharing the getLinks session (read-only; never mutated).
    const linkSession = (linksRes && linksRes.session) || null;
    for (let i = 0; i < linkTargets.length; i += 2) {
      const batch = linkTargets.slice(i, i + 2);
      const batchRes = await Promise.all(batch.map(async (target) => {
        try {
          if (target.kind === 'direct') {
            const list = await resolveSorozatCcEmbed(target.url, epLabel, clientIp, hostUrl);
            return { list, lang: target.lang || '' };
          }
          const { epId, linkId } = target;
          const embedRes = await livewireCall(
            seasonUrl,
            'series.episode-links',
            {
              method: 'setIframeUrl',
              params: [Number(epId), Number(linkId)],
              session: linkSession
            }
          );
          if (!embedRes) return { list: [], lang: '' };
          const embedUrl = extractEmbedUrl(embedRes.snapshot);
          if (!embedUrl) return { list: [], lang: '' };
          const list = await resolveSorozatCcEmbed(embedUrl, epLabel, clientIp, hostUrl);
          return { list, lang: '' };
        } catch {
          return { list: [], lang: '' };
        }
      }));
      for (const { list, lang } of batchRes) {
        for (const s of list || []) {
          if (!s || !s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          const fin = finalizeSorozatCcStream(s, epLabel, lang || '');
          if (fin) streams.push(fin);
        }
      }
    }

    return streams;
  } catch {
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
      if (c.seriesId && c.title) sorozatccTitleCache.set(String(c.seriesId), c.title);
      if (c.seriesId && c.slug) sorozatccSlugCache.set(String(c.seriesId), c.slug);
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

/**
 * Fetches episode structure for a Sorozat.cc series (sorozatcc:series:{id}).
 * Crawls season pages (bounded) for exact episode rows.
 */
async function getSorozatCcSeriesEpisodes(sorozatccId) {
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

    const firstHtml = await fetchSeasonPage(seriesId, slug, 1);
    if (!firstHtml) return null;

    let title = parsed.title || getSorozatCcTitle(seriesId) || '';
    const titleMatch = firstHtml.match(/<h1[^>]*>\s*([^<]+?)\s*(?:<span|<\/h1>)/i);
    if (titleMatch && titleMatch[1].replace(/—.*$/, '').trim()) {
      title = titleMatch[1].replace(/—.*$/, '').trim();
    }
    if (!title) title = 'Sorozat.cc Sorozat';
    sorozatccTitleCache.set(String(seriesId), title);
    sorozatccSlugCache.set(String(seriesId), slug);

    let poster = '';
    const ogMatch = firstHtml.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
    if (ogMatch) poster = ogMatch[1];

    let maxSeason = 1;
    const seasonLinks = new Set();
    for (const m of firstHtml.matchAll(/\/sorozat\/\d+\/[^"]*?\/evad\/(\d+)/gi)) {
      seasonLinks.add(parseInt(m[1], 10));
    }
    if (seasonLinks.size > 0) maxSeason = Math.min(40, Math.max(...seasonLinks));
    const seasonNums = [];
    for (let s = 1; s <= maxSeason; s++) seasonNums.push(s);

    const seasonsMap = {};
    // Bounded parallel batches (3): preserves season order via keyed map,
    // tolerates individual season failures, avoids unlimited concurrency.
    for (let i = 0; i < seasonNums.length; i += 3) {
      const batch = seasonNums.slice(i, i + 3);
      const batchRows = await Promise.all(batch.map(async (sNum) => {
        try {
          const html = sNum === 1 && firstHtml ? firstHtml : await fetchSeasonPage(seriesId, slug, sNum);
          if (!html) return null;
          const rows = parseEpisodeRows(html);
          if (rows.length === 0) return null;
          return { sNum, rows };
        } catch {
          return null;
        }
      }));
      for (const entry of batchRows) {
        if (!entry) continue;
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
      seasons: seasonsMap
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
  normalizeTitle,
  extractLivewireState,
  parseCookieHeader,
  buildLivewireBody,
  parseLivewireResponse,
  extractEmbedUrl,
  parseSeriesSearchResults,
  pickSeriesCandidate,
  extractImdbId,
  parseEpisodeRows,
  pickEpisode,
  parseLinkButtons,
  parseDirectLinkTables,
  selectEpisodeLinks,
  resolveSorozatCcEmbed
};
