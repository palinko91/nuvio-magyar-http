const { getMediaMeta } = require('./utils/meta');
const { combineSignal, remainingMs } = require('./utils/deadline');
const { runWithScraperStatus, getStatusContext, terminalReason } = require('./utils/scraper_status');
const { vodScrapeLimiter, liveLimiter, getProviderLimiter, allLimiterStats } = require('./utils/limiter');
// Overall-deadline accounting (Phase 4): the pre-scrape metadata phase gets
// this budget (the Cinemeta fetch constant, meta.js) so cold metadata can
// never starve the provider races of their full fast+slow budgets.
const META_BUDGET_MS = 4500;
const { searchCatalog, getMeta, HUNGARIAN_CLASSIC_SERIES_IDS, invalidateCatalogCaches } = require('./catalog');
const { CATALOG_DEFINITIONS, getEnabledManifestCatalogs } = require('./catalogs');
const { scrapeVidea } = require('./scrapers/videa');
const { scrapeIndavideo } = require('./scrapers/indavideo');
const { scrapeJobbMintATV } = require('./scrapers/jobbmintatv');
const { scrapeFilmvilag } = require('./scrapers/filmvilag');
const { scrapeDMDAMedia } = require('./scrapers/dmdamedia');
const { scrapeMeseFilm } = require('./scrapers/mesefilm');
const { scrapeFilmezek } = require('./scrapers/filmezek');
const { scrapeOnlineFilmek } = require('./scrapers/onlinefilmek');
const { scrapeHDMozi } = require('./scrapers/hdmozi');
const { scrapeMediaKlikk, getLiveChannelStreams, LIVE_CHANNELS } = require('./scrapers/mediaklikk');
const { getOnlineStreamStreams, getOnlineStreamMeta } = require('./scrapers/onlinestream');
const { getSubtitles } = require('./subtitles');
const { getChannelEpg, formatEpgStreamBanner } = require('./epg');
const { scrapeNetMozi } = require('./scrapers/netmozi');
const { scrapeVideakid } = require('./scrapers/videakid');
const { scrapeSorozatokNet } = require('./scrapers/sorozatok_net');
const { scrapeSorozatCc } = require('./scrapers/sorozatcc');

const FAST_SCRAPER_IDS = new Set([
  'videa',
  'indavideo',
  'jobbmintatv',
  'filmvilag2',
  'mediaklikk',
  'netmozi',
  'hdmozi',
  'filmezek',
  'onlinefilmek',
  'mesefilm',
  'videakid',
  'sorozatoknet',
  'sorozatcc',
  'onlinestream'
]);

const ALL_SCRAPERS = [
  { id: 'videa', name: 'Videa', fn: scrapeVidea, fast: true },
  { id: 'indavideo', name: 'Indavideo', fn: scrapeIndavideo, fast: true },
  { id: 'jobbmintatv', name: 'JobbMintATV', fn: scrapeJobbMintATV, fast: true },
  { id: 'hdmozi', name: 'HDMozi', fn: scrapeHDMozi, fast: true },
  { id: 'filmvilag2', name: 'Filmvilág2', fn: scrapeFilmvilag, fast: true },
  { id: 'mediaklikk', name: 'MédiaKlikk', fn: scrapeMediaKlikk, fast: true },
  { id: 'netmozi', name: 'NetMozi', fn: scrapeNetMozi, fast: true },
  { id: 'filmezek', name: 'Filmezek', fn: scrapeFilmezek, fast: true },
  { id: 'onlinefilmek', name: 'OnlineFilmek', fn: scrapeOnlineFilmek, fast: true },
  { id: 'dmdamedia', name: 'DMDAMedia', fn: scrapeDMDAMedia, fast: false },
  { id: 'mesefilm', name: 'MeseFilm', fn: scrapeMeseFilm, fast: true },
  { id: 'videakid', name: 'Videakid', fn: scrapeVideakid, fast: true },
  { id: 'sorozatoknet', name: 'Sorozatok.net', fn: scrapeSorozatokNet, fast: true },
  { id: 'sorozatcc', name: 'Sorozat.cc', fn: scrapeSorozatCc, fast: true },
  { id: 'onlinestream', name: 'OnlineStream IPTV', fn: async () => [], fast: true },

  { id: 'onlinestream_local', name: 'OnlineStream Helyi TV-k', fn: async () => [], fast: true }
];

const DEFAULT_CONFIG = {
  sources: ALL_SCRAPERS.map(s => s.id),
  catalogs: CATALOG_DEFINITIONS.filter(c => c.defaultEnabled).map(c => c.id),
  qualities: ['1080p', '720p', '480p', '360p'],
  subtitles: true,
  maxResults: 25
};

const DEFAULT_RENDER_MIGRATION_URL = '';
const DEFAULT_CDN_PUBLIC_BASE = 'https://cdn.jsdelivr.net/gh/Player798xy/nuvio-magyar-http@main/public';
const VOD_STREAM_CACHE = new Map();
const INFLIGHT_VOD_SCRAPES = new Map();
// Phase 10 (D2/D3/D1): refcounted in-flight entries. The scrape's
// overall AbortController lives on the entry (scrape-owned, never one
// HTTP request); each attached caller (creator + joiners) holds a ref
// and the scrape is cancelled only when refs reach zero unsettled.
const VOD_INFLIGHT_ENTRIES = new Map();
const ENTRY_ABORTED = Symbol('vod-entry-aborted');
function createVodEntry(key) {
  const entry = { key, ctrl: new AbortController(), refs: 0, settled: false, cancelled: false, promise: null };
  VOD_INFLIGHT_ENTRIES.set(key, entry);
  return entry;
}
function attachVodEntry(entry, signal) {
  entry.refs++;
  let detached = false;
  let onAbort = null;
  const detach = () => {
    if (detached) return;
    detached = true;
    entry.refs--;
    if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} }
    if (entry.refs <= 0 && !entry.settled) {
      entry.cancelled = true;
      try { entry.ctrl.abort(); } catch {}
      // Phase 11M (Agent F D7/D2 synthesis): refs==0 is the drain
      // point — finish here so inflight maps drain promptly on
      // disconnect, while a creator abort with joiners still
      // attached (refs>0) leaves the entry joinable. The
      // scrapePromise.then(finish) path remains as settle backstop.
      finishVodEntry(entry);
    }
  };
  if (signal) {
    if (signal.aborted) detach();
    else { onAbort = () => detach(); signal.addEventListener('abort', onAbort, { once: true }); }
  }
  return detach;
}
function finishVodEntry(entry) {
  if (!entry || entry.settled) return;
  entry.settled = true;
  if (entry.promise && INFLIGHT_VOD_SCRAPES.get(entry.key) === entry.promise) INFLIGHT_VOD_SCRAPES.delete(entry.key);
  if (VOD_INFLIGHT_ENTRIES.get(entry.key) === entry) VOD_INFLIGHT_ENTRIES.delete(entry.key);
}
async function raceVodEntry(entry, signal) {
  if (!signal) return entry.promise;
  if (signal.aborted) return ENTRY_ABORTED;
  let onAbort = null;
  const abortedP = new Promise(res => { onAbort = () => res(ENTRY_ABORTED); signal.addEventListener('abort', onAbort, { once: true }); });
  try { return await Promise.race([entry.promise, abortedP]); }
  finally { try { signal.removeEventListener('abort', onAbort); } catch {} }
}
const VOD_CACHE_TTL_MS = 60 * 60 * 1000;
const VOD_EMPTY_CACHE_TTL_MS = 5 * 60 * 1000;
// Short TTL for aggregates assembled while at least one fast/slow scraper
// timed out: the missing provider gets another chance soon instead of being
// hidden behind a full-TTL entry. Never extends any TTL, only shortens it.
const VOD_PARTIAL_CACHE_TTL_MS = 60 * 1000;
const MAX_VOD_CACHE = 100;

// VOD cache generation: bumped every time NetMozi guest verification
// succeeds. The generation is part of every VOD cache and in-flight key, so
// entries cached while the session was unverified (e.g. empty CAPTCHA-gated
// results, or mixes missing NetMozi streams) can never be served — or joined
// mid-flight — after a fresh verification. An old-generation in-flight scrape
// may still finish, but its result is dropped instead of repopulating the
// active generation. Narrower than a full cache clear: only verification
// transitions roll the generation, successful scrapes never do.
let vodCacheGeneration = 0;
// Wall-clock of the last generation roll, exposed so the HTTP layer can
// stop serving CDN-cached pre-verification aggregates (Phase 7 P2).
let vodCacheLastInvalidatedAt = 0;

function getVodCacheGeneration() {
  return vodCacheGeneration;
}

