const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('node:crypto');
const pkg = require('./package.json');
const { createBoundedCache } = require('./src/cache');
const { createLimiter, admissionDisabled, diagLimiter, liveLimiter, getProviderLimiter } = require('./src/utils/limiter');
const { combineSignal } = require('./src/utils/deadline');
const { isProhibitedIp, isLoopbackHost } = require('./src/utils/safeFetch');
function isClientGone(req, res) { return Boolean((req && req.clientSignal && req.clientSignal.aborted) || (res && (res.writableEnded || res.destroyed))); }
// Phase 11K (Agent E): secret-safe error bucket for logs/responses.
// Error objects/messages from fetch layers can embed signed URLs and
// tokens; only the sanitized code/name crosses into logs or clients.
function errDiag(e) {
  try {
    const c = e && (e.code || e.name);
    const s = c ? String(c).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) : '';
    return s || 'Error';
  } catch { return 'Error'; }
}
const {
  getManifest,
  handleStreamRequest,
  parseConfig: parseAddonConfig,
  getSubtitles,
  ALL_SCRAPERS,
  getRuntimeNoticeMeta,
  getCdnPublicBaseUrl,
  rewriteStaticAssetUrl,
  rewriteMetaMediaUrls,
  getVodCacheLastInvalidatedAt
} = require('./src/addon');
const { getOnlineStreamMeta } = require('./src/scrapers/onlinestream');
const { generateTvPosterSvg, generateTvBackgroundSvg, generateTvLogoSvg } = require('./src/tv_graphics');
const { searchCatalog, getMeta, HUNGARIAN_CLASSIC_SERIES_IDS } = require('./src/catalog');
const { getWeeklyRotationSeed } = require('./src/catalogs');
const { getMediaMeta, getSeriesEpisodes } = require('./src/utils/meta');
const { getLiveHlsStream, getRewrittenMasterPlaylist } = require('./src/scrapers/mediaklikk');
const { handleRubyProxy } = require('./src/utils/streamruby');
const { handleHlsProxy } = require('./src/utils/hlsSessionProxy');
const { runWithScraperStatus } = require('./src/utils/scraper_status');
const { getNetMoziStatus } = require('./src/scrapers/netmozi');
const { getHdmoziStatus } = require('./src/scrapers/hdmozi');
const {
  getNetMoziSession,
  startNetMoziVerification,
  submitNetMoziVerification,
  fetchNetMoziCaptchaImage,
  getNetMoziCaptchaSuggestion,
  getNetMoziDiagnostics
} = require('./src/scrapers/netmozi');
const captchaBenchmark = require('./src/utils/captchaBenchmark');

// Lightweight per-IP throttle for verification submits (anti-abuse; the
// submit endpoint only forwards a human-typed code — the separate
// suggestion endpoint may prefill a reading for proofreading, but the
// human always confirms and submits manually).
const netmoziVerifyAttempts = new Map();
const VERIFY_SUBMIT_LIMIT = 20;
const VERIFY_SUBMIT_WINDOW_MS = 10 * 60 * 1000;
function netmoziVerifyAllowed(ip) {
  const key = ip || 'local';
  const now = Date.now();
  const entry = netmoziVerifyAttempts.get(key);
  if (!entry || now - entry.resetAt > VERIFY_SUBMIT_WINDOW_MS) {
    netmoziVerifyAttempts.set(key, { count: 1, resetAt: now });
    return true;
  }
  entry.count += 1;
  if (entry.count > VERIFY_SUBMIT_LIMIT) return false;
  return true;
}
// Separate, stricter throttle for OCR suggestions (compute-bearing):
// 5 per 10 min per IP, independent of the submit budget so suggestion
// retries can never starve legitimate manual submits. The map is
// size-capped (cleared wholesale past 512 keys) to bound growth.
const netmoziSuggestAttempts = new Map();
const VERIFY_SUGGEST_LIMIT = 5;
function netmoziSuggestAllowed(ip) {
  const key = ip || 'local';
  const now = Date.now();
  const entry = netmoziSuggestAttempts.get(key);
  if (!entry || now - entry.resetAt > VERIFY_SUBMIT_WINDOW_MS) {
    // Bounded growth without resetting everyone's budget: evict oldest
    // keys first (Map insertion order) instead of clearing wholesale.
    while (netmoziSuggestAttempts.size > 512) {
      netmoziSuggestAttempts.delete(netmoziSuggestAttempts.keys().next().value);
    }
    netmoziSuggestAttempts.set(key, { count: 1, resetAt: now });
    return true;
  }
  entry.count += 1;
  if (entry.count > VERIFY_SUGGEST_LIMIT) return false;
  return true;
}
// OCR runs are serialized process-wide (concurrency 1, reject-fast):
// a WASM/binary OCR job must never pile up behind the addon's heap cap.
const netmoziSuggestLimiter = createLimiter({ name: 'netmozi-ocr-suggest', maxConcurrent: 1, maxQueue: 0, retryAfterMs: 3000 });
const {
  recordRequestMetric,
  isAuthorizedStatsRequest,
  getStatsSnapshot,
  exportStatsBackup,
  importStatsBackup,
  renderStatsHtml
} = require('./src/stats');

const app = express();
const PORT = process.env.PORT || 7000;

// Prevent unexpected upstream disconnects or pipe errors from crashing the server
process.on('uncaughtException', (err) => {
  console.warn('[Server Warning] Uncaught exception:', errDiag(err));
});
process.on('unhandledRejection', (reason) => {
  console.warn('[Server Warning] Unhandled rejection:', errDiag(reason));
});

// Enable CORS for Stremio & Nuvio Web/Mobile clients (full wildcard header support)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: '*'
}));
app.options('*', cors());

const LEGACY_PUBLIC_HOSTS = new Set([
  'nuvio-magyar-http.onrender.com',
  'nuvio-magyar-http.vercel.app'
]);

const GITHUB_REPO_URL = 'https://github.com/Player798xy/nuvio-magyar-http';
const VERCEL_CLONE_URL = 'https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FPlayer798xy%2Fnuvio-magyar-http';

