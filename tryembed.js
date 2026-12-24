/**
 * TryEmbed provider – streams from tryembed.site (playlist host) served by
 * the anixx.cloud stream edges (chilli / momo).
 * =====================================================================
 * Shared by both runtimes: server.js (Express, CommonJS) and
 * src/worker.js (Cloudflare Worker, ESM). Only web-standard APIs are used
 * (fetch, crypto.subtle, TextEncoder, atob/btoa), so the same file runs on
 * Node 20+ and in workerd.
 *
 * Protocol (from the embed page + player.js):
 *   1. GET  /embed/anime/:anilistId/:episode/:sub|dub
 *          -> HTML carrying BOOTSTRAP_TICKET, POW_BITS, POW_PRE(fn), HOST,
 *             and the auth/session cookies.
 *   2. Solve a proof of work: n such that sha256(POW_PRE(n)) has at least
 *      POW_BITS leading zero bits.
 *   3. POST /api/bootstrap with X-TryEmbed-Bootstrap/Pow/Env headers
 *          -> JSON containing embedNonce.
 *   4. GET  /api/stream_data?id&episode&audio&player=jw[&server][&fresh]
 *          with X-Embed-Nonce -> provider list with per-quality tokens.
 *   5. Playlist URL: {HOST}/s/{token}.m3u8 -> redirects to the anixx edges.
 *      The edges want a different Referer/Origin than HOST, see originFor.
 *
 * API responses may be AES-CBC encrypted ({ _enc: 1, iv, data }) with
 * key = sha256 hex digest of the page's BOOTSTRAP_TICKET.
 */

// sync hashing: awaiting crypto.subtle per PoW attempt costs ~12x more CPU,
// which trips the Workers CPU limit (error 1102, served without CORS headers)
const { createHash } = require('node:crypto');

const HOST = 'https://tryembed.site';
// The site moved to HOST on 2026-12-24 but the chilli edge still 403s that
// origin ("Unauthorized Origin"); both edges accept the old one.
const EDGE_ORIGIN = 'https://tryembed.us.cc';

/** Origin/Referer a TryEmbed or anixx URL requires, or null for other hosts. */
function originFor(url) {
  const { hostname } = new URL(url);
  if (/(^|\.)anixx\.cloud$/.test(hostname)) return EDGE_ORIGIN;
  if (/(^|\.)tryembed\.site$/.test(hostname)) return HOST;
  return null;
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ── small helpers (kept runtime-neutral) ──────────────────────────────
function setCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  // workerd may not expose getSetCookie; split the joined header carefully
  // (commas inside Expires dates must not split a cookie).
  const raw = res.headers.get('set-cookie');
  return raw ? raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/) : [];
}

