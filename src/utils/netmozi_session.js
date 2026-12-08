'use strict';

/**
 * Persistent NetMozi guest-session storage.
 *
 * Holds the cookies the website itself issues (netmozi_browser identity,
 * PHPSESSID, etc.) plus the last time guest-link verification succeeded.
 * The site states a successful guest check stays valid for ~6 hours across
 * all titles, so one verification covers every episode until it lapses.
 *
 * Security properties:
 * - File is created with mode 0600 (owner-only) and never logged.
 * - Only name->value cookie pairs and timestamps are stored; nothing else.
 * - Callers must never put session values into API responses or logs.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours, per the website's notice
const LOCAL_DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'netmozi-session.json');
const DOCKER_DEFAULT_FILE = '/app/data/netmozi-session.json';

function isDockerEnvironment() {
  if (process.env.DOCKER === '1') return true;
  try {
    return fs.existsSync('/.dockerenv');
  } catch (e) {
    return false;
  }
}

function defaultFilePath() {
  if (process.env.NETMOZI_SESSION_FILE) return path.resolve(process.env.NETMOZI_SESSION_FILE);
  if (isDockerEnvironment()) return DOCKER_DEFAULT_FILE;
  return LOCAL_DEFAULT_FILE;
}

class NetMoziSession {
  constructor(opts = {}) {
    this.filePath = opts.filePath === undefined ? defaultFilePath() : opts.filePath;
    this.ttlMs = opts.ttlMs || DEFAULT_TTL_MS;
    this.now = opts.now || (() => Date.now());
    this.cookies = {};
    this.verifiedAt = 0;
    this.loaded = false;
    this.lastPersistOk = true;
    this.lastPersistError = '';
  }

  load() {
    this.cookies = {};
    this.verifiedAt = 0;
    this.loaded = true;
    if (!this.filePath) return this;
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (e) {
      return this; // no file yet: start empty
    }
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === 'object') {
        if (data.cookies && typeof data.cookies === 'object') {
          for (const [k, v] of Object.entries(data.cookies)) {
            if (typeof k === 'string' && typeof v === 'string' && k && v.length < 8192) {
              this.cookies[k] = v;
            }
          }
        }
        if (Number.isFinite(Number(data.verifiedAt))) this.verifiedAt = Number(data.verifiedAt);
      }
    } catch (e) {
      // Malformed file: start empty rather than crashing.
      this.cookies = {};
      this.verifiedAt = 0;
    }
    return this;
  }

  /**
   * Persists the session atomically (temp file + rename) with owner-only
   * permissions. Never throws and never logs: returns { ok: true } or
   * { ok: false, error } where error names only the path and the OS error
   * code — never cookie or token values. Callers must surface a failed
   * save to the operator instead of silently continuing.
   */
  save() {
    if (!this.filePath) return { ok: false, error: 'No session file path configured.' };
    const body = JSON.stringify({ cookies: this.cookies, verifiedAt: this.verifiedAt });
    const dir = path.dirname(this.filePath);
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      return { ok: false, error: `Cannot create session directory ${dir} (${(err && err.code) || 'unknown error'}).` };
    }
    try {
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch (e) {}
      fs.renameSync(tmp, this.filePath);
      try { fs.chmodSync(this.filePath, 0o600); } catch (e) {}
      return { ok: true };
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (e) {}
      return { ok: false, error: `Cannot write session file ${this.filePath} (${(err && err.code) || 'unknown error'}).` };
    }
  }

  /** Returns a live shared cookie jar Map seeded from stored cookies. */
  checkoutJar() {
    return new Map(Object.entries(this.cookies));
  }

  /** Merges cookies observed during requests back into storage. */
  checkinJar(jar) {
    if (!jar) return false;
    let changed = false;
    const entries = jar instanceof Map ? jar.entries() : Object.entries(jar);
    for (const [k, v] of entries) {
      if (typeof k === 'string' && typeof v === 'string' && k && this.cookies[k] !== v) {
        this.cookies[k] = v;
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  isVerified(now = this.now()) {
    return Boolean(this.verifiedAt) && (now - this.verifiedAt) < this.ttlMs;
  }

  verifiedUntil() {
    if (!this.verifiedAt) return 0;
    return this.verifiedAt + this.ttlMs;
  }

  markVerified(now = this.now()) {
    this.verifiedAt = now;
    const result = this.save();
    this.lastPersistOk = result.ok === true;
    this.lastPersistError = result.ok ? '' : (result.error || '');
    return result;
  }

  markUnverified() {
    if (this.verifiedAt !== 0) {
      this.verifiedAt = 0;
      const result = this.save();
      this.lastPersistOk = result.ok === true;
      this.lastPersistError = result.ok ? '' : (result.error || '');
      return result;
    }
    return { ok: true };
  }
}

function createNetMoziSession(opts) {
  return new NetMoziSession(opts).load();
}

module.exports = {
  NetMoziSession,
  createNetMoziSession,
  defaultFilePath,
  isDockerEnvironment,
  DEFAULT_TTL_MS
};