function getNormalizedRequestHost(req) {
  return String(req.headers['x-forwarded-host'] || req.get('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
}

function isLegacyAuthorPublicHost(req) {
  if (process.env.PUBLIC_SHUTDOWN === '1') return true;
  if (process.env.ALLOW_LEGACY_PUBLIC_HOST === '1') return false;
  if (process.env.RENDER_SERVICE_ID === 'srv-dbtghautlv9c73fajam0') return true;
  if (String(process.env.RENDER_EXTERNAL_URL || '').toLowerCase().includes('nuvio-magyar-http.onrender.com')) return true;
  if (String(process.env.VERCEL_PROJECT_PRODUCTION_URL || '').toLowerCase() === 'nuvio-magyar-http.vercel.app') return true;
  const host = getNormalizedRequestHost(req);
  if (LEGACY_PUBLIC_HOSTS.has(host)) return true;
  return host.startsWith('nuvio-magyar-http-') && host.endsWith('.vercel.app');
}

function buildPublicShutdownHtml() {
  return `<!DOCTYPE html>
<html lang="hu">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Nyilvános szerver leállítva — Magyar Streaming Pro</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #070707; color: #ececec; display: grid; place-items: center; min-height: 100vh; padding: 20px; }
    .card { max-width: 620px; background: #121212; border: 1px solid #2b2b2b; border-radius: 12px; padding: 28px; line-height: 1.55; }
    h1 { font-size: 22px; margin: 0 0 12px; color: #ff6b6b; }
    p { margin: 0 0 14px; color: #c8c8c8; font-size: 15px; }
    strong { color: #ffffff; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
    a.btn { display: inline-block; padding: 10px 16px; border-radius: 7px; font-weight: 700; font-size: 14px; text-decoration: none; }
    .btn-vercel { background: #ffffff; color: #050505; }
    .btn-gh { background: #10b981; color: #032016; }
  </style>
</head>
<body>
  <main class="card">
    <h1>⛔ Nyilvános szerver véglegesen leállítva</h1>
    <p>
      A fejlesztő a továbbiakban <strong>nem hosztol nyilvános szervert</strong> (a publikus Render és Vercel linkek megszűntek).
    </p>
    <p>
      A kód nyílt forráskódú (MIT): <strong>bárki szabadon nyithat magának saját ingyenes Vercelt</strong>, vagy futtathatja otthon saját gépen / Dockerrel a GitHub repóból.
    </p>
    <p style="font-size:13.5px;color:#9a9a9a">
      <strong>English:</strong> Public hosting has been permanently discontinued. Anyone is free to deploy their own private Vercel instance or self-host via Docker/Node.js from GitHub.
    </p>
    <div class="actions">
      <a class="btn btn-vercel" href="${VERCEL_CLONE_URL}" target="_blank" rel="noopener">▲ Saját Vercel indítása (1 kattintás)</a>
      <a class="btn btn-gh" href="${GITHUB_REPO_URL}" target="_blank" rel="noopener">GitHub &amp; Docker Útmutató →</a>
    </div>
  </main>
</body>
</html>`;
}

function isVercelRequest(req) {
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.RENDER_SERVICE_ID) return false;
  const host = getNormalizedRequestHost(req);
  return Boolean(process.env.VERCEL || process.env.VERCEL_URL || host.includes('.vercel.app'));
}

// Block author's retired public hosts while allowing private user-hosted / own Vercel forks
app.use((req, res, next) => {
  // Phase 10 (D2): per-request disconnect signal, minted earliest so
  // every route (including early returns below) can consult it.
  // res 'close' fires on premature termination AND normal completion,
  // hence the writableEnded guard + detach on 'finish'.
  {
    const ctrl = new AbortController();
    req.clientSignal = ctrl.signal;
    const onClose = () => { if (!res.writableEnded) { try { ctrl.abort(); } catch {} } };
    const detachClose = () => { try { res.removeListener('close', onClose); } catch {} };
    res.once('close', onClose);
    res.once('finish', detachClose);
  }
  if (isLegacyAuthorPublicHost(req)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.path === '/api/health') {
      return res.json({
        status: 'discontinued',
        publicHosting: false,
        version: pkg.version || '2.7.0',
        github: GITHUB_REPO_URL,
        timestamp: new Date().toISOString()
      });
    }

    if (req.path === '/manifest.json' || req.path.endsWith('/manifest.json')) {
      return res.json({
        id: 'hu.nuvio.magyar.streams',
        version: pkg.version || '2.7.0',
        name: 'Magyar Streaming Pro [Nyilvános szerver leállítva]',
        description: `A publikus hosztolás megszűnt. Nyiss saját ingyenes Vercel vagy Docker példányt: ${GITHUB_REPO_URL}`,
        logo: `${GITHUB_REPO_URL}/raw/main/public/logo.png`,
        resources: ['stream'],
        types: ['movie', 'series', 'tv'],
        catalogs: [],
        behaviorHints: { configurable: false, configurationRequired: false }
      });
    }

    if (req.path.includes('/stream/')) {
      return res.json({
        streams: [{
          name: '⛔ Nyilvános szerver leállítva',
          title: [
            'A fejlesztő többé nem hosztol nyilvános szervert.',
            'Szabadon nyithatsz saját ingyenes Vercelt vagy Docker szervert:',
            GITHUB_REPO_URL
          ].join('\n'),
          externalUrl: GITHUB_REPO_URL,
          behaviorHints: { notWebReady: true }
        }]
      });
    }

    if (
      req.path.endsWith('.json') ||
      req.path.startsWith('/catalog/') ||
      req.path.includes('/catalog/') ||
      req.path.startsWith('/meta/') ||
      req.path.includes('/meta/') ||
      req.path.startsWith('/subtitles/') ||
      req.path.includes('/subtitles/') ||
      req.path.startsWith('/api/')
    ) {
      return res.status(410).json({
        error: 'Public hosting discontinued. Deploy your own Vercel or self-host instance.',
        github: GITHUB_REPO_URL,
        deployVercel: VERCEL_CLONE_URL
      });
    }

    if (req.path === '/robots.txt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.send('User-agent: *\nDisallow: /\n');
    }

    return res.status(410).type('html').send(buildPublicShutdownHtml());
  }

  const accessKey = String(process.env.ACCESS_KEY || '').trim();
  if (accessKey) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (req.path !== '/api/health') {
      const expectedPrefix = `/p/${accessKey}`;
      const hasExactPrefix = req.path === expectedPrefix || req.path.startsWith(`${expectedPrefix}/`);
      if (!hasExactPrefix) {
        return res.status(404).type('text/plain').send('Not Found');
      }
      req._privatePrefix = expectedPrefix;
      const remainder = req.url.slice(expectedPrefix.length);
      req.url = remainder.startsWith('/') ? remainder : (remainder.startsWith('?') ? `/${remainder}` : `/${remainder}`);
    }
  }

  if (req.path === '/uj-link' || req.path === '/uj-link.html' || req.path === '/tamogatas' || req.path === '/tamogatas.html') {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
  } else if (isVercelRequest(req) && (req.path === '/' || req.path === '/configure' || req.path.endsWith('/configure'))) {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
  }

  // Offload heavy static PNG TV artwork & icons on cloud runtimes to jsDelivr CDN
  const cdnBase = getCdnPublicBaseUrl();
  if (cdnBase && req.method === 'GET') {
    const assetMatch = req.path.match(/^\/((?:tv-posters|tv-backgrounds|tv-logos|channels)\/[a-zA-Z0-9._-]+\.png|logo\.png|icon\.png)$/i);
    if (assetMatch && fs.existsSync(path.join(__dirname, 'public', assetMatch[1]))) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.redirect(302, `${cdnBase}/${assetMatch[1]}`);
    }
  }

  res.on('finish', () => {
    recordRequestMetric({ req, res, clientIp: getClientIp(req) });
  });
  next();
});

// Serve static landing & configuration page + logos + channel icons (index: false lets private prefix rewriter handle /)
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  etag: true,
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
    }
  }
}));

// Explicit static routes for Vercel Serverless compatibility
app.get('/logo.png', (req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'logo.png'));
});

app.get('/icon.png', (req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'icon.png'));
});

app.get('/logo.svg', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'logo.svg'));
});

app.get('/favicon.ico', (req, res) => {
  res.setHeader('Content-Type', 'image/x-icon');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'favicon.ico'));
});

app.get('/channels/:file', (req, res) => {
  const safeFile = path.basename(req.params.file || '');
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'channels', safeFile));
});

/**
 * Helper to parse optional configuration from URL segment or query string
 */
function parseConfig(configParam, query = {}) {
  return parseAddonConfig(configParam, query);
}

/**
 * Helper to resolve public Host URL from request
 */
function getHostUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}${req._privatePrefix || ''}`;
}

/**
 * Extracts real client IP from Vercel / Reverse Proxy headers
 */
function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const ip = String(xff).split(',')[0].trim().replace(/^::ffff:/, '');
    if (ip && ip !== '127.0.0.1' && ip !== '::1') return ip;
  }
  const realIp = (req.headers['x-real-ip'] || '').replace(/^::ffff:/, '').trim();
  if (realIp && realIp !== '127.0.0.1' && realIp !== '::1') return realIp;
  return null;
}

// 1. Default Manifest Route
app.get('/manifest.json', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=21600, s-maxage=43200, stale-while-revalidate=86400');
  const config = parseConfig(null, req.query);
  config.hostUrl = getHostUrl(req);
  res.json(getManifest(config));
});

// 2. Configured Manifest Route (/:config/manifest.json)
app.get('/:config/manifest.json', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=21600, s-maxage=43200, stale-while-revalidate=86400');
  const config = parseConfig(req.params.config, req.query);
  config.hostUrl = getHostUrl(req);
  res.json(getManifest(config));
});

/**
 * Ensures strict Stremio stremio-core MetaPreview schema compliance
 * Never allows null posters, numeric releaseInfo, or missing id/type/name
 */
function sanitizeMetaPreview(item, defaultType = 'movie') {
  if (!item || !item.id || !item.name) return null;
  const id = String(item.id).trim();
  const name = String(item.name).trim();
  const type = String(item.type || defaultType).trim();
  if (!id || !name || !type) return null;

  const yearVal = item.releaseInfo || item.year;
  const releaseInfo = yearVal ? String(yearVal).trim() : undefined;

  let poster = item.poster ? String(item.poster).trim() : null;
  if (poster && (!poster.startsWith('http://') && !poster.startsWith('https://'))) {
    poster = null;
  }
  if (!poster && id.startsWith('tt')) {
    poster = `https://images.metahub.space/poster/medium/${id}/img`;
  }

  let background = item.background ? String(item.background).trim() : null;
  if (background && (!background.startsWith('http://') && !background.startsWith('https://'))) {
    background = null;
  }
  if (!background && poster) {
    background = poster;
  }

  const meta = {
    id,
    type,
    name
  };

  if (poster) meta.poster = poster;
  if (background) meta.background = background;
  if (item.logo) meta.logo = String(item.logo);
  if (item.description) meta.description = String(item.description);
  if (releaseInfo) {
    meta.releaseInfo = releaseInfo;
    meta.year = releaseInfo;
  }
  if (item.imdbRating) meta.imdbRating = String(item.imdbRating);
  if (item.posterShape) meta.posterShape = item.posterShape;
  if (item.genres && Array.isArray(item.genres)) meta.genres = item.genres.map(String);
  if (item.behaviorHints && typeof item.behaviorHints === 'object') meta.behaviorHints = item.behaviorHints;

  return meta;
}

// Pre-serialized HTTP catalog response cache (24h browse / weekly rotation key + 304 ETag hits)
const CATALOG_BROWSE_CACHE_MS = 24 * 60 * 60 * 1000;
const CATALOG_SEARCH_CACHE_MS = 30 * 60 * 1000;
const CATALOG_EMPTY_CACHE_MS = 2 * 60 * 1000;
const CATALOG_RESPONSE_CACHE = createBoundedCache({ maxEntries: 80, ttlMs: CATALOG_BROWSE_CACHE_MS });