function getVodCacheLastInvalidatedAt() {
  return vodCacheLastInvalidatedAt;
}

function invalidateVodCacheOnVerification(reason) {
  vodCacheGeneration += 1;
  vodCacheLastInvalidatedAt = Date.now();
  // Phase 11K (Agent A): the generation roll scopes VOD stream keys,
  // but meta/search caches live in catalog.js without a generation —
  // clear them too so pre-verification stub/empty entries cannot
  // outlive the roll (bounded-cache epoch prevents stale re-writes).
  try { if (typeof invalidateCatalogCaches === 'function') invalidateCatalogCaches(); } catch {}
  console.log(`[VOD Cache] generation invalidated (gen=${vodCacheGeneration}, reason=${reason || 'netmozi-verified'})`);
  return vodCacheGeneration;
}

function isRenderRuntime() {
  return Boolean(
    process.env.RENDER ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.RENDER_SERVICE_ID
  );
}

function isVercelRuntime() {
  return Boolean(
    process.env.VERCEL ||
    process.env.VERCEL_URL ||
    process.env.VERCEL_ENV
  );
}

function isRemoteCloudRuntime() {
  return Boolean(
    isVercelRuntime() ||
    isRenderRuntime() ||
    process.env.NETMOZI_REMOTE === '1'
  );
}

function getCdnPublicBaseUrl() {
  const custom = String(process.env.ASSET_CDN_URL || '').trim().replace(/\/+$/, '');
  if (custom === 'off' || custom === '0' || custom === 'false') return '';
  if (custom) return custom;
  return isRenderRuntime() ? DEFAULT_CDN_PUBLIC_BASE : '';
}

function rewriteStaticAssetUrl(rawUrl, cdnBase = getCdnPublicBaseUrl()) {
  if (!rawUrl || !cdnBase) return rawUrl;
  const s = String(rawUrl).trim();
  const match = s.match(/^https?:\/\/[^/]+(?:\/p\/[^/]+)?\/((?:tv-posters|tv-backgrounds|tv-logos|channels)\/[^?#\s]+\.png|logo\.png|icon\.png)(?:\?[^#\s]*)?$/i);
  if (!match) return s;
  return `${cdnBase}/${match[1]}`;
}

function rewriteMetaMediaUrls(item, cdnBase = getCdnPublicBaseUrl()) {
  if (!item || !cdnBase || typeof item !== 'object') return item;
  const copy = { ...item };
  if (copy.poster) copy.poster = rewriteStaticAssetUrl(copy.poster, cdnBase);
  if (copy.background) copy.background = rewriteStaticAssetUrl(copy.background, cdnBase);
  if (copy.logo) copy.logo = rewriteStaticAssetUrl(copy.logo, cdnBase);
  return copy;
}

function normalizeMigrationUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function getMigrationTargetUrl(config = {}) {
  const explicit = normalizeMigrationUrl(config.migrationTargetUrl || process.env.MIGRATION_NOTICE_URL || '');
  if (explicit) return explicit;
  return '';
}

function shouldShowVercelMigrationNotice(config = {}) {
  if (isRenderRuntime()) return false;
  const hostUrl = String(config.hostUrl || '').toLowerCase();
  if (hostUrl.includes('.onrender.com')) return false;
  const targetUrl = getMigrationTargetUrl(config);
  if (!targetUrl) return false;
  if (config.previewMigration) return true;
  return Boolean(isVercelRuntime() || hostUrl.includes('.vercel.app'));
}

function getRuntimeNoticeMeta(config = {}) {
  const hostUrl = String(config.hostUrl || '');
  const showMigrationBanner = shouldShowVercelMigrationNotice(config);
  const migrationTargetUrl = showMigrationBanner
    ? getMigrationTargetUrl(config)
    : normalizeMigrationUrl(process.env.MIGRATION_NOTICE_URL);
  const platform = isRenderRuntime() || hostUrl.toLowerCase().includes('.onrender.com')
    ? 'render'
    : ((isVercelRuntime() || hostUrl.toLowerCase().includes('.vercel.app')) ? 'vercel' : 'local');

  return {
    platform,
    showMigrationBanner,
    migrationTargetUrl,
    defaultRenderUrl: ''
  };
}

function buildVercelMigrationNoticeStream(config = {}) {
  const targetOrigin = getMigrationTargetUrl(config);
  const targetHost = targetOrigin.replace(/^https?:\/\//i, '');
  const vercelOrigin = String(config.hostUrl || 'http://127.0.0.1:7000').replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (targetOrigin) {
    params.set('target', targetOrigin);
  }
  if (config.configSlug) {
    params.set('c', config.configSlug);
  }
  const qs = params.toString();
  const qrPageUrl = `${vercelOrigin}/uj-link.html${qs ? `?${qs}` : ''}`;
  const shortQrPath = `${vercelOrigin.replace(/^https?:\/\//i, '')}/uj-link.html`;

  return {
    name: '🟨 ÚJ SZERVER! (VÁLTS)',
    title: [
      '🟨 FIGYELEM: Ez a Vercel szerver hamarosan eléri a havi ingyenes keretet!',
      `👉 Új (korlátlan) Render cím: ${targetHost}/configure`,
      `📱 Telefonos QR-kód és 1-kattintásos telepítés: ${shortQrPath}`,
      '👇 A lejátszáshoz válassz a lenti források közül (ez csak tájékoztató).'
    ].join('\n'),
    externalUrl: qrPageUrl,
    behaviorHints: {
      notWebReady: true
    }
  };
}

function prependVercelNoticeIfNeeded(streams, config = {}) {
  if (!Array.isArray(streams) || streams.length === 0) return [];
  const cloned = streams.map(s => ({ ...s }));
  if (shouldShowVercelMigrationNotice(config)) {
    return [buildVercelMigrationNoticeStream(config), ...cloned];
  }
  return cloned;
}

// Per-request diagnostic sequence: every diag/providers line carries
// req=<n> so concurrent requests' provider outcomes cannot be confused.
let streamRequestSeq = 0;

// Season/episode encoded in the request id itself (tt...:S:E, tmdb:...:S:E,
// tvdb:...:S:E). Used to repair null S/E on degraded meta fallbacks so
// episode-scoped providers (e.g. Sorozat.cc, which needs S/E) are not
// silently skipped when metadata resolution times out or aborts.
function seasonEpisodeFromId(id) {
  try {
    const s = String(id || '');
    let m = s.match(/^tt\d+:(?:(\d+):(\d+))?/i);
    if (m && m[1] !== undefined) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };
    m = s.match(/^(?:tmdb|tvdb):\d+:(?:(\d+):(\d+))?/i);
    if (m && m[1] !== undefined) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };
    // netmozi:series:<mid>:<S>:<E> and netmozi:series:<mid>:<slug>:<S>:<E>
    m = s.match(/^netmozi:series:\d+:(?:[^:]+\:)?(\d+):(\d+)/i);
    if (m) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };
    // mediaklikk:program:<slug>:<S>:<E>
    m = s.match(/^mediaklikk:program:[^:]+:(\d+):(\d+)/i);
    if (m) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };
  } catch {}
  return { season: null, episode: null };
}

// Id-fallback meta used when the metadata phase times out or throws:
// mirrors meta.js's own caller-abort fallback contract, plus S/E parsed
// from the id. Providers that key off imdbId/id (NetMozi direct-mid,
// Sorozat.cc direct-series) and title-search providers all still run;
// their individual outcomes are reported honestly instead of the whole
// scrape being suppressed by a shared pre-scrape gate.
function fallbackMetaFromId(type, id) {
  const se = seasonEpisodeFromId(id);
  // Slug-bearing ids carry a usable title even when metadata is down:
  // netmozi:series:<mid>:<slug>:S:E and mediaklikk:program:<slug>:S:E.
  // Title-search providers get a real query instead of the raw id.
  let derivedTitle = '';
  try {
    const s = String(id || '');
    let m = s.match(/^netmozi:series:\d+:([^:]+):\d+:\d+/i);
    if (m && !/^\d+$/.test(m[1])) derivedTitle = m[1].replace(/-/g, ' ').trim();
    if (!derivedTitle) {
      m = s.match(/^mediaklikk:program:([^:]+):\d+:\d+/i);
      if (m && !/^\d+$/.test(m[1])) derivedTitle = m[1].replace(/-/g, ' ').trim();
    }
  } catch {}
  const title = derivedTitle || id;
  return {
    imdbId: id, id, type,
    englishTitle: title, hungarianTitle: title, year: '',
    season: se.season, episode: se.episode, episodeTitle: ''
  };
}

