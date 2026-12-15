const tls = require('node:tls');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const net = require('node:net');
const { isProhibitedIp, resolveValidated, isLoopbackHost, isCertificateError, orderValidatedAddresses, isRetryablePreResponseError } = require('./safeFetch');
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

    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      // Phase 11G: manual redirect handling honoring redirectCount
      // (previously undici followed up to 20 hops regardless), with
      // per-hop validation and cross-host credential stripping.
      // Phase 11H (Agent B): the http: branch is now DNS-pinned via
      // http.request to a validated IP (Host header preserved), instead
      // of undici fetch re-resolving per hop. Any-port and verbatim
      // body-resend redirect semantics are preserved; an https upgrade
      // hop delegates to the fingerprinted tls.connect path below.
      // Test-only seam: options.allowLoopbackHttp / options.dnsLookup.
      if (parsed.protocol === 'https:') {
        // fall through to the pinned tls.connect path below
      } else {
      (async () => {
        const httpLib = require('node:http');
        let current = urlStr;
        let currentHeaders = { 'User-Agent': UA === undefined ? 'undefined' : UA, ...headers };
        const stripSensitive = (h) => {
          const out = {};
          for (const [k, v] of Object.entries(h)) if (!/^(authorization|cookie|x-forwarded-for|x-real-ip|client-ip|forwarded|host)$/i.test(k)) out[k] = v;
          return out;
        };
        const pinOpts = { dnsLookup: options.dnsLookup, allowLoopbackHttp: options.allowLoopbackHttp === true };
        for (let hop = 0; hop <= redirectCount; hop++) {
          let cu;
          try { cu = new URL(current); } catch { return resolve(null); }
          if (cu.username || cu.password) return resolve(null);
          if (cu.protocol === 'https:') {
            // Upgrade hop: fingerprinted TLS path (recurse).
            return resolve(await cfRequest(current, { ...options, headers: currentHeaders }, redirectCount - hop));
          }
          if (cu.protocol !== 'http:') return resolve(null);
          const chost = cu.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
          if (net.isIP(chost) && isProhibitedIp(chost) && !(options.allowLoopbackHttp === true && hop === 0 && isLoopbackHost(chost))) return resolve(null);
          let addrs;
          try {
            addrs = await resolveValidated(chost, { signal: combineSignal(options.signal, timeoutMs), ...pinOpts });
          } catch { return resolve(null); }
          // Phase 11J: ordered fallback over ALL validated addresses
          // (was first-address-only). Retry policy mirrors safeFetch:
          // only pre-response errors, POST only connect-phase codes —
          // a request that may have been delivered is never resent.
          const port = cu.port ? parseInt(cu.port, 10) : 80;
          const hostHeader = cu.port ? `${cu.hostname}:${cu.port}` : cu.hostname;
          let result = null;
          for (const cand of orderValidatedAddresses(addrs)) {
            if (options.signal && options.signal.aborted) return resolve(null);
            const attempt = await new Promise((res2) => {
              let gotResponse = false;
              let settledA = false;
              const finish = (v) => { if (!settledA) { settledA = true; res2(v); } };
              const req = httpLib.request({
                hostname: cand.address, family: cand.family, port,
                path: cu.pathname + cu.search, method,
                headers: { ...currentHeaders, Host: hostHeader },
                timeout: timeoutMs,
              }, (r) => {
                gotResponse = true;
                const chunks = [];
                let total = 0;
                r.on('data', (d) => {
                  total += d.length;
                  if (total > MAX_BODY_BYTES) { try { req.destroy(); } catch {} finish({ oversize: true }); return; }
                  chunks.push(d);
                });
                r.on('end', () => finish({ status: r.statusCode, headers: r.headers, buf: Buffer.concat(chunks) }));
                r.on('error', () => finish({ fatal: true }));
              });
              req.on('timeout', () => {
                try { req.destroy(); } catch {}
                const e = new Error('request timeout'); e.code = 'ETIMEDOUT'; e.attemptTimeout = true;
                finish(gotResponse ? { fatal: true } : { err: e });
              });
              req.on('error', (e) => finish(gotResponse ? { fatal: true } : { err: e }));
              if (body) req.write(body);
              req.end();
            });
            if (attempt && (attempt.status !== undefined || attempt.oversize)) { result = attempt; break; }
            if (!attempt || attempt.fatal) return resolve(null);
            if (!isRetryablePreResponseError(attempt.err, String(method).toUpperCase())) return resolve(null);
          }
          if (!result || result.oversize) return resolve(null);
          const loc = result.headers.location;
          if ([301, 302, 303, 307, 308].includes(result.status) && loc) {
            if (hop === redirectCount) return resolve(null);
            let next;
            try { next = new URL(loc, current); } catch { return resolve(null); }
            if (next.username || next.password) return resolve(null);
            const nh = next.hostname.toLowerCase().replace(/^\[|\]$/g, '');
            if (net.isIP(nh) && isProhibitedIp(nh)) return resolve(null);
            if (nh !== chost) currentHeaders = stripSensitive(currentHeaders);
            current = next.href;
            continue;
          }
          let bodyBuf = result.buf;
          const enc = String(result.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc.includes('gzip')) bodyBuf = zlib.gunzipSync(bodyBuf, { maxOutputLength: MAX_BODY_BYTES });
            else if (enc.includes('deflate')) bodyBuf = zlib.inflateSync(bodyBuf, { maxOutputLength: MAX_BODY_BYTES });
          } catch { return resolve(null); }
          if (bodyBuf.length > MAX_BODY_BYTES) return resolve(null);
          return resolve({
            status: result.status,
            text: bodyBuf.toString('utf8'),
            finalUrl: current,
            headers: result.headers
          });
        }
        return resolve(null);
      })().catch(() => resolve(null));
      return;
      }
    }

    // Phase 11H: DNS-pin the TLS connection in place (Agent B verdict:
    // migrate). The hostname is resolved once, every answer validated,
    // and tls.connect dials the validated IP while `servername` keeps
    // the original hostname — ClientHello (ciphers/ALPN/curves/SNI) is
    // byte-identical, so the Cloudflare fingerprint bypass is preserved.
    // Fail closed (resolve null) on any prohibited/mixed DNS answer.
    // Test-only seams: options.dnsLookup / options.allowLoopbackHttp.
    (async () => {
    let validatedAddrs;
    {
      const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (parsed.username || parsed.password) return resolve(null);
      if (net.isIP(h) && isProhibitedIp(h) && !(options.allowLoopbackHttp === true && isLoopbackHost(h))) return resolve(null);
      let addrs;
      try {
        addrs = await resolveValidated(h, {
          signal: options.signal || null,
          dnsLookup: options.dnsLookup,
          allowLoopbackHttp: options.allowLoopbackHttp === true,
        });
      } catch { return resolve(null); }
      validatedAddrs = addrs;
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

    // Phase 11H fallback (same rationale as netmoziTlsRequest): try
    // validated addresses in order (IPv4 first) so a stalling first
    // route falls through instead of burning the whole request timeout.
    // Every attempt uses the identical fingerprinted ClientHello.
    const writeRequest = (socket) => {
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
    };
    const connectOnce = (ip) => new Promise((resC, rejC) => {
      let settledC = false;
      let attemptTimer = null;
      const s = tls.connect(
        {
          host: ip,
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
          secureOptions: crypto.constants.SSL_OP_NO_TICKET,
          // Phase 11J: verification was already the implicit Node
          // default here; make it explicit. Post-handshake only — the
          // ClientHello above is unchanged. options.ca is a test seam
          // (offline fixtures); production passes none.
          rejectUnauthorized: true,
          ca: options.ca
        },
        () => {
          if (settledC) return;
          settledC = true;
          if (attemptTimer) clearTimeout(attemptTimer);
          s.removeListener('error', fail);
          writeRequest(s);
          resC(s);
        }
      );
      const fail = (e) => {
        if (settledC) return;
        settledC = true;
        if (attemptTimer) clearTimeout(attemptTimer);
        try { s.destroy(); } catch {}
        // Phase 11J: preserve the underlying error (code/message) so
        // the attempt loop can fail fast on certificate errors.
        const err = new Error('cfRequest connect failed');
        if (e) { err.cause = e; if (e.code) err.code = e.code; if (e.message) err.causeMessage = e.message; }
        rejC(err);
      };
      s.once('error', fail);
      attemptTimer = setTimeout(() => fail(new Error('cfRequest connect timeout')), Math.min(3000, timeoutMs));
      if (attemptTimer.unref) attemptTimer.unref();
    });
    let socket = null;
    const orderedAddrs = orderValidatedAddresses(validatedAddrs);
    for (const cand of orderedAddrs) {
      try { socket = await connectOnce(cand.address); break; }
      catch (e) {
        // Phase 11J: certificate failures are authentication failures —
        // fail fast instead of retrying the next address (mirrors
        // safeFetch). Never retry with weaker verification.
        if (isCertificateError(e) || isCertificateError(e && e.cause)) break;
        /* other connect errors: try next validated address */
      }
      if (options.signal && options.signal.aborted) break;
    }
    if (!socket) return resolve(null);

    const timer = setTimeout(() => {
      try { socket.destroy(); } catch {}
      done(null);
    }, timeoutMs);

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
    })().catch(() => resolve(null));
  });
}

module.exports = { cfRequest };