// 3. Catalog Routes (Enables searching and browsing Hungarian movies/series in Nuvio & Stremio)
async function handleCatalog(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  const { type, id } = req.params;
  const cleanId = (id || '').replace(/\.json$/, '');
  const extraStr = (req.params.extra || '').replace(/\.json$/, '');

  let searchQuery = req.query.search || '';
  let skip = parseInt(req.query.skip || '0', 10) || 0;

  if (extraStr) {
    const params = new URLSearchParams(extraStr);
    if (params.has('search')) {
      searchQuery = params.get('search');
    } else if (extraStr.startsWith('search=')) {
      searchQuery = decodeURIComponent(extraStr.slice('search='.length).split('&')[0]);
    }
    if (params.has('skip')) {
      skip = parseInt(params.get('skip'), 10) || 0;
    } else if (extraStr.includes('skip=')) {
      const m = extraStr.match(/skip=(\d+)/);
      if (m) skip = parseInt(m[1], 10) || 0;
    }
  }

  const cdnBase = getCdnPublicBaseUrl();
  const hostUrl = getHostUrl(req);
  const normSearch = String(searchQuery || '').trim().toLowerCase();
  const cacheHostKey = cdnBase ? `cdn:${cdnBase}` : `host:${hostUrl}`;
  const weekSeed = getWeeklyRotationSeed();
  const respCacheKey = `${type}:${cleanId}:${skip}:${normSearch}:w${weekSeed}:${cacheHostKey}`;

  try {
    const entry = await CATALOG_RESPONSE_CACHE.getOrLoad(
      respCacheKey,
      async () => {
        const rawMetas = await searchCatalog(type, searchQuery, cleanId, { skip, search: searchQuery, hostUrl });
        const metas = (rawMetas || [])
          .map(m => sanitizeMetaPreview(m, type))
          .filter(Boolean)
          .map(m => rewriteMetaMediaUrls(m, cdnBase));
        const json = JSON.stringify({ metas });
        const etag = `W/"${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
        const cacheControl = metas.length === 0
          ? 'public, max-age=120, s-maxage=300'
          : (normSearch
              ? 'public, max-age=1800, s-maxage=7200, stale-while-revalidate=86400'
              : 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');
        return { json, etag, cacheControl, count: metas.length };
      },
      {
        ttlMs: (val) => (val?.count > 0 ? (normSearch ? CATALOG_SEARCH_CACHE_MS : CATALOG_BROWSE_CACHE_MS) : CATALOG_EMPTY_CACHE_MS),
        shouldCache: (val) => Boolean(val && typeof val.json === 'string')
      }
    );

    if (isClientGone(req, res)) return;
    res.setHeader('Cache-Control', entry.cacheControl);
    res.setHeader('ETag', entry.etag);
    const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
    if (ifNoneMatch && (ifNoneMatch === entry.etag || ifNoneMatch.replace(/^W\//, '') === entry.etag.replace(/^W\//, ''))) {
      return res.status(304).end();
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(entry.json);
  } catch (err) {
    if (isClientGone(req, res)) return;
    if (err && err.code === 'OVERLOAD') {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((err.retryAfterMs || 3000) / 1000))));
      res.setHeader('Cache-Control', 'no-store');
      console.log(`[Overload] route=catalog limiter=${err.limiter} reason=${err.reason}`);
      return res.json({ metas: [] });
    }
    console.error('[Server] Catalog error:', errDiag(err));
    res.json({ metas: [] });
  }
}

app.get(['/catalog/:type/:id.json', '/catalog/:type/:id'], handleCatalog);
app.get(['/catalog/:type/:id/:extra.json', '/catalog/:type/:id/:extra'], handleCatalog);
app.get(['/:config/catalog/:type/:id.json', '/:config/catalog/:type/:id'], handleCatalog);
app.get(['/:config/catalog/:type/:id/:extra.json', '/:config/catalog/:type/:id/:extra'], handleCatalog);

// 4. Meta Route (Provides episode lists and details for Hungarian series/movies)
async function handleMeta(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  const { type, prefix } = req.params;
  const combinedId = prefix ? `${prefix}/${req.params.id || ''}` : (req.params.id || '');
  let rawId = combinedId.replace(/\.json$/, '');
  try {
    rawId = decodeURIComponent(rawId);
  } catch (e) {}

  // Offload standard IMDb tt... metadata directly to Cinemeta, except
  // series whose meta this addon merged with Sorozat.cc availability
  // (getMeta flags those _sorozatccMerged): sorozatcc-only seasons must
  // survive the tt route instead of being lost behind Cinemeta lag.
  const imdbBaseMatch = rawId.match(/^(tt\d+)(?::\d+:\d+)?$/i);
  if (imdbBaseMatch && !HUNGARIAN_CLASSIC_SERIES_IDS.has(imdbBaseMatch[1])) {
    const cinemetaType = type === 'series' ? 'series' : 'movie';
    let merged = false;
    if (cinemetaType === 'series') {
      try {
        const probe = await getMeta(type, imdbBaseMatch[1], getHostUrl(req));
        merged = Boolean(probe && probe.meta && probe.meta._sorozatccMerged);
      } catch {}
    }
    if (!merged) {
      if (isClientGone(req, res)) return;
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
      return res.redirect(302, `https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbBaseMatch[1]}.json`);
    }
  }

  try {
    const metaObj = await getMeta(type, rawId, getHostUrl(req));
    if (metaObj) {
      const metaComplete = metaObj.meta ? metaObj.meta._complete : undefined;
      const m = metaObj.meta ? { ...metaObj.meta } : { ...metaObj };
      if (!m.id) m.id = rawId;
      if (!m.type) m.type = type;
      if (m.releaseInfo !== undefined && m.releaseInfo !== null) {
        m.releaseInfo = String(m.releaseInfo);
      }
      if (m.poster && !String(m.poster).startsWith('http')) delete m.poster;
      if (m.background && !String(m.background).startsWith('http')) delete m.background;
      if (Array.isArray(m.videos)) {
        m.videos = m.videos.map(v => {
          const cleanV = { ...v };
          cleanV.title = String(cleanV.title || cleanV.name || 'Epizód');
          // Stremio Rust engine (stremio-core) defines `#[serde(alias = "name")] pub title: String` on Video.
          // Having both `title` and `name` causes serde to fail with `duplicate field 'title'`!
          delete cleanV.name;
          delete cleanV.number;
          if (cleanV.season !== undefined && cleanV.season !== null) {
            const n = Number(cleanV.season);
            cleanV.season = Number.isFinite(n) ? n : 1;
          }
          if (cleanV.episode !== undefined && cleanV.episode !== null) {
            const n = Number(cleanV.episode);
            cleanV.episode = Number.isFinite(n) ? n : 1;
          }
          if (!cleanV.released) {
            const sNum = cleanV.season != null ? cleanV.season : 1;
            const epNum = cleanV.episode != null ? cleanV.episode : 1;
            cleanV.released = new Date(Date.UTC(2020, (((sNum - 1) % 12) + 12) % 12, Math.min(28, Math.max(1, epNum)), 12, 0, 0)).toISOString();
          }
          return cleanV;
        });
      }
      const isLiveChannelMeta = type === 'tv' || type === 'channel' || rawId.startsWith('onlinestream-live-') || rawId.startsWith('mediaklikk-live-');
      // Completeness-aware HTTP caching: incomplete crawls revalidate
      // within minutes, bare series meta within minutes — never a week.
      const isBareSeriesMeta = m.type === 'series' && (!Array.isArray(m.videos) || m.videos.length === 0);
      res.setHeader(
        'Cache-Control',
        isLiveChannelMeta
          ? 'public, max-age=60, s-maxage=180, stale-while-revalidate=300'
          : metaComplete === false
            ? 'public, max-age=60, s-maxage=600, stale-while-revalidate=600'
            : isBareSeriesMeta
              ? 'public, max-age=60, s-maxage=120, stale-while-revalidate=300'
              : 'public, max-age=7200, s-maxage=86400, stale-while-revalidate=604800'
      );
      if (isClientGone(req, res)) return;
      return res.json({ meta: rewriteMetaMediaUrls(m, getCdnPublicBaseUrl()) });
    }
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
    res.json({ meta: null });
  } catch (err) {
    if (isClientGone(req, res)) return;
    if (err && err.code === 'OVERLOAD') {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((err.retryAfterMs || 3000) / 1000))));
      res.setHeader('Cache-Control', 'no-store');
      console.log(`[Overload] route=meta limiter=${err.limiter} reason=${err.reason}`);
      return res.json({ meta: null });
    }
    console.error('[Server] Meta error:', errDiag(err));
    res.json({ meta: null });
  }
}

app.get(['/meta/:type/:id.json', '/meta/:type/:id'], handleMeta);
app.get(['/meta/:type/:prefix/:id.json', '/meta/:type/:prefix/:id'], handleMeta);
app.get(['/:config/meta/:type/:id.json', '/:config/meta/:type/:id'], handleMeta);
app.get(['/:config/meta/:type/:prefix/:id.json', '/:config/meta/:type/:prefix/:id'], handleMeta);

// 4b. Subtitles Routes (Hungarian OpenSubtitles v3 + TMDB->IMDb Bridge)
async function handleSubtitles(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  const configParam = req.params.config || req.query.config || null;
  const config = parseConfig(configParam, req.query);
  if (config.subtitles === false) {
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
    return res.json({ subtitles: [] });
  }

  const { type, id } = req.params;
  let cleanId = String(id || '').replace(/\.json$/i, '');
  try {
    cleanId = decodeURIComponent(cleanId);
  } catch {}

  try {
    const subtitles = await getSubtitles(type, cleanId, { signal: req.clientSignal });
    if (isClientGone(req, res)) return;
    res.setHeader(
      'Cache-Control',
      subtitles.length > 0
        ? 'public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400'
        : 'public, max-age=300, s-maxage=900'
    );
    res.json({ subtitles });
  } catch (err) {
    if (isClientGone(req, res)) return;
    if (err && err.code === 'OVERLOAD') {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((err.retryAfterMs || 2000) / 1000))));
      res.setHeader('Cache-Control', 'no-store');
      console.log(`[Overload] route=subtitles limiter=${err.limiter} reason=${err.reason}`);
      return res.json({ subtitles: [] });
    }
    console.error('[Server] Subtitles error:', errDiag(err));
    res.json({ subtitles: [] });
  }
}

const subtitleRoutes = [
  '/subtitles/:type/:id.json',
  '/subtitles/:type/:id',
  '/subtitles/:type/:id/:extra.json',
  '/subtitles/:type/:id/:extra'
];
const configuredSubtitleRoutes = [
  '/:config/subtitles/:type/:id.json',
  '/:config/subtitles/:type/:id',
  '/:config/subtitles/:type/:id/:extra.json',
  '/:config/subtitles/:type/:id/:extra'
];
app.get(subtitleRoutes, handleSubtitles);
app.get(configuredSubtitleRoutes, handleSubtitles);

