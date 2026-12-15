'use strict';
/**
 * Phase 11H: static player-analysis pipeline (discovery only).
 *
 * Harvests media/player candidates from a page WITHOUT executing any
 * JavaScript and WITHOUT fetching anything: tag-aware attributes,
 * generic data-* values, JSON script blocks, player-config literals,
 * and bounded static decode layers (Dean-Edwards packer via the shared
 * unpackPackerAll, literal string-concat folding, \u/\x unescaping,
 * and trial base64/base64url/hex decoding of long string literals).
 * A decoded value becomes a candidate only if it parses as an http(s)
 * URL or JSON/text containing one — garbage decodes stay garbage and
 * are classified unknown, never promoted.
 *
 * Every candidate is classified/redacted through the existing
 * registries (analyze.classifyLink + canonical.redactUrl) and carries
 * provenance {via, depth}. Evidence levels stay separate: a candidate
 * here is "link discovered" only — reachable/parsed/validated/HU/LG
 * require the media.js stages and are never implied by this module.
 * Production extractors do not import this file.
 */
const { classifyLink, extractRawLinks } = require('./analyze');
const { redactUrl, canonicalUrl } = require('./canonical');
const { unpackPackerAll } = require('../utils/crypto_decoders');

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_LAYER_BYTES = 1024 * 1024;
const MAX_DEPTH = 2;
const MAX_LAYERS = 8;
const MAX_CANDIDATES = 100;

function absUrl(v, baseUrl) {
  const s = String(v || '').trim();
  if (!s || s.startsWith('#') || /^javascript:|^mailto:|^data:/i.test(s)) return null;
  try {
    const u = new URL(s, baseUrl);
    return /^https?:/.test(u.href) ? u.href : null;
  } catch { return null; }
}

function urlsInText(text, baseUrl) {
  const out = [];
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s"'<>\\)]+/gi)) {
    const a = absUrl(m[0], baseUrl);
    if (a) out.push(a);
  }
  return out;
}

function walkJsonStrings(node, fn, depth = 0) {
  if (depth > 8 || node === null || node === undefined) return;
  if (typeof node === 'string') { fn(node); return; }
  if (Array.isArray(node)) { for (const x of node) walkJsonStrings(x, fn, depth + 1); return; }
  if (typeof node === 'object') { for (const v of Object.values(node)) walkJsonStrings(v, fn, depth + 1); }
}

function looksUrlish(v) {
  const s = String(v || '').trim();
  return /^(https?:)?\/\//i.test(s) || s.startsWith('/') || /\.[a-z0-9]{2,5}(?:[?#]|$)/i.test(s);
}

