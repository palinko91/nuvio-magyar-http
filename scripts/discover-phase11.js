#!/usr/bin/env node
'use strict';
/**
 * Phase 11 discovery CLI — manually started, bounded, resumable.
 * NO daemon, NO server port, NO production-path import.
 *
 * Offline plan/report (default, zero network):
 *   node scripts/discover-phase11.js --report docs/research/phase11-candidate-report.md
 * Bounded live crawl (requires explicit opt-in + seeds):
 *   node scripts/discover-phase11.js --live --seeds https://sorozat.cc --max-total=20 --max-per-domain=5 --depth=1
 * Resume uses the same --journal file (done/skip are terminal).
 * Env overrides (clamped): DISCOVERY_MAX_TOTAL, DISCOVERY_MAX_PER_DOMAIN,
 * DISCOVERY_DEPTH, DISCOVERY_INTERVAL_MS, DISCOVERY_TIMEOUT_MS, DISCOVERY_MAX_BYTES.
 */
const fs = require('node:fs');
const path = require('node:path');
const { buildReport } = require('../src/discovery/report');
const { SEED_PRIORITY, getSite } = require('../src/discovery/siteRegistry');

function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
function argVal(name) {
  const a = process.argv.find(x => x.startsWith(name + '='));
  if (a) return a.slice(name.length + 1);
  const i = process.argv.indexOf(name);
  return (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) ? process.argv[i + 1] : null;
}
function hasFlag(name) { return process.argv.includes(name); }

async function main() {
  const reportPath = argVal('--report');
  const journalPath = argVal('--journal') || path.join(__dirname, '..', 'data', 'discovery-journal.jsonl');
  const live = hasFlag('--live');
  const seedsArg = argVal('--seeds');

  if (!live) {
    const md = buildReport({ liveRequests: 0 });
    if (reportPath) {
      fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
      fs.writeFileSync(reportPath, md);
      console.log(`wrote ${reportPath} (offline, 0 live requests)`);
    } else {
      process.stdout.write(md);
    }
    if (!seedsArg) {
      const seedSites = SEED_PRIORITY.map(getSite).filter(Boolean).map(s => `  ${s.id} ${s.domains[0]}`);
      console.log('\nKnown-site seed priority (use with --live --seeds <url,...>):\n' + seedSites.join('\n'));
    }
    return;
  }

  // Live mode: explicit seeds required. Conservative defaults.
  const seeds = (seedsArg || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!seeds.length) {
    console.error('Refusing live crawl without explicit --seeds <url,...> (no default internet crawl).');
    process.exit(2);
  }
  const { crawl } = require('../src/discovery/crawler');
  const { Journal, readJournal, loadState } = require('../src/discovery/journal');
  const prior = loadState(readJournal(journalPath));
  const journal = new Journal(journalPath);
  const ctrl = new AbortController();
  const onSig = () => ctrl.abort();
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  try {
    const summary = await crawl({
      seeds,
      maxTotalRequests: clampInt(argVal('--max-total') || process.env.DISCOVERY_MAX_TOTAL, 20, 1, 500),
      maxPagesPerDomain: clampInt(argVal('--max-per-domain') || process.env.DISCOVERY_MAX_PER_DOMAIN, 5, 1, 200),
      maxDepth: clampInt(argVal('--depth') || process.env.DISCOVERY_DEPTH, 1, 0, 3),
      perHostIntervalMs: clampInt(argVal('--interval-ms') || process.env.DISCOVERY_INTERVAL_MS, 2000, 250, 30000),
      timeoutMs: clampInt(argVal('--timeout-ms') || process.env.DISCOVERY_TIMEOUT_MS, 8500, 1000, 30000),
      maxBodyBytes: clampInt(argVal('--max-bytes') || process.env.DISCOVERY_MAX_BYTES, 1024 * 1024, 65536, 4 * 1024 * 1024),
      journal, priorState: prior, signal: ctrl.signal,
    });
    console.log(JSON.stringify({ journal: journalPath, ...summary, candidates: summary.candidates.length }, null, 2));
    if (reportPath) fs.writeFileSync(reportPath, buildReport({ liveRequests: summary.requests, liveNote: 'Bounded live crawl run (see journal). Simulated/offline evidence NOT counted as live.' }));
  } finally {
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
    journal.close();
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