// 5. Default and Configured Stream Routes (/stream/:type/:id.json)
async function handleStream(req, res) {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    const { config: configParam, type, prefix } = req.params;
    let rawId = prefix ? `${prefix}/${req.params.id || ''}` : (req.params.id || '');
    let cleanId = rawId.replace(/\.json$/, '');
    try {
      cleanId = decodeURIComponent(cleanId);
    } catch (e) {}

    const config = parseConfig(configParam, req.query);
    config.hostUrl = getHostUrl(req);
    config.clientIp = getClientIp(req);
    config.signal = req.clientSignal;
    const result = await handleStreamRequest(type, cleanId, config);
    const cleanStreams = (result.streams || []).map(s => {
      const copy = { ...s };
      // Stremio Rust engine (stremio-core) defines `#[serde(alias = "title")] pub description: Option<String>` on Stream.
      // Having both `title` and `description` causes serde to fail with `duplicate field 'description'`!
      if (copy.title && copy.description) {
        delete copy.description;
      }
      return copy;
    });

    const isLive = type === 'tv' || type === 'channel' || cleanId.startsWith('onlinestream-live-') || cleanId.startsWith('mediaklikk-live-');
    res.locals.statStreamType = isLive ? 'stream_live' : 'stream_vod';
    if (isLive) {
      const tvMeta = getOnlineStreamMeta(cleanId, config.hostUrl);
      const chName = tvMeta?.meta?.name;
      if (chName) res.locals.statLabel = `${chName} [Élő TV]`;
    } else if (result.metaInfo && (result.metaInfo.hungarianTitle || result.metaInfo.englishTitle)) {
      const mTitle = result.metaInfo.hungarianTitle || result.metaInfo.englishTitle;
      const mYear = result.metaInfo.year ? ` (${result.metaInfo.year})` : '';
      res.locals.statLabel = `${mTitle}${mYear}`;
    }

    if (config.previewMigration) {
      res.setHeader('Cache-Control', 'no-store');
    } else if (cleanStreams.length === 0) {
      res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=120, stale-while-revalidate=300');
    } else if (cleanId.startsWith('mediaklikk-live-')) {
      res.setHeader('Cache-Control', 'private, max-age=60');
    } else if (isLive) {
      res.setHeader('Cache-Control', 'public, max-age=180, s-maxage=300, stale-while-revalidate=600');
    } else if (typeof getVodCacheLastInvalidatedAt === 'function' && getVodCacheLastInvalidatedAt() > 0 && Date.now() - getVodCacheLastInvalidatedAt() < 1800 * 1000) {
      // A NetMozi verification just rolled the in-process generation; for
      // 30 min past a roll, shared caches must not pin the pre-verification
      // aggregate (which lacks the newly verified streams).
      res.setHeader('Cache-Control', 'private, max-age=60');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=600, s-maxage=1800, stale-while-revalidate=3600');
    }

    if (isClientGone(req, res)) return;
    res.json({ streams: cleanStreams });
  } catch (err) {
    if (isClientGone(req, res)) return;
    if (err && err.code === 'OVERLOAD') {
      const retryAfterSec = Math.max(1, Math.ceil((err.retryAfterMs || 5000) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('Cache-Control', 'no-store');
      console.log(`[Overload] route=stream limiter=${err.limiter} reason=${err.reason} type=${type} id=${cleanId}`);
      return res.status(503).json({ streams: [], error: 'Server busy, retry shortly', retryAfterMs: err.retryAfterMs || 5000 });
    }
    console.error('[Server] Stream error:', errDiag(err));
    res.json({ streams: [] });
  }
}

const streamRoutes = [
  '/stream/:type/:id.json',
  '/stream/:type/:id',
  '/stream/:type/:prefix/:id.json',
  '/stream/:type/:prefix/:id'
];
const configuredStreamRoutes = [
  '/:config/stream/:type/:id.json',
  '/:config/stream/:type/:id',
  '/:config/stream/:type/:prefix/:id.json',
  '/:config/stream/:type/:prefix/:id'
];
app.get(streamRoutes, handleStream);
app.get(configuredStreamRoutes, handleStream);

// 7. Live TV HLS Master Playlist Rewriter (Orders 1080p Full HD first so Nuvio starts in 1080p)

// 7b. Zero-Proxy Redirect Endpoint (legacy /proxy/hls URLs redirect directly with 0 server transfer)
// Phase 11M: this redirector ignores any `ref` param by design — a 302
// cannot inject a Referer. Referer-gated HLS uses the session proxy
// at /proxy-hls/<sid>.m3u8 below instead.
app.all(['/proxy/hls.m3u8', '/proxy/hls'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).send('Method Not Allowed');
  }

  const targetUrl = String(req.query.url || '').trim();
  // Phase 11F: this redirector must not bounce clients to private/
  // loopback/link-local destinations or credentialed URLs. The player
  // fetches the target directly (zero server transfer), so port policy
  // is intentionally not applied here — only scheme/credentials and
  // literal-host/IP prohibitions (DNS names are resolved by the client;
  // server-side pinning is N/A for a redirect-only endpoint).
  let parsedTarget = null;
  try { parsedTarget = new URL(targetUrl); } catch {}
  const targetHost = parsedTarget ? parsedTarget.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '') : '';
  if (!parsedTarget
    || (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:')
    || parsedTarget.username || parsedTarget.password
    || !targetHost
    || isLoopbackHost(targetHost)
    || targetHost.endsWith('.local')
    || (require('node:net').isIP(targetHost) && isProhibitedIp(targetHost))) {
    return res.status(400).send('#EXTM3U\n#EXT-X-ERROR: Missing or invalid url param\n');
  }

  return res.redirect(302, targetUrl);
});

// 7c. StreamRuby session proxy (verified-Hungarian variants + HU remux).
// Signed upstream URLs stay server-side; the handler enforces the exact
// mint (User-Agent, Accept-Language) pair for every upstream fetch.
app.all(['/proxy-ruby/:sid.m3u8', '/proxy-ruby-seg/:sid/:n', '/proxy-ruby-fb/:sid/:n'], async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).send('Method Not Allowed');
  try {
    const handled = await handleRubyProxy(req, res);
    if (!handled) return res.status(404).send('Unknown ruby proxy path');
  } catch {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) res.status(502).send('ruby proxy failed');
  }
});

// 7c2. HLS session proxy (Phase 11M): backend-minted sessions carry a
// validated Referer server-side; client url/ref params are ignored.
app.all(['/proxy-hls/:sid.m3u8', '/proxy-hls-seg/:sid/:n'], async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).send('Method Not Allowed');
  try {
    const handled = await handleHlsProxy(req, res);
    if (!handled) return res.status(404).send('Unknown hls proxy path');
  } catch {
    if (!res.headersSent && !res.writableEnded && !res.destroyed) res.status(502).send('hls proxy failed');
  }
});

// 7b2. XSPF Playlist Endpoint for VLC Media Player and Kodi
app.get(['/playlist.xspf', '/tv.xspf'], async (req, res) => {
  res.setHeader('Content-Type', 'application/xspf+xml; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="nuvio-magyar-tv.xspf"');
  res.setHeader('Access-Control-Allow-Origin', '*');

  const hostUrl = getHostUrl(req);
  const { ALL_CHANNELS, ONLINESTREAM_CATEGORIES } = require('./src/scrapers/onlinestream');
  const catMap = new Map(ONLINESTREAM_CATEGORIES.map(c => [c.id, c.name]));

  const escapeXml = (unsafe) => (unsafe || '').replace(/[<>&'"]/g, c => {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case '\'': return '&apos;';
      case '"': return '&quot;';
    }
  });

  const tracks = [];
  for (const ch of ALL_CHANNELS) {
    const catName = catMap.get(ch.category) || 'Magyar TV';
    let targetStream = '';

    if (ch.channelId === '4740') {
      targetStream = 'https://videa.hu/static/live/8.3754346.2530409.1.0.1.1/index.m3u8';
    } else if (ch.streams && ch.streams.length > 0) {
      targetStream = ch.streams[0].url || ch.streams[0].playerUrl;
    }

    if (!targetStream && ch.mtvaKey) {
      targetStream = `${hostUrl}/api/live/mtv1live.m3u8`;
    }

    if (targetStream) {
      const logoUrl = rewriteStaticAssetUrl(`${hostUrl}/tv-logos/${ch.channelId}.png`, getCdnPublicBaseUrl());
      tracks.push(`    <track>
      <title>${escapeXml(ch.name)}</title>
      <creator>${escapeXml(catName)}</creator>
      <album>Nuvio Magyar TV</album>
      <location>${escapeXml(targetStream)}</location>
      <image>${escapeXml(logoUrl)}</image>
      <annotation>${escapeXml(ch.description)}</annotation>
    </track>`);
    }
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<playlist version="1" xmlns="http://xspf.org/ns/0/">
  <title>Nuvio Magyar TV - Élő TV Csatornák (112 Adó)</title>
  <creator>Nuvio Magyar Streaming Pro</creator>
  <info>${hostUrl}</info>
  <trackList>
${tracks.join('\n')}
  </trackList>
</playlist>`;

  res.send(xml);
});

// 7b3. M3U / M3U8 Playlist Endpoint for IPTV Players
app.get(['/playlist.m3u', '/playlist.m3u8', '/tv.m3u', '/tv.m3u8'], async (req, res) => {
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="nuvio-magyar-tv.m3u"');
  res.setHeader('Access-Control-Allow-Origin', '*');

  const hostUrl = getHostUrl(req);
  const { ALL_CHANNELS, ONLINESTREAM_CATEGORIES } = require('./src/scrapers/onlinestream');
  const catMap = new Map(ONLINESTREAM_CATEGORIES.map(c => [c.id, c.name]));

  const lines = ['#EXTM3U name="Nuvio Magyar TV"'];

  for (const ch of ALL_CHANNELS) {
    const catName = catMap.get(ch.category) || 'Magyar TV';
    let targetStream = '';

    if (ch.channelId === '4740') {
      targetStream = 'https://videa.hu/static/live/8.3754346.2530409.1.0.1.1/index.m3u8';
    } else if (ch.streams && ch.streams.length > 0) {
      targetStream = ch.streams[0].url || ch.streams[0].playerUrl;
    }

    if (targetStream) {
      const logoUrl = rewriteStaticAssetUrl(`${hostUrl}/tv-logos/${ch.channelId}.png`, getCdnPublicBaseUrl());
      lines.push(`#EXTINF:-1 tvg-id="${ch.channelId}" tvg-name="${ch.name}" tvg-logo="${logoUrl}" group-title="${catName}",${ch.name}`);
      lines.push(targetStream);
    }
  }

  res.send(lines.join('\n'));
});

