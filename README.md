# livecam — Horizon 26.3 native server mod

Authenticated local HTTP control plane for browser spectator cameras, live
streaming, timelapses, and server-side camera-body control on a Horizon
26.3 server. The mod moves a real player account ("camera body") around in
spectator mode, points its view/chunks where you ask, advances the server
tick rate, and reports player/path state. It is **server-side only** and
uses no assets from Minecraft/Mojang.

## Architecture

```
browser / curl / tools/livecam_ctl.py
         |  HTTP (std-only TcpListener, one thread per connection, max 32 concurrent)
        v
   src/http.rs  ---- enqueue CommandAction + mpsc reply (10 s timeout)
        |                         |
        |  GET /v1/status reads   v
        |  the snapshot      server_tick (ServerTickEnd, server thread)
        v                         |  host_ops.rs executes against ServerHost:
   src/state.rs <--- snapshot --- |  teleport / view center / chunk areas /
   (shared locks,                 |  spectator mode / "tick rate N" command,
    poison-tolerant)              |  body-path advance, then re-snapshot
```

- `src/lib.rs` — the single `#[mod_api::horizon_mod] impl Hooks for Mod`:
  registers `livecam-server.toml`, applies config on loading/reloading
  (`mod_id == "livecam"` only), starts/stops the listener with the server,
  and at each tick end drains the command queue, advances the active path,
  and snapshots players.
- `src/http.rs` — std-only HTTP server: bounded request size/timeouts,
  `Authorization: Bearer <token>` for `/v1/*`, an unauthenticated same-origin
  HTML control panel at `/` (never contains the token), exact-origin CORS
  for `OPTIONS`, JSON validation, and error mapping.
- `src/state.rs` — shared queues/snapshot, path interpolation (piecewise
  linear, shortest-angle yaw), and pure helpers.
- `src/host_ops.rs` — everything that touches the game host: player lookup,
  teleports, view center, chunk areas, tick-rate commands, timelapse
  orchestration, path advancement, and per-tick snapshots. Runs only on the
  server thread.
- `src/config.rs` — `livecam-server.toml` parsing.
- `tools/livecam_ctl.py` — small Python-stdlib operator CLI.

**Threading rule:** `ServerHost` cannot cross threads. HTTP threads only
enqueue `CommandAction`s and wait on an `mpsc` reply; `server_tick` executes
them. Command execution is panic-guarded so a failed command becomes a JSON
`500`, never a cross-thread panic, and all shared locks recover from
poisoning instead of panicking.

**Paths:** `POST /v1/camera/path` runs one active path at a time. Duration
is converted at the nominal 20 tps (`duration_ticks = duration_ms / 50`),
the path advances one tick per server tick (so a higher tick rate makes it
finish sooner in wall-clock time and teleport more often), the body is
teleported every `path_teleport_interval_ticks` ticks and once more at the
exact final point. Yaw interpolates by the shortest angle.

## Security warning

- **Native mods are unsandboxed.** This mod runs with the server process's
  full privileges. Only install/build it from source you trust, and keep the
  token secret.
- **The token is mandatory at runtime:** the listener stays disabled unless
  `token` is at least 16 characters and is not `change-me`. Anyone holding
  the token can teleport players, change the tick rate, and drive the
  camera body.
- **Localhost by default:** `bind = "127.0.0.1:8765"`. Only change the bind
  address deliberately; the HTTP listener is plaintext (no TLS), so a
  non-localhost bind exposes the token and control plane to the network.
- The panel at `/` is served without auth so a local browser can load it,
  but it never contains the token — you paste the token into the page (or
  send the `Authorization` header with curl/the CLI) per session.
- `cors_origin` is an *exact* origin match (scheme + host + port). Leave it
  empty for same-origin use.

## Configuration

On a dedicated server the fallback config file is
`SERVER/config/livecam-server.toml` (`SERVER` is your server directory).
A per-world override may instead be placed at
`SERVER/world/serverconfig/livecam-server.toml`; when that file is present
it wins over the fallback. When neither exists, the game writes the
registered default into `config/` (i.e.
`SERVER/config/livecam-server.toml`) on first start.

