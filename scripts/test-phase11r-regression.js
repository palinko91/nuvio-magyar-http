#!/usr/bin/env node
// Phase 11R emergency regression — safeFetch POST without
// Content-Length (chunked) breaks strict servers (katalog.estranky.cz
// answers 411; filmvilag search returned zero results after the 11H
// safeFetch migration while pre-11H undici fetch set the length).
// Loopback only: server mimics the 411-on-chunked behavior.
'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { createSafeFetcher, setSafeFetcherForTests } = require('../src/utils/safeFetch');
setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));

let pass = 0, fail = 0;
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}

(async () => {
  const server = http.createServer((req, res) => {
    const te = req.headers['transfer-encoding'] || '';
    const cl = req.headers['content-length'];
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      if (req.method === 'POST' && (te.includes('chunked') || cl == null)) {
        res.writeHead(411, { 'Content-Type': 'text/html' });
        return res.end('<html><title>411 Length Required</title></html>');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`ok cl=${cl} bodylen=${body.length}`);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const { safeFetchText } = require('../src/utils/safeFetch');
  await checkAsync('safeFetch POST sends Content-Length (strict server accepts)', async () => {
    const body = 'uid=1504382&key=test';
    const r = await safeFetchText(`${base}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body, timeoutMs: 4000, maxBytes: 1024 * 1024
    });
    assert.strictEqual(r.status, 200);
    const t = await r.text();
    assert.ok(t.includes(`cl=${body.length}`), t);
    assert.ok(t.includes(`bodylen=${body.length}`), t);
  });
  await checkAsync('safeFetch POST with caller-set Content-Length is not duplicated/corrupted', async () => {
    const body = 'a=1&b=2';
    const r = await safeFetchText(`${base}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(body.length) },
      body, timeoutMs: 4000, maxBytes: 1024 * 1024
    });
    assert.strictEqual(r.status, 200);
    assert.ok((await r.text()).includes(`bodylen=${body.length}`));
  });
  await checkAsync('httpRequest POST sends Content-Length (Vidara-class APIs)', async () => {
    const { httpRequest } = require('../src/utils/netmozi_hosters');
    const res = await httpRequest(`${base}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filecode: 'abc123' }),
      allowLoopbackHttp: true,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }]
    });
    assert.strictEqual(res.status, 200, `status=${res.status} body=${String(res.body).slice(0, 60)}`);
    assert.ok(String(res.body).includes('bodylen=21'), res.body);
  });

  server.close();
  console.log(`\nphase11r-regression: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