// 7c. High-Resolution Dynamic TV Artwork (600x900 PNG Poster, 1280x720 PNG Backdrop, 500x500 PNG Logo)
app.get(['/tv-poster/:id', '/tv-poster/:id.png', '/tv-poster/:id.svg'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  const rawId = (req.params.id || '').replace(/\.(svg|png)$/i, '');
  const pngPath = path.join(__dirname, 'public', 'tv-posters', `${rawId}.png`);
  if (fs.existsSync(pngPath)) {
    const cdnBase = getCdnPublicBaseUrl();
    if (cdnBase) return res.redirect(302, `${cdnBase}/tv-posters/${rawId}.png`);
    res.setHeader('Content-Type', 'image/png');
    return res.sendFile(pngPath);
  }
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  const meta = getOnlineStreamMeta(rawId, getHostUrl(req));
  const chData = meta?.meta || { name: 'Élő TV', category: 'hu-live-orszagos' };
  res.send(generateTvPosterSvg(chData));
});

app.get(['/tv-background/:id', '/tv-background/:id.png', '/tv-background/:id.svg'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  const rawId = (req.params.id || '').replace(/\.(svg|png)$/i, '');
  const pngPath = path.join(__dirname, 'public', 'tv-backgrounds', `${rawId}.png`);
  if (fs.existsSync(pngPath)) {
    const cdnBase = getCdnPublicBaseUrl();
    if (cdnBase) return res.redirect(302, `${cdnBase}/tv-backgrounds/${rawId}.png`);
    res.setHeader('Content-Type', 'image/png');
    return res.sendFile(pngPath);
  }
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  const meta = getOnlineStreamMeta(rawId, getHostUrl(req));
  const chData = meta?.meta || { name: 'Élő TV', category: 'hu-live-orszagos' };
  res.send(generateTvBackgroundSvg(chData));
});

app.get(['/tv-logo/:id', '/tv-logo/:id.png', '/tv-logo/:id.svg'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  const rawId = (req.params.id || '').replace(/\.(svg|png)$/i, '');
  const pngPath = path.join(__dirname, 'public', 'tv-logos', `${rawId}.png`);
  if (fs.existsSync(pngPath)) {
    const cdnBase = getCdnPublicBaseUrl();
    if (cdnBase) return res.redirect(302, `${cdnBase}/tv-logos/${rawId}.png`);
    res.setHeader('Content-Type', 'image/png');
    return res.sendFile(pngPath);
  }
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  const meta = getOnlineStreamMeta(rawId, getHostUrl(req));
  const chData = meta?.meta || { name: 'Élő TV', category: 'hu-live-orszagos' };
  res.send(generateTvLogoSvg(chData));
});

app.get(['/api/live/:streamId', '/hls/live/:streamId'], async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  const rawStreamId = (req.params.streamId || 'mtv4live').replace(/\.m3u8$/i, '');
  const quality = req.query.q || '1080p';
  const clientIp = getClientIp(req);

  let releaseLive = null;
  try {
    releaseLive = await liveLimiter.acquire({ signal: req.clientSignal });
  } catch (e) {
    if (isClientGone(req, res)) return;
    res.setHeader('Retry-After', '2');
    return res.status(503).send('#EXTM3U\n#EXT-X-ERROR: Server busy\n');
  }
  try {
    const playlist = await getRewrittenMasterPlaylist(rawStreamId, quality, clientIp);
    if (playlist) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      return res.send(playlist);
    }

    const originalUrl = await getLiveHlsStream(rawStreamId, clientIp);
    if (originalUrl) {
      return res.redirect(originalUrl);
    }

    res.status(404).send('#EXTM3U\n#EXT-X-ERROR: Stream not found\n');
  } catch (err) {
    if (isClientGone(req, res)) return;
    console.error(`[Server] Live stream error for ${rawStreamId}:`, errDiag(err));
    res.status(500).send('#EXTM3U\n#EXT-X-ERROR: Failed to load stream\n');
  } finally {
    if (releaseLive) { try { releaseLive(); } catch {} }
  }
});

// 8. Episodes API for Season/Episode selector
app.get('/api/episodes', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const id = (req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id param' });
  try {
    let targetId = id;
    if (!id.startsWith('tt') && !id.startsWith('tmdb:') && !id.startsWith('mediaklikk:') && !id.startsWith('netmozi:') && !id.startsWith('tvdb:')) {
      const seriesResults = await searchCatalog('series', id);
      const cleanQ = id.toLowerCase().trim();
      const best = (seriesResults || []).find(s => s.name.toLowerCase().includes(cleanQ)) || seriesResults?.[0];
      if (best && best.id) {
        targetId = best.id;
      }
    }
    const data = await getSeriesEpisodes(targetId);
    if (data) {
      res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800');
      return res.json(data);
    }
    res.json({ meta: null });
  } catch (err) {
    res.status(500).json({ error: errDiag(err) });
  }
});

function scoreSearchRelevance(itemTitle, query, itemId = '') {
  if (!itemTitle || !query) return 0;
  const normTitle = (itemTitle || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const normQuery = query.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  let baseScore = 0;
  if (normTitle === normQuery) baseScore = 1000;
  else if (normTitle.startsWith(normQuery)) baseScore = 500;
  else if (normTitle.includes(normQuery)) baseScore = 300;
  else {
    const cleanT = normTitle.replace(/[^a-z0-9]/g, '');
    const cleanQ = normQuery.replace(/[^a-z0-9]/g, '');
    if (cleanT === cleanQ) baseScore = 1000;
    else if (cleanT.includes(cleanQ)) baseScore = 850;
    else if (cleanQ.includes(cleanT)) baseScore = 750;
    else {
      let fusedBonus = 0;
      if (cleanQ.includes('hoho') && cleanT.includes('hoho')) fusedBonus += 300;
      if (cleanQ.includes('horgasz') && cleanT.includes('horgasz')) fusedBonus += 500;
      if (fusedBonus > 0) return fusedBonus;

      const queryWords = normQuery.split(/\s+/).filter(w => w.length > 1);
      if (queryWords.length === 0) return 0;

      let matchedWords = 0;
      for (const w of queryWords) {
        if (normTitle.includes(w)) matchedWords++;
      }

      if (matchedWords === queryWords.length) {
        baseScore = 200 + (matchedWords * 25);
      } else {
        baseScore = matchedWords * 10;
      }
    }
  }

  if (itemId && itemId.startsWith('tt')) {
    baseScore += 50;
  }

  return baseScore;
}

// 9. Search API for web landing page
app.get('/api/search', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=7200, stale-while-revalidate=86400');
  const query = req.query.q || '';
  const filterType = req.query.type;
  const sendCdnResults = (items) => {
    const cdnBase = getCdnPublicBaseUrl();
    return res.json({ results: cdnBase ? (items || []).map(m => rewriteMetaMediaUrls(m, cdnBase)) : items });
  };
  try {
    if (filterType === 'tv') {
      const results = await searchCatalog('tv', query);
      return sendCdnResults(results);
    }
    if (filterType === 'movie') {
      const results = await searchCatalog('movie', query);
      return sendCdnResults(results);
    }
    if (filterType === 'classics') {
      const results = await searchCatalog('series', query, 'hu-mediaklikk-classics');
      return sendCdnResults(results);
    }
    if (filterType === 'series') {
      const results = await searchCatalog('series', query);
      return sendCdnResults(results);
    }

    const [tvResults, movieResults, seriesResults] = await Promise.all([
      searchCatalog('tv', query),
      searchCatalog('movie', query),
      searchCatalog('series', query)
    ]);

    if (!query) {
      const topPicks = [
        tvResults.find(x => x.id === 'mediaklikk-live-m4'),
        seriesResults.find(x => x.id === 'tt0154077'),
        seriesResults.find(x => x.id === 'tt0861751'),
        movieResults.find(x => x.id === 'tt0179955'),
        movieResults.find(x => x.id === 'tt0121403'),
        seriesResults.find(x => x.id === 'tt0129719'),
        seriesResults.find(x => x.id === 'tt0056789'),
        tvResults.find(x => x.id === 'mediaklikk-live-m1'),
        movieResults.find(x => x.id === 'tt0131636'),
        seriesResults.find(x => x.id === 'tt8111088'),
        movieResults.find(x => x.id === 'tt0257290'),
        seriesResults.find(x => x.id === 'tt0136650'),
        tvResults.find(x => x.id === 'mediaklikk-live-duna'),
        tvResults.find(x => x.id === 'mediaklikk-live-m2'),
      ].filter(Boolean);

      const seen = new Set(topPicks.map(x => x.id));
      const combined = [...topPicks];
      for (const item of [...tvResults, ...seriesResults, ...movieResults]) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          combined.push(item);
        }
      }
      return sendCdnResults(combined);
    }

    const seen = new Set();
    const combined = [];
    for (const item of [...tvResults, ...seriesResults, ...movieResults]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        combined.push(item);
      }
    }
    if (query) {
      combined.sort((a, b) => scoreSearchRelevance(b.name, query, b.id) - scoreSearchRelevance(a.name, query, a.id));
    }
    sendCdnResults(combined);
  } catch (err) {
    res.status(500).json({ error: errDiag(err), results: [] });
  }
});

