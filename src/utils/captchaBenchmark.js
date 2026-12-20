'use strict';

/**
 * Local CAPTCHA OCR benchmark store (operator-initiated only).
 *
 * Purpose: measure whether the optional system-tesseract suggestion
 * (utils/captchaOcr) is accurate enough on REAL NetMozi images.
 * Nothing here is automatic: images are saved only when the operator
 * explicitly requests it in the verify UI, capped at 10 images, kept
 * outside Git (data/ is gitignored) and outside the Docker image
 * (Dockerfile copies only server.js/src/public). Results are appended
 * to a local JSONL report; answers/suggestions live ONLY in that
 * local file (0600) — never in application logs, never submitted
 * anywhere, and benchmark rows contain no pending IDs, cookies, CSRF
 * tokens, or session data.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_BENCHMARK_IMAGES = 10;
const REPORT_FILE = 'report.jsonl';
const IMAGE_RE = /^bench-[a-f0-9]+\.(png|jpg|gif|webp|bin)$/;

function defaultBenchmarkDir(env = process.env) {
  if (env.NETMOZI_BENCHMARK_DIR) return path.resolve(env.NETMOZI_BENCHMARK_DIR);
  return path.join(__dirname, '..', '..', 'data', 'captcha-benchmark');
}

function extForContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('png')) return 'png';
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg';
  if (ct.includes('gif')) return 'gif';
  if (ct.includes('webp')) return 'webp';
  return 'bin';
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

function listBenchmarkImages(dir) {
  try {
    return fs.readdirSync(dir).filter(f => IMAGE_RE.test(f)).sort();
  } catch (e) {
    return [];
  }
}

/**
 * Save one benchmark image copy. Refuses beyond the cap.
 * Filename is a fresh random id — never the pendingId, never derived
 * from any authentication material.
 */