```toml
bind = "127.0.0.1:8765"          # listener address
token = "change-me"              # MUST be replaced (>= 16 chars) to enable
camera_player = "CameraBot"      # default account driven by endpoints
cors_origin = ""                 # exact origin for a separately hosted page
path_teleport_interval_ticks = 2 # body teleports every N ticks during a path
```

Editing the file while the server runs triggers `config_reloading`; the
listener is reconciled (restarted/stopped) on the next tick.

**Empty dedicated servers:** Horizon/vanilla pauses an empty dedicated
server after `pause-when-empty-seconds` (default 60). This mod executes
queued commands on server ticks, so once paused after the camera
disconnects, `/v1/timelapse/stop` and other mutating commands cannot run
and HTTP clients can time out. The mod cannot bypass or unpause the
server. Configured dedicated livecam servers should therefore set it to
0 to keep the control plane operational for camera disconnect/recovery
workflows — especially stopping/resetting a timelapse after CameraBot
disconnects:

```bash
horizon-server --dir SERVER config set properties.pause-when-empty-seconds=0
```

## Build & install

Prerequisite: the launcher base release must be installed. Replace the
`/path/to/...` placeholders and `SERVER` with your own paths:

```bash
horizon-launcher native-build /path/to/horizon-livecam-mod --server-output /path/to/livecam-export --version nightly-2026-12-06-11cd443 --trust-native-code
horizon-server --dir SERVER config set engine.path=/path/to/livecam-export/horizon-engine
```

Then restart the server if it is already running, otherwise start it. The
export includes prepared resources/native mod provenance. On first start,
when neither config file exists, the game writes the default to
`SERVER/config/livecam-server.toml` (`config/`); alternatively place the
file at the per-world override path
`SERVER/world/serverconfig/livecam-server.toml`, which wins when present.
Set a long random `token` (and `camera_player` to an account that will
join the server, e.g. a dedicated spectator client/bot account), then
restart (the listener stays off while the token is `change-me` or shorter
than 16 characters), and open `http://127.0.0.1:8765/` or use
curl / the CLI below.

Local checks without the game (pure-logic + loopback HTTP tests):

```bash
cargo fmt --check
cargo test
cargo check
```

## Browser recording validation (dev harness)

`tools/validate_browser_recording.py` is a **development-only validation
harness**; it is not part of the runtime mod and is never loaded by the
server. Given a running Horizon server (with this mod installed and a
token available), a Horizon web checkout (`web/serve.py` plus a built
`target/debug/horizon-web-relay`), and a resources directory, it:

1. starts the web server and the web relay on free localhost ports,
2. launches headless Chromium (WebGPU/SwiftShader flags) autoplaying as
   the camera player and waits until it has joined and finished terrain
   loading,
3. drives a short timelapse through this mod's HTTP API
   (`POST /v1/timelapse/start`, then `.../stop` in a `finally`),
   interleaved with the browser client's own
   `studio record start|status|stop` controls,
4. pulls the resulting `.mcpr` out of the browser's OPFS, checks it is a
   zip containing `metaData.json` and a non-empty `recording.tmcpr`,
   saves a screenshot next to it, and prints a compact JSON summary
   (the mod token is never printed).

A successful run therefore proves only that the pieces exercised above
line up end-to-end for that run: the browser client joined as the camera
player, the mod accepted the timelapse and reported its recording note,
the client recorded packets, and the client-written `.mcpr` was
recoverable and structurally valid. No results are claimed here; run the
harness against your own server/web checkout to validate your setup:

```bash
LIVECAM_TOKEN=... python3 tools/validate_browser_recording.py \
  --server HOST:PORT \
  --web-root /path/to/horizon-web-checkout \
  --resources /path/to/resources \
  --out /tmp/livecamweb.mcpr
```

It needs the Python packages `playwright` (with Chromium installed) and
`websockets` in addition to the standard library.

## Endpoints