// 10. Diagnostic & Live Test API for the web landing page
app.get('/api/test', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  let id = (req.query.id || 'tt0179955').trim();
  const typeParam = req.query.type;
  const reqSeason = req.query.season ? parseInt(req.query.season, 10) : null;
  const reqEpisode = req.query.episode ? parseInt(req.query.episode, 10) : null;
  const config = parseConfig(null, req.query);
  config.hostUrl = getHostUrl(req);
  config.clientIp = getClientIp(req);
  config.signal = req.clientSignal;

  const startMs = Date.now();

  if (id.startsWith('mediaklikk-live-') || id.startsWith('onlinestream-live-')) {
    try {
      const liveResult = await handleStreamRequest('movie', id, config);
      return res.json({
        streams: liveResult.streams || [],
        queryId: id,
        durationMs: Date.now() - startMs
      });
    } catch (e) {
      return res.status(500).json({ error: e.message, streams: [] });
    }
  }

  let matchedItem = null;
  if (!id.startsWith('tt') && !id.startsWith('tmdb:') && !id.startsWith('mediaklikk:') && !id.startsWith('netmozi:') && !id.startsWith('tvdb:') && !id.startsWith('onlinestream-live-')) {
    try {
      const [movies, series] = await Promise.all([
        typeParam === 'series' ? Promise.resolve([]) : searchCatalog('movie', id),
        typeParam === 'movie' ? Promise.resolve([]) : searchCatalog('series', id)
      ]);
      const cleanId = id.toLowerCase().trim();
      const exactMovie = (movies || []).find(m => m.name.toLowerCase().includes(cleanId));
      const exactSeries = (series || []).find(s => s.name.toLowerCase().includes(cleanId));

      matchedItem = typeParam === 'series'
        ? (exactSeries || series?.[0])
        : typeParam === 'movie'
        ? (exactMovie || movies?.[0])
        : (exactMovie || exactSeries || movies?.[0] || series?.[0]);

      if (matchedItem) {
        id = matchedItem.id;
      }
    } catch (e) {}
  }

  if (id.startsWith('mediaklikk-live-') || id.startsWith('onlinestream-live-')) {
    try {
      const liveResult = await handleStreamRequest('movie', id, config);
      return res.json({
        streams: liveResult.streams || [],
        matchedItem,
        queryId: id,
        durationMs: Date.now() - startMs
      });
    } catch (e) {
      return res.status(500).json({ error: e.message, streams: [] });
    }
  }

  const isSeries = typeParam === 'series' ||
    (matchedItem && matchedItem.type === 'series') ||
    (id.includes(':') && !id.startsWith('mediaklikk:program:')) ||
    id.startsWith('mediaklikk:program:') ||
    id.startsWith('netmozi:series:');

  let seriesBaseId = null;
  const firstFinite = (...vals) => { for (const v of vals) { if (v == null || v === '') continue; const n = Number(v); if (Number.isFinite(n)) return n; } return 1; };
  let targetSeason = firstFinite(reqSeason, 1);
  let targetEpisode = firstFinite(reqEpisode, 1);

  if (isSeries) {
    if (id.startsWith('mediaklikk:program:')) {
      const parts = id.split(':');
      if (parts.length >= 5) {
        seriesBaseId = parts.slice(0, parts.length - 2).join(':');
        targetSeason = firstFinite(reqSeason, parseInt(parts[parts.length - 2], 10), 1);
        targetEpisode = firstFinite(reqEpisode, parseInt(parts[parts.length - 1], 10), 1);
      } else {
        seriesBaseId = id;
      }
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    } else if (id.startsWith('netmozi:series:')) {
      const parts = id.split(':');
      seriesBaseId = `netmozi:series:${parts[2]}`;
      if (parts.length >= 5 && /^\d+$/.test(parts[3]) && /^\d+$/.test(parts[4])) {
        targetSeason = firstFinite(reqSeason, parseInt(parts[3], 10), 1);
        targetEpisode = firstFinite(reqEpisode, parseInt(parts[4], 10), 1);
      }
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    } else if (id.startsWith('tt') || id.startsWith('tmdb:') || id.startsWith('tvdb:')) {
      const parts = id.split(':');
      seriesBaseId = parts[0];
      if (id.startsWith('tmdb:')) seriesBaseId = `tmdb:${parts[1]}`;
      if (id.startsWith('tvdb:')) seriesBaseId = `tvdb:${parts[1]}`;
      if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 2]) && /^\d+$/.test(parts[parts.length - 1])) {
        targetSeason = firstFinite(reqSeason, parseInt(parts[parts.length - 2], 10), 1);
        targetEpisode = firstFinite(reqEpisode, parseInt(parts[parts.length - 1], 10), 1);
      }
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    } else {
      seriesBaseId = id.split(':')[0];
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    }
  }

  const type = isSeries ? 'series' : (typeParam || 'movie');
  try {
    const [result, seriesMeta] = await Promise.all([
      handleStreamRequest(type, id, config),
      isSeries && seriesBaseId ? getSeriesEpisodes(seriesBaseId) : Promise.resolve(null)
    ]);
    const durationMs = Date.now() - startMs;
    const seriesEpisodes = seriesMeta ? {
      id: seriesBaseId,
      name: seriesMeta.name,
      seasons: seriesMeta.seasons,
      currentSeason: targetSeason,
      currentEpisode: targetEpisode
    } : null;

    res.json({
      ...result,
      queryId: id,
      matchedItem,
      seriesEpisodes,
      durationMs
    });
  } catch (err) {
    res.status(500).json({ error: errDiag(err), streams: [] });
  }
});

// 11. Provider Diagnostic / Tester Endpoint
app.get('/api/provider-test', async (req, res) => {
  const providerId = (req.query.provider || '').toLowerCase().trim();
  const rawTitle = (req.query.title || 'Macskafogó').trim();
  const type = req.query.type || 'movie';
  const season = req.query.season ? parseInt(req.query.season, 10) : null;
  const episode = req.query.episode ? parseInt(req.query.episode, 10) : null;
  const clientIp = getClientIp(req);

  const scraper = ALL_SCRAPERS.find(s => s.id === providerId);
  if (!scraper) {
    return res.status(400).json({
      ok: false,
      error: `Ismeretlen szolgáltató: ${providerId}`,
      available: ALL_SCRAPERS.map(s => s.id)
    });
  }

  const t0 = Date.now();
  // Phase 10 (D1): diagnostic traffic gets its own small limiter plus
  // the shared per-provider cap, so it can neither starve player
  // traffic nor double-dip a provider already saturated by streams.
  let releaseDiag = null;
  let releaseProvider = null;
  try {
    releaseDiag = await diagLimiter.acquire({ signal: req.clientSignal });
    releaseProvider = getProviderLimiter(providerId).acquireNow();
  } catch (err) {
    if (releaseDiag) { try { releaseDiag(); } catch {} }
    if (isClientGone(req, res)) return;
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(((err && err.retryAfterMs) || 2000) / 1000))));
    console.log(`[Overload] route=provider-test limiter=${err && err.limiter} reason=${err && err.reason} provider=${providerId}`);
    return res.status(503).json({ ok: false, provider: providerId, status: 'overloaded', error: 'Server busy', count: 0, durationMs: Date.now() - t0, streams: [] });
  }
  try {
    const meta = {
      hungarianTitle: rawTitle,
      englishTitle: rawTitle,
      searchTitles: [rawTitle],
      type,
      season,
      episode,
      hostUrl: getHostUrl(req),
      clientIp,
      signal: combineSignal(req.clientSignal, 15000)
    };

    // Each diagnostic runs inside its own AsyncLocalStorage status context,
    // so concurrent provider-test requests (and parallel /stream traffic)
    // can neither overwrite nor misread each other's terminal state.
    // The context is fresh per run, no reset needed; status is read inside
    // the context before it is destroyed. Nothing internal leaks out except
    // the whitelisted `status`/`detail` fields below.
    let diagCtx = null;
    const runResult = await runWithScraperStatus(providerId, async () => {
      try { diagCtx = require('./src/utils/scraper_status').getStatusContext(); } catch {}
      let raceTimer = null;
      const fnP = Promise.resolve().then(() => scraper.fn(meta));
      // Phase 12A: shared per-provider slot is released when the
      // underlying invocation actually settles (idempotent release also
      // runs in finally), matching addon semantics on the same limiter.
      fnP.then(() => { try { if (releaseProvider) releaseProvider(); } catch {} },
               () => { try { if (releaseProvider) releaseProvider(); } catch {} });
      const s = await Promise.race([
        fnP,
        new Promise((_, reject) => { raceTimer = setTimeout(() => reject(Object.assign(new Error('Időtúllépés (15s)'), { code: 'TIMEOUT' })), 15000); if (raceTimer.unref) raceTimer.unref(); })
      ]).finally(() => { if (raceTimer) clearTimeout(raceTimer); });

      let status = 'success';
      let detail = null;
      if (!s || s.length === 0) {
        if (providerId === 'netmozi') {
          detail = getNetMoziStatus();
        } else if (providerId === 'hdmozi') {
          detail = getHdmoziStatus();
        }
        status = (detail && detail.code && detail.code !== 'ok') ? detail.code : 'no_results';
      }
      return { streams: s || [], status, detail };
    });

    const { streams, status, detail } = runResult;
    // Phase 11N: diagnostic output gets the same evidence-gated
    // flag strip as playback paths.
    if (Array.isArray(streams)) {
      try { const { stripUnevidencedHuFlag } = require('./src/addon'); streams.forEach(s => stripUnevidencedHuFlag(s)); } catch {}
    }
    const durationMs = Date.now() - t0;
    // The manual verification page resolves every terminal gate the
    // operator can act on: the NetMozi guest CAPTCHA as well as the
    // Mindjart token gates (which clear once loadLinks succeeds again).
    const needsVerifyUrl = status === 'captcha_required' || status === 'missing_token' || status === 'expired_token';
    const statusDetail = (detail && status !== 'success')
      ? { provider: detail.provider, code: detail.code, ...(detail.mid ? { mid: detail.mid } : {}), ...(detail.season != null ? { season: detail.season } : {}),
          ...(detail.episode != null ? { episode: detail.episode } : {}),
          ...(needsVerifyUrl ? { verifyUrl: '/netmozi-verify' } : {}) }
      : undefined;
    // Phase 11O Batch A: additive safe reason fields (enum codes only;
    // legacy status strings unchanged).
    let diagReason = null;
    try {
      if (status !== 'success') {
        const { terminalReason } = require('./src/utils/scraper_status');
        const mapped = status === 'no_results' ? 'no_links'
          : status === 'timeout' ? 'timeout'
          : (detail && detail.code === 'expired_token') ? 'expired_token'
          : (detail && (detail.code === 'captcha_required' || detail.code === 'missing_token')) ? 'blocked_or_auth'
          : status === 'error' ? 'provider_request_failed' : null;
        const term = terminalReason(diagCtx && diagCtx.events, mapped);
        if (term) diagReason = term;
      }
    } catch {}
    res.json({
      ok: true,
      provider: scraper.id,
      name: scraper.name,
      title: rawTitle,
      count: (streams || []).length,
      durationMs,
      status,
      ...(diagReason ? { reason: diagReason.code, stage: diagReason.stage } : {}),
      ...(statusDetail ? { detail: statusDetail } : {}),
      streams: streams || []
    });
  } catch (err) {
    const durationMs = Date.now() - t0;
    res.json({
      ok: false,
      provider: scraper.id,
      name: scraper.name,
      title: rawTitle,
      count: 0,
      durationMs,
      // Phase 11K: timeout is distinguishable from a provider error,
      // and the surfaced error is a bucketed code — never err.message
      // (which can embed signed URLs).
      status: err && err.code === 'TIMEOUT' ? 'timeout' : 'error',
      // Phase 11P: catch path carries the same additive reason fields
      // as the success path (previously only timeout/error status).
      ...(err && err.code === 'TIMEOUT' ? { reason: 'timeout', stage: 'provider_race' } : { reason: 'provider_request_failed', stage: 'provider_race' }),
      error: errDiag(err),
      streams: []
    });
  } finally {
    if (releaseProvider) { try { releaseProvider(); } catch {} }
    if (releaseDiag) { try { releaseDiag(); } catch {} }
  }
});

