# Frontend integration: TryEmbed streaming source

The API's Miruro-based streaming endpoints are dead (`/watch`, `/api/stream`, `/episodes`
return `blocked: true`). Anime streams now come from a single endpoint backed by
TryEmbed + the `anixx.cloud` edges.

API base: `https://animeiapi.jshmlnd.space` (self-hosted Express: `http://localhost:3000`).

## TL;DR

- Replace the old `/episodes` → `/watch` 3-step flow with `GET /tryembed/{anilistId}/{episode}/{audio}?`.
  On the Cloudflare Worker an uncached call returns a **proof-of-work challenge**
  that the browser solves and sends back (see section 1). Copy `getStream` below as-is.
- Feed **`proxyUrl`** to hls.js, never the raw `url`.
- Wrap subtitle URLs in the HLS proxy too (`/hls/{base64url(url)}`).
- Episode *lists* still come from AniList (`/info/:id` → `episodes`).

## Endpoint

```
GET /tryembed/:id/:episode/:audio?      audio = sub | dub (optional, default sub)
Query:
  server=tango      optional – pick a specific provider (from a previous response)
  fresh=1           optional – ask TryEmbed for fresh sources (use on retry)
  challenge=1       step 1 – return a PoW challenge instead of solving server-side
  pow, state        step 2 – the solved nonce and the challenge's `state`
```

The Worker can't solve TryEmbed's proof-of-work itself (it exceeds the Workers
CPU limit and Cloudflare answers `503 error code: 1102` without CORS headers),
so an uncached call is two requests:

1. `GET /tryembed/…?challenge=1` → cached `data`, **or** a challenge:
   `{ "success": true, "challenge": { "state": "…", "bits": 16, "pre": "function(n){…}" } }`
2. Solve it in the browser, then
   `GET /tryembed/…?pow=<nonce>&state=<state>` → the normal success response.

Without `challenge=1` the Worker still tries the server-side solve, which fails
intermittently with that 1102. The self-hosted Express server ignores
`challenge=1`, solves server-side and returns `data`; the same client code handles both.

- `id` is an **AniList** media ID (not MAL). If you only have MAL IDs, map them
  via `idMal` from `GET /info/:id`.
- `episode` is the episode number: `1`, `12`, `12.5`, …
- Responses are cached server-side for 120 s.

### Success response

```json
{
  "success": true,
  "cached": false,
  "source": "https://tryembed.site",
  "count": 1,
  "data": [
    {
      "id": "tango",
      "name": "Tango Server",
      "type": "hls",
      "status": "ready",
      "streams": [
        {
          "quality": "Auto",
          "height": null,
          "url": "https://momo.anixx.cloud/stream/….m3u8",
          "fallbackUrl": "https://momo.anixx.cloud/stream/….m3u8",
          "proxyUrl": "https://animeiapi.jshmlnd.space/hls/….m3u8"
        }
      ],
      "captions": [
        { "label": "English", "lang": "en", "url": "https://momo.anixx.cloud/stream/….vtt", "format": "vtt", "default": true }
      ],
      "thumbnails": "https://momo.anixx.cloud/stream/….vtt"
    }
  ],
  "tookMs": 2456
}
```

`data` is a list of providers; usually one. `streams` can hold several qualities
(`quality`, `height`), `type` may be `hls` or `mp4`.

### Error response

```json
{ "success": false, "error": "Request failed", "details": "tryembed: stream_data HTTP 403 (…)", "source": "https://tryembed.site" }
```

HTTP status is 502 for upstream failures, 400 for bad parameters.

## 1. Resolve + play

```js
const API = 'https://animeiapi.jshmlnd.space';

const leadingZeroBits = (h) => { let z = 0; for (const b of h) { if (b) return z + Math.clz32(b) - 24; z += 8; } return z; };

// ~65k SHA-256 hashes on average (bits = 16): well under a second in a browser.
async function solvePow({ pre, bits }) {
  const fn = new Function(`return (${pre})`)(); // needs 'unsafe-eval' if you set a CSP
  const enc = new TextEncoder();
  for (let n = 0; ; n += 512) {
    const hashes = await Promise.all(
      Array.from({ length: 512 }, (_, i) => crypto.subtle.digest('SHA-256', enc.encode(fn(n + i)))),
    );
    for (let i = 0; i < hashes.length; i++) if (leadingZeroBits(new Uint8Array(hashes[i])) >= bits) return n + i;
  }
}

async function getStream(anilistId, episode, audio = 'sub', { fresh = false, server } = {}) {
  const base = `${API}/tryembed/${anilistId}/${episode}/${audio}`;
  const qs = new URLSearchParams({ challenge: '1' });
  if (fresh) qs.set('fresh', '1');
  if (server) qs.set('server', server);
  let res = await fetch(`${base}?${qs}`).then(r => r.json());
  if (res.success && res.challenge) {
    qs.set('pow', String(await solvePow(res.challenge)));
    qs.set('state', res.challenge.state);
    res = await fetch(`${base}?${qs}`).then(r => r.json());
  }
  if (!res.success) throw new Error(res.details || res.error);
  const provider = res.data[0];
  return provider && provider.streams[0];
}

const stream = await getStream(172463, 1, 'sub');
hls.loadSource(stream.proxyUrl);   // ← proxyUrl, NOT url
```

A challenge is single-use and short-lived: on failure, call `getStream` again
(with `fresh: true`) rather than resending the same `state`.

`url` points at the anixx edge and only serves with `Referer: https://tryembed.us.cc` (the old domain).
A browser will not send that, so it 403s. `proxyUrl` goes through the API, which
adds the referer and rewrites every playlist/segment back through itself.

## 2. Audio, server and quality switching

- Sub/dub toggle → call the endpoint again with the other `audio` value.
- Provider/server picker → pass `server=<id>` using ids from a previous response.
- Quality picker → use `streams[i]`, labelled by `quality`/`height`.
- If a stream fails to load, retry once with `fresh=1` before showing an error.

## 3. Subtitles

Caption URLs are on the same protected edges and 403 in a plain `<track src>`.
Route them through the same HLS proxy (it passes non-playlist bytes through):

```js
const b64url = (s) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const captionSrc = `${API}/hls/${b64url(caption.url)}`;
```

## 4. What to remove from the frontend

- Calls to `/episodes/:id`, `/watch/...`, `/api/stream/...` and their
  provider/slug resolution logic.
- Retry/UI logic tied to Miruro's `blocked: true` errors.
- Any direct use of upstream stream URLs.

Keep the AniList metadata endpoints (`/search`, `/trending`, `/popular`,
`/recent`, `/info/:id`) unchanged.

## 5. Known limitations

- The anixx edges occasionally return 403 under load / for some egress IPs;
  a single retry with `fresh=1` is recommended.
- No episode list comes from this endpoint – use AniList `episodes` count.
- Stream URLs are resolved server-side at request time, so a cached response
  (up to 120 s) still works, but `fresh=1` is safer after a failure.
