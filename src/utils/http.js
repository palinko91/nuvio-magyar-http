const tls = require('node:tls');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const net = require('node:net');
const { isProhibitedIp } = require('./safeFetch');
const { UA } = require('./meta');
const { combineSignal } = require('./deadline');
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Custom TLS 1.2/1.3 client with SSL_OP_NO_TICKET and modern browser cipher suite order.
 * Bypasses Cloudflare standard JS/TLS fingerprint blocks on Vercel serverless functions
 * without requiring headless browsers.
 */
function cfRequest(urlStr, options = {}, redirectCount = 4) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 8500
  } = options;

  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolve(null);
    }

    if (parsed.protocol === 'http:') {
      // Phase 11G: manual redirect handling honoring redirectCount
      // (previously undici followed up to 20 hops regardless), with
      // per-hop validation and cross-host credential stripping.
      (async () => {
        let current = urlStr;
        let currentHeaders = { 'User-Agent': UA, ...headers };
        const stripSensitive = (h) => {
          const out = {};
          for (const [k, v] of Object.entries(h)) if (!/^(authorization|cookie|x-forwarded-for|x-real-ip|client-ip|forwarded)$/i.test(k)) out[k] = v;
          return out;
        };
        for (let hop = 0; hop <= redirectCount; hop++) {
          const r = await fetch(current, {
            method,
            headers: currentHeaders,
            body,
            redirect: 'manual',
            signal: combineSignal(options.signal, timeoutMs)
          });
          if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get('location')) {
            try { if (r.body && r.body.cancel) await r.body.cancel(); } catch {}
            if (hop === redirectCount) return resolve(null);
            let next;
            try { next = new URL(r.headers.get('location'), current); } catch { return resolve(null); }
            if (next.username || next.password) return resolve(null);
            const nh = next.hostname.toLowerCase().replace(/^\[|\]$/g, '');
            if (net.isIP(nh) && isProhibitedIp(nh)) return resolve(null);
            let ch = '';
            try { ch = new URL(current).hostname.toLowerCase(); } catch {}
            if (nh !== ch) currentHeaders = stripSensitive(currentHeaders);
            current = next.href;
            continue;
          }
          const clen = parseInt(r.headers.get('content-length') || '', 10);
          if (Number.isFinite(clen) && clen > MAX_BODY_BYTES) return resolve(null);
          let text = '';
          if (r.body && typeof r.body.getReader === 'function') {
            const reader = r.body.getReader();
            const chunks = [];
            let total = 0;
            for (;;) {
              const { done: rd, value } = await reader.read();
              if (rd) break;
              total += value.length;
              if (total > MAX_BODY_BYTES) { try { await reader.cancel(); } catch {} return resolve(null); }
              chunks.push(Buffer.from(value));
            }
            text = Buffer.concat(chunks).toString('utf8');
          } else {
            text = await r.text();
            if (text.length > MAX_BODY_BYTES) return resolve(null);
          }
          return resolve({
            status: r.status,
            text,
            finalUrl: current,
            headers: Object.fromEntries(r.headers.entries())
          });
        }
        return resolve(null);
      })().catch(() => resolve(null));
      return;
    }

    let settled = false;
    let abortListener = null;
    const done = (val) => {
      if (!settled) {
        settled = true;
        // Phase 10 (D3): detach the abort listener on every settle so
        // shared parent signals do not accumulate listeners per hop.
        if (options.signal && abortListener) { try { options.signal.removeEventListener('abort', abortListener); } catch {} abortListener = null; }
        resolve(val);
      }
    };

    const timer = setTimeout(() => {
      try { socket.destroy(); } catch {}
      done(null);
    }, timeoutMs);

    const socket = tls.connect(
      {
        host: parsed.hostname,
        port: parsed.port ? parseInt(parsed.port, 10) : 443,
        servername: parsed.hostname,
        ALPNProtocols: ['http/1.1'],
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.3',
        ciphers: [
          'TLS_AES_128_GCM_SHA256',
          'TLS_AES_256_GCM_SHA384',
          'TLS_CHACHA20_POLY1305_SHA256',
          'ECDHE-ECDSA-AES128-GCM-SHA256',
          'ECDHE-RSA-AES128-GCM-SHA256',
          'ECDHE-ECDSA-AES256-GCM-SHA384',
          'ECDHE-RSA-AES256-GCM-SHA384'
        ].join(':'),
        ecdhCurve: 'X25519:P-256:P-384',
        secureOptions: crypto.constants.SSL_OP_NO_TICKET
      },
      () => {
        const reqPath = (parsed.pathname || '/') + (parsed.search || '');
        const bodyBuf = body ? Buffer.from(body) : null;
        const defaultHeaders = {
          Host: parsed.hostname,
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'hu-HU,hu;q=0.9,en-US;q=0.8,en;q=0.7',
          'Accept-Encoding': 'gzip, deflate',
          Connection: 'close',
          ...headers
        };
        if (bodyBuf) {
          defaultHeaders['Content-Length'] = String(bodyBuf.length);
        }

        const reqLines = [
          `${method} ${reqPath} HTTP/1.1`,
          ...Object.entries(defaultHeaders).map(([k, v]) => `${k}: ${v}`)
        ];
        socket.write(reqLines.join('\r\n') + '\r\n\r\n');
        if (bodyBuf) socket.write(bodyBuf);
      }
    );

    const MAX_CF_BODY_BYTES = MAX_BODY_BYTES;
    if (options.signal) {
      abortListener = () => { clearTimeout(timer); try { socket.destroy(); } catch {} done(null); };
      if (options.signal.aborted) abortListener();
      else options.signal.addEventListener('abort', abortListener, { once: true });
    }
    const chunks = [];
    let totalBytes = 0;
    socket.on('data', (c) => {
      totalBytes += c.length;
      if (totalBytes > MAX_CF_BODY_BYTES) {
        chunks.length = 0;
        clearTimeout(timer);
        try { socket.destroy(); } catch {}
        return done(null);
      }
      chunks.push(c);
    });
    socket.on('end', async () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks);
      chunks.length = 0;
      const sep = raw.indexOf('\r\n\r\n');
      if (sep === -1) return done(null);

      const headerPart = raw.subarray(0, sep).toString('utf8');
      const statusMatch = headerPart.match(/^HTTP\/1\.[01]\s+(\d+)/);
      const status = statusMatch ? parseInt(statusMatch[1], 10) : 0;

      const respHeaders = {};
      const lines = headerPart.split('\r\n').slice(1);
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim().toLowerCase();
          const v = line.slice(idx + 1).trim();
          if (k === 'set-cookie') {
            respHeaders[k] = respHeaders[k] ? `${respHeaders[k]}; ${v.split(';')[0]}` : v.split(';')[0];
          } else {
            respHeaders[k] = v;
          }
        }
      }

      if ([301, 302, 303, 307, 308].includes(status) && redirectCount > 0 && respHeaders.location) {
        let nextParsed;
        try {
          nextParsed = new URL(respHeaders.location, urlStr);
        } catch {
          return done(null);
        }
        // Phase 11G: validate redirect hops — no https downgrade, no
        // credentials, no private literal destinations. Cross-host hops
        // strip Authorization/Cookie/IP-identity headers.
        const nh = nextParsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (nextParsed.protocol !== 'https:' || nextParsed.username || nextParsed.password
          || (net.isIP(nh) && isProhibitedIp(nh))) {
          return done(null);
        }
        let nextOptions = options;
        if (nh !== parsed.hostname.toLowerCase()) {
          const cleanHeaders = {};
          for (const [k, v] of Object.entries(options.headers || {})) {
            if (!/^(authorization|cookie|x-forwarded-for|x-real-ip|client-ip|forwarded)$/i.test(k)) cleanHeaders[k] = v;
          }
          nextOptions = { ...options, headers: cleanHeaders };
        }
        return done(await cfRequest(nextParsed.href, nextOptions, redirectCount - 1));
      }

      let bodyBuf = raw.subarray(sep + 4);
      if (/transfer-encoding:\s*chunked/i.test(headerPart)) {
        const unchunked = [];
        let pos = 0;
        while (pos < bodyBuf.length) {
          const lineEnd = bodyBuf.indexOf('\r\n', pos);
          if (lineEnd === -1) break;
          const sizeHex = bodyBuf.subarray(pos, lineEnd).toString('ascii').trim().split(';')[0];
          const size = parseInt(sizeHex, 16);
          if (isNaN(size) || size === 0) break;
          unchunked.push(bodyBuf.subarray(lineEnd + 2, lineEnd + 2 + size));
          pos = lineEnd + 2 + size + 2;
        }
        bodyBuf = Buffer.concat(unchunked);
      }

      try {
        if (/content-encoding:\s*gzip/i.test(headerPart)) {
          bodyBuf = zlib.gunzipSync(bodyBuf, { maxOutputLength: MAX_BODY_BYTES });
        } else if (/content-encoding:\s*deflate/i.test(headerPart)) {
          bodyBuf = zlib.inflateSync(bodyBuf, { maxOutputLength: MAX_BODY_BYTES });
        }
      } catch { return done(null); }
      // Phase 11G: enforce the cap on the DECOMPRESSED body too
      // (previously gunzip/inflate ran after the raw-byte cap unchecked).
      if (bodyBuf.length > MAX_BODY_BYTES) return done(null);

      done({
        status,
        text: bodyBuf.toString('utf8'),
        finalUrl: urlStr,
        headers: respHeaders
      });
    });

    socket.on('error', () => {
      clearTimeout(timer);
      done(null);
    });
  });
}

module.exports = { cfRequest };