// NetMozi guest verification (human-confirmed CAPTCHA relayed to the
// genuine website flow; an optional OCR suggestion may prefill the
// operator's input for proofreading, but the human always submits).
app.get(['/netmozi-verify', '/netmozi-verify.html'], (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.sendFile(path.join(__dirname, 'public', 'netmozi-verify.html'));
});

app.get('/api/netmozi/verify/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const session = getNetMoziSession();
    const verified = session.isVerified();
    // Safe diagnostics only: timestamps, file state, cookie *names* and
    // last outcome codes. Never cookie values, CAPTCHA codes, CSRF tokens
    // or signed URLs.
    const desc = session.describeForStatus();
    const diag = getNetMoziDiagnostics();
    res.json({
      ok: true,
      verified,
      validUntil: desc.validUntil,
      verifiedAt: desc.verifiedAt,
      persisted: desc.persisted,
      ...(desc.persistError ? { persistError: desc.persistError } : {}),
      sessionFile: {
        path: desc.filePath,
        exists: desc.fileExists,
        mtime: desc.fileMtime
      },
      cookieCount: desc.cookieCount,
      cookieNames: desc.cookieNames,
      lastLoadLinks: diag.lastLoadLinks,
      lastMindjartGate: diag.lastMindjartGate,
      lastDetailFlow: diag.lastDetailFlow,
      ...(!verified ? { verifyUrl: '/netmozi-verify' } : {})
    });
  } catch (err) {
    res.json({ ok: false, error: 'Az állapot nem érhető el.' });
  }
});

app.post('/api/netmozi/verify/start', express.json({ limit: '16kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { mid, season, episode } = req.body || {};
    const result = await startNetMoziVerification({ mid, season, episode });
    res.json(result);
  } catch (err) {
    res.json({ ok: false, error: 'Az ellenőrzés most nem indítható.' });
  }
});

app.get('/api/netmozi/verify/image', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await fetchNetMoziCaptchaImage(req.query.id);
    if (!result.ok) return res.status(404).json({ ok: false, error: result.error || 'A kép nem érhető el.' });
    res.setHeader('Content-Type', result.contentType);
    res.send(result.data);
  } catch (err) {
    res.status(404).json({ ok: false, error: 'A kép nem érhető el.' });
  }
});

app.post('/api/netmozi/verify/submit', express.json({ limit: '16kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const clientIp = getClientIp(req) || req.ip || 'local';
    if (!netmoziVerifyAllowed(clientIp)) {
      return res.status(429).json({ ok: false, error: 'Túl sok próbálkozás, pihenj pár percet.' });
    }
    const { pendingId, captcha } = req.body || {};
    const result = await submitNetMoziVerification({ pendingId, captcha });
    res.json(result);
  } catch (err) {
    res.json({ ok: false, error: 'Az ellenőrzés nem sikerült.' });
  }
});

// OCR suggestion for a pending CAPTCHA: computes at most one reading
// per pending challenge for the operator to proofread and submit
// manually. Never submits, never logs the suggestion, nothing cached
// server-side beyond the in-flight promise on the pending entry.
// Disabled entirely by NETMOZI_OCR_SUGGEST=0.
app.post('/api/netmozi/verify/suggest', express.json({ limit: '16kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (process.env.NETMOZI_OCR_SUGGEST === '0') {
      return res.json({ ok: false, code: 'ocr_unavailable', error: 'A javaslat nincs bekapcsolva.' });
    }
    // Throttle key from the socket address, NOT X-Forwarded-For (which
    // getClientIp trusts): a direct client must not rotate its bucket.
    const suggestKey = (req.socket && req.socket.remoteAddress) || getClientIp(req) || req.ip || 'local';
    if (!netmoziSuggestAllowed(suggestKey)) {
      return res.status(429).json({ ok: false, code: 'rate_limited', error: 'Túl sok próbálkozás, pihenj pár percet.' });
    }
    // ADMISSION_DISABLED makes acquireNow() uncounted — the concurrency
    // cap would silently vanish. Refuse suggestions instead.
    if (admissionDisabled()) {
      return res.status(503).json({ ok: false, code: 'rate_limited', error: 'A javaslatkészítő nem érhető el.' });
    }
    let releaseSuggest = null;
    try {
      releaseSuggest = netmoziSuggestLimiter.acquireNow();
    } catch (e) {
      return res.status(429).json({ ok: false, code: 'rate_limited', error: 'A javaslatkészítő foglalt, próbáld később.' });
    }
    try {
      const { pendingId } = req.body || {};
      const result = await getNetMoziCaptchaSuggestion(pendingId);
      res.json(result);
    } finally {
      try { releaseSuggest(); } catch {}
    }
  } catch (err) {
    res.json({ ok: false, code: 'ocr_unavailable', error: 'A javaslat most nem érhető el.' });
  }
});

// --- NetMozi CAPTCHA OCR benchmark (operator-initiated, local only) --
// Measures whether the optional system-tesseract suggestion is accurate
// enough on REAL captcha images. Every step is an explicit operator
// action in the verify UI: no scheduled collection, no unattended
// challenge generation, nothing is ever submitted to NetMozi by the
// benchmark. Images (only when saveImage is explicitly true) and the
// JSONL report live under data/captcha-benchmark/ (gitignored, outside
// the Docker image), modes 0600, capped at 10 images. Answers and
// suggestions are stored ONLY in that local report file — never
// logged, never in diagnostics/status responses.
function benchmarkDir() {
  return captchaBenchmark.defaultBenchmarkDir(process.env);
}
function benchmarkSuggestGate(req, res, opts = {}) {
  // Light mode (record/cleanup/report): no env/admission gating at
  // all — hygiene operations must stay available even when OCR is
  // disabled, so an operator can always delete collected samples.
  if (opts.light) return true;
  if (process.env.NETMOZI_OCR_SUGGEST === '0') {
    res.json({ ok: false, code: 'ocr_unavailable', error: 'A javaslat nincs bekapcsolva.' });
    return false;
  }
  // Only compute-bearing calls (suggest / benchmark start) charge the
  // 5-per-10-min budget. Record/cleanup/report are cheap local file
  // ops (rows capped) and must not starve OCR or each other.
  if (opts.charge !== false) {
    const suggestKey = (req.socket && req.socket.remoteAddress) || getClientIp(req) || req.ip || 'local';
    if (!netmoziSuggestAllowed(suggestKey)) {
      res.status(429).json({ ok: false, code: 'rate_limited', error: 'Túl sok próbálkozás, pihenj pár percet.' });
      return false;
    }
  }
  if (admissionDisabled()) {
    res.status(503).json({ ok: false, code: 'rate_limited', error: 'A javaslatkészítő nem érhető el.' });
    return false;
  }
  return true;
}

