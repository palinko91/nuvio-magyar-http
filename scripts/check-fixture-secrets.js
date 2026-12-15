/**
 * Fixture secret scanner (Phase 8 CI gate, stdlib only).
 * Flags real-shaped literal secrets in test fixtures; prints only
 * file:line + key class + length + distinct-char count, never the value.
 * Fixtures legitimately MODEL tokens, so rules target literal values with
 * an explicit fake/test exemption. Exit 1 on any hit.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FILES = fs.readdirSync(path.join(ROOT, 'scripts'))
  .filter(f => /^test-.*\.js$/.test(f))
  .sort()
  .map(f => path.join('scripts', f));

function distinctCount(v) { return new Set(v).size; }
function fakeish(v) {
  return /test|fake|example|sample|redacted|change[-_]?me/i.test(v)
    || /^x+$/i.test(v)
    || distinctCount(v) <= 4;
}

const RULES = [
  {
    name: 'password/api-key literal',
    re: /(password|passwd|api[_-]?key|secret)\s*[:=]\s*['"]([^'"]{8,})['"]/gi,
    value: m => m[2]
  },
  {
    name: 'Bearer token',
    re: /Bearer\s+([A-Za-z0-9._-]{16,})/g,
    value: m => m[1]
  },
  {
    name: 'token/md5 query value',
    re: /(?:md5|token)=([A-Za-z0-9_-]{16,})/gi,
    value: m => m[1]
  },
  {
    name: 'session cookie value',
    re: /(?:PHPSESSID|XSRF-TOKEN|sorozatcc_session)=([A-Za-z0-9%+/=_-]{20,})/gi,
    value: m => m[1],
    distinctMin: 12
  }
];

let hits = 0;
for (const rel of FILES) {
  const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        const v = rule.value(m);
        if (fakeish(v)) continue;
        if (rule.distinctMin && distinctCount(v) < rule.distinctMin) continue;
        hits++;
        console.error(`${rel}:${idx + 1} [${rule.name}] len=${v.length} distinct=${distinctCount(v)}`);
      }
    }
  });
}

if (hits > 0) {
  console.error(`\n${hits} real-shaped secret literal(s) in fixtures - replace with obvious test values`);
  process.exit(1);
}
console.log(`fixture secret scan clean (${FILES.length} files)`);
