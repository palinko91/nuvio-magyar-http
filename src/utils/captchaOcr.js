'use strict';

/**
 * Optional, dependency-free CAPTCHA suggestion helper.
 *
 * Design constraints (measured during evaluation, 2026-12):
 * - NO new npm dependencies: the production image is node:22-alpine with
 *   express+cors only (~4.6 MB). tesseract.js measured 51 MB unpacked
 *   (prunable to ~10-13 MB + 5.2 MB language data fetched from a CDN by
 *   default) and ~150 MB RSS against the 256 MB heap cap; the native
 *   Alpine tesseract costs a +59.8 MB image layer. Both disproportionate
 *   for a ~6-hourly, 4-character, already-on-screen manual task.
 * - Therefore the only engine used is a system `tesseract` binary when
 *   the host happens to provide one (spawned per request, transient
 *   memory freed on exit; measured 0.21 s / ~84 MB RSS in Alpine).
 *   When absent (default Docker image), every call resolves
 *   { ok:false, code:'ocr_unavailable' } and the manual workflow is
 *   completely unchanged.
 * - The result is a SUGGESTION for the operator to proofread and submit
 *   manually. This module never submits anything, never logs the text
 *   it returns, and sanitizes output to the submit endpoint's charset.
 *
 * Preprocessing: tesseract's internal binarization only (grayscale /
 * thresholding inside Leptonica). No external decode is performed
 * beyond magic-byte validation, keeping the parser surface minimal.
 */

const OCR_MAX_BYTES = 1024 * 1024; // 1 MB hard cap before any decode/spawn
const OCR_TIMEOUT_MS = 8000;
const OCR_MAX_BUFFER = 64 * 1024;
const SUGGESTION_RE = /^[A-Za-z0-9]{4,8}$/;

function ocrSuggestEnabled(env = process.env) {
  return env.NETMOZI_OCR_SUGGEST !== '0';
}

function hasImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  // PNG: 89 50 4E 47 | JPEG: FF D8 FF | GIF: 47 49 46 38 | WebP: RIFF....WEBP
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return true;
  return false;
}

function sanitizeSuggestion(raw) {
  if (typeof raw !== 'string') return null;
  const token = raw.trim().split(/\s+/)[0] || '';
  return SUGGESTION_RE.test(token) ? token : null;
}

/**
 * Suggest a CAPTCHA reading for one image buffer.
 * @returns {Promise<{ok:true, suggestion:string}|{ok:false, code:string}>}
 * Codes: ocr_unavailable | ocr_no_text | ocr_timeout | image_too_large |
 *        unsupported_image
 * Never throws; never logs the suggestion or any OCR output.
 */
async function suggestFromImage(buffer, opts = {}) {
  try {
    if (!ocrSuggestEnabled(opts.env || process.env) && !opts.force) {
      return { ok: false, code: 'ocr_unavailable' };
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return { ok: false, code: 'unsupported_image' };
    }
    const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : OCR_MAX_BYTES;
    if (buffer.length > maxBytes) {
      return { ok: false, code: 'image_too_large' };
    }
    if (!hasImageMagic(buffer)) {
      return { ok: false, code: 'unsupported_image' };
    }
    const execFileImpl = opts.execFileImpl || require('node:child_process').execFile;
    const binary = opts.binary || 'tesseract';
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : OCR_TIMEOUT_MS;
    const stdout = await new Promise((resolve, reject) => {
      execFileImpl(binary, [
        'stdin', 'stdout',
        '--psm', '7',
        '-c', 'tessedit_char_whitelist=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
      ], {
        input: buffer,
        timeout: timeoutMs,
        maxBuffer: OCR_MAX_BUFFER,
        shell: false,
        // Scrubbed environment: PATH for binary resolution, C locale only.
        env: { PATH: (opts.env || process.env).PATH || '', LANG: 'C' },
        windowsHide: true,
      }, (err, stdoutBuf) => {
        if (err) reject(err);
        else resolve(stdoutBuf);
      });
    });
    const suggestion = sanitizeSuggestion(stdout && stdout.toString ? stdout.toString('utf8') : String(stdout || ''));
    if (!suggestion) return { ok: false, code: 'ocr_no_text' };
    return { ok: true, suggestion };
  } catch (e) {
    // Bucketed codes only — never surface err.message/stderr (may embed paths).
    if (e && (e.killed || e.code === 'ETIMEDOUT')) return { ok: false, code: 'ocr_timeout' };
    return { ok: false, code: 'ocr_unavailable' }; // ENOENT (no binary) and all other failures
  }
}

module.exports = {
  suggestFromImage,
  sanitizeSuggestion,
  hasImageMagic,
  ocrSuggestEnabled,
  OCR_MAX_BYTES,
  OCR_TIMEOUT_MS,
  SUGGESTION_RE,
};