function cookieJar() {
  const jar = new Map();
  return {
    header: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    absorb(res) {
      for (const c of setCookies(res)) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1));
      }
    },
  };
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function b64url(str) {
  let bin = '';
  for (const b of new TextEncoder().encode(str)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function leadingZeroBits(hex) {
  let zb = 0;
  for (const ch of hex) {
    const v = parseInt(ch, 16);
    if (v === 0) {
      zb += 4;
      continue;
    }
    zb += v < 2 ? 3 : v < 4 ? 2 : v < 8 ? 1 : 0;
    break;
  }
  return zb;
}

function solvePow(pre, bits) {
  for (let n = 0; n < 4294967295; n++) {
    if (leadingZeroBits(createHash('sha256').update(pre(n)).digest('hex')) >= bits) return String(n);
  }
  throw Object.assign(new Error('tryembed: proof-of-work not solvable'), { status: 502 });
}

// ── page parsing / payload decryption ─────────────────────────────────
// POW_PRE is a machine-generated arithmetic function. In Node it can be
// evaluated directly; workerd (Cloudflare Workers) forbids code generation
// from strings, so there we rebuild it from its constants instead.
function buildPowPre(preSrc) {
  try {
    return new Function(`return (${preSrc})`)();
  } catch {
    // workerd forbids code generation from strings: interpret instead.
    const program = parsePowProgram(preSrc);
    return (n) => {
      const env = { n };
      for (const stmt of program) {
        if (stmt.op === 'return') return evalPowExpr(stmt.expr, env);
        env[stmt.name] = evalPowExpr(stmt.expr, env);
      }
      throw Object.assign(new Error('tryembed: POW_PRE did not return'), { status: 502 });
    };
  }
}

// ── minimal interpreter for the generated POW_PRE function ───────────
// Supports the JS subset the generator emits: var/assign/return, number and
// string literals, identifiers, Math.imul, parentheses, and the operators
// + - * & ^ | << >> >>> ~ with normal JS precedence.
function parsePowProgram(src) {
  // drop the `function(n){` … `}` wrapper; only the body is interpreted
  const body = src.slice(src.indexOf('{') + 1, src.lastIndexOf('}'));
  const toks = body.match(/\d+|"[^"]*"|>>>|<<|>>|[+\-*&^|~(),=;.]|[A-Za-z_$][\w$]*/g) || [];
  let i = 0;
  const peek = () => toks[i];
  const next = () => toks[i++];
  const eat = (t) => {
    if (next() !== t) throw Object.assign(new Error(`tryembed: POW_PRE expected '${t}'`), { status: 502 });
  };

  const parseExpr = () => parseBitOr();
  function parseBitOr() {
    let node = parseBitXor();
    while (peek() === '|') { next(); node = ['bin', '|', node, parseBitXor()]; }
    return node;
  }
  function parseBitXor() {
    let node = parseShift();
    while (peek() === '^') { next(); node = ['bin', '^', node, parseShift()]; }
    return node;
  }
  function parseShift() {
    let node = parseAdditive();
    while (['<<', '>>', '>>>'].includes(peek())) { const op = next(); node = ['bin', op, node, parseAdditive()]; }
    return node;
  }
  function parseAdditive() {
    let node = parseUnary();
    while (peek() === '+' || peek() === '-') { const op = next(); node = ['bin', op, node, parseUnary()]; }
    return node;
  }
  function parseUnary() {
    if (peek() === '~') { next(); return ['unary', '~', parseUnary()]; }
    if (peek() === '-') { next(); return ['unary', '-', parseUnary()]; }
    return parsePrimary();
  }
  function parsePrimary() {
    const t = next();
    if (/^\d+$/.test(t)) return ['num', Number(t)];
    if (t && t.startsWith('"')) return ['str', t.slice(1, -1)];
    if (t === '(') { const node = parseExpr(); eat(')'); return node; }
    if (t === 'Math') { eat('.'); eat('imul'); eat('('); const a = parseExpr(); eat(','); const b = parseExpr(); eat(')'); return ['imul', a, b]; }
    if (/^[A-Za-z_$]/.test(t)) return ['id', t];
    throw Object.assign(new Error(`tryembed: POW_PRE unexpected token '${t}'`), { status: 502 });
  }

  const program = [];
  while (peek() !== undefined) {
    if (peek() === ';') { next(); continue; }
    if (peek() === 'var') {
      next();
      const name = next();
      eat('=');
      program.push({ op: 'var', name, expr: parseExpr() });
      continue;
    }
    if (peek() === 'return') {
      next();
      program.push({ op: 'return', expr: parseExpr() });
      continue;
    }
    const name = next();
    eat('=');
    program.push({ op: 'assign', name, expr: parseExpr() });
  }
  return program;
}

function evalPowExpr(node, env) {
  switch (node[0]) {
    case 'num':
    case 'str':
      return node[1];
    case 'id':
      if (!(node[1] in env)) throw Object.assign(new Error(`tryembed: POW_PRE unknown '${node[1]}'`), { status: 502 });
      return env[node[1]];
    case 'imul':
      return Math.imul(evalPowExpr(node[1], env), evalPowExpr(node[2], env));
    case 'unary':
      return node[1] === '~' ? ~evalPowExpr(node[2], env) : -evalPowExpr(node[2], env);
    case 'bin': {
      const a = evalPowExpr(node[2], env);
      const b = evalPowExpr(node[3], env);
      switch (node[1]) {
        case '+': return typeof a === 'string' || typeof b === 'string' ? String(a) + String(b) : a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '&': return a & b;
        case '^': return a ^ b;
        case '|': return a | b;
        case '<<': return a << b;
        case '>>': return a >> b;
        case '>>>': return a >>> b;
      }
    }
  }
  throw Object.assign(new Error('tryembed: POW_PRE bad node'), { status: 502 });
}

function parseEmbedPage(html) {
  const ticket = (html.match(/window\.BOOTSTRAP_TICKET="([^"]*)"/) || [])[1];
  const host = (html.match(/window\.HOST="([^"]*)"/) || [])[1] || HOST;
  const bits = Number((html.match(/window\.POW_BITS=(\d+)/) || [])[1]);
  const preSrc = (html.match(/window\.POW_PRE=(function\(n\)\{[^}]*\})/) || [])[1];
  if (!ticket || !bits || !preSrc) {
    throw Object.assign(new Error('tryembed: bootstrap fields missing (blocked or changed?)'), { status: 502 });
  }
  // POW_PRE is a tiny arithmetic function generated per request. Only allow
  // characters that can appear in it before handing it to Function().
  if (!/^function\(n\)\{[0-9a-zA-Z;=|&^<>+*().,:~_ "'-]*\}$/.test(preSrc)) {
    throw Object.assign(new Error('tryembed: unexpected POW_PRE shape'), { status: 502 });
  }
  return { ticket, host, bits, preSrc, pre: buildPowPre(preSrc) };
}

async function decryptPayload(payload, ticket) {
  if (!payload || payload._enc !== 1 || !payload.data || !payload.iv) return payload;
  const key = await crypto.subtle.importKey('raw', hexToBytes(await sha256Hex(ticket)), { name: 'AES-CBC' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: b64ToBytes(payload.iv) }, key, b64ToBytes(payload.data));
  const json = JSON.parse(new TextDecoder().decode(plain));
  if (payload.embedNonce && !json.embedNonce) json.embedNonce = payload.embedNonce;
  return json;
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`tryembed: non-JSON response (HTTP ${res.status}): ${text.replace(/\s+/g, ' ').slice(0, 120)}`), { status: 502 });
  }
}