// Terminal reasons that do NOT prove a provider has nothing for this
// title (transient/auth/extraction failures): an aggregate assembled
// with such an outcome is cached partial (short TTL) so the provider is
// retried soon instead of being pinned invisible for the full TTL.
// Definitive absence (no_episode, no_links, unsupported_host,
// invalid_url_or_redirect) keeps the full TTL.
const NONDEFINITIVE_REASONS = new Set([
  'provider_request_failed', 'cancelled', 'blocked_or_auth', 'expired_token',
  'extraction_failed', 'invalid_media', 'media_validation_timeout',
  'proxy_session_failed', 'unsupported_playlist', 'timeout'
]);

function getVodCacheKey(type, id, activeScrapers, config) {
  const srcKey = activeScrapers.map(s => s.id).sort().join(',');
  const qualList = config.qualities || config.resolutions || [];
  const qualKey = Array.isArray(qualList) && qualList.length > 0
    ? [...qualList].map(q => String(q).toLowerCase()).sort().join(',')
    : 'all';
  const stageKey = config.stage || 'all';
  const hostScope = isRemoteCloudRuntime() ? 'remote' : (config.clientIp || 'local');
  // Phase 11M (Agent F D4): streams embed absolute proxy URLs built
  // from hostUrl; a second host must never reuse the first host's
  // cached session URLs. Scope the key by the exact proxy base.
  let proxyScope = '';
  try { proxyScope = require('./utils/streamruby').resolveProxyBase(config.hostUrl || ''); } catch {}
  return `${type}|${id}|${srcKey}|${qualKey}|${stageKey}|${hostScope}|px=${encodeURIComponent(proxyScope)}|g${vodCacheGeneration}`;
}

function setVodCacheEntry(key, value, isPartial = false) {
  if (VOD_STREAM_CACHE.size >= MAX_VOD_CACHE) {
    const oldestKey = VOD_STREAM_CACHE.keys().next().value;
    if (oldestKey !== undefined) VOD_STREAM_CACHE.delete(oldestKey);
  }
  VOD_STREAM_CACHE.set(key, {
    ts: Date.now(),
    data: value,
    ...(isPartial ? { partial: true } : {})
  });
}

function parseBoolFlag(val, fallback = true) {
  if (typeof val === 'boolean') return val;
  if (val === 0 || val === '0') return false;
  if (val === 1 || val === '1') return true;
  const s = String(val || '').trim().toLowerCase();
  if (['false', 'off', 'no', 'ki', 'disabled'].includes(s)) return false;
  if (['true', 'on', 'yes', 'be', 'enabled'].includes(s)) return true;
  return fallback;
}

// Phase 9 (D6): user-controlled timeout is clamped at parse time — an
// unbounded value previously created hour-long slow-provider retention
// windows (and setTimeout overflow past ~24.8 days).
function parseTimeoutValue(raw) {
  const t = parseInt(raw, 10);
  if (isNaN(t)) return null;
  const ms = t <= 60 ? t * 1000 : t;
  return Math.min(15000, Math.max(250, ms));
}

// Fast-race deadline (S5E4 investigation): the historical 6000ms cap
// stays the default for every user. Only an explicitly configured
// timeout (or a programmatic timeoutMs above the 6500ms default) may
// extend the fast race, bounded by the same 15000ms safety ceiling
// parseTimeoutValue enforces.
// Callers in getStreams pass a timeoutMs already clamped by the
// remote-cloud (5200/6500) and stage-fast (4500) caps, so those
// existing protections keep applying underneath this computation;
// Vercel additionally keeps its hard 5200ms cap here.
function computeFastTimeoutMs(timeoutMs, timeoutExplicit = false) {
  const t = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 6500;
  if (isVercelRuntime()) return Math.min(t, 5200);
  const cap = (timeoutExplicit === true || t > 6500) ? 15000 : 6000;
  return Math.min(t, cap);
}

function parseConfig(configStr, query = {}) {
  const config = {
    sources: [...DEFAULT_CONFIG.sources],
    catalogs: [...DEFAULT_CONFIG.catalogs],
    qualities: [...DEFAULT_CONFIG.qualities],
    subtitles: DEFAULT_CONFIG.subtitles,
    timeoutMs: 6500,
    maxResults: 25
  };

  if (query.sources) {
    config.sources = String(query.sources).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  }
  if (query.resolutions || query.qualities) {
    config.qualities = String(query.resolutions || query.qualities).split(',').map(r => r.trim().toLowerCase()).filter(Boolean);
  }
  if (query.catalogs) {
    config.catalogs = String(query.catalogs).split(',').map(c => c.trim()).filter(Boolean);
  }
  if (query.subtitles !== undefined) {
    config.subtitles = parseBoolFlag(query.subtitles, true);
  } else if (query.subs !== undefined) {
    config.subtitles = parseBoolFlag(query.subs, true);
  } else if (query.noSubs !== undefined) {
    config.subtitles = !parseBoolFlag(query.noSubs, false);
  }
  if (query.stage) {
    config.stage = String(query.stage).trim().toLowerCase();
  }
  if (query.previewMigration !== undefined) {
    config.previewMigration = parseBoolFlag(query.previewMigration, false);
  }
  if (query.timeout) {
    const ms = parseTimeoutValue(query.timeout);
    if (ms !== null) { config.timeoutMs = ms; config.timeoutExplicit = true; }
  }

  if (!configStr) return config;
  config.configSlug = String(configStr);

  // 1. Base64 / Base64url JSON
  try {
    const decoded = Buffer.from(configStr, 'base64url').toString('utf-8');
    if (decoded.startsWith('{') && decoded.endsWith('}')) {
      const parsed = JSON.parse(decoded);
      const qualities = parsed.qualities || parsed.resolutions;
      if (Array.isArray(parsed.sources) && parsed.sources.length) config.sources = parsed.sources;
      if (Array.isArray(parsed.catalogs) && parsed.catalogs.length) config.catalogs = parsed.catalogs;
      if (Array.isArray(qualities) && qualities.length) config.qualities = qualities;
      if (parsed.subtitles !== undefined) {
        config.subtitles = parseBoolFlag(parsed.subtitles, config.subtitles);
      } else if (parsed.subs !== undefined) {
        config.subtitles = parseBoolFlag(parsed.subs, config.subtitles);
      } else if (parsed.noSubs !== undefined) {
        config.subtitles = !parseBoolFlag(parsed.noSubs, false);
      }
      if (parsed.timeout) {
        const ms = parseTimeoutValue(parsed.timeout);
        if (ms !== null) { config.timeoutMs = ms; config.timeoutExplicit = true; }
      }
      return config;
    }
  } catch (e) {}

  // 2. Pipe/ampersand delimited key=value (e.g. sources=videa,mediaklikk|res=1080p,720p|timeout=20|cat=...)
  const parts = decodeURIComponent(configStr).split(/[|&;]/);
  for (const part of parts) {
    const [rawKey, rawVal] = part.split(/[=:]/);
    if (!rawKey || !rawVal) continue;
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim();
    if (key === 'sources') {
      config.sources = val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    } else if (key === 'catalogs' || key === 'cat') {
      config.catalogs = val.split(',').map(c => c.trim()).filter(Boolean);
    } else if (key === 'resolutions' || key === 'res' || key === 'qualities') {
      config.qualities = val.split(',').map(r => r.trim().toLowerCase()).filter(Boolean);
    } else if (key === 'subtitles' || key === 'subs') {
      config.subtitles = parseBoolFlag(val, true);
    } else if (key === 'nosubs') {
      config.subtitles = !parseBoolFlag(val, false);
    } else if (key === 'timeout') {
      const ms = parseTimeoutValue(val);
      if (ms !== null) { config.timeoutMs = ms; config.timeoutExplicit = true; }
    }
  }

  return config;
}

