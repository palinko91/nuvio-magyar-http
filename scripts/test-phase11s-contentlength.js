#!/usr/bin/env node
// Phase 11S — adversarial Content-Length review for the 11R fix.
// Loopback only. Server records ACTUAL wire headers/body bytes and
// mimics strict-server behavior (411 on chunked POST).
'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { createSafeFetcher, setSafeFetcherForTests, safeFetchText } = require('../src/utils/safeFetch');
setSafeFetcherForTests(createSafeFetcher({ defaults: { allowLoopbackHttp: true } }));

let pass = 0, fail = 0;
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.log(`FAIL - ${name}: ${e.message}`); }
}

const seen = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', d => chunks.push(d));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    seen.push({ method: req.method, url: req.url, cl: req.headers['content-length'], te: req.headers['transfer-encoding'], body });
    if (req.url === '/redir') {
      res.writeHead(307, { Location: '/target' });
      return res.end();
    }
    if (req.method === 'POST' && (String(req.headers['transfer-encoding'] || '').includes('chunked') || req.headers['content-length'] == null)) {
      res.writeHead(411, { 'Content-Type': 'text/plain' });
      return res.end('Length Required');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
});

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const last = () => seen[seen.length - 1];

  await checkAsync('ASCII POST: CL == byte length, body intact', async () => {
    seen.length = 0;
    const body = 'uid=1504382&key=test';
    const r = await safeFetchText(`${base}/s`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, timeoutMs: 4000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(last().cl, String(Buffer.byteLength(body)));
    assert.strictEqual(last().body.toString(), body);
  });
  await checkAsync('multibyte UTF-8 POST: CL is BYTES not chars', async () => {
    seen.length = 0;
    const body = 'key=árvíztűrő tükörfúrógép';
    assert.ok(Buffer.byteLength(body) > body.length);
    const r = await safeFetchText(`${base}/s`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' }, body, timeoutMs: 4000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(last().cl, String(Buffer.byteLength(body)));
    assert.strictEqual(last().body.toString('utf8'), body);
  });
  await checkAsync('Buffer POST body: CL == buffer length, bytes intact', async () => {
    seen.length = 0;
    const body = Buffer.from([0, 1, 2, 250, 251, 252, 10]);
    const r = await safeFetchText(`${base}/s`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body, timeoutMs: 4000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(last().cl, '7');
    assert.deepStrictEqual(last().body, body);
  });
  await checkAsync('caller-supplied CORRECT Content-Length preserved (no duplication)', async () => {
    seen.length = 0;
    const body = 'a=1&b=22';
    const r = await safeFetchText(`${base}/s`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'content-length': String(body.length) }, body, timeoutMs: 4000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(last().cl, String(body.length));
    assert.strictEqual(last().body.toString(), body);
  });
  await checkAsync('caller-supplied WRONG Content-Length corrected (no hang/corruption)', async () => {
    seen.length = 0;
    const body = 'a=1';
    const r = await safeFetchText(`${base}/s`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': '999' }, body, timeoutMs: 4000 });
    assert.strictEqual(r.status, 200, `status=${r.status}`);
    assert.strictEqual(last().cl, String(body.length), `wire CL=${last().cl}`);
    assert.strictEqual(last().body.toString(), body);
  });
  await checkAsync('GET without body: no Content-Length added', async () => {
    seen.length = 0;
    const r = await safeFetchText(`${base}/s`, { timeoutMs: 4000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(last().cl, undefined);
    assert.strictEqual(last().body.length, 0);
  });
  await checkAsync('HEAD without body: no Content-Length added', async () => {
    seen.length = 0;
    const r = await safeFetchText(`${base}/s`, { method: 'HEAD', timeoutMs: 4000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(last().cl, undefined);
  });
  await checkAsync('empty-string POST body: CL 0, strict server accepts', async () => {
    seen.length = 0;
    const r = await safeFetchText(`${base}/s`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '', timeoutMs: 4000 });
    assert.strictEqual(r.status, 200, `status=${r.status}`);
    assert.strictEqual(last().cl, '0');
  });
  await checkAsync('empty Buffer POST body: CL 0', async () => {
    seen.length = 0;
    const r = await safeFetchText(`${base}/s`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(0), timeoutMs: 4000 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(last().cl, '0');
  });
  await checkAsync('307 redirect POST: body + correct CL survive hop', async () => {
    seen.length = 0;
    const body = 'redir=body&x=ár';
    const r = await safeFetchText(`${base}/redir`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, timeoutMs: 4000 });
    assert.strictEqual(r.status, 200, `status=${r.status}`);
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(last().url, '/target');
    assert.strictEqual(last().cl, String(Buffer.byteLength(body)));
    assert.strictEqual(last().body.toString('utf8'), body);
  });
  await checkAsync('httpRequest: multibyte POST CL bytes + wrong caller CL corrected', async () => {
    const { httpRequest } = require('../src/utils/netmozi_hosters');
    seen.length = 0;
    const body = JSON.stringify({ filecode: 'árvíz123' });
    const res = await httpRequest(`${base}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '999' },
      body, allowLoopbackHttp: true,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }]
    });
    assert.strictEqual(res.status, 200, `status=${res.status}`);
    assert.strictEqual(last().cl, String(Buffer.byteLength(body)), `wire CL=${last().cl}`);
    assert.strictEqual(last().body.toString('utf8'), body);
  });

  server.close();
  console.log(`\nphase11s-contentlength: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