const MAX_BENCHMARK_IMAGE_BYTES = 1024 * 1024;
function saveBenchmarkImage(dir, buffer, contentType, opts = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'invalid_image' };
  }
  // Mirror the OCR helper's pre-decode guards at the store boundary:
  // never persist bytes that no decoder would have accepted.
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : MAX_BENCHMARK_IMAGE_BYTES;
  if (buffer.length > maxBytes) {
    return { ok: false, code: 'image_too_large' };
  }
  if (!require('./captchaOcr').hasImageMagic(buffer)) {
    return { ok: false, code: 'invalid_image' };
  }
  const max = Number.isFinite(opts.maxImages) ? opts.maxImages : MAX_BENCHMARK_IMAGES;
  ensureDir(dir);
  const existing = listBenchmarkImages(dir);
  if (existing.length >= max) {
    return { ok: false, code: 'benchmark_full', count: existing.length, max };
  }
  const id = 'bench-' + crypto.randomBytes(8).toString('hex');
  const filename = `${id}.${extForContentType(contentType)}`;
  // Atomic write (tmp + rename, same pattern as the session store):
  // a crash mid-write never leaves a partial file matching IMAGE_RE.
  const tmpPath = path.join(dir, `.${filename}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmpPath, buffer, { mode: 0o600 });
    fs.renameSync(tmpPath, path.join(dir, filename));
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch {}
    return { ok: false, code: 'benchmark_write_failed' };
  }
  return { ok: true, id, filename, bytes: buffer.length, count: existing.length + 1, max };
}

function charAccuracy(a, b) {
  const x = String(a || ''), y = String(b || '');
  const n = Math.max(x.length, y.length);
  if (n === 0) return 1;
  let hits = 0;
  for (let i = 0; i < n; i++) if (x[i] === y[i]) hits++;
  return Math.round((hits / n) * 1000) / 1000;
}

function scoreRow(suggestion, userAnswer, ocrMs) {
  const s = String(suggestion || '');
  const u = String(userAnswer || '');
  return { exact: s === u && s.length > 0, charAccuracy: charAccuracy(s, u), ocrMs: Number(ocrMs) || 0 };
}

const ROW_KEYS = ['id', 'imageId', 'suggestion', 'userAnswer', 'exact', 'charAccuracy', 'ocrMs', 'at'];

const MAX_REPORT_ROWS = 500;
function appendBenchmarkResult(dir, row) {
  ensureDir(dir);
  // Bounded growth: the report is fully re-read for summaries, so it
  // must stay small. Beyond the cap the operator cleans up explicitly.
  if (readReport(dir).length >= MAX_REPORT_ROWS) {
    return { ok: false, code: 'benchmark_report_full' };
  }
  const clean = {};
  for (const k of ROW_KEYS) clean[k] = row[k];
  const file = path.join(dir, REPORT_FILE);
  fs.appendFileSync(file, JSON.stringify(clean) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return { ok: true, row: clean };
}

function readReport(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, REPORT_FILE), 'utf8');
    return raw.split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function summarizeReport(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const confusions = {};
  let exactCount = 0, charSum = 0, msSum = 0, msMax = 0;
  for (const r of list) {
    if (r.exact) exactCount++;
    charSum += Number(r.charAccuracy) || 0;
    const ms = Number(r.ocrMs) || 0;
    msSum += ms;
    if (ms > msMax) msMax = ms;
    const s = String(r.suggestion || ''), u = String(r.userAnswer || '');
    const n = Math.max(s.length, u.length);
    for (let i = 0; i < n; i++) {
      if (s[i] && u[i] && s[i] !== u[i]) {
        const key = `${s[i]}->${u[i]}`;
        confusions[key] = (confusions[key] || 0) + 1;
      }
    }
  }
  const n = list.length;
  return {
    samples: n,
    exactMatches: exactCount,
    exactAccuracy: n ? Math.round((exactCount / n) * 1000) / 1000 : null,
    charAccuracy: n ? Math.round((charSum / n) * 1000) / 1000 : null,
    avgOcrMs: n ? Math.round((msSum / n) * 10) / 10 : null,
    maxOcrMs: n ? msMax : null,
    // Confusion pairs are suppressed below 3 samples: at tiny N they
    // would effectively reveal individual suggestion/answer characters.
    confusions: n >= 3 ? confusions : {},
  };
}

function clearBenchmarkStarters() {
  const n = starters.size;
  starters.clear();
  return n;
}

function clearBenchmark(dir) {
  // Dangling starters must not resurrect rows after a wipe.
  clearBenchmarkStarters();
  // Also sweep orphaned atomic-write temp files (crash leftovers).
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith('.') && f.endsWith('.tmp')) {
        try { fs.unlinkSync(path.join(dir, f)); } catch {}
      }
    }
  } catch {}
  let images = 0;
  for (const f of listBenchmarkImages(dir)) {
    try { fs.unlinkSync(path.join(dir, f)); images++; } catch {}
  }
  let reportRows = 0;
  try {
    reportRows = readReport(dir).length;
    fs.unlinkSync(path.join(dir, REPORT_FILE));
  } catch {}
  return { ok: true, imagesRemoved: images, reportRowsRemoved: reportRows };
}

// In-memory linkage between benchmark/start and benchmark/record:
// benchmarkId -> {suggestion, ocrMs, imageId, createdAt}. Bounded and
// short-lived; holds the suggestion in memory only until the operator
// records the confirmed answer (single supervised session, seconds).
const STARTER_TTL_MS = 15 * 60 * 1000;
const MAX_STARTERS = 20;
const starters = new Map();
function stashBenchmarkStart(data, now = Date.now()) {
  for (const [k, v] of starters) if (now - v.createdAt > STARTER_TTL_MS) starters.delete(k);
  while (starters.size >= MAX_STARTERS) starters.delete(starters.keys().next().value);
  const id = 'benchrun-' + crypto.randomBytes(8).toString('hex');
  starters.set(id, { ...data, createdAt: now });
  return id;
}
function takeBenchmarkStart(id, now = Date.now()) {
  const v = starters.get(id);
  if (!v) return null;
  starters.delete(id);
  if (now - v.createdAt > STARTER_TTL_MS) return null;
  return v;
}

module.exports = {
  MAX_BENCHMARK_IMAGES,
  MAX_BENCHMARK_IMAGE_BYTES,
  MAX_REPORT_ROWS,
  REPORT_FILE,
  defaultBenchmarkDir,
  extForContentType,
  listBenchmarkImages,
  saveBenchmarkImage,
  charAccuracy,
  scoreRow,
  appendBenchmarkResult,
  readReport,
  summarizeReport,
  clearBenchmark,
  stashBenchmarkStart,
  takeBenchmarkStart,
  clearBenchmarkStarters,
};