function getManifest(config = {}) {
  let name = 'Magyar Streaming Pro (HU)';
  let desc = 'Magyar szinkronos filmek, sorozatok, mesék és élő TV csatornák 1080p & 720p minőségben (MédiaKlikk 490+ műsor + Élő TV, Videa, Indavideo, HDMozi, Filmvilág2, JobbMintATV, NetMozi, Filmezek, OnlineFilmek, DMDAMedia, MeseFilm, Videakid, Sorozatok.net).';

  const badges = [];
  if (config.sources && Array.isArray(config.sources) && config.sources.length > 0 && config.sources.length < ALL_SCRAPERS.length) {
    badges.push(`${config.sources.length} forrás`);
  }
  if (config.qualities && Array.isArray(config.qualities) && config.qualities.length > 0 && config.qualities.length < 4) {
    badges.push(config.qualities.join('/'));
  }
  if (config.subtitles === false) {
    badges.push('felirat KI');
  }
  if (badges.length > 0) {
    name = `Magyar Streaming Pro [${badges.join(' • ')}]`;
  }

  const hostUrl = config.hostUrl || process.env.HOST_URL || 'http://127.0.0.1:7000';

  const supportedIdPrefixes = [
    'tt',
    'tmdb:',
    'tvdb:',
    'kitsu:',
    'mal:',
    'anilist:',
    'anidb:',
    'tvmaze:',
    'onlinestream-live-',
    'mediaklikk-live-',
    'mediaklikk:',
    'netmozi:',
    'sorozatcc:',
    'title:'
  ];

  const resources = [
    {
      name: 'stream',
      types: ['movie', 'series', 'tv', 'channel'],
      idPrefixes: supportedIdPrefixes
    },
    {
      name: 'meta',
      types: ['movie', 'series', 'tv', 'channel'],
      idPrefixes: ['onlinestream-live-', 'mediaklikk-live-', 'mediaklikk:', 'netmozi:', 'sorozatcc:', 'tmdb:', ...HUNGARIAN_CLASSIC_SERIES_IDS]
    }
  ];

  if (config.subtitles !== false) {
    resources.push({
      name: 'subtitles',
      types: ['movie', 'series'],
      idPrefixes: ['tt', 'tmdb:']
    });
  }

  resources.push({
    name: 'catalog',
    types: ['movie', 'series', 'tv']
  });

  const cdnBase = getCdnPublicBaseUrl();
  const logoUrl = rewriteStaticAssetUrl(`${hostUrl}/logo.png?v=2.7.0`, cdnBase);

  return {
    id: 'org.nuvio.magyar.http',
    version: '2.7.0',
    name,
    description: desc,
    logo: logoUrl,
    icon: logoUrl,
    background: logoUrl,
    resources,
    types: ['movie', 'series', 'tv', 'channel'],
    idPrefixes: supportedIdPrefixes,
    catalogs: getEnabledManifestCatalogs(config.catalogs),
    behaviorHints: {
      configurable: true,
      configurationRequired: false
    }
  };
}

// Phase 9 (A-F1): stream reject/filter/sort extracted VERBATIM from
// getStreams into pure helpers (exported for the offline benchmark).
const ALWAYS_REJECT_PATTERNS = [
  'frdl.io', 'fredl.ru', 'katfile.', 'uploady.', 'rapidgator.', 'turbobit.',
  'embed.indavideo.hu/player', 'videa.hu/player'
];
const HTML_EMBED_PATTERNS = [
  'filemoon.', 'voe.sx', 'voe.to', 'vidmoly.', 'streamwish.', 'streamruby.', 'rubystream.',
  'dood.', 'd000d.', 'mixdrop.', 'mxdrop.', 'byse', 'vinovo.', 'vidara.', 'luluvdo.', 'luluvid.',
  'vidoza.', 'speedfiles.', 'supervideo.'
];
function addonRejectReason(s) {
  if (!s || !s.url) return 'no-url';
  // Phase 11I (2E): parsed-hostname matching. Previously whole-URL
  // substring checks let `.mp4` in a query defeat the HTML-embed
  // reject (and let `videa.hu/player` in a query kill a legit mp4),
  // and host matching was suffix-confusable (`notfilemoon.example`).
  const { parseEmbedUrl, regIs, segIs } = require('./utils/hostMatch');
  const P = parseEmbedUrl(String(s.url));
  if (!P) return 'html-embed';
  const parsedPath = P.pathname.toLowerCase();
  const isInternalProxy = parsedPath.startsWith('/proxy/hls');
  const isDirectMediaFile = parsedPath.endsWith('.m3u8') || parsedPath.endsWith('.mp4');
  const alwaysReject = ALWAYS_REJECT_PATTERNS.some(pat => {
    if (pat === 'embed.indavideo.hu/player') return regIs(P, 'embed.indavideo.hu') && parsedPath.startsWith('/player');
    if (pat === 'videa.hu/player') return regIs(P, 'videa.hu') && parsedPath.startsWith('/player');
    if (pat.endsWith('.') && !pat.slice(0, -1).includes('.')) return segIs(P, pat.slice(0, -1));
    return regIs(P, pat);
  });
  if (alwaysReject) return 'always-reject';
  if (!isInternalProxy && !isDirectMediaFile) {
    const htmlEmbedHost = HTML_EMBED_PATTERNS.some(pat => {
      if (pat === 'byse') return P.sld === 'byse' || P.sld.startsWith('byse');
      if (pat.endsWith('.') && pat.slice(0, -1).includes('.') === false) return segIs(P, pat.slice(0, -1));
      if (pat.includes('.')) return regIs(P, pat);
      return segIs(P, pat);
    });
    const exemptDirect = (regIs(P, 'videa.hu') || regIs(P, 'videakid.hu')) && parsedPath.includes('/static/video/')
      || regIs(P, 'indavideo.hu')
      || regIs(P, 'okcdn.ru')
      || parsedPath.includes('vkuser');
    if (htmlEmbedHost || (!exemptDirect && (parsedPath.includes('/e/') || parsedPath.includes('/embed-')))) {
      return 'html-embed';
    }
  }
  return null;
}
// Phase 11M: strip 🇭🇺/[HU] branding unless evidence tier backs it.
function stripUnevidencedHuFlag(s) {
  if (!s || ['pts', 'inband', 'rendition', 'row'].includes(s.huEvidence)) return s;
  if (typeof s.name === 'string') s.name = s.name.replace(/🇭🇺\s*/g, '').replace(/\[HU\]\s*/g, '');
  if (typeof s.title === 'string') s.title = s.title.replace(/🇭🇺\s*/g, '').replace(/\[HU\]\s*/g, '');
  return s;
}
function passesQualityFilter(s, qualSet) {
  if (!qualSet) return true;
  const h = s.height || 0;
  const qStr = String(s.quality || '').toLowerCase();
  const nameStr = String(s.name || '');
  // Unknown height is not a wrong quality: never drop honestly-labelled
  // height-0/invented/none streams on filter grounds (the sorter puts
  // them last). Known heights are still filtered strictly below.
  const knownHeight = h > 0 && s.heightSource !== 'none' && s.heightSource !== 'invented';
  let matches = !knownHeight;
  if (knownHeight) {
    // Phase 11M: a known height governs — name/quality substrings
    // must not satisfy a filter their own height contradicts.
    if (qualSet.has('1080p') && h >= 1080) matches = true;
    if (qualSet.has('720p') && h >= 720 && h < 1080) matches = true;
    if (qualSet.has('480p') && h >= 480 && h < 720) matches = true;
    if (qualSet.has('360p') && h < 480) matches = true;
  } else {
    if (qualSet.has('1080p') && (h >= 1080 || qStr === '1080p' || nameStr.includes('1080'))) matches = true;
    if (qualSet.has('720p') && ((h >= 720 && h < 1080) || qStr === '720p' || nameStr.includes('720'))) matches = true;
    if (qualSet.has('480p') && ((h >= 480 && h < 720) || qStr === '480p' || nameStr.includes('480'))) matches = true;
    if (qualSet.has('360p') && ((h > 0 && h < 480) || qStr === '360p' || nameStr.includes('360') || nameStr.includes('240'))) matches = true;
  }
  return matches;
}
// Phase 11M: 'inband' and 'rendition' are RESERVED tiers — no
// production producer emits them today (only 'pts' from StreamRuby
// media analysis and 'row' site claims exist). They rank here for
// forward compatibility; never fabricate a producer to fill them.
function huRankOf(s) {
  switch (s && s.huEvidence) {
    case 'pts': return 0;
    case 'inband': return 1;
    case 'rendition': return 2;
    case 'row': return 3;
    case 'en': return 5;
    default: return 4;
  }
}
function effHeightOf(s) {
  return (s.heightSource === 'invented' || s.heightSource === 'none') ? 0 : (s.height || 0);
}
// Phase 11M: fetched-playlist declarations ('probe') outrank
// provider/API-text declarations ('declared'/'filename') at equal
// height. Unknown/absent sources rank with declared (no-op tie).
function heightSourceRankOf(s) {
  return s && s.heightSource === 'probe' ? 0 : 1;
}
function compareAddonStreams(a, b, id) {
  const isPreferredA = (id.startsWith('netmozi:') && (a.source === 'netmozi' || (a.name && a.name.includes('NetMozi')))) ||
                       (id.startsWith('mediaklikk:') && a.source === 'mediaklikk');
  const isPreferredB = (id.startsWith('netmozi:') && (b.source === 'netmozi' || (b.name && b.name.includes('NetMozi')))) ||
                       (id.startsWith('mediaklikk:') && b.source === 'mediaklikk');
  if (isPreferredA && !isPreferredB) return -1;
  if (isPreferredB && !isPreferredA) return 1;
  const verA = a.yearVerified !== false ? 1 : 0;
  const verB = b.yearVerified !== false ? 1 : 0;
  if (verB !== verA) return verB - verA;
  const demotedA = (a.hlsVerified === false || a.mp4Verified === false || a.heightSource === 'invented' || (a.isHls && a.heightSource === 'none')) ? 1 : 0;
  const demotedB = (b.hlsVerified === false || b.mp4Verified === false || b.heightSource === 'invented' || (b.isHls && b.heightSource === 'none')) ? 1 : 0;
  if (demotedA !== demotedB) return demotedA - demotedB;
  const huA = huRankOf(a), huB = huRankOf(b);
  if (huA !== huB) return huA - huB;
  const srcA = heightSourceRankOf(a), srcB = heightSourceRankOf(b);
  if (srcA !== srcB) return srcA - srcB;
  const heightA = effHeightOf(a);
  const heightB = effHeightOf(b);
  if (heightB !== heightA) return heightB - heightA;
  const isDirectOf = (x) => {
    if (x.source === 'mediaklikk') return true;
    if (!x.url) return false;
    const { parseEmbedUrl, regIs } = require('./utils/hostMatch');
    const P = parseEmbedUrl(String(x.url));
    if (!P) return false;
    const path = P.pathname.toLowerCase();
    return ((regIs(P, 'videa.hu') || regIs(P, 'videakid.hu')) && path.includes('/static/'))
      || regIs(P, 'indavideo.hu')
      || (path.endsWith('.mp4') && !regIs(P, 'okcdn.ru'));
  };
  const isDirectA = isDirectOf(a);
  const isDirectB = isDirectOf(b);
  if (isDirectA && !isDirectB) return -1;
  if (isDirectB && !isDirectA) return 1;
  return 0;
}

