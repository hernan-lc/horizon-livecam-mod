# Livecam control API

Base URL (default): `http://127.0.0.1:8765`

- Every `/v1/*` request needs `Authorization: Bearer <token>` where the
  token is `token` from `livecam-server.toml` (>= 16 chars; the listener
  does not start otherwise).
- `GET /` serves the same-origin HTML scouting cockpit without auth and never
  embeds or stores the token (see [GET / — scouting cockpit panel](#get--scouting-cockpit-panel)).
- `OPTIONS` is answered for preflight. `Access-Control-Allow-Origin` is
  sent only when the request `Origin` exactly equals the configured
  `cors_origin`; otherwise no CORS headers are sent (same-origin use).
- Requests are bounded: 16 KiB headers, 256 KiB body, 5 s socket timeouts,
  at most 32 connections handled concurrently (excess connections are closed
  immediately, before authentication and without spawning a handler thread),
  and mutating calls wait at most 10 s for the next server tick to execute
  them (`504` on timeout; the command may still be applied).
- Errors are JSON: `{"error": "..."}` with status `400` validation,
  `401` unauthorized, `404` unknown path/player, `405` wrong method,
  `409` timelapse owner mismatch, `413` body too large, `500` host refused,
  `503` server/queue unavailable, `504` tick timeout. Success bodies carry
  `"ok": true` where applicable.
- All mutating endpoints execute on the server thread at tick end via a
  command queue; HTTP threads never touch the game host. On a dedicated
  livecam server, set `pause-when-empty-seconds` to 0: Horizon/vanilla
  otherwise pauses an empty dedicated server after that interval (default
  60), so once paused after the camera disconnects, `/v1/timelapse/stop`
  and other mutating commands cannot run and HTTP clients can time out.
  This mod cannot bypass or unpause the server. Set it with
  `horizon-server --dir SERVER config set properties.pause-when-empty-seconds=0`
  — especially important for stopping/resetting a timelapse after
  CameraBot disconnects.
- `player` is optional everywhere: it defaults to `camera_player` from the
  config. `x`/`z` for view-center/chunk-area are **block** coordinates and
  are converted to chunk coordinates with floor division (`-1 -> -1`).

## Related documentation

- [`../README.md`](../README.md) — what the mod is/is not, architecture,
  install, streaming vs. recording paths, security boundary, limitations.
- [`cinematic-production.md`](cinematic-production.md) — operator workflow
  for shooting multi-biome cinematics (scouting, camera-body placement,
  paths/tick rates, recording choices, safe reset, troubleshooting).
- [`validation-matrix.md`](validation-matrix.md) — planned validation
  scenes (biomes, mobs, light/weather, moves, shaders, streaming vs.
  timelapse); a plan until executed.

This file is the endpoint contract; the other two assume it rather than
repeat it.

## Configuration file location

The token (and the other settings) come from `livecam-server.toml`. On a
dedicated server the fallback file is `SERVER/config/livecam-server.toml`
(`SERVER` is your server directory). A per-world override may instead be
placed at `SERVER/world/serverconfig/livecam-server.toml` and wins when
present. When neither exists, the game writes the registered default into
`config/` (i.e. `SERVER/config/livecam-server.toml`) on first start.

## GET / — scouting cockpit panel

Serves the same-origin Vue cockpit shell without auth, plus its built
assets at the stable routes `GET /assets/app.js` and
`GET /assets/app.css` (the editable source is the Vite + Vue 3 +
TypeScript + Tailwind app in `web/`). The compiled assets are embedded
in the generated `src/control_panel_inlined.rs` (regenerate with
`bun run build:web && bun run tools/generate_control_panel_inlined.ts`
after changing `web/`) because native-build staging copies only `.rs`
sources, not adjacent build outputs. The page
never contains the configured token: paste it into the token field per
session, where it lives only in page memory/input (sent as the
`Authorization` header) — it is **never** written to `localStorage`, cookies,
or any export. The panel is a control/scouting cockpit only: **the mod
server does not render video**; rendering is done by the external Horizon
Web/native viewer (below).

The HTML response carries panel-only clickjacking/security headers —
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and a
Content-Security-Policy (`frame-ancestors 'none'`; `default-src 'none'`
on its own — `'none'` beside another source is invalid and ignored;
`script-src 'self'` and `style-src 'self'` for the external
`/assets/app.js|css` with no `'unsafe-inline'`; `connect-src 'self'`
for `/v1/*`; `frame-src http: https:` so the panel can still frame the
operator-entered external viewer) — while `/v1/*` API/auth responses
do not carry them and keep exact bearer auth and exact-origin CORS
unchanged. The scout-export download needs no `blob:` allowance: it
clicks a top-level `<a download>` at a `blob:` object URL, which is not
a CSP-gated fetch/navigation (and the panel cannot be framed, so
Firefox's in-frame `frame-src` blob-download quirk does not apply);
`blob:` remains only in `img-src`. The JS/CSS asset
responses carry `nosniff` and `Cache-Control: no-cache` (unhashed
names must revalidate after an upgrade) with `text/javascript` /
`text/css` content types.

Results and errors appear both in the full output `<pre id="out">` in the
collapsible output at the bottom of the page and as a one-line summary in
the sticky “Last result” bar at the top (with a link to the full output),
so feedback is visible from any control without scrolling to the end.
Auto-refresh silently updates live status without replacing that feedback
or jumping scroll. Actions are inline SVG icon buttons (no external
assets) with hover/focus tooltips.

The panel is a preview-first editor workspace; its surfaces call:

- **Preview stage (center) & transport bar:** token + optional `player`
  fields in the header (blank player = the configured `camera_player`).
  An optional, non-secret viewer URL (http/https only; blank allowed) is
  kept in `localStorage` (`livecam.viewerUrl.v1`) under the preview and
  can be saved, opened in a new tab, or shown/hidden as an iframe.
  New-tab opens use `noopener,noreferrer` (the opened page gets no
  `window.opener` handle — no reverse tabnabbing); because that severs
  the handle, `window.open` may return null even on success, so the panel
  reports “requested” rather than falsely claiming the browser blocked
  the tab (if no tab appears, allow popups and retry, or use the iframe).
  That viewer is the external Horizon Web/native renderer — if
  framing/mixed-content rules block the iframe, use the new-tab button.
  The iframe carries `allow="cross-origin-isolated"` (harmless for
  non-isolated viewers) and keeps `referrerpolicy="no-referrer"`; the
  panel adds no COOP/COEP headers. The transport bar under the preview
  repeats Teleport, Play path, Stop, Add key, Timelapse start/stop, and
  Refresh (`GET /v1/status` / `/v1/players`), with a key/duration/
  readiness summary.
- **Help Center (header Help button; hidden until requested):** a
  slide-over drawer mirroring live cockpit state. Its **Minecraft
  render checklist** verifies only what this page can know — server
  known/on (`/v1/status`), camera body online (player list), and
  viewer URL saved/embedded plus the iframe `load` event. Resources
  loaded, viewer joined (the server player list cannot distinguish
  this viewer from a native client), and Minecraft pixels visible
  are **manual/external checks** in the viewer itself: the cockpit
  cannot inspect cross-origin DOM or pixels, and *Viewer ready*
  means only that `load` fired. Minecraft appears in the preview
  only once the server is on, a viewer has joined as the camera
  player, resources have loaded, and terrain has streamed in —
  all inside the external viewer. The **Preview setup** builder
  takes non-secret inputs (viewer base, default the saved viewer
  URL or `http://127.0.0.1:8080/`, explicit paths such as
  `/horizon.html` preserved; server address, default
  `127.0.0.1:25565`; relay URL, default `ws://127.0.0.1:8081/`;
  camera name, defaulting to the `/v1/status` `camera_player` then
  the header player field) and generates exactly
  `<viewer-base>?autoplay=1&camera=1&resources=local-resources.zip&env=HORIZON_COSMETICS%3D0&relay=<encodeURIComponent(relay)>&args=<encodeURIComponent("--control --server <addr> --name <camera> --render-distance 2")>`,
  with Apply to preview (saves the viewer URL and shows it), Copy
  URL, and Open in new tab (`noopener,noreferrer`); builder inputs
  persist under `livecam.autoplay.v1` as non-secret `localStorage`
  only — the token is never persisted. The builder automatically
  sends `env=HORIZON_COSMETICS=0` (the one-thread WASM cosmetics-fetch
  crash workaround; harmless for a camera preview) and a low
  `--render-distance 2` for embeds, raiseable manually once the
  preview works. **Viewer compatibility:**
  for embedded one-thread previews use a no-threads build needing no
  cross-origin isolation (`web/build.sh --no-threads …`) or a
  compatible single-file/JSPI page; the threaded build needs
  isolation from both the viewer host and the embedding context,
  which this panel cannot grant to an external viewer. Hardware GPU
  WebGPU is strongly recommended — software SwiftShader may join but
  often loses the WebGPU device; on this VM Chrome needed
  `--enable-unsafe-webgpu --enable-features=Vulkan,UseSkiaRenderer --ignore-gpu-blocklist`
  for NVIDIA Turing. The drawer
  also launches the bundled driver.js tours (Render setup, Camera
  path, Timelapse, Editor layout; the header Guide button still
  runs the general tour; missing targets skip safely, CSP
  unchanged) and a troubleshooting accordion (blank/black viewer,
  stuck resources, joins without chunks/mobs, active server without
  a camera body, black timelapse video, GPU/SwiftShader performance).
- **Keyframe timeline (bottom):** keyframe cards from the current
  pose/bookmarks/player poses, in playback order — click to load into
  the inspector, reorder, delete, clear — plus `duration_ms`, then
  `POST /v1/camera/path` (at least 2 keyframes) or camera stop.
  Keyframes persist under `livecam.keyframes.v1`.
- **Scene library (left rail):** live players (manual refresh of
  `GET /v1/status` / `GET /v1/players`, or auto-refresh every 1–60 s;
  name/position/rotation/mode per player; load pose, bookmark, or add
  to the timeline from a row) and bookmarks (name + save the current
  pose or a player pose, load, edit-by-overwrite, add to timeline, or
  delete; stored only in `localStorage` as `livecam.bookmarks.v1` —
  non-secret poses, never the token). **Share · Export/import** sits at
  the bottom of this rail: it generates/copies/downloads JSON labelled
  `kind: "livecam-scouting-data"` with `bookmarks`, `keyframes`, `points`
  (`[x,y,z,yaw,pitch]`), `duration_ms`, optional `player`/`viewer_url`,
  and an explanatory `note`, and imports such a payload back (replacing
  the current bookmarks/keyframes). It is planning/scouting data, not a
  full shot-config schema, and contains/imports no token.
- **Inspector (right rail):** manual and automatic controls together,
  core actions first. *Manual camera* drives
  `POST /v1/camera/teleport` (blank yaw/pitch omitted) and
  `/v1/camera/stop`, with `x/y/z/yaw/pitch` inputs validated in the page
  before sending (finite; pitch −90..90; the server's coordinate
  limits). *Automatic · Path & timelapse* adds the current pose as a
  key, plays the timeline path, and starts/stops a timelapse
  (`POST /v1/timelapse/start` / `/v1/timelapse/stop` as below; recording
  still happens in the external viewer/browser). Lower in the rail,
  *Advanced · Server controls* holds the remaining direct controls:
  `/v1/camera/view-center` (set/clear), `/v1/camera/chunk-area`
  (set/clear, radius 0–32 from its field), and `POST /v1/tick-rate`
  (the tick rate timelapse start uses).

## GET /v1/status

Snapshot refreshed at every server-tick end:

```json
{
  "ok": true,
  "server_active": true,
  "tick": 1234,
  "players": [
    { "name": "CameraBot", "uuid": "…", "position": [0.0, 80.0, 0.0],
      "rotation": [90.0, 0.0], "spectator": true, "game_mode": "spectator" }
  ],
  "active_path": { "player": "CameraBot", "elapsed_ticks": 5,
                   "duration_ticks": 200, "progress": 0.025 },
  "last_error": null,
  "listener": { "bind": "127.0.0.1:8765", "enabled": true },
  "camera_player": "CameraBot",
  "current_tick_rate": 20
}
```

`active_path` is `null` when no path is running. `last_error` is the most
recent execution/bind error, or `null`.

## GET /v1/players

`{"ok": true, "tick": N, "players": [ …player objects as above… ]}`

## POST /v1/camera/teleport

`{player?, x, y, z, yaw?, pitch?}` — teleports the player body. `yaw` and/or
`pitch` are optional; a missing component keeps the current rotation.

```bash
curl -s localhost:8765/v1/camera/teleport -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"x":100,"y":80,"z":-40,"yaw":90}'
```

## POST /v1/camera/view-center

`{player?, x, z}` sets the view center to the chunk containing block
`(x, z)` (the body does not move). `{player?, off: true}` clears it.

## POST /v1/camera/chunk-area

`{player?, x, z, radius, ticking?}` keeps the square of chunks within
`radius` (0..32) of the chunk at block `(x, z)` loaded — or ticking when
`ticking: true` — in the player's level. `{player?, off: true}` clears this
mod's areas for the player.

## POST /v1/camera/path

`{player?, duration_ms, points: [[x, y, z, yaw, pitch], …]}`

- At least 2 points, at most 1024; each point is exactly 5 finite numbers;
  `pitch` must be within -90..90. `duration_ms` is 1..86400000.
- Piecewise-linear between points, equal time per segment, shortest-angle
  yaw. Duration is converted at nominal 20 tps (`duration_ms / 50` ticks);
  the path advances one tick per server tick, so a higher tick rate
  finishes it sooner in wall-clock time. To last `W` ms of wall clock at
  tick rate `R`, send `duration_ms = W * R / 20` (e.g. 7000 ms at 80 → 28000).
- The body teleports to the first point immediately, then every
  `path_teleport_interval_ticks`, and finally to the exact last point.
- One active path at a time; starting a new path replaces the old one.

## POST /v1/camera/stop

`{player?}` — stops that player's active path (if it is the running one)
and clears the view center.

## POST /v1/tick-rate

`{rate}` (also accepts `{tick_rate}`) — runs the vanilla command
`tick rate N`, `N` in 1..10000.

## POST /v1/timelapse/start

Sets the player to spectator and sets the tick rate, then places the body
in exactly one of two ways:

- **No `points`:** `{player?, x, y, z, yaw?, pitch?, tick_rate}` — `x`, `y`
  and `z` are required; the body teleports to `(x, y, z)`. Optional
  `yaw`/`pitch` set the rotation (a missing component keeps the current
  rotation).
- **With `points`:** `{player?, tick_rate, duration_ms, points: [[x, y, z, yaw, pitch], …]}`
  — at least 2 points and `duration_ms` are required. The path starts at its
  first point: the body teleports to `points[0]` immediately and then
  follows the path as in `POST /v1/camera/path`. Top-level
  `x`/`y`/`z`/`yaw`/`pitch` do not place the body in this form and should be
  omitted (if any of `x`/`y`/`z` is sent, all three must be sent and valid,
  but they are still ignored in favour of the first point).

The success response includes `recording_note`/`note`:

> Camera body and tick rate are set on the server only; browser/client
> recording is still required (the server does not render video).

## POST /v1/timelapse/stop

`{player?}` — stops the path, clears the view center, and resets the tick
rate to 20 (`tick rate 20`). This needs a ticking (unpaused) server — see
the `pause-when-empty-seconds = 0` note above, which matters in
particular when CameraBot has disconnected.

A successful `POST /v1/timelapse/start` records its player as the single
active timelapse owner (a later successful start replaces it). If `player`
is omitted here, the stop targets that owner, or the configured
`camera_player` when there is none. If `player` is given and does not match
the active owner, the request returns `409` (including
`active_timelapse_owner`) without resetting the tick rate, stopping the
path, or clearing the view center — so a typo such as `CameraBoty` does not
stop `CameraBot`'s timelapse. A stop matching the owner still resets the
tick rate to 20 even when that player is offline. With no active owner,
the previous cleanup behaviour is preserved.

## Browser/client recording: `studio record` and `.mcpr` (not HTTP endpoints)

`studio record start|status|stop` and `.mcpr` recording/replay are
**browser/client-side controls** of the connected Horizon web/real
client, not endpoints of this server mod. There is no `/v1/...` route for
them; do not send them to the mod over HTTP. The division of labour is:

- **This mod (server side):** orchestrates the body/world/tick rate —
  spectator camera player, teleports/paths, view center/chunk areas, and
  the server tick rate — through the authenticated `/v1/*` endpoints
  above.
- **The connected browser/client:** does the capture/recording. It
  renders the view and runs `studio record start|status|stop` in its own
  client controls/console; stopping a recording produces a `.mcpr` file
  in the client (in a browser, via OPFS), and replaying a `.mcpr` is
  likewise client-side.

Typical sequence: `POST /v1/timelapse/start` (mod) → `studio record start
...` (browser/client) → `studio record status` / `studio record stop`
(browser/client, yielding the `.mcpr`) → `POST /v1/timelapse/stop` (mod).
The `recording_note` in timelapse responses states this split explicitly
because the server mod does not render video and cannot record by itself.
`tools/validate_browser_recording.ts` exercises exactly this sequence
end-to-end (see the README's validation section).

## Native client control audio capture (not HTTP endpoints)

The upstream/custom Horizon **client** control socket (the same
per-command socket `tools/cinematic_video.ts` drives for
`studio record ...`) also exposes an opt-in audio capture API. These
are client control commands, not `/v1/*` endpoints of this server
mod, and they require a compatible/custom client build with a live
output stream; a vanilla Java client does not provide them, and no
parity with vanilla beyond the custom client's own output mix is
claimed:

- `hello` returns JSON such as
  `{"protocol": "0.1.2", "release": ..., "features": [..., "audio"]}`.
  The `audio` entry in `features` is the capability gate.
- `audio status` returns
  `{ok: true, listener: {position, yaw, pitch}, live: true, output: {device, sample_rate, channels, sample_format}, capture: {...}}`
  (`live` reports whether the output stream the capture taps is
  running).
- `audio record start PATH` starts a capture writing a standard WAV
  (32-bit little-endian float PCM, format 3, at the live output's
  actual sample rate/channels) to the absolute `PATH`, and returns
  the capture JSON plus `ok: true`.
- `audio record status` returns the same capture JSON.
- `audio record stop` finalizes the WAV and returns the same shape.

Capture JSON fields are exactly: `active`, `failed`, `error`,
`path`, `sample_rate`, `channels`, `frames_written`,
`frames_pushed`, `bytes_written`, `started_stream_frame`,
`ended_stream_frame`, `started_unix_ms`, `started_tick`, and
`duration_seconds`. Semantics that consumers such as
`cinematic_video.ts` rely on: `started_unix_ms` is the capture
timeline origin; `bytes_written` counts audio-data bytes only
(excluding the WAV header); `frames_written` and the stream
start/end frames are exact output-frame counters; and a capture
with `failed: true` or a non-null `error` must be treated as a
failure even when the envelope says `ok: true`.

`tools/cinematic_video.ts --audio` uses this API in its `control`
backend (`--audio-capture auto|control|pulse`, default `auto`):
start just before `studio record start`, stop just after
`studio record stop`, persist the counters/origin in the manifest's
`recording_audio` metadata (`capture_mode:
horizon_control_audio_api`), and trim the WAV at export. `auto`
falls back to the legacy ffmpeg PulseAudio raw sidecar
(`recording-audio.raw`) when `hello` does not advertise `audio`;
`pulse` forces that legacy path. Synchronization remains
control-plane (tens-of-ms class), not sample-accurate, in both
backends.

## Bun/TypeScript CLI

`tools/livecam_ctl.ts` (run with Bun; token from `--token` or
`$LIVECAM_TOKEN`, base URL from `--base-url` or `$LIVECAM_BASE_URL`;
`timelapse-start` needs `--x/--y/--z` without `--points`, and inherits the
path-starts-at-first-point behaviour above when `--points` is given):

```bash
bun run tools/livecam_ctl.ts status
bun run tools/livecam_ctl.ts teleport --x 100 --y 80 --z -40 --yaw 90
bun run tools/livecam_ctl.ts tick-rate --rate 200
bun run tools/livecam_ctl.ts timelapse-start --tick-rate 200 \
  --duration-ms 60000 --points "0,80,0,0,0;50,80,50,90,0"
bun run tools/livecam_ctl.ts timelapse-stop
```