All `/v1/*` endpoints require `Authorization: Bearer <token>`. Full
request/response shapes are in [`docs/control-api.md`](docs/control-api.md).

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | HTML control panel (no auth, no token embedded) |
| GET | `/v1/status` | Tick, players, active path, last error |
| GET | `/v1/players` | Online player snapshots |
| POST | `/v1/camera/teleport` | Teleport camera body `{player?,x,y,z,yaw?,pitch?}` |
| POST | `/v1/camera/view-center` | Set/clear view center from block coords `{player?,x,z}` / `{player?,off:true}` |
| POST | `/v1/camera/chunk-area` | Keep chunks loaded/ticking `{player?,x,z,radius,ticking?}` / `{player?,off:true}` |
| POST | `/v1/camera/path` | Start body path `{player?,duration_ms,points:[[x,y,z,yaw,pitch],...]}` |
| POST | `/v1/camera/stop` | Stop path + clear view center `{player?}` |
| POST | `/v1/tick-rate` | Run `tick rate N` (1..10000) `{rate}` |
| POST | `/v1/timelapse/start` | Spectator + tick rate + teleport to `x/y/z` (no `points`) or path starting at first `points` entry; browser recording still required |
| POST | `/v1/timelapse/stop` | Stop path, clear view center, reset tick rate 20 |

```bash
TOKEN=... # your livecam-server.toml token
curl -s http://127.0.0.1:8765/v1/status -H "Authorization: Bearer $TOKEN"
curl -s http://127.0.0.1:8765/v1/camera/teleport \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"player":"CameraBot","x":100,"y":80,"z":-40,"yaw":90,"pitch":0}'
curl -s http://127.0.0.1:8765/v1/tick-rate \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"rate":200}'
python3 tools/livecam_ctl.py status
LIVECAM_TOKEN="$TOKEN" python3 tools/livecam_ctl.py timelapse-start \
  --x 0 --y 80 --z 0 --tick-rate 200
```

## Browser/client recording (`studio record`, `.mcpr`)

`studio record start|status|stop` and `.mcpr` recording/replay are
**browser/client-side controls** of the connected Horizon web/real client.
They are **not** server-mod HTTP endpoints: there is no `/v1/...` route on
this mod for starting, querying, or stopping a recording, and curling the
mod with `studio record ...` does nothing. The split of responsibilities
is:

- **This server mod** orchestrates the server side only — the camera body
  (spectator account, teleport/path), loaded chunks/view center, and the
  server tick rate — via its authenticated HTTP API (see
  [`docs/control-api.md`](docs/control-api.md)).
- **The connected browser/client** does the actual capture/recording: it
  renders the view, runs `studio record start|status|stop` in its own
  client controls/console, and writes the resulting `.mcpr` file (in the
  browser, via OPFS). Replay of a `.mcpr` is likewise a client-side
  operation.

So a timelapse is driven from both sides: start the body/tick-rate side
with `POST /v1/timelapse/start` on the mod, start/stop the capture with
`studio record ...` in the browser/client, and stop the mod side with
`POST /v1/timelapse/stop`.

## Limitations

- **The server mod does not render video.** It controls the camera body,
  loaded/ticking chunks, and the tick rate only. Live streaming/timelapse
  recording still requires the browser/real client connected as the camera
  player plus recording there — a browser tab with `MediaRecorder`, OBS, or
  the client's own capture (e.g. the client's `studio record` controls
  producing a `.mcpr`, as described above). Timelapse responses say so
  explicitly.
- One active body path at a time; starting a new path replaces the old one.
- Requests are HTTP/1.1 with `Connection: close` and a bounded body
  (256 KiB); at most 32 connections are handled concurrently (excess
  connections are closed before authentication, without spawning a thread);
  there is no TLS, WebSocket, or chunked upload.
- The camera account must actually be online (it is a normal player body);
  a missing/offline player returns `404`, it does not fake a body.
- Tick-rate changes use the vanilla `tick rate N` command (1..10000);
  very high rates advance the world (and block-entity/random ticks) fast
  and can overload a server.

## License

MIT — see [`LICENSE`](LICENSE) (Copyright 2026 nglmercer).
