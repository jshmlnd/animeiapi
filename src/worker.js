/**
 * animeiAPI – Cloudflare Worker (100% Client-side)
 * =====================================================================
 * This Worker is a CORS proxy only. ALL data fetching happens in the
 * browser (residential IP). The Worker just adds CORS headers.
 *
 * Endpoints:
 *   GET /proxy?url=                → CORS proxy for any URL
 *   GET /hls/:encodedUrl           → m3u8 playlist/segment proxy (referer fix)
 *   GET /api/proxy/m3u8?url=       → HLS playlist proxy. Rewrites every
 *                                    segment/playlist/key URI into /api/proxy/ts
 *                                    links carrying an encrypted `token`.
 *   GET /api/proxy/ts?token=       → HLS segment proxy (decrypts the token).
 *   GET /episodes/:id              → episode list via Miruro secure pipe
 *                                    (direct first, FlareSolverr fallback).
 *   GET /watch/:provider/:anilistId/:category/:slug
 *                                  → fresh stream sources for one episode
 *                                    (alias: /api/stream/…). Each source gets a
 *                                    `proxyUrl` pre-routed through /api/proxy/m3u8.
 *   GET /tryembed/:anilistId/:episode/:audio?
 *                                  → stream sources from TryEmbed (anixx edges),
 *                                    or a PoW challenge the client solves and
 *                                    resends as ?pow=&state= (see FRONTEND.md).
 *   GET /health
 *   GET /
 *
 * Secrets (optional):
 *   PROXY_TOKEN_SECRET – HMAC/AES key material for proxy tokens. If unset a
 *                        built-in default is used (fine for dev; set a random
 *                        value in production so tokens can't be forged).
 *   HLS_REFERER        – Referer sent to HLS hosts (default: miruro.tv).
 *   HLS_ORIGIN         – override self-origin used in /hls rewrites.
 *   SOURCE_URL         – comma-separated Miruro mirrors (defaults to MIRRORS).
 *   FLARESOLVERR_URL   – FlareSolverr instance used when the direct secure-pipe
 *                        request is Cloudflare-blocked. Without it, blocked
 *                        mirrors fail with { success:false, blocked:true }.
 *   FLARESOLVERR_TIMEOUT – FlareSolverr maxTimeout ms (default 60000).
 *   FLARESOLVERR_ALWAYS – "1" skips the direct pipe and always uses FlareSolverr.
 *   CACHE              – optional KV namespace used to cache pipe responses.
 */

// Shared with the Express server: TryEmbed player + anixx.cloud stream edges.
import { tryembedStreams, tryembedChallenge, tryembedFinish, originFor } from '../tryembed.js';

const MIRRORS = [
  'https://www.miruro.tv',
  'https://www.miruro.ru',
  'https://www.miruro.bz',
  'https://www.miruro.to',
];

const ANILIST_URL = 'https://graphql.anilist.co';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Referer/Origin candidates tried in order against HLS hosts. The first entry
// is the mirror the stream came from; the rest cover common CDNs that host
// segments for these providers. An empty string means "no referer at all".
const HLS_REFERERS = [
  'https://tryembed.us.cc', // anixx edges
  'https://tryembed.site',
  'https://www.miruro.tv',
  'https://rapid-cloud.co',
  'https://megaplay.buzz',
  '',
];

// Browser-like headers for Miruro's /api/secure/pipe. Cloudflare scores
// requests without these as bots, so include the full client-hint set.
const PIPE_HEADERS = {
  Referer: 'https://www.miruro.tv/',
  Origin: 'https://www.miruro.tv',
  Accept: '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
};

const DEFAULT_TOKEN_SECRET = 'animeiapi-proxy-token-v1';
const CACHE_TTL = 300;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