// ── stream resolution ────────────────────────────────────────────────
function normalizeProviders(payload, { host, origin, cat = 'sub' }) {
  const providers = [];
  for (const p of payload.providers || []) {
    // Fizzy ignores audio=dub and serves the Japanese stream (segments identical to sub)
    if (cat === 'dub' && p.id === 'fizzy') continue;
    const ext = p.type === 'mp4' ? 'mp4' : 'm3u8';
    const streams = [];
    for (const q of p.qualities || []) {
      const url = q.directUrl || (q.token ? `${host}/s/${q.token}.${ext}` : '');
      if (!url) continue;
      streams.push({
        quality: q.name || (q.height ? `${q.height}p` : 'Auto'),
        height: q.height || null,
        url,
        fallbackUrl: q.fallbackToken ? `${host}/s/${q.fallbackToken}.${ext}` : undefined,
        // pre-routed playback URL: /hls rewrites playlists and fixes the referer
        proxyUrl: origin ? `${origin.replace(/\/+$/, '')}/hls/${b64url(url)}` : undefined,
      });
    }
    if (!streams.length) continue;
    // captions/thumbnails are left as upstream URLs (they live on the same
    // edges); proxy them through /hls/<b64url> if a client needs referer fix
    providers.push({
      id: p.id,
      name: p.name,
      type: p.type,
      status: p.status,
      streams,
      captions: p.captions || [],
      thumbnails: p.thumbnails || null,
    });
  }
  return providers;
}

// The /s/<token> playlist URL redirects to the anixx edge. Resolve it while
// we are still in the same request context as stream_data: the token is tied
// to that context and 403s from elsewhere (e.g. a later HLS proxy request).
async function resolveTokenUrl(url, maxHops = 3) {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    const origin = originFor(current) || HOST;
    const headers = { 'User-Agent': UA, Referer: `${origin}/`, Origin: origin };
    // best-effort: this hop has stalled ~20 s upstream; callers keep the /s/ URL on failure
    const res = await fetch(current, { headers, redirect: 'manual', signal: AbortSignal.timeout(4000) });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }
    return res.status < 400 ? current : null;
  }
  return null;
}

function checkIds(anilistId, episode) {
  const id = Number(anilistId);
  const ep = String(episode == null ? '' : episode);
  if (!id || !/^\d+(\.\d+)?$/.test(ep)) {
    throw Object.assign(new Error('tryembed requires a numeric anime id and episode'), { status: 400 });
  }
  return { id, ep };
}

