'use strict';
/**
 * Phase 11 discovery: append-only JSONL evidence journal + resume.
 * One JSON object per line; bodies/signed URLs/cookies never written
 * (callers pass redacted shapes). fsync every N records + on close.
 * Resume: re-read journal; last record per URL wins; `done`/`skip` are
 * terminal, transient `fail` (attempt<3) re-queues, `discovered` seeds
 * the frontier. A torn trailing line (crash mid-write) is tolerated.
 */
const fs = require('node:fs');
const path = require('node:path');
const { canonicalUrl, redactUrl } = require('./canonical');

function readJournal(file) {
  if (!file || !fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const records = [];
  lines.forEach((line, i) => {
    try { records.push(JSON.parse(line)); }
    catch {
      if (i === lines.length - 1) { /* torn trailing write — ignore */ }
      else records.push({ ts: 0, type: 'corrupt-line', line: i });
    }
  });
  return records;
}

function loadState(records) {
  const byUrl = new Map();
  for (const r of records || []) {
    if (!r || !r.url) continue;
    const key = canonicalUrl(r.url) || r.url;
    byUrl.set(key, r);
  }
  const done = new Set(), skip = new Set(), retry = [];
  for (const [key, r] of byUrl) {
    if (r.type === 'done') done.add(key);
    else if (r.type === 'skip') skip.add(key);
    else if (r.type === 'fail' && (r.attempt || 1) < 3) retry.push(key);
  }
  return { byUrl, done, skip, retry, seen: new Set(byUrl.keys()) };
}

class Journal {
  constructor(file, { fsyncEvery = 10 } = {}) {
    this.file = file;
    this.fsyncEvery = fsyncEvery;
    this.fd = null;
    this.sinceSync = 0;
    this.count = 0;
    if (file) {
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      this.fd = fs.openSync(file, 'a');
    }
  }
  append(record) {
    const rec = Object.assign({ v: 1, ts: Date.now() }, record);
    if (rec.url) rec.url = redactUrl(rec.url) || rec.url;
    this.count++; this.sinceSync++;
    if (this.fd !== null) {
      fs.writeSync(this.fd, JSON.stringify(rec) + '\n');
      if (this.sinceSync >= this.fsyncEvery) { try { fs.fsyncSync(this.fd); } catch {} this.sinceSync = 0; }
    }
    return rec;
  }
  close() {
    if (this.fd !== null) {
      try { fs.fsyncSync(this.fd); } catch {}
      try { fs.closeSync(this.fd); } catch {}
      this.fd = null;
    }
  }
}

module.exports = { Journal, readJournal, loadState };