// ── CORS helper (echo Origin so credentialed clients also work) ───────
function corsHeadersFor(request) {
  const origin = request.headers.get('origin');
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,POST,OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function b64EncodeUrl(str) {
  return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64DecodeUrl(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  return decodeURIComponent(escape(atob(b64)));
}

// ── Proxy token sealing (AES-GCM, url-safe base64) ────────────────────
function b64urlEncodeBytes(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecodeToBytes(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function getProxyKey(env) {
  const secret = env.PROXY_TOKEN_SECRET || DEFAULT_TOKEN_SECRET;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function sealToken(urlStr, env) {
  const key = await getProxyKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(urlStr)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64urlEncodeBytes(out);
}

async function openToken(token, env) {
  const key = await getProxyKey(env);
  const data = b64urlDecodeToBytes(String(token || ''));
  if (data.length <= 12) throw Object.assign(new Error('token too short'), { status: 400 });
  const iv = data.slice(0, 12);
  const ct = data.slice(12);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new TextDecoder().decode(pt);
}

// ── Generic CORS proxy ────────────────────────────────────────────────
async function proxyFetch(targetUrl, request) {
  let target;
  try {
    target = new URL(targetUrl);
  } catch {
    throw Object.assign(new Error('invalid proxy url'), { status: 400 });
  }

  const headers = {};
  const passthrough = ['range', 'accept', 'accept-language', 'content-type'];
  for (const h of passthrough) {
    const v = request.headers.get(h);
    if (v) headers[h] = v;
  }
  headers['User-Agent'] = UA;

  const init = { headers, redirect: 'follow' };
  if (request.method === 'POST') {
    init.method = 'POST';
    init.body = await request.text();
  }

  const res = await fetch(target.toString(), init);
  const body = await res.arrayBuffer();

  const respHeaders = {
    'content-type': res.headers.get('content-type') || 'application/octet-stream',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS',
    'access-control-allow-headers': '*',
    'cache-control': 'public, max-age=300',
  };

  return new Response(body, { status: res.status, headers: respHeaders });
}

// ── KV cache (optional CACHE binding) ────────────────────────────────
async function cacheGet(env, key) {
  if (!env.CACHE) return null;
  try {
    return await env.CACHE.get(key, 'json');
  } catch {
    return null;
  }
}

async function cachePut(env, key, value, ttl = CACHE_TTL) {
  if (!env.CACHE) return;
  try {
    await env.CACHE.put(key, JSON.stringify(value), { expirationTtl: ttl });
  } catch {
    /* cache failures must never break a request */
  }
}

// ── Miruro secure pipe (stream resolution) ────────────────────────────
// Responses are base64url(gzip(JSON)); DecompressionStream is available in
// the Workers runtime for the gunzip step.
async function gunzip(buf) {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

function encodePipeRequest(payload) {
  return b64EncodeUrl(JSON.stringify(payload));
}

async function decodePipeResponse(encoded) {
  const buf = b64urlDecodeToBytes(String(encoded || '').trim());
  const raw = await gunzip(buf);
  return JSON.parse(new TextDecoder().decode(raw));
}

// Mirrors tried in rotation, honoring an optional SOURCE_URL override.
function mirrorBases(env) {
  const configured = env.SOURCE_URL
    ? String(env.SOURCE_URL)
        .split(',')
        .map((s) => s.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    : [...MIRRORS];
  const idx = Math.floor(Date.now() / 1e3) % configured.length;
  const first = configured[idx % configured.length];
  return [first, ...configured.filter((u) => u !== first)];
}

function streamProxyOrigin(env, request) {
  const url = new URL(request.url);
  return `${(env.HLS_ORIGIN || url.origin).replace(/\/+$/, '')}`;
}

async function mirrorPipe(base, payload) {
  const pipeUrl = `${base}/api/secure/pipe?e=${encodePipeRequest(payload)}`;
  let res;
  try {
    res = await fetch(pipeUrl, { headers: PIPE_HEADERS, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    const e = new Error(`pipe transport error: ${err.message}`);
    e.status = 504;
    throw e;
  }
  if (res.status >= 400) {
    const err = new Error(`HTTP ${res.status} from secure pipe (Cloudflare?)`);
    err.status = res.status;
    err.isBlocked = res.status === 403 || res.status === 503 || res.status === 429;
    throw err;
  }
  try {
    return await decodePipeResponse(await res.text());
  } catch {
    // 200 but not base64-gzip JSON → almost certainly a challenge page.
    const err = new Error('unexpected pipe response (Cloudflare challenge page?)');
    err.status = 502;
    err.isBlocked = true;
    throw err;
  }
}

// FlareSolverr tunnel: a real browser solves the Cloudflare challenge and
// hands back the rendered response body.
let fsCooldownUntil = 0; // per-isolate: don't hammer a dead FlareSolverr
const FS_COOLDOWN_MS = 60_000;

function fsAvailable(env) {
  return Boolean(env.FLARESOLVERR_URL) && Date.now() > fsCooldownUntil;
}

async function pipeViaFlareSolverr(env, base, payload) {
  if (!env.FLARESOLVERR_URL) {
    const err = new Error(
      'Stream sources are Cloudflare-blocked and no FlareSolverr is configured. Set the FLARESOLVERR_URL secret (see README).',
    );
    err.status = 502;
    err.isBlocked = false; // fail fast with the clear reason, not a per-mirror 403
    throw err;
  }
  const fsUrl = String(env.FLARESOLVERR_URL).replace(/\/+$/, '');
  const pipeUrl = `${base}/api/secure/pipe?e=${encodePipeRequest(payload)}`;
  let body;
  try {
    const res = await fetch(`${fsUrl}/v1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cmd: 'request.get',
        url: pipeUrl,
        maxTimeout: Number(env.FLARESOLVERR_TIMEOUT || 60000),
      }),
      signal: AbortSignal.timeout(Number(env.FLARESOLVERR_TIMEOUT || 60000) + 10000),
    });
    body = await res.json();
  } catch (err) {
    // Transport-level failure (tunnel down, 522, timeout). Back off briefly so
    // a burst of requests doesn't retry a dead FlareSolverr on every mirror,
    // and surface the real cause instead of a generic per-mirror 403.
    fsCooldownUntil = Date.now() + FS_COOLDOWN_MS;
    const e = new Error(`FlareSolverr unreachable (${fsUrl}): ${err.message}`);
    e.status = 502;
    e.isBlocked = false; // not a per-mirror problem → stop rotating
    throw e;
  }
  if (body.status !== 'ok' || !body.solution) {
    const msg = body.message || 'no solution';
    const err = new Error(`FlareSolverr: ${msg}`);
    err.status = 502;
    if (/block|challenge|banned|captcha|forbidden/i.test(msg)) err.isBlocked = true;
    throw err;
  }
  const status = body.solution.status;
  if (status && status >= 400) {
    const err = new Error(`FlareSolverr: upstream HTTP ${status}`);
    err.status = status;
    err.isBlocked = true;
    throw err;
  }
  return decodePipeResponse(body.solution.response);
}

// Pipe dispatch: try direct, fall back to FlareSolverr when blocked.
async function pipe(env, base, payload) {
  if (env.FLARESOLVERR_ALWAYS === '1') return pipeViaFlareSolverr(env, base, payload);
  try {
    return await mirrorPipe(base, payload);
  } catch (err) {
    if (err.isBlocked && fsAvailable(env)) return pipeViaFlareSolverr(env, base, payload);
    throw err;
  }
}

// Cross-mirror fallback: keep trying mirrors while failures look like
// per-domain Cloudflare blocks. Non-block errors throw immediately.
async function pipeFirstWorking(env, bases, payload) {
  let lastErr = null;
  for (const base of bases) {
    try {
      return await pipe(env, base, payload);
    } catch (err) {
      if (!err.isBlocked) throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error('pipe: no mirrors configured');
}

const handlers = {
  async episodes({ id }, env, bases) {
    if (!id) throw Object.assign(new Error('episodes requires /episodes/:id'), { status: 400 });
    return pipeFirstWorking(env, bases, {
      path: 'episodes',
      method: 'GET',
      query: { anilistId: Number(id) },
      body: null,
      version: '0.1.0',
    });
  },

  async watch({ provider, anilistId, category, slug }, env, bases, origin) {
    if (!provider || !anilistId || !category || !slug) {
      throw Object.assign(new Error('watch requires /watch/:provider/:anilistId/:category/:slug'), { status: 400 });
    }
    const epData = await pipeFirstWorking(env, bases, {
      path: 'episodes',
      method: 'GET',
      query: { anilistId: Number(anilistId) },
      body: null,
      version: '0.1.0',
    });
    const prov = (epData.providers || {})[provider] || {};
    const list = (prov.episodes || {})[category] || [];
    const target = list.find((ep) => {
      const origId = String(ep.id || '');
      const prefix = origId.includes(':') ? origId.split(':')[0] : origId;
      return `${prefix}-${ep.number}` === slug;
    });
    if (!target) throw Object.assign(new Error(`slug '${slug}' not found for ${provider}/${category}`), { status: 404 });
    const sources = await pipeFirstWorking(env, bases, {
      path: 'sources',
      method: 'GET',
      query: { episodeId: b64EncodeUrl(String(target.id)), provider, category, anilistId: Number(anilistId) },
      body: null,
      version: '0.1.0',
    });
    return withProxyUrls(sources, origin);
  },
};

// Best-effort: attach pre-proxied playback URLs so clients can hand hls.js a
// URL that already routes through this worker's HLS chain.
function withProxyUrls(data, origin) {
  try {
    const list = data && Array.isArray(data.sources) ? data.sources : Array.isArray(data) ? data : null;
    if (!list) return data;
    for (const s of list) {
      if (!s || typeof s.url !== 'string' || !/^https?:/i.test(s.url)) continue;
      s.proxyUrl =
        /m3u8/i.test(s.url) || /hls/i.test(s.quality || '')
          ? `${origin}/api/proxy/m3u8?url=${encodeURIComponent(s.url)}`
          : `${origin}/proxy?url=${encodeURIComponent(s.url)}`;
    }
  } catch {
    /* enrichment is best-effort */
  }
  return data;
}

// Shared JSON/error envelope for the stream-resolution routes.
async function streamJson(env, cors, cacheKey, ttl, fn) {
  const cached = await cacheGet(env, cacheKey);
  if (cached !== null && cached !== undefined) {
    return json({ success: true, cached: true, count: Array.isArray(cached) ? cached.length : 1, data: cached }, 200, cors);
  }
  try {
    const data = await fn();
    await cachePut(env, cacheKey, data, ttl);
    return json({ success: true, cached: false, count: Array.isArray(data) ? data.length : 1, data }, 200, cors);
  } catch (err) {
    const status = err.status && err.status < 500 ? err.status : 502;
    const body = { success: false, error: err.message };
    if (err.isBlocked) body.blocked = true;
    return json(body, status, cors);
  }
}

// ── HLS helpers ───────────────────────────────────────────────────────
// Rewrite m3u8 lines so every playlist/segment/key URI routes back through
// our proxy. Quoted URIs inside tags (e.g. #EXT-X-KEY:URI="...") keep their
// surrounding attributes intact.
function rewriteM3u8(text, baseUrl, proxyBase) {
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (/URI="/i.test(trimmed)) {
          return line.replace(/URI="([^"]+)"/gi, (m, uri) => {
            try {
              return `URI="${proxyBase}${b64EncodeUrl(new URL(uri, baseUrl).toString())}"`;
            } catch {
              return m;
            }
          });
        }
        return line;
      }
      try {
        return proxyBase + b64EncodeUrl(new URL(trimmed, baseUrl).toString());
      } catch {
        return line;
      }
    })
    .join('\n');
}

// Fetch a URL keeping our headers across redirects: workerd drops manually
// set headers like Referer when following a cross-origin redirect, and the
// tryembed /s/ tokens redirect to the anixx edges which require that referer.
async function fetchKeepingHeaders(target, headers, maxHops = 5) {
  let current = new URL(target);
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetch(current.toString(), {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current);
      const origin = originFor(current);
      if (origin) headers = { ...headers, Referer: `${origin}/`, Origin: origin };
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

// Fetch an HLS resource trying several Referer/Origin values. Some segment
// CDNs reject Cloudflare IP ranges unless specific referers are present, so
// we retry on 401/403 with the next candidate instead of failing outright.
async function fetchUpstream(target, request) {
  const headers = { 'User-Agent': UA, Accept: request.headers.get('accept') || '*/*' };
  const range = request.headers.get('range');
  if (range) headers['Range'] = range;

  let lastRes = null;
  let lastErr = null;
  for (const referer of HLS_REFERERS) {
    const h = { ...headers };
    if (referer) {
      h['Referer'] = `${referer}/`;
      h['Origin'] = referer;
    }
    try {
      const res = await fetchKeepingHeaders(target, h);
      if ((res.status === 403 || res.status === 401) && referer !== HLS_REFERERS[HLS_REFERERS.length - 1]) {
        lastRes = res;
        continue; // try next referer
      }
      return res;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastRes) return lastRes;
  throw lastErr || new Error('upstream fetch failed');
}

function proxyResponseHeaders(res, extra = {}) {
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges',
    vary: 'Origin, Range',
    ...extra,
  };
  const cl = res.headers.get('content-length');
  if (cl) headers['content-length'] = cl;
  const cr = res.headers.get('content-range');
  if (cr) headers['content-range'] = cr;
  const ar = res.headers.get('accept-ranges');
  if (ar) headers['accept-ranges'] = ar;
  return headers;
}

// Decode a proxy token. Tokens come in two flavors:
//   1. plaintext base64url of the target URL (no secret needed)
//   2. AES-GCM sealed blob (iv || ciphertext) when sealed with PROXY_TOKEN_SECRET
async function decodeProxyToken(token, env) {
  const t = String(token || '');
  // Try plain base64 first — it only succeeds when the result is a valid URL.
  try {
    const raw = b64DecodeUrl(t);
    if (/^https?:\/\//i.test(raw)) return raw;
  } catch {
    /* fall through to sealed-token path */
  }
  return openToken(t, env);
}

// GET /api/proxy/m3u8?url=<encoded>  (or ?token=<sealed>)
async function handleM3u8(request, env) {
  const cors = corsHeadersFor(request);
  const url = new URL(request.url);
  const selfOrigin = `${(env.HLS_ORIGIN || url.origin).replace(/\/+$/, '')}`;

  let target;
  try {
    const token = url.searchParams.get('token');
    const raw = url.searchParams.get('url') || (await decodeProxyToken(token, env));
    target = new URL(raw);
  } catch (err) {
    return json(
      { success: false, error: 'Invalid m3u8 token or url', details: err.message },
      err.status && err.status < 500 ? err.status : 400,
      cors,
    );
  }

  let res;
  try {
    res = await fetchUpstream(target, request);
  } catch (err) {
    return json({ success: false, error: 'Upstream fetch failed', details: err.message }, 502, cors);
  }
  if (res.status >= 400) {
    return json({ success: false, error: `Upstream m3u8 error: ${res.status}` }, res.status, cors);
  }

  const contentType = res.headers.get('content-type') || '';
  const tsProxyBase = `${selfOrigin}/api/proxy/ts?token=`;

  const buf = await res.arrayBuffer();
  const head = new TextDecoder().decode(buf.slice(0, 2048));
  const isPlaylist =
    contentType.toLowerCase().includes('mpegurl') ||
    contentType.toLowerCase().includes('vnd.apple') ||
    target.pathname.endsWith('.m3u8') ||
    head.startsWith('#EXTM3U');

  if (isPlaylist) {
    const text = new TextDecoder().decode(buf);
    // Never treat non-playlist content (e.g. an HTML 404 page) as a playlist.
    if (!text.startsWith('#EXTM3U')) {
      return json({ success: false, error: 'Upstream did not return an m3u8 playlist' }, 502, cors);
    }
    const rewritten = rewriteM3u8(text, target.toString(), tsProxyBase);
    return new Response(rewritten, {
      status: 200,
      headers: proxyResponseHeaders(res, {
        'content-type': 'application/vnd.apple.mpegurl',
        'cache-control': 'public, max-age=5',
        'access-control-allow-origin': cors['Access-Control-Allow-Origin'],
        'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET,HEAD,OPTIONS',
      }),
    });
  }

  // Not a playlist: pass the bytes through untouched.
  return new Response(buf, {
    status: 200,
    headers: proxyResponseHeaders(res, {
      'content-type': contentType || 'application/octet-stream',
      'cache-control': 'public, max-age=3600',
      'access-control-allow-origin': cors['Access-Control-Allow-Origin'],
    }),
  });
}

// GET /api/proxy/ts?token=<sealed>
async function handleTs(request, env) {
  const cors = corsHeadersFor(request);
  const url = new URL(request.url);

  let target;
  try {
    const raw = await decodeProxyToken(url.searchParams.get('token'), env);
    target = new URL(raw);
  } catch (err) {
    return json(
      { success: false, error: 'Invalid ts token', details: err.message },
      err.status && err.status < 500 ? err.status : 400,
      cors,
    );
  }

  let res;
  try {
    res = await fetchUpstream(target, request);
  } catch (err) {
    return json({ success: false, error: 'Upstream fetch failed', details: err.message }, 502, cors);
  }
  if (res.status >= 400) {
    return json({ success: false, error: `Segment fetch error: ${res.status}` }, res.status, cors);
  }

  return new Response(res.body, {
    status: res.status,
    headers: proxyResponseHeaders(res, {
      'content-type': res.headers.get('content-type') || 'video/mp2t',
      'cache-control': 'public, max-age=86400',
      'access-control-allow-origin': cors['Access-Control-Allow-Origin'],
    }),
  });
}

// ── HLS proxy (legacy /hls/:encoded) ──────────────────────────────────
async function proxyHls(urlStr, env, selfUrl) {
  let target;
  try {
    target = new URL(urlStr);
  } catch {
    const err = new Error('invalid hls url');
    err.status = 400;
    throw err;
  }

  const refererBase = env.HLS_REFERER
    ? env.HLS_REFERER.replace(/\/+$/, '')
    : originFor(target) || MIRRORS[0];

  const res = await fetchKeepingHeaders(target, {
    'User-Agent': UA,
    Referer: `${refererBase}/`,
    Origin: refererBase,
  });

  if (res.status >= 400) {
    const err = new Error(`upstream HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';
  const body = await res.arrayBuffer();

  const headers = {
    'content-type': contentType,
    'cache-control': 'public, max-age=3600',
    'access-control-allow-origin': '*',
  };

  const isPlaylist =
    contentType.includes('mpegurl') ||
    contentType.includes('vnd.apple') ||
    target.pathname.endsWith('.m3u8');

  if (isPlaylist) {
    const proxyBase = `${(env.HLS_ORIGIN || selfUrl || 'https://example.com').replace(/\/+$/, '')}/hls/`;
    const text = new TextDecoder().decode(body);
    const rewritten = rewriteM3u8(text, target.toString(), proxyBase);
    return new Response(rewritten, { status: 200, headers });
  }

  return new Response(body, { status: 200, headers });
}

// ── router ────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,POST,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });

    // ── HLS proxy (frontend contract) ────────────────────────────────
    if (path === '/api/proxy/m3u8') {
      return handleM3u8(request, env);
    }
    if (path === '/api/proxy/ts') {
      return handleTs(request, env);
    }

    // ── CORS proxy ────────────────────────────────────────────────────
    if (path === '/proxy') {
      const targetUrl = url.searchParams.get('url');
      if (!targetUrl) return json({ success: false, error: 'Missing ?url= parameter' }, 400, corsHeaders);
      try {
        return await proxyFetch(targetUrl, request);
      } catch (err) {
        const status = err.status && err.status < 500 ? err.status : 502;
        return json({ success: false, error: 'Proxy failed', details: err.message }, status, corsHeaders);
      }
    }

    // ── HLS proxy ─────────────────────────────────────────────────────
    const hlsMatch = path.match(/^\/hls\/(.+)$/);
    if (hlsMatch) {
      try {
        const targetUrl = b64DecodeUrl(hlsMatch[1]);
        const selfUrl = `${url.protocol}//${url.host}`;
        return await proxyHls(targetUrl, env, selfUrl);
      } catch (err) {
        const status = err.status && err.status < 500 ? err.status : 502;
        return json({ success: false, error: 'HLS proxy failed', details: err.message }, status, corsHeaders);
      }
    }

    // ── Stream resolution (Miruro secure pipe) ────────────────────────
    let m;
    if ((m = path.match(/^\/tryembed\/(\d+)\/(\d+(?:\.\d+)?)(?:\/(sub|dub))?$/))) {
      // Two steps: the PoW solve exceeds the Workers Free CPU limit (error
      // 1102), so the browser solves it. 1) ?challenge=1 → challenge; 2) ?pow&state → streams.
      // Without either, the old server-side solve runs (flaky on Free) for older clients.
      const audio = m[3] || 'sub';
      const cacheKey = `tryembed:${m[1]}:${m[2]}:${audio}`;
      const pow = url.searchParams.get('pow');
      const state = url.searchParams.get('state');
      const opts = {
        server: url.searchParams.get('server') || undefined,
        fresh: url.searchParams.get('fresh') === '1',
        origin: streamProxyOrigin(env, request),
      };
      if (pow !== null && state !== null) {
        return streamJson(env, corsHeaders, cacheKey, 120, () => tryembedFinish(state, pow, opts));
      }
      if (url.searchParams.get('challenge') !== '1') {
        return streamJson(env, corsHeaders, cacheKey, 120, () => tryembedStreams(m[1], m[2], audio, opts));
      }
      const cached = await cacheGet(env, cacheKey);
      if (cached !== null && cached !== undefined) {
        return json({ success: true, cached: true, count: cached.length, data: cached }, 200, corsHeaders);
      }
      try {
        return json({ success: true, challenge: await tryembedChallenge(m[1], m[2], audio) }, 200, corsHeaders);
      } catch (err) {
        const status = err.status && err.status < 500 ? err.status : 502;
        return json({ success: false, error: err.message }, status, corsHeaders);
      }
    }
    if ((m = path.match(/^\/episodes\/(\d+)$/))) {
      return streamJson(env, corsHeaders, `episodes:${m[1]}`, CACHE_TTL, () =>
        handlers.episodes({ id: m[1] }, env, mirrorBases(env)),
      );
    }
    if (
      (m = path.match(/^\/watch\/([^/]+)\/(\d+)\/([^/]+)\/([^/]+)$/)) ||
      (m = path.match(/^\/api\/stream\/([^/]+)\/(\d+)\/([^/]+)\/([^/]+)$/))
    ) {
      const params = { provider: m[1], anilistId: m[2], category: m[3], slug: m[4] };
      const origin = streamProxyOrigin(env, request);
      return streamJson(env, corsHeaders, `watch:${params.provider}:${params.anilistId}:${params.category}:${params.slug}`, 3600, () =>
        handlers.watch(params, env, mirrorBases(env), origin),
      );
    }

    // ── Health / info ─────────────────────────────────────────────────
    if (path === '/health') {
      return json({ status: 'ok' }, 200, corsHeaders);
    }

    if (path === '/') {
      return json(
        {
          name: 'animeiAPI (CORS Proxy)',
          description: 'All data fetching happens client-side. This Worker is a CORS proxy only.',
          usage: {
            proxy: '/proxy?url=<encoded-url> - proxies any URL with CORS headers',
            hls: '/hls/<base64url-encoded-m3u8-url> - HLS proxy with referer fix',
            episodes: '/episodes/:anilistId - episode list via Miruro secure pipe',
            watch: '/watch/:provider/:anilistId/:category/:slug - fresh stream sources (proxyUrl pre-attached)',
            stream: '/api/stream/:provider/:anilistId/:category/:slug - alias of /watch',
            tryembed: '/tryembed/:anilistId/:episode/:audio? - ?challenge=1 returns data or a PoW challenge to solve and resend as ?pow=&state= (see FRONTEND.md)',
            m3u8: '/api/proxy/m3u8?url=<encoded-m3u8-url> - HLS playlist proxy; rewrites segments to /api/proxy/ts?token=…',
            ts: '/api/proxy/ts?token=<sealed-token> - HLS segment proxy (tokens come from the m3u8 rewrite)',
            health: '/health',
          },
          clientSide: {
            anilist: 'POST https://graphql.anilist.co with your own headers',
            miruroPipe: 'GET https://www.miruro.tv/api/secure/pipe?e=<base64url-encoded-payload>',
            example:
              'fetch("/proxy?url=" + encodeURIComponent("https://graphql.anilist.co"), { method: "POST", body: JSON.stringify({query, variables}) })',
          },
        },
        200,
        corsHeaders,
      );
    }

    return json({ success: false, error: 'Not found' }, 404, corsHeaders);
  },
};