function harvestLayer(text, baseUrl, via, depth, add) {
  const body = String(text || '');
  const layerVia = (base) => (via === 'html' ? base : `${via}:${base}`);
  // Tag-aware <video>/<source>/<track> FIRST (provenance wins dedupe over
  // the generic attr harvest below).
  for (const m of body.matchAll(/<(video|source|track)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
    const a = absUrl(m[2], baseUrl);
    if (a) add(a, layerVia(`tag-${m[1].toLowerCase()}`), depth);
  }
  // Existing generic harvest (iframe/attr/inline-media/player-config).
  for (const l of extractRawLinks(body, baseUrl)) {
    add(l.url, layerVia(l.kind), depth);
  }
  // Generic data-* URL carriers (values may be JSON, e.g. data-setup).
  // Only URL-shaped values count directly; JSON values are URL-scanned.
  for (const m of body.matchAll(/\bdata-(?:src|setup|file|stream|hls|m3u8|mpd|player|embed|url|link|href|video|source)\s*=\s*["']([^"']+)["']/gi)) {
    const v = m[1];
    if (looksUrlish(v)) {
      const a = absUrl(v, baseUrl);
      if (a) add(a, layerVia('data-attr'), depth);
    }
    for (const u2 of urlsInText(v, baseUrl)) add(u2, layerVia('data-attr-json'), depth);
  }
  // JSON script blocks (application/json, ld+json, __NEXT_DATA__ shapes).
  for (const m of body.matchAll(/<script\b[^>]*type\s*=\s*["']application\/(?:json|ld\+json)["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = m[1].trim();
    try {
      const parsed = JSON.parse(raw);
      walkJsonStrings(parsed, (s) => {
        if (looksUrlish(s)) {
          const a = absUrl(s, baseUrl);
          if (a) add(a, layerVia('json-script'), depth);
        }
        for (const u2 of urlsInText(s, baseUrl)) add(u2, layerVia('json-script'), depth);
      });
    } catch {
      for (const u2 of urlsInText(raw, baseUrl)) add(u2, layerVia('json-script-raw'), depth);
    }
  }
  // Inline quoted media URLs anywhere (scripts/text), pathname-ext only.
  for (const u2 of body.matchAll(/["'`](https?:\/\/[^"'`\s]+\.(?:m3u8|mp4|mpd)(?:\?[^"'`\s]*)?)["'`]/gi)) {
    const a = absUrl(u2[1], baseUrl);
    if (a) add(a, layerVia('inline-media'), depth);
  }
  // Plain absolute URLs anywhere (decoded layers are often bare text).
  for (const u2 of urlsInText(body, baseUrl)) add(u2, layerVia('plain-url'), depth);
}

function foldConcat(text) {
  let out = String(text || '');
  for (let i = 0; i < 10; i++) {
    const next = out.replace(/(['"])((?:(?!\1)[\s\S])*?)\1\s*\+\s*(['"])((?:(?!\3)[\s\S])*?)\3/g,
      (m, q1, a, q2, b) => (a + b).includes('/') || (a + b).includes('.') ? `'${a + b}'` : m);
    if (next === out) break;
    out = next;
  }
  return out;
}

function unescapeStatic(text) {
  return String(text || '')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function looksUsefulDecoded(s) {
  if (!s || s.length < 8) return false;
  if (/^https?:\/\//.test(s.trim())) return true;
  if (s.includes('{') && /https?:\/\//.test(s)) return true;
  return /\.m3u8|\.mpd|\.mp4/.test(s) && /https?:\/\//.test(s);
}

function decodeLayers(text) {
  const layers = [];
  const body = String(text || '').slice(0, MAX_LAYER_BYTES);
  // Literal concat folding (quoted literal + quoted literal only).
  const folded = foldConcat(body);
  if (folded !== body) layers.push({ text: folded, via: 'concat-fold' });
  // \uXXXX / \xXX unescaping copy.
  const unesc = unescapeStatic(body);
  if (unesc !== body && /https?:\/\//.test(unesc)) layers.push({ text: unesc, via: 'unicode-unescape' });
  // Dean-Edwards packed blocks (shared static unpacker, never eval).
  try {
    for (const p of unpackPackerAll(body)) {
      if (p && p.length <= MAX_LAYER_BYTES) layers.push({ text: p, via: 'packer' });
    }
  } catch {}
  // Trial-decode long string literals: base64/base64url, then hex.
  const literals = new Set();
  for (const m of body.matchAll(/["'`]([A-Za-z0-9+/=_-]{24,})["'`]/g)) literals.add(m[1]);
  for (const m of body.matchAll(/["'`]([0-9a-fA-F]{40,})["'`]/g)) literals.add('hex:' + m[1]);
  for (const lit of literals) {
    if (layers.length >= MAX_LAYERS) break;
    let decoded = null;
    if (lit.startsWith('hex:')) {
      const hex = lit.slice(4);
      if (hex.length % 2 === 0) {
        try { decoded = Buffer.from(hex, 'hex').toString('utf8'); } catch {}
      }
    } else {
      try { decoded = Buffer.from(lit.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch {}
    }
    if (decoded && looksUsefulDecoded(decoded)) layers.push({ text: decoded.slice(0, MAX_LAYER_BYTES), via: 'trial-decode' });
  }
  return layers.slice(0, MAX_LAYERS);
}

function apiHintsFromText(text) {
  const hints = [];
  const body = String(text || '');
  for (const m of body.matchAll(/(?:fetch\s*\(|\.ajax\s*\(|axios\.(?:get|post)\s*\()\s*["'`](https?:\/\/[^"'`]+)["'`]/g)) {
    hints.push(m[1]);
  }
  return [...new Set(hints)].slice(0, 20);
}

function analyzePlayerDeep(html, pageUrl) {
  const input = String(html || '').slice(0, MAX_INPUT_BYTES);
  const byCanon = new Map();
  const add = (url, via, depth) => {
    const canon = canonicalUrl(url) || url;
    if (!byCanon.has(canon)) byCanon.set(canon, { url, via, depth });
  };
  let layerCount = 0;
  const queue = [{ text: input, via: 'html', depth: 0 }];
  const decodeVias = [];
  while (queue.length && layerCount < MAX_LAYERS) {
    const layer = queue.shift();
    layerCount++;
    harvestLayer(layer.text, pageUrl, layer.via, layer.depth, add);
    if (layer.depth < MAX_DEPTH) {
      for (const dl of decodeLayers(layer.text)) {
        decodeVias.push(dl.via);
        queue.push({ text: dl.text, via: dl.via, depth: layer.depth + 1 });
      }
    }
  }
  const candidates = [...byCanon.values()].slice(0, MAX_CANDIDATES * 4).map(c => {
    const cls = classifyLink(c.url, pageUrl, {});
    return {
      url: redactUrl(c.url),
      kind: cls.kind,
      hosterId: cls.hosterId,
      via: c.via,
      depth: c.depth,
      legitimacy: cls.score.legitimacy,
      risk: cls.score.risk,
      signals: cls.score.signals.filter(s => s.axis === 'risk').map(s => s.id),
      // Safe to inspect automatically = classified hoster/media AND not
      // risk-demoted. Inspection itself is a separate safeFetch-gated step.
      safeToInspect: cls.kind === 'hoster' || cls.kind === 'media-endpoint',
      reason: cls.reason,
    };
  }).sort((a, b) => (b.legitimacy - a.legitimacy) || (a.risk - b.risk)).slice(0, MAX_CANDIDATES);

  return {
    url: redactUrl(pageUrl),
    candidates,
    apiHints: apiHintsFromText(input).map(u => redactUrl(u)),
    stats: {
      layersProcessed: layerCount,
      decodeLayersApplied: [...new Set(decodeVias)],
      candidatesFound: byCanon.size,
      candidatesReturned: candidates.length,
    },
    note: 'Static candidates only (link discovered). Reachable/parsed/validated/HU/LG evidence requires media.js stages; no page JavaScript was executed and no external JS was fetched.',
  };
}

module.exports = { analyzePlayerDeep, harvestLayer, decodeLayers, foldConcat, unescapeStatic, apiHintsFromText };
