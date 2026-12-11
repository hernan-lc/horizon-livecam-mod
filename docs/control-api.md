# Livecam control API

Base URL (default): `http://127.0.0.1:8765`

- Every `/v1/*` request needs `Authorization: Bearer <token>` where the
  token is `token` from `livecam-server.toml` (>= 16 chars; the listener
  does not start otherwise).
- `GET /` serves the same-origin LiveCam Studio page without auth and never
  embeds or stores the token (see [Studio response](#studio-assets)).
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

- [`../README.md`](../README.md) — project overview and demo.
- [Installation](install.md) — server setup and the local trust boundary.
- [Studio guide](studio.md) — the operator-facing editor workflow.
- [`cinematic-production.md`](cinematic-production.md) — operator workflow
  for shooting multi-biome cinematics (scouting, camera-body placement,
  paths/tick rates, recording choices, safe reset, troubleshooting).
- [`validation-matrix.md`](validation-matrix.md) — planned validation
  scenes (biomes, mobs, light/weather, moves, shaders, streaming vs.
  timelapse); a plan until executed.

This page documents the HTTP contract, not the layout of the editor.

## Configuration file location

The token (and the other settings) come from `livecam-server.toml`. On a
dedicated server the fallback file is `SERVER/config/livecam-server.toml`
(`SERVER` is your server directory). A per-world override may instead be
placed at `SERVER/world/serverconfig/livecam-server.toml` and wins when
present. When neither exists, the game writes the registered default into
`config/` (i.e. `SERVER/config/livecam-server.toml`) on first start.

## Studio assets

Serves LiveCam Studio and two stable same-origin assets without auth:

| Route | Content type |
|---|---|
| `/` | `text/html` |
| `/assets/app.js` | `text/javascript` |
| `/assets/app.css` | `text/css` |

The HTML never contains a configured token. Studio holds the operator's
token in page memory and sends it as a bearer header. It is not kept in
storage, cookies, or project exports. The optional viewer URL must use
HTTP(S) and may be saved in browser storage; do not put credentials in it.

The HTML sends `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
and a CSP with `default-src 'none'`, `frame-ancestors 'none'`, same-origin
`script-src`/`style-src`/`connect-src`, and `frame-src http: https:` for
the external viewer. There is no `unsafe-inline` or COOP/COEP header on
the Studio page. The JS/CSS responses send `nosniff` and
`Cache-Control: no-cache`. These panel headers do not change the
bearer authentication or exact-origin CORS rules for `/v1/*`.

Studio starts paths via `POST /v1/camera/path` and polls
`GET /v1/status` for progress. Selecting a key only changes the
inspected pose. Applying the pose explicitly uses
`POST /v1/camera/teleport`. Viewer setup and project import/export are
described in the [Studio guide](studio.md).

## Scoped local camera control

[`GET/POST /v1/agent/camera/pose`](camera-agent.md#http-contract) reads, moves
or aims only the configured spectator. Studio uses the existing owner
credential; a local agent may instead use the [optional scoped token and JSON CLI](camera-agent.md).
It does not expose the regular API to that token.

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
  "timelapse_player": null,
  "current_tick_rate": 20
}
```

`active_path` is `null` when no path is running. `timelapse_player` is
the active timelapse owner, or `null`. `last_error` is the most recent
execution/bind error, or `null`.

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
- Path start returns `started_tick`, also present in the active-path
  snapshot. Clients can detect replacement paths before advancing a
  sequence. A refused path teleport clears the path and sets
  `last_error`; a cleared path alone does not prove it reached its endpoint.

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
end-to-end (see [browser recording validation](development.md#browser-recording-validation)).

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