async function getStreams(type, rawId, config = {}) {
  let id = rawId || '';
  try {
    id = decodeURIComponent(id);
  } catch (e) {}
  id = id.replace(/\.json$/, '');

  // 1. Handle Live TV channels (OnlineStream + MTVA MédiaKlikk) with live EPG banner in parallel
  if (type === 'tv' || type === 'channel' || (id && (id.startsWith('onlinestream-live-') || id.startsWith('mediaklikk-live-')))) {
    let releaseLive = null;
    try { releaseLive = await liveLimiter.acquire({ signal: config.signal }); }
    catch (e) { console.log(`[Stream] diag provider=live reason=skipped_cooldown stage=provider_race type=${type} id=${id}`); return { streams: [] }; }
    try {
    const osMeta = getOnlineStreamMeta(id, config.hostUrl);
    const liveCh = LIVE_CHANNELS.find(c => c.id === id || c.channelKey === id);
    const channelName = osMeta?.meta?.name || liveCh?.name || '';

    const [liveStreams, epg] = await Promise.all([
      getOnlineStreamStreams(id, config.clientIp, config.hostUrl, config),
      channelName ? getChannelEpg(channelName, id).catch(() => null) : Promise.resolve(null)
    ]);

    if (config.signal && config.signal.aborted) return { streams: [] };
    const streams = (liveStreams && liveStreams.length > 0)
      ? liveStreams
      : await getLiveChannelStreams(id, config.clientIp, config.hostUrl);

    const epgBanner = formatEpgStreamBanner(epg);
    const enrichedLiveStreams = (epgBanner && Array.isArray(streams) && streams.length > 0)
      ? streams.map(s => ({
          ...s,
          title: s.title ? `${epgBanner}\n${s.title}` : epgBanner
        }))
      : streams;

    // Phase 11N: live/manual returns bypass the main mapping loop —
    // apply the same evidence-gated flag strip here.
    if (Array.isArray(enrichedLiveStreams)) enrichedLiveStreams.forEach(s => stripUnevidencedHuFlag(s));
    return {
      streams: prependVercelNoticeIfNeeded(enrichedLiveStreams, config)
    };
    } catch (e) {
      if (config.signal && config.signal.aborted) return { streams: [] };
      throw e;
    } finally {
      if (releaseLive) { try { releaseLive(); } catch {} }
    }
  }

  if (!id) {
    return { streams: [] };
  }

  // 2. Handle direct MédiaKlikk video tokens & program episode IDs immediately
  if (id.startsWith('mediaklikk:video:') || id.startsWith('mediaklikk:program:')) {
    let releaseMk = null;
    try { releaseMk = await getProviderLimiter('mediaklikk').acquire({ signal: config.signal, waitMs: 4000 }); }
    catch (e) { console.log(`[Stream] diag provider=mediaklikk reason=skipped_cooldown stage=provider_race type=${type} id=${id}`); return { streams: [] }; }
    try {
      const streams = await scrapeMediaKlikk({ id, clientIp: config.clientIp, signal: config.signal });
      if (Array.isArray(streams)) streams.forEach(s => stripUnevidencedHuFlag(s));
      if (streams && streams.length > 0) {
        return {
          streams: prependVercelNoticeIfNeeded(streams, config)
        };
      }
    } finally {
      try { releaseMk(); } catch {}
    }
  }

  let candidateScrapers = ALL_SCRAPERS;
  let timeoutMs = config.timeoutMs || 6500;
  // Runtime/stage filters below also remove providers from candidacy.
  // Record exactly which ids each filter removed so the providers line
  // can report skipped_remote_cloud / skipped_stage_fast instead of
  // silently omitting never-invoked providers.
  let remoteSkippedIds = [];
  let stageSkippedIds = [];

  // On remote cloud servers (Vercel, Render), skip strictly IP-bound Self-Host-only scrapers
  if (isRemoteCloudRuntime()) {
    const beforeRemote = candidateScrapers;
    candidateScrapers = candidateScrapers.filter(s => s.id !== 'hdmozi' && s.id !== 'dmdamedia');
    remoteSkippedIds = beforeRemote.filter(s => !candidateScrapers.includes(s)).map(s => s.id);
    timeoutMs = Math.min(timeoutMs, isVercelRuntime() ? 5200 : 6500);
  }

  if (config.stage === 'fast') {
    const beforeStage = candidateScrapers;
    candidateScrapers = candidateScrapers.filter(s => FAST_SCRAPER_IDS.has(s.id));
    stageSkippedIds = beforeStage.filter(s => !candidateScrapers.includes(s)).map(s => s.id);
    timeoutMs = Math.min(timeoutMs, 4500);
  }

  const activeScrapers = candidateScrapers.filter(s => {
    if (!config.sources || config.sources.length === 0) return true;
    return config.sources.includes(s.id);
  });
  // Providers present in the candidate set but filtered out by
  // config.sources: reported as skipped_disabled in the providers line
  // so a never-invoked provider is never misread as returning no_links.
  const disabledScraperIds = candidateScrapers.filter(s => !activeScrapers.includes(s)).map(s => s.id);
  const requestSeq = ++streamRequestSeq;
  const skipTokens = `${disabledScraperIds.length ? ` skipped_disabled=${disabledScraperIds.join(',')}` : ''}${remoteSkippedIds.length ? ` skipped_remote_cloud=${remoteSkippedIds.join(',')}` : ''}${stageSkippedIds.length ? ` skipped_stage_fast=${stageSkippedIds.join(',')}` : ''}`;

  if (activeScrapers.length === 0) {
    console.log(`[Stream] providers req=${requestSeq} type=${type} id=${id} fast= reason=no_active_providers${skipTokens}`);
    return { streams: [] };
  }

  const vodCacheKey = getVodCacheKey(type, id, activeScrapers, config);
  const requestGeneration = vodCacheGeneration;
  // Safe diagnostic fields only: media type + id (which carries the
  // season/episode for series). Never cookies, tokens or URLs.
  console.log(`[Stream] request req=${requestSeq} type=${type} id=${id} gen=${requestGeneration}`);
  const cachedEntry = VOD_STREAM_CACHE.get(vodCacheKey);
  if (cachedEntry) {
    const baseTtl = (cachedEntry.data?.streams?.length || 0) > 0 ? VOD_CACHE_TTL_MS : VOD_EMPTY_CACHE_TTL_MS;
    // Partial aggregates (assembled while a provider timed out) expire early
    // so the missing provider is retried soon instead of staying hidden.
    const ttl = cachedEntry.partial ? Math.min(baseTtl, VOD_PARTIAL_CACHE_TTL_MS) : baseTtl;
    if (Date.now() - cachedEntry.ts < ttl) {
      console.log(`[VOD Cache] hit req=${requestSeq} type=${type} id=${id} streams=${cachedEntry.data.streams.length} gen=${requestGeneration} skipped_cache=all`);
      return {
        streams: prependVercelNoticeIfNeeded(cachedEntry.data.streams, config),
        metaInfo: cachedEntry.data.metaInfo
      };
    }
    console.log(`[VOD Cache] expired req=${requestSeq} type=${type} id=${id} gen=${requestGeneration}`);
    VOD_STREAM_CACHE.delete(vodCacheKey);
  } else {
    console.log(`[VOD Cache] miss req=${requestSeq} type=${type} id=${id} gen=${requestGeneration}`);
  }

  if (INFLIGHT_VOD_SCRAPES.has(vodCacheKey)) {
    console.log(`[VOD Cache] inflight join req=${requestSeq} type=${type} id=${id} gen=${requestGeneration}`);
    const entry = VOD_INFLIGHT_ENTRIES.get(vodCacheKey);
    if (!entry) {
      const sharedResult = await INFLIGHT_VOD_SCRAPES.get(vodCacheKey).catch(() => null);
      if (!sharedResult) return { streams: [] };
      return { streams: prependVercelNoticeIfNeeded(sharedResult.streams, config), metaInfo: sharedResult.metaInfo };
    }
    const detachJoiner = attachVodEntry(entry, config.signal);
    try {
      const sharedResult = await raceVodEntry(entry, config.signal);
      if (sharedResult === ENTRY_ABORTED) return { streams: [] };
      if (!sharedResult) return { streams: [] };
      return {
        streams: prependVercelNoticeIfNeeded(sharedResult.streams, config),
        metaInfo: sharedResult.metaInfo
      };
    } catch (e) {
      if (e && e.code === 'OVERLOAD') throw e;
      return { streams: [] };
    } finally {
      detachJoiner();
    }
  }

  const entry = createVodEntry(vodCacheKey);
  const scrapePromise = (async () => {
    // Phase 10 (D1/D2/D3): admission slot first (deadline budgets start
    // AFTER acquire, so queue wait never eats meta/provider budgets);
    // overall controller is entry-owned and refcount-cancelled.
    let releaseScrape = null;
    let overallTimer = null;
    const overallCtrl = entry.ctrl;
    try {
    try {
      releaseScrape = await vodScrapeLimiter.acquire({ signal: overallCtrl.signal });
    } catch (e) {
      const oc = entry.ctrl.signal.aborted ? 'aborted' : 'skipped_overload';
      console.log(`[Stream] diag req=${requestSeq} provider=all reason=${oc} stage=provider_race`);
      throw e;
    }
    if (entry.ctrl.signal.aborted) {
      console.log(`[Stream] diag req=${requestSeq} provider=all reason=aborted stage=provider_race`);
      return null;
    }
    const fastScrapers = activeScrapers.filter(s => s.fast);
    const otherScrapers = activeScrapers.filter(s => !s.fast);
    const fastTimeoutMs = computeFastTimeoutMs(timeoutMs, config.timeoutExplicit === true);
    const startedAt = Date.now();
    const slowEligible = otherScrapers.length > 0 && config.stage !== 'fast';
    const deadlineAt = startedAt + META_BUDGET_MS + fastTimeoutMs + (slowEligible ? timeoutMs : 0);
    overallTimer = setTimeout(() => overallCtrl.abort(), Math.max(1, deadlineAt - startedAt));
    // 3. Resolve Hungarian & English metadata from IMDb/TMDB.
    // Phase 10 (D3/D4): HARD race — a signal-ignoring meta branch must
    // not hold the response or the in-flight slot past the meta budget.
    let metaRaw;
    let metaDegraded = false;
    {
      let metaTimer = null;
      const timedOutP = new Promise(res => { metaTimer = setTimeout(() => res('__meta_timeout__'), META_BUDGET_MS); if (metaTimer.unref) metaTimer.unref(); });
      try {
        metaRaw = await Promise.race([
          getMediaMeta(type, id, { signal: combineSignal(overallCtrl.signal, META_BUDGET_MS) }),
          timedOutP
        ]);
      } catch (e) {
        // A metadata failure must not suppress provider execution: fall
        // through with the id-fallback meta (below) and let each provider
        // report its own outcome.
        console.log(`[Stream] diag req=${requestSeq} provider=meta reason=meta_failed stage=meta`);
        metaDegraded = true;
        metaRaw = null;
      } finally { clearTimeout(metaTimer); }
      if (metaRaw === '__meta_timeout__') {
        console.log(`[Stream] diag req=${requestSeq} provider=meta reason=timeout stage=meta`);
        console.log(`[Stream] meta hard-timeout req=${requestSeq} type=${type} id=${id}`);
        metaDegraded = true;
        metaRaw = null;
      }
    }
    if (!metaRaw) {
      // Degraded meta: providers still run (id-keyed providers parse
      // their own ids; title-search providers report honest outcomes).
      // The aggregate is marked partial below so a warm-meta retry
      // happens on the short TTL instead of pinning this result.
      metaDegraded = true;
      metaRaw = fallbackMetaFromId(type, id);
    }
    // Repair null season/episode from the id (meta caller-abort fallback
    // returns null S/E even for tt...:S:E ids; episode-scoped providers
    // such as Sorozat.cc would otherwise return [] without searching,
    // while id-parsing providers such as NetMozi proceed — asymmetry).
    // Caller-abort fallback shape (id-as-title): degraded like a timeout.
    // Structured-id prefixes only — a bare raw-title id (e.g. "Avatar")
    // legitimately resolves to title===id and is not degradation.
    if (/^(tt\d+|tmdb:|tvdb:|netmozi:|sorozatcc:|mediaklikk:|kitsu:|title:)/i.test(String(id || ''))
      && metaRaw.englishTitle === id && metaRaw.hungarianTitle === id) metaDegraded = true;
    if (metaRaw.season == null || metaRaw.episode == null) {
      const se = seasonEpisodeFromId(id);
      if (metaRaw.season == null && se.season != null) metaRaw = { ...metaRaw, season: se.season };
      if (metaRaw.episode == null && se.episode != null) metaRaw = { ...metaRaw, episode: se.episode };
    }
    if (entry.ctrl.signal.aborted) {
      console.log(`[Stream] diag req=${requestSeq} provider=all reason=aborted stage=provider_race`);
      return null;
    }
    // Shallow copy (Phase 7 P1): getMediaMeta returns the cached object by
    // reference; mutating it would race concurrent requests for the same id
    // and permanently pollute the cache entry with this requester's IP/host.
    const meta = { ...metaRaw };
    meta.clientIp = config.clientIp || null;
    meta.hostUrl = config.hostUrl || null;
    const allStreams = [];
    // Providers that hit the race timeout are recorded: a result assembled
    // without them is cached with a short TTL so they are retried soon.
    // The settled flag avoids false positives when the timer fires after a
    // provider already answered (timers are not cancelled on a race win).
    const timedOutFast = new Set();
    const timedOutSlow = new Set();
    // Providers that threw (as opposed to returning no streams) are also
    // recorded: like timeouts, an errored provider makes the aggregate
    // incomplete, so it must be cached with the short partial TTL instead
    // of being hidden for the full hour (e.g. during a transient outage).
    const erroredFast = new Set();
    const erroredSlow = new Set();
    // Phase 10 (D3/D1): providers skipped because their outstanding-work
    // cap was saturated. Like timeouts, saturation makes the aggregate
    // partial (short TTL) and is logged distinctly as 'overload'.
    const saturatedFast = new Set();
    const saturatedSlow = new Set();
    // Provider independence diagnostics: per-provider terminal outcome
    // (invoked/skipped_*/aborted/timeout/error/no_links/links_found...)
    // and the set of providers whose empty outcome is non-definitive
    // (aggregate must be cached partial so they are retried soon).
    const providerOutcomes = new Map();
    const incompleteProviders = new Set();
    // Phase 11K (Agent E): bucketed error code per provider (code/name
    // only — never err.message, which can embed signed URLs) so the
    // outcome log distinguishes e.g. timeout vs DNS vs TLS failures.
    const diagCodes = new Map();
    const diagBucket = (e) => {
      try {
        const c = e && (e.code || e.name);
        const s = c ? String(c).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) : '';
        return s || 'Error';
      } catch { return 'Error'; }
    };

    const runProvider = async (scraper, budgetMs, timedOutSet, erroredSet, saturatedSet) => {
      const waitBudget = Math.min(budgetMs, remainingMs(deadlineAt));
      if (waitBudget <= 0 || entry.ctrl.signal.aborted) {
        timedOutSet.add(scraper.id);
        const oc = entry.ctrl.signal.aborted ? 'aborted' : 'skipped_budget';
        providerOutcomes.set(scraper.id, oc);
        console.log(`[Stream] diag req=${requestSeq} provider=${scraper.id} reason=${oc} stage=provider_race`);
        return [];
      }
      // Phase 10 (D3/D1): bounded outstanding work per provider. The
      // acquire QUEUES (bounded, deadline-aware) — reject-fast would
      // starve scrapes whenever global concurrency exceeds the cap.
      // Slot is held until the underlying invocation settles.
      let releaseProvider = null;
      try {
        releaseProvider = await getProviderLimiter(scraper.id).acquire({
          signal: combineSignal(entry.ctrl.signal, waitBudget),
          waitMs: waitBudget,
        });
      } catch (e) {
        if (entry.ctrl.signal.aborted) { timedOutSet.add(scraper.id); providerOutcomes.set(scraper.id, 'aborted'); console.log(`[Stream] diag req=${requestSeq} provider=${scraper.id} reason=aborted stage=provider_race`); return []; }
        saturatedSet.add(scraper.id);
        providerOutcomes.set(scraper.id, 'skipped_cooldown');
        console.log(`[Stream] diag req=${requestSeq} provider=${scraper.id} reason=skipped_cooldown stage=provider_race`);
        return [];
      }
      const raceMs = Math.min(budgetMs, remainingMs(deadlineAt));
      if (raceMs <= 0 || entry.ctrl.signal.aborted) {
        timedOutSet.add(scraper.id);
        const oc = entry.ctrl.signal.aborted ? 'aborted' : 'skipped_budget';
        providerOutcomes.set(scraper.id, oc);
        console.log(`[Stream] diag req=${requestSeq} provider=${scraper.id} reason=${oc} stage=provider_race`);
        try { releaseProvider(); } catch {}
        return [];
      }
      let released = false;
      let graceTimer = null;
      const releaseOnce = () => {
        if (released) return;
        released = true;
        if (graceTimer) clearTimeout(graceTimer);
        try { if (releaseProvider) releaseProvider(); } catch {}
      };
      // Phase 12A: the provider slot is held until the UNDERLYING
      // invocation actually settles. The caller already settles promptly
      // via the race below (and the vod scrape slot frees with the raced
      // aggregate), so a signal-ignoring resolver cannot hold the
      // caller's budget; releasing early (the pre-12A race+5s timer)
      // would let detached work accumulate past the per-provider cap.
      // Liveness backstop (adversarial B/D): a resolver that never
      // settles would brick the provider until restart, so after a long
      // grace (60s past the race budget — far beyond every in-repo
      // resolver's internal timeouts) the slot is recycled exactly
      // once; detached work is then rate-bounded (at most cap slots per
      // grace window) rather than unbounded, and late settles remain
      // discarded with no unhandled rejection (both branches handled).
      graceTimer = setTimeout(() => {
        console.log(`[Limiter] grace-release req=${requestSeq} provider=${scraper.id} type=${type} id=${id}`);
        releaseOnce();
      }, raceMs + 60000);
      if (graceTimer.unref) graceTimer.unref();
      const providerMeta = { ...meta, signal: combineSignal(overallCtrl.signal, raceMs), deadlineAt };
      // Phase 11O Batch A: each provider runs in its own ALS status
      // context so extractor reason events stay request-private.
      let providerCtx = null;
      const underlying = Promise.resolve().then(() => runWithScraperStatus(scraper.id, () => {
        providerCtx = getStatusContext();
        return scraper.fn(providerMeta);
      }));
      underlying.then(releaseOnce, releaseOnce);
      let timer = null;
      const raced = Promise.race([
        underlying.then(
          v => { clearTimeout(timer); return v; },
          e => { clearTimeout(timer); throw e; }
        ),
        new Promise(resolve => {
          timer = setTimeout(() => { timedOutSet.add(scraper.id); resolve([]); }, raceMs);
        })
      ]).catch((e) => {
        if (providerMeta.signal && providerMeta.signal.aborted) timedOutSet.add(scraper.id);
        else erroredSet.add(scraper.id);
        if (!diagCodes.has(scraper.id)) diagCodes.set(scraper.id, diagBucket(e));
        return [];
      });
      // Phase 11O: after the race settles, surface the terminal reason
      // (log-only, enum codes — never part of the public response or cache).
      return raced.then((outcome) => {
        try {
          let reason = null, stage = 'embed';
          if (timedOutSet.has(scraper.id)) { reason = 'timeout'; stage = 'provider_race'; }
          else if (erroredSet.has(scraper.id)) { reason = 'provider_request_failed'; stage = 'provider_race'; }
          else {
            const term = terminalReason(providerCtx && providerCtx.events, null);
            if (term) { reason = term.code; stage = term.stage; }
            else if (!outcome || outcome.length === 0) reason = 'no_links';
          }
          const hasLinks = Array.isArray(outcome) && outcome.length > 0;
          // Terminal outcome for the providers summary line: invoked
          // providers that produced links are links_found (never
          // no_links); empty invoked providers carry their real reason.
          providerOutcomes.set(scraper.id,
            timedOutSet.has(scraper.id) ? 'timeout'
            : erroredSet.has(scraper.id) ? 'error'
            : hasLinks ? 'links_found'
            : (reason || 'no_links'));
          // Non-definitive empty outcomes make the aggregate partial:
          // cached with the short TTL so this provider is retried soon
          // instead of staying hidden behind a full-TTL entry.
          if (!hasLinks && reason && NONDEFINITIVE_REASONS.has(reason)) incompleteProviders.add(scraper.id);
          // Phase 11P: success-with-reason is not a failure — only log
          // when nothing playable came back (or the race itself failed).
          if (reason && (!outcome || outcome.length === 0 || timedOutSet.has(scraper.id) || erroredSet.has(scraper.id))) {
            console.log(`[Stream] diag req=${requestSeq} provider=${scraper.id} reason=${reason} stage=${stage}`);
          }
        } catch {}
        return outcome;
      });
    };

    const fastPromises = fastScrapers.map(scraper => runProvider(scraper, fastTimeoutMs, timedOutFast, erroredFast, saturatedFast));

    const fastResults = await Promise.allSettled(fastPromises);
    fastResults.forEach(res => {
      if (res.status === 'fulfilled' && Array.isArray(res.value)) {
        allStreams.push(...res.value);
      }
    });
    // Per-provider outcome line (ids + status + counts only, never URLs or
    // credentials) so "site returned nothing" is distinguishable from
    // "provider errored/timed out" in the server log.
    const hasGoodStreams =
      allStreams.some(s => s.height >= 720 && s.yearVerified !== false) ||
      allStreams.filter(s => s.yearVerified !== false).length >= 3;
    const slowSkipped = otherScrapers.length > 0 && config.stage !== 'fast' && hasGoodStreams;
    console.log(`[Stream] providers req=${requestSeq} type=${type} id=${id} fast=${fastScrapers.map((s, i) => {
      const r = fastResults[i];
      const n = r && r.status === 'fulfilled' && Array.isArray(r.value) ? r.value.length : 0;
      const st = providerOutcomes.get(s.id) || (timedOutFast.has(s.id) ? 'timeout' : saturatedFast.has(s.id) ? 'overload' : erroredFast.has(s.id) ? 'error' : 'ok');
      const dc = st === 'error' ? diagCodes.get(s.id) : null;
      return `${s.id}:${st}(${n})${dc ? ':' + dc : ''}`;
    }).join(',')}${skipTokens}${slowSkipped ? ` slow_skipped=good_fast_results:${otherScrapers.map(s => s.id).join(',')}` : ''}`);
    if (!hasGoodStreams && otherScrapers.length > 0 && config.stage !== 'fast') {
      const otherPromises = otherScrapers.map(scraper => runProvider(scraper, timeoutMs, timedOutSlow, erroredSlow, saturatedSlow));
      const otherResults = await Promise.allSettled(otherPromises);
      otherResults.forEach(res => {
        if (res.status === 'fulfilled' && Array.isArray(res.value)) {
          allStreams.push(...res.value);
        }
      });
      console.log(`[Stream] providers req=${requestSeq} type=${type} id=${id} slow=${otherScrapers.map((s, i) => {
        const r = otherResults[i];
        const n = r && r.status === 'fulfilled' && Array.isArray(r.value) ? r.value.length : 0;
        const st = providerOutcomes.get(s.id) || (timedOutSlow.has(s.id) ? 'timeout' : saturatedSlow.has(s.id) ? 'overload' : erroredSlow.has(s.id) ? 'error' : 'ok');
        const dc = st === 'error' ? diagCodes.get(s.id) : null;
        return `${s.id}:${st}(${n})${dc ? ':' + dc : ''}`;
      }).join(',')}`);
    }

    // Deduplicate by stream URL, reject non-direct HTML embed hosters, and apply resolution filter
    const seenUrls = new Set();
    const uniqueStreams = [];
    let addonFilterRejects = 0;
    const activeQualities = config.qualities || config.resolutions;
    const hasQualityFilter = Array.isArray(activeQualities) && activeQualities.length > 0 && activeQualities.length < 4;
    const qualSet = hasQualityFilter ? new Set(activeQualities.map(q => String(q).toLowerCase())) : null;

    for (const s of allStreams) {
      if (!s || !s.url || seenUrls.has(s.url)) continue;
      // Reject webpage iframe embed URLs & download landing pages that cause infinite buffering in Nuvio
      if (addonRejectReason(s)) { addonFilterRejects++; continue; }
      seenUrls.add(s.url);

      if (qualSet && !passesQualityFilter(s, qualSet)) continue;

      // Add clear Nuvio stream warning when a video is unverified or from a community upload source
      const USER_UPLOAD_SOURCES = new Set(['videa', 'indavideo', 'videakid', 'onlinefilmek', 'filmvilag2', 'dmdamedia']);
      const cleanName = String(s.name || '').replace(/\s*\[⚠️\s*Év\?\]/g, '').trim();
      const cleanTitle = String(s.title || '').replace(/\s*•\s*⚠️\s*Évszám nincs a címben/g, '').trim();

      if (s.yearVerified === false) {
        s.name = `${cleanName} ⚠️ [Lehet nem jó a videó!]`;
        s.title = `${cleanTitle}\n⚠️ FIGYELEM: Lehet, hogy nem a jó videó (nem ellenőrzött évszám/feltöltés)!`;
      } else if (USER_UPLOAD_SOURCES.has(s.source)) {
        s.name = cleanName;
        if (!cleanTitle.includes('FIGYELEM') && !cleanTitle.includes('lehet, hogy nem a jó videó')) {
          s.title = `${cleanTitle}\n⚠️ Közösségi feltöltés – lehet, hogy nem a jó videó`;
        }
      }
      // Never include both `title` and `description` on a Stream object:
      // Stremio's Rust engine (stremio-core) defines `#[serde(alias = "title")] pub description: Option<String>`,
      // so sending both `title` and `description` throws `duplicate field 'description'` in serde!
      delete s.description;
      s.url = String(s.url).trim().replace(/\s+/g, '%20');
      const bingeGroup = `hu-stream-${String(s.source || 'vod').toLowerCase().replace(/[^a-z0-9_-]/g, '')}-${s.height || 0}`;
      s.behaviorHints = { notWebReady: false, bingeGroup, ...(s.behaviorHints || {}) };

      // Phase 11M: the 🇭🇺/[HU] flag denotes Hungarian-audio EVIDENCE,
      // not site provenance. Strip it centrally unless the composed
      // evidence tier is pts/inband/rendition (media) or row (site
      // claim, already labelled "forrás szerint" in the title).
      stripUnevidencedHuFlag(s);

      uniqueStreams.push(s);
    }

    // Phase 11P: surface filter-stage rejections in diagnostics
    // (previously discarded; a provider could show ok(1) with [] out).
    if (addonFilterRejects > 0) {
      console.log(`[Stream] diag req=${requestSeq} provider=all reason=invalid_url_or_redirect stage=addon_filter count=${addonFilterRejects}`);
    }

    uniqueStreams.sort((a, b) => compareAddonStreams(a, b, id));

    const cleanResult = {
      streams: uniqueStreams,
      metaInfo: {
        hungarianTitle: meta.hungarianTitle,
        englishTitle: meta.englishTitle,
        year: meta.year
      }
    };
    // A verification may have rolled the generation while this scrape was in
    // flight. In that case the result belongs to a superseded generation and
    // must not repopulate the active one; drop it instead. The requester
    // still receives its own computed result below.
    if (requestGeneration === vodCacheGeneration && !entry.cancelled) {
      const timedOut = timedOutFast.size > 0 || timedOutSlow.size > 0;
      const errored = erroredFast.size > 0 || erroredSlow.size > 0;
      const overloaded = saturatedFast.size > 0 || saturatedSlow.size > 0;
      // Phase 11K (Agent D): aggregates carrying session-proxied
      // (/proxy-ruby/) streams embed signed-URL sessions whose
      // lifetime is shorter than the 60-min VOD TTL — cache them at
      // the partial TTL so a re-list re-mints instead of serving a
      // dead session (the proxy also re-mints in place, belt+braces).
      const hasProxied = Array.isArray(cleanResult.streams)
        && cleanResult.streams.some(s => s && typeof s.url === 'string'
          && (s.url.includes('/proxy-ruby/') || s.url.includes('/proxy-hls/')
            || /[?&](expires|exp|expiry|x-expires)=/i.test(s.url)));
      const incomplete = incompleteProviders.size > 0 || metaDegraded;
      const partial = timedOut || errored || overloaded || incomplete || hasProxied;
      if (partial) {
        console.log(`[VOD Cache] partial req=${requestSeq} type=${type} id=${id} timedOut=${[...timedOutFast, ...timedOutSlow].join(',')} errored=${[...erroredFast, ...erroredSlow].join(',')} overloaded=${[...saturatedFast, ...saturatedSlow].join(',')} incomplete=${[...incompleteProviders].join(',')} metaDegraded=${metaDegraded} gen=${requestGeneration}`);
      }
      setVodCacheEntry(vodCacheKey, cleanResult, partial);
    }
    return cleanResult;
    } catch (e) {
      if (e && e.code === 'OVERLOAD' && !entry.cancelled) throw e;
      if (entry.cancelled) return null;
      throw e;
    } finally {
      if (overallTimer) clearTimeout(overallTimer);
      if (releaseScrape) { try { releaseScrape(); } catch {} }
    }
  })();

  entry.promise = scrapePromise;
  INFLIGHT_VOD_SCRAPES.set(vodCacheKey, scrapePromise);
  scrapePromise.then(() => finishVodEntry(entry), () => finishVodEntry(entry));
  const detachCreator = attachVodEntry(entry, config.signal);
  try {
    const freshResult = await raceVodEntry(entry, config.signal);
    if (freshResult === ENTRY_ABORTED) return { streams: [] };
    if (!freshResult) return { streams: [] };
    return {
      streams: prependVercelNoticeIfNeeded(freshResult.streams, config),
      metaInfo: freshResult.metaInfo
    };
  } catch (e) {
    if (e && e.code === 'OVERLOAD') throw e;
    if (entry.cancelled) return { streams: [] };
    throw e;
  } finally {
    detachCreator();
    // Phase 11M (Agent F D7): do NOT finishVodEntry here. If the
    // creator aborted while joiners still hold refs, the scrape
    // continues for them; finishing here deleted the inflight maps
    // and let the next caller start a duplicate scrape. The
    // scrapePromise.then(finish, finish) path above is the sole
    // finisher, on actual settle.
  }
}