app.post('/api/netmozi/verify/benchmark/start', express.json({ limit: '16kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let releaseSuggest = null;
  try {
    if (!benchmarkSuggestGate(req, res)) return;
    try {
      releaseSuggest = netmoziSuggestLimiter.acquireNow();
    } catch (e) {
      return res.status(429).json({ ok: false, code: 'rate_limited', error: 'A javaslatkészítő foglalt, próbáld később.' });
    }
    const { pendingId, saveImage } = req.body || {};
    // Reuse the existing retrieval path: the exact bytes the operator
    // sees, fetched upstream ONCE. checkin:false keeps this read-only
    // w.r.t. the shared session (a stale snapshot jar must never merge
    // back over a sibling verification's fresher cookies).
    const img = await fetchNetMoziCaptchaImage(pendingId, { checkin: false });
    if (!img.ok) {
      return res.json({ ok: false, code: 'pending_unavailable', error: 'A kérelem lejárt.' });
    }
    // Explicitly requested saves happen regardless of OCR outcome:
    // harvesting calibration samples must work even where no tesseract
    // binary exists (the operator can evaluate them later/offline).
    // A full store never blocks OCR — it reports saved:false+saveError.
    let saved = null;
    let saveError = null;
    if (saveImage === true) {
      const attempt = captchaBenchmark.saveBenchmarkImage(benchmarkDir(), img.data, img.contentType);
      if (attempt.ok) saved = attempt;
      else saveError = attempt.code;
    }
    const wrappedTransport = {
      fetchImage: async () => ({ statusCode: 200, headers: { 'content-type': img.contentType }, body: img.data }),
    };
    const t0 = Date.now();
    const sug = await getNetMoziCaptchaSuggestion(pendingId, { transport: wrappedTransport, benchmark: true });
    const ocrMs = Date.now() - t0;
    if (!sug.ok || !sug.suggestion) {
      return res.json({
        ok: false, code: sug.code || 'ocr_unavailable',
        error: sug.error || 'A javaslat most nem érhető el.',
        imageId: saved ? saved.id : null, saved: !!saved, ocrMs,
        ...(saveError ? { saveError } : {}),
      });
    }
    const benchmarkId = captchaBenchmark.stashBenchmarkStart({
      suggestion: sug.suggestion, ocrMs, imageId: saved ? saved.id : null,
    });
    res.json({
      ok: true, benchmarkId, suggestion: sug.suggestion, ocrMs,
      imageId: saved ? saved.id : null, saved: !!saved,
      ...(saveError ? { saveError } : {}),
    });
  } catch (err) {
    res.json({ ok: false, code: 'ocr_unavailable', error: 'A benchmark most nem érhető el.' });
  } finally {
    if (releaseSuggest) { try { releaseSuggest(); } catch {} }
  }
});

app.post('/api/netmozi/verify/benchmark/record', express.json({ limit: '16kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!benchmarkSuggestGate(req, res, { charge: false, light: true })) return;
    const { benchmarkId, userAnswer } = req.body || {};
    const answer = String(userAnswer || '').trim();
    if (!/^[A-Za-z0-9]{4,8}$/.test(answer)) {
      return res.json({ ok: false, code: 'invalid_format', error: 'A kód 4–8 alfanumerikus karakter legyen.' });
    }
    // Row-cap check BEFORE consuming the starter, so a full report
    // refuses without burning the operator's in-flight benchmark.
    if (captchaBenchmark.readReport(benchmarkDir()).length >= captchaBenchmark.MAX_REPORT_ROWS) {
      return res.json({ ok: false, code: 'benchmark_report_full', error: 'A benchmark riport megtelt. Töröld a régi adatokat.' });
    }
    const started = captchaBenchmark.takeBenchmarkStart(String(benchmarkId || ''));
    if (!started) {
      return res.json({ ok: false, code: 'pending_unavailable', error: 'A benchmark munkamenet lejárt.' });
    }
    const id = 'bench-' + require('node:crypto').randomBytes(8).toString('hex');
    const appended = captchaBenchmark.appendBenchmarkResult(benchmarkDir(), {
      id,
      imageId: started.imageId,
      suggestion: started.suggestion,
      userAnswer: answer,
      ...captchaBenchmark.scoreRow(started.suggestion, answer, started.ocrMs),
      at: new Date().toISOString(),
    });
    if (!appended.ok) {
      return res.json({ ok: false, code: appended.code, error: 'A mentés nem sikerült.' });
    }
    const row = appended.row;
    res.json({
      ok: true, id: row.id, exact: row.exact, charAccuracy: row.charAccuracy, ocrMs: row.ocrMs,
      summary: captchaBenchmark.summarizeReport(captchaBenchmark.readReport(benchmarkDir())),
    });
  } catch (err) {
    res.json({ ok: false, code: 'benchmark_unavailable', error: 'A mentés most nem érhető el.' });
  }
});

app.post('/api/netmozi/verify/benchmark/cleanup', express.json({ limit: '16kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!benchmarkSuggestGate(req, res, { charge: false, light: true })) return;
    // Destructive op on an unauthenticated-by-design surface: require
    // an explicit confirm flag (the UI asks first). Residual risk is
    // the same trusted-operator assumption as all verify endpoints.
    const { confirm } = req.body || {};
    if (confirm !== true) {
      return res.json({ ok: false, code: 'confirm_required', error: 'A törléshez megerősítés szükséges.' });
    }
    const cleared = captchaBenchmark.clearBenchmark(benchmarkDir());
    res.json({ ok: true, imagesRemoved: cleared.imagesRemoved, reportRowsRemoved: cleared.reportRowsRemoved });
  } catch (err) {
    res.json({ ok: false, code: 'benchmark_unavailable', error: 'A törlés most nem érhető el.' });
  }
});

app.get('/api/netmozi/verify/benchmark/report', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  // Light read gate (no env/admission gating, no budget charge):
  // the summary cost is bounded by the 500-row report cap.
  if (!benchmarkSuggestGate(req, res, { charge: false, light: true })) return;
  try {
    // Aggregate only: counts, accuracies, timings, confusion pairs.
    // Individual answers/suggestions are never exposed over the API.
    res.json({ ok: true, summary: captchaBenchmark.summarizeReport(captchaBenchmark.readReport(benchmarkDir())) });
  } catch (err) {
    res.json({ ok: false, code: 'benchmark_unavailable', error: 'A riport most nem érhető el.' });
  }
});

// Runtime & Migration Metadata API (used by configurator & /uj-link migration page)
app.get('/api/runtime-info', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const cfg = parseConfig(null, req.query);
  cfg.hostUrl = getHostUrl(req);
  if (cfg.previewMigration) {
    res.setHeader('Cache-Control', 'no-store');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
  }
  res.json(getRuntimeNoticeMeta(cfg));
});

// Static Migration & Ko-fi TV QR Pages
app.get(['/uj-link', '/uj-link.html'], (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, follow');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'uj-link.html'));
});

app.get(['/tamogatas', '/tamogatas.html'], (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'tamogatas.html'));
});

// SEO: robots.txt & sitemap.xml for private / custom self-hosted deployments
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  if (isVercelRequest(req)) {
    return res.send('User-agent: *\nDisallow: /\n');
  }
  const hostUrl = getHostUrl(req);
  res.send(`User-agent: *\nAllow: /\n\nSitemap: ${hostUrl}/sitemap.xml\n`);
});

app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  if (isVercelRequest(req)) {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
  }
  const hostUrl = getHostUrl(req);
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${hostUrl}/</loc>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${hostUrl}/configure</loc>
    <changefreq>weekly</changefreq>
    <priority>0.9</priority>
  </url>
</urlset>
`);
});

// Private Usage Statistics Dashboard & JSON API (/api/stats)
app.get('/api/stats', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  if (!isAuthorizedStatsRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized (invalid or missing STATS_KEY)' });
  }

  try {
    const snapshot = await getStatsSnapshot();
    const wantsHtml = req.query.format === 'html' || (req.query.format !== 'json' && String(req.headers.accept || '').includes('text/html'));
    if (wantsHtml) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(renderStatsHtml(snapshot, String(req.query.key || '')));
    }
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Download full anonymous stats backup JSON
app.get('/api/stats/backup', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  if (!isAuthorizedStatsRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized (invalid or missing STATS_KEY)' });
  }

  const backup = exportStatsBackup();
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="nuvio-stats-backup-${backup.dayKey}.json"`);
  res.send(JSON.stringify(backup, null, 2));
});

// Restore previously saved stats backup JSON (strictly requires configured STATS_KEY)
app.post('/api/stats/import', express.json({ limit: '512kb' }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  const configuredKey = String(process.env.STATS_KEY || '').trim();
  if (!configuredKey) {
    return res.status(403).json({ error: 'Set STATS_KEY environment variable before importing stats backups' });
  }
  if (!isAuthorizedStatsRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized (invalid STATS_KEY)' });
  }

  try {
    const restored = importStatsBackup(req.body);
    res.json(restored);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: pkg.version || '2.7.0',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

let cachedIndexHtml = null;
function sendConfiguratorHtml(req, res) {
  if (!cachedIndexHtml) {
    cachedIndexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  }
  const prefix = req._privatePrefix || '';
  if (!prefix) {
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800');
    return res.type('html').send(cachedIndexHtml);
  }
  res.setHeader('Cache-Control', 'private, no-store');
  const rewritten = cachedIndexHtml.replace(
    /(href|src)="\/(logo\.svg|logo\.png|favicon\.ico|configure|playlist\.xspf|playlist\.m3u|live_stream_speed_benchmark\.xlsx|live_tv_1080p_audit\.xlsx)/g,
    `$1="${prefix}/$2`
  );
  return res.type('html').send(rewritten);
}

// Configure & Index Routes
app.get(['/configure', '/:config/configure'], (req, res) => {
  return sendConfiguratorHtml(req, res);
});

// Catch-all route to serve index.html for root
app.get('/', (req, res) => {
  return sendConfiguratorHtml(req, res);
});

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`\n======================================================`);
    console.log(`🚀 Nuvio & Stremio Hungarian Addon is running!`);
    console.log(`📡 Local Port: http://localhost:${PORT}`);
    console.log(`📋 Manifest URL: http://localhost:${PORT}/manifest.json`);
    console.log(`⚙️ Configurator: http://localhost:${PORT}/configure`);
    console.log(`======================================================\n`);
  });

  const shutdown = (signal) => {
    console.log(`\n[Server] ${signal} received, closing HTTP server...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;