function fromB64url(str) {
  const bin = atob(String(str).replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/**
 * Step 1: fetch the embed page and return its proof-of-work challenge.
 * The caller solves it (server: solvePow, browser: see FRONTEND.md) and passes
 * the nonce plus the opaque `state` to tryembedFinish.
 */
async function tryembedChallenge(anilistId, episode, audio = 'sub') {
  const { id, ep } = checkIds(anilistId, episode);
  const cat = audio === 'dub' ? 'dub' : 'sub';
  const jar = cookieJar();
  const pageUrl = `${HOST}/embed/anime/${id}/${ep}/${cat}`;
  const pageRes = await fetch(pageUrl, { headers: { 'User-Agent': UA, Accept: '*/*' } });
  jar.absorb(pageRes);
  if (!pageRes.ok) {
    throw Object.assign(new Error(`tryembed: embed page HTTP ${pageRes.status}`), { status: 502 });
  }
  const { ticket, host, bits, preSrc } = parseEmbedPage(await pageRes.text());
  const state = b64url(JSON.stringify({ id, ep, cat, ticket, host, cookie: jar.header() }));
  return { state, bits, pre: preSrc };
}

/** Step 2: redeem a solved challenge for the stream list. */
async function tryembedFinish(stateStr, pow, opts = {}) {
  let st;
  try {
    st = JSON.parse(fromB64url(stateStr));
  } catch {
    throw Object.assign(new Error('tryembed: invalid state'), { status: 400 });
  }
  if (!st || typeof st.ticket !== 'string' || typeof st.cookie !== 'string' || !/^\d+$/.test(String(pow))) {
    throw Object.assign(new Error('tryembed: invalid state or pow'), { status: 400 });
  }
  // state comes back from the client: never let it point our fetches elsewhere
  let host;
  try {
    host = new URL(st.host);
  } catch {
    host = null;
  }
  if (!host || host.protocol !== 'https:' || !/(^|\.)tryembed\.site$/.test(host.hostname)) {
    throw Object.assign(new Error('tryembed: invalid state host'), { status: 400 });
  }
  host = host.origin;
  const { id, ep } = checkIds(st.id, st.ep);
  const cat = st.cat === 'dub' ? 'dub' : 'sub';
  const ticket = st.ticket;
  const pageUrl = `${HOST}/embed/anime/${id}/${ep}/${cat}`;

  const apiHeaders = {
    'User-Agent': UA,
    Origin: HOST,
    Referer: pageUrl,
    Cookie: st.cookie,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };

  const bootRes = await fetch(`${host}/api/bootstrap`, {
    method: 'POST',
    headers: {
      ...apiHeaders,
      'X-TryEmbed-Bootstrap': ticket,
      'X-TryEmbed-Pow': String(pow),
      // what the browser would report; wd=true would flag automation
      'X-TryEmbed-Env': JSON.stringify({ wd: false, pl: 0, lg: 0, hc: 8 }),
    },
  });
  const boot = await decryptPayload(await readJson(bootRes), ticket);
  if (!bootRes.ok) {
    throw Object.assign(new Error(`tryembed: bootstrap HTTP ${bootRes.status}${boot && boot.error ? ` (${boot.error})` : ''}`), { status: 502 });
  }
  const nonce = boot.embedNonce;

  const url = new URL(`${host}/api/stream_data`);
  url.searchParams.set('id', String(id));
  url.searchParams.set('episode', ep);
  url.searchParams.set('audio', cat);
  url.searchParams.set('player', 'jw');
  if (opts.server) url.searchParams.set('server', String(opts.server));
  if (opts.fresh) url.searchParams.set('fresh', '1');
  if (nonce) url.searchParams.set('nonce', nonce);

  const res = await fetch(url, {
    headers: { ...apiHeaders, ...(nonce ? { 'X-Embed-Nonce': nonce } : {}) },
  });
  const payload = await decryptPayload(await readJson(res), ticket);
  if (!res.ok) {
    throw Object.assign(new Error(`tryembed: stream_data HTTP ${res.status}${payload && payload.error ? ` (${payload.error})` : ''}`), { status: 502 });
  }

  const providers = normalizeProviders(payload, { host, origin: opts.origin, cat });

  // Swap the short-lived /s/ token URLs for the final anixx edge URLs.
  for (const p of providers) {
    for (const s of p.streams) {
      const final = await resolveTokenUrl(s.url).catch(() => null);
      if (final && final !== s.url) {
        s.tokenUrl = s.url;
        s.url = final;
        if (opts.origin) s.proxyUrl = `${opts.origin.replace(/\/+$/, '')}/hls/${b64url(final)}`;
      }
    }
  }
  return providers;
}

/**
 * Resolve stream sources for one episode, solving the proof-of-work here.
 * Fine in Node; on Workers Free the solve exceeds the CPU limit, so the
 * Worker uses tryembedChallenge/tryembedFinish with a browser-side solve.
 * @param {{ server?: string, fresh?: boolean, origin?: string }} [opts]
 *        origin – this API's public origin, used to pre-build /hls proxyUrls
 */
async function tryembedStreams(anilistId, episode, audio = 'sub', opts = {}) {
  const c = await tryembedChallenge(anilistId, episode, audio);
  return tryembedFinish(c.state, solvePow(buildPowPre(c.pre), c.bits), opts);
}

// `_internals` is exposed for tests only.
module.exports = {
  tryembedStreams,
  tryembedChallenge,
  tryembedFinish,
  originFor,
  _internals: { normalizeProviders, leadingZeroBits, solvePow, sha256Hex, parseEmbedPage, decryptPayload, b64url, parsePowProgram, evalPowExpr, HOST },
};