module.exports = {
  DEFAULT_CONFIG,
  parseConfig,
  getManifest,
  getStreams,
  handleStreamRequest: getStreams,
  searchCatalog,
  getMeta,
  getSubtitles,
  ALL_SCRAPERS,
  getRuntimeNoticeMeta,
  isRemoteCloudRuntime,
  getCdnPublicBaseUrl,
  rewriteStaticAssetUrl,
  rewriteMetaMediaUrls,
  getVodCacheGeneration,
  getVodCacheLastInvalidatedAt,
  invalidateVodCacheOnVerification,
  addonRejectReason,
  passesQualityFilter,
  compareAddonStreams,
  stripUnevidencedHuFlag,
  huRankOf,
  effHeightOf,
  parseTimeoutValue,
  VOD_CACHE_TTL_MS,
  VOD_EMPTY_CACHE_TTL_MS,
  VOD_PARTIAL_CACHE_TTL_MS,
  // Test-only introspection hooks (in-memory maps, no network).
  __vodCacheTestHooks: {
    cache: VOD_STREAM_CACHE,
    inflight: INFLIGHT_VOD_SCRAPES,
    entries: VOD_INFLIGHT_ENTRIES,
    limiterStats: allLimiterStats,
    getProviderLimiter,
    seasonEpisodeFromId,
    fallbackMetaFromId,
    computeFastTimeoutMs,
    parseConfig
  }
};
