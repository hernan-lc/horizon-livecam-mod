# livecam — Horizon 26.3 native server mod

Authenticated **local** HTTP control plane for a browser spectator camera on a
Horizon 26.3 dedicated server. The mod moves a real player account (the
"camera body", default `CameraBot`) around in spectator mode, points its
view/chunks where you ask, starts/stops body paths, and raises the server
tick rate for timelapses. It is **server-side only**, uses no
Minecraft/Mojang assets, and does **not** render or encode video — rendering
and recording happen in the connected browser/client (see
[Streaming and recording paths](#streaming-and-recording-paths)).

For the full production workflow read
[`docs/cinematic-production.md`](docs/cinematic-production.md); for the
planned multi-biome validation scenes read
[`docs/validation-matrix.md`](docs/validation-matrix.md); for exact
endpoint shapes read [`docs/control-api.md`](docs/control-api.md).

## What this mod is — and is not

| Responsibility | Owner |
|---|---|
| Move/rotate the camera body (teleport, paths), set view center / chunk areas, set tick rate, report status | **This mod** (`/v1/*` HTTP API) |
| Render pixels (WebGPU/WASM), shaders, client-side resolution/FPS | **Browser / Horizon Web client** (external, not this repo) |
| Relay the game connection to the browser, client `studio record` → `.mcpr`, replay/export | **Horizon Web / relay harness** (external, not this repo) |
| Turn rendered frames into a video file (OBS, browser `MediaRecorder`) | **Operator's capture tool** (external) |
| Video encoding on the server | **Nobody — the server mod cannot do this** |

Nothing in this repository starts a browser, a relay, or a shader pack.
`tools/validate_browser_recording.ts` is an optional development harness
that drives an external web checkout for end-to-end checks (see
[Browser recording validation](#browser-recording-validation-dev-harness)).

## Architecture

```
operator: browser panel / curl / tools/livecam_ctl.ts
                    |  HTTP (std-only TcpListener, 1 thread/connection, max 32 concurrent)
                    v
              src/http.rs  ---- enqueue CommandAction + mpsc reply (10 s wait)
                    |                         |
                    |  GET /v1/status reads   v
                    |  the snapshot      server_tick (ServerTickEnd, server thread)
                    v                         |  src/host_ops.rs executes against ServerHost:
              src/state.rs <--- snapshot ---  |  teleport / view center / chunk areas /
              (shared locks,                  |  spectator mode / "tick rate N" command,
               poison-tolerant)               |  body-path advance, then re-snapshot

separately (external):  Horizon Web browser client <-- relay --> game server
                        renders + captures (studio record / OBS / MediaRecorder)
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
- `web/` — the editable Vite + Vue 3 + TypeScript + Tailwind source of
  the scouting cockpit page served at `/`: live players, pose/bookmark/
  path tooling, scout export/import, and an optional external-viewer
  embed, built as reusable SFCs (`web/src/components/`) over a typed API
  client and pure helpers (`web/src/lib/`, tested by the Bun tests beside
  them). `bun run build:web` emits deterministic `web/dist/index.html` +
  `assets/app.js` + `assets/app.css` (no hashed names, one JS/CSS file).
  The compiled mod does **not** read those build outputs at compile time:
  `src/control_panel_inlined.rs` embeds them as raw-string constants
  because Horizon's native-build staging copies only `.rs` sources, not
  arbitrary adjacent assets. After changing `web/`, rebuild and
  regenerate it with `bun run build:web &&
  bun run tools/generate_control_panel_inlined.ts` and keep the generated
  file in sync (never edit it by hand; see
  [Build & install](#build--install)). TypeScript is pinned to 5.9.3
  because `vue-tsc` 3.4.1 requires the `typescript/lib/tsc` subpath that
  TypeScript 7 no longer exports.
- `src/state.rs` — shared queues/snapshot, path interpolation (piecewise
  linear, shortest-angle yaw), and pure helpers.
- `src/host_ops.rs` — everything that touches the game host: player lookup,
  teleports, view center, chunk areas, tick-rate commands, timelapse
  orchestration, path advancement, and per-tick snapshots. Runs only on the
  server thread.
- `src/config.rs` — `livecam-server.toml` parsing.
- `tools/livecam_ctl.ts` — small Bun/TypeScript operator CLI wrapping a
  subset of the API (`status`, `teleport`, `tick-rate`, `timelapse-start`,
  `timelapse-stop`); use curl/the HTTP API directly for view-center,
  chunk-area, path, and camera-stop (see
  [`docs/control-api.md`](docs/control-api.md)). The web/tooling path is
  Rust + TypeScript only — no Python anywhere in this repository.

**Threading rule:** `ServerHost` cannot cross threads. HTTP threads only
enqueue `CommandAction`s and wait on an `mpsc` reply; `server_tick` executes
them. Command execution is panic-guarded so a failed command becomes a JSON
`500`, never a cross-thread panic, and all shared locks recover from
poisoning instead of panicking. A mutating call that times out (`504`) may
still be applied on a later tick — check `/v1/status` before retrying.

**Paths:** `POST /v1/camera/path` runs one active path at a time (starting a
new path replaces the old one). Duration is converted at the nominal 20 tps
(`duration_ticks = duration_ms / 50`, rounded up); the path advances one tick
per server tick, so a higher tick rate makes it finish sooner in wall-clock
time and teleport more often. The body is teleported every
`path_teleport_interval_ticks` ticks (default 2) and once more at the exact
final point. Yaw interpolates by the shortest angle; segments share the
duration equally. See [`docs/control-api.md`](docs/control-api.md) for the
request limits.

## Streaming and recording paths

There are two different jobs, and conflating them causes most confusion:

**1. Real-time viewing/streaming.** The Horizon Web browser client renders
the world around the camera body live. You (or an audience on a stream)
watch that browser tab. This mod only moves the body server-side; it sends
no pixels. Frame rate and quality are whatever the browser's WebGPU/GPU and
the relay deliver — the mod cannot improve them. To publish a live stream,
capture the browser window/tab externally (e.g. OBS window/display capture)
or use the browser's own `MediaRecorder` where the hosting page offers it;
neither is provided by this mod.

**2. Recording a timelapse or replayable capture.** Two external choices:

- **`.mcpr` (client packet replay):** the connected browser/client runs its
  own `studio record start|status|stop` controls and writes a `.mcpr` file
  (in a browser, via OPFS). Replay is likewise client-side. This records
  *packets*, not pixels, so it can be replayed/re-captured later, but it is
  not a video file. There is no `/v1/...` route on this mod for it.
- **Direct video capture:** OBS or `MediaRecorder` records the rendered
  frames straight to a video file. Simple and final, but resolution/FPS are
  bounded by the live browser render, and there is no packet replay.

A timelapse is driven from **both sides**: `POST /v1/timelapse/start` (or the
CLI) sets spectator mode, tick rate, and body placement/path on the server;
`studio record ...` (client) or OBS/`MediaRecorder` captures; then
`POST /v1/timelapse/stop` stops the path, clears the view center, and resets
the tick rate to 20. `/v1/camera/stop` stops a path and clears the view
center but does **not** reset the tick rate — use timelapse-stop to close a
timelapse. Full step-by-step: [`docs/cinematic-production.md`](docs/cinematic-production.md).

Prior project validation (not a claim about new scenes): a village timelapse
has been run end-to-end through the real-time browser render, and the
development harness below has recovered a structurally valid `.mcpr`. The
multi-biome matrix in [`docs/validation-matrix.md`](docs/validation-matrix.md)
is a **plan** — no row in it should be read as already validated.

## Security / trust boundary

Treat the control plane as **local-only operator tooling**, not a public API:

- **Native mods are unsandboxed.** This mod runs with the server process's
  full privileges. Only install/build it from source you trust, and keep the
  token secret.
- **The token is mandatory at runtime:** the listener stays disabled unless
  `token` is at least 16 characters and is not `change-me`. Anyone holding
  the token can teleport players, change the tick rate, and drive the camera
  body. Rotate it if it leaks; it is never printed by the tools.
- **Localhost by default:** `bind = "127.0.0.1:8765"`. Only change the bind
  address deliberately; the HTTP listener is plaintext (no TLS), so a
  non-localhost bind exposes the token and control plane to the network.
  Keep it on loopback (or a private tunnel you control) — never the public
  internet.
- The panel at `/` is served without auth so a local browser can load it, but
  it never contains the token — you paste the token into the page (or send
  the `Authorization` header with curl/the CLI) per session. The token lives
  only in that page input (and the requests it sends) for the session: the
  panel never stores it in `localStorage` or cookies and never prints it.
  Bookmarks, keyframes, the viewer URL, and non-secret editor layout
  (pane sizes, rail/section collapse) are the only things kept in
  browser `localStorage`, and they are non-secret by construction —
  layout is saved field-by-field so no stray token can leak into it. The
  panel response also sends `X-Frame-Options: DENY` plus a CSP
  (`frame-ancestors 'none'`, same-origin fetches, http/https viewer
  framing; because JS/CSS are external same-origin assets now —
  `script-src 'self'`, `style-src 'self'`, no `'unsafe-inline'`) —
  `/v1/*` responses are unchanged.
- `cors_origin` is an *exact* origin match (scheme + host + port). Leave it
  empty for same-origin use.
- Anyone who can reach the game server port can also join as extra players;
  they are not operators, but a hostile/griefing player can still disturb a
  shoot. Run cinematic captures on a private/test server.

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
queued commands on server ticks, so once paused after the camera disconnects,
`/v1/timelapse/stop` and other mutating commands cannot run and HTTP clients
can time out. The mod cannot bypass or unpause the server. Configured
dedicated livecam servers should therefore set it to 0 to keep the control
plane operational for camera disconnect/recovery workflows — especially
stopping/resetting a timelapse after CameraBot disconnects:

```bash
horizon-server --dir SERVER config set properties.pause-when-empty-seconds=0
```

## Build & install

Prerequisite: the launcher base release must be installed. Replace the
`/path/to/...` placeholders and `SERVER` with your own paths:

The Rust mod is self-contained: `src/control_panel_inlined.rs` holds the
control-panel HTML/JS/CSS as raw-string constants generated from the
Vite build output in `web/dist/` (`index.html`, `assets/app.js`,
`assets/app.css`), because native-build staging copies only `.rs`
sources (adjacent build outputs would be absent in the staged build).
The generated file is kept in the repo, so a native build works without
running Bun/Vite first — but it must be regenerated whenever `web/`
changes:

```bash
bun run build:web                                        # Vite build -> web/dist (deterministic names)
bun run tools/generate_control_panel_inlined.ts          # regenerate src/control_panel_inlined.rs
bun run tools/generate_control_panel_inlined.ts --check  # verify it is in sync (exits nonzero if stale)
```

Never edit `src/control_panel_inlined.rs` by hand. Build outputs are
embedded as UTF-8 with newlines normalized to LF; `bun test`
(`tools/control_panel_inlined.test.ts`, which rebuilds the web app
first) and a Rust test in `src/http.rs` (when `web/dist/` is present)
fail if the generated file is stale.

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
Set a long random `token` (and `camera_player` to an account that will join
the server, e.g. a dedicated spectator client/bot account), then restart
(the listener stays off while the token is `change-me` or shorter than 16
characters), and open `http://127.0.0.1:8765/` or use curl / the CLI below.

Local checks without the game (pure-logic + loopback HTTP tests):

```bash
cargo fmt --check
cargo test
cargo check
bun install
bun run build:web
bun test
bun run typecheck
bun run tools/generate_control_panel_inlined.ts --check
```

## Quick start

Exact request/response shapes live in
[`docs/control-api.md`](docs/control-api.md). The minimal loop — camera body
online, then teleport, then check:

```bash
TOKEN=... # your livecam-server.toml token
curl -s http://127.0.0.1:8765/v1/status -H "Authorization: Bearer $TOKEN"
curl -s http://127.0.0.1:8765/v1/camera/teleport \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"player":"CameraBot","x":100,"y":80,"z":-40,"yaw":90,"pitch":0}'
curl -s http://127.0.0.1:8765/v1/tick-rate \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"rate":200}'
bun run tools/livecam_ctl.ts status
LIVECAM_TOKEN="$TOKEN" bun run tools/livecam_ctl.ts timelapse-start \
  --x 0 --y 80 --z 0 --tick-rate 200
```

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | HTML scouting cockpit panel shell (no auth, no token embedded/stored) |
| GET | `/assets/app.js` | Built Vue panel JavaScript (no auth; `text/javascript`, nosniff) |
| GET | `/assets/app.css` | Built panel Tailwind stylesheet (no auth; `text/css`, nosniff) |
| GET | `/v1/status` | Tick, players, active path, last error |
| GET | `/v1/players` | Online player snapshots |
| POST | `/v1/camera/teleport` | Teleport camera body `{player?,x,y,z,yaw?,pitch?}` |
| POST | `/v1/camera/view-center` | Set/clear view center from block coords `{player?,x,z}` / `{player?,off:true}` |
| POST | `/v1/camera/chunk-area` | Keep chunks loaded/ticking `{player?,x,z,radius,ticking?}` / `{player?,off:true}` |
| POST | `/v1/camera/path` | Start body path `{player?,duration_ms,points:[[x,y,z,yaw,pitch],...]}` |
| POST | `/v1/camera/stop` | Stop path + clear view center `{player?}` (does not reset tick rate) |
| POST | `/v1/tick-rate` | Run `tick rate N` (1..10000) `{rate}` |
| POST | `/v1/timelapse/start` | Spectator + tick rate + teleport to `x/y/z` (no `points`) or path starting at first `points` entry; browser recording still required |
| POST | `/v1/timelapse/stop` | Stop path, clear view center, reset tick rate 20 |

All `/v1/*` endpoints require `Authorization: Bearer <token>`.

## Scouting cockpit panel (`GET /`)

Open `http://127.0.0.1:8765/` in a local browser while the server runs. It is
a Vite + Vue 3 + Tailwind single-page editor workspace served by the mod
at `/` (plus `/assets/app.js` and `/assets/app.css`) — **the mod server
does not render video**; rendering remains the external Horizon
Web/native viewer's job. Paste the `livecam-server.toml` token into the
header token field per session (kept only in page memory — never
`localStorage`, cookies, or exports), optionally set the player name, and:

- **Preview stage (center, first):** a compact verification strip
  (server power-style status chip, camera-body presence, viewer
  embedded/hidden/no-URL chip, and a *Verify* button that re-reads
  `/v1/status` and reloads the frame — verification only; this page
  cannot power the server on, and video rendering stays external).
  Optionally paste your Horizon Web/native viewer URL (stored locally,
  non-secret; http/https only, blank allowed) and *Save*, *Open in new
  tab* (`noopener,noreferrer`; reported as *requested*, since a severed
  opener makes `window.open` return null even on success), or
  *Show/Hide* the embedded iframe (a saved URL shows by default; the
  `load` event drives the viewer chip). That external viewer does all
  rendering — if framing/mixed-content rules block the iframe, use the
  new-tab button beside this editor. The iframe carries
  `allow="cross-origin-isolated"` (harmless for non-isolated viewers;
  helps compatible isolated embeds) and stays `no-referrer`. The header
  **Help** button opens the Help Center drawer (hidden until requested)
  with the render checklist and an autoplay URL builder — see
  *Feedback & help* below for exactly when Minecraft can appear.
- **Transport bar (under the preview):** Teleport, Play path, Stop, Add
  key, Timelapse start/stop, and Refresh, plus a key-count/duration/
  readiness summary that accurately pluralizes how many keys are still
  needed to play.
- **Keyframe timeline (bottom):** keyframe cards in playback order
  (click one to load it into the inspector; reorder, delete, *Clear*),
  `duration_ms` with its human label, and *Add camera key* / *Play path*
  (`POST /v1/camera/path`, at least 2 keys) / *Stop*. Keyframes persist
  in this browser's `localStorage` only; the duration is nominal-tick
  based (see [Paths](#architecture)).
- **Scene library (left rail):** live players (`/v1/status` +
  `/v1/players`, manual *Refresh* or *Auto-refresh* 1–60 s; status line
  shows tick, tick rate, camera player, and active-path progress; each
  player row can load its pose into the inspector, bookmark it, or add
  it to the timeline), bookmarks (name + *Save current pose*, or a player
  row; load, edit-by-overwrite, add-to-timeline, or delete — stored only
  in this browser, non-secret), and **Share · Export/import** at the
  bottom of the rail: *Generate/Copy/Download* produces JSON
  (`kind: "livecam-scouting-data"`) with bookmarks, keyframes, path
  points (`[x,y,z,yaw,pitch]`), duration, player, and viewer URL if set,
  and *Import* restores such a payload. It is scouting data, not a full
  shot-config file, and never contains or imports a token.
- **Inspector (right rail):** manual and automatic controls are both
  visible together, core actions first. *Manual camera* (`x/y/z/yaw/pitch`;
  blank yaw/pitch on teleport keeps the current rotation; inputs are
  validated client-side — finite numbers, pitch −90..90, server
  coordinate limits) with Teleport/Stop, then *Automatic · Path &
  timelapse* (key/duration/readiness chips, optional key/bookmark name,
  Add key / Play path / Timelapse start/stop). Lower in the rail,
  *Advanced · Server controls* (collapsed by default) holds the
  view-center set/clear, chunk-area set/clear (radius 0–32), and
  tick-rate fields the core actions do not need (timelapse start uses
  that tick rate); the rail may scroll for those, but not for the core
  manual/automatic actions.
- **Responsive editor modes:** the shell classifies width *and* aspect
  ratio into three modes. Compact/mobile (narrow or portrait) keeps a
  vertically scrolling preview-first page with touch-sized icon-first
  controls. Intermediate/square (tablet, medium windows, or near-1:1
  aspect ratios such as 900×900) keeps the preview dominant across the
  top and puts the scene library/inspector side-by-side beneath it.
  Wide/desktop landscape keeps the three-column Replay-style editor with
  collapsible/resizable rails and timeline. Resize handles are desktop
  wide-mode only; compact/square modes never depend on desktop rail
  chrome. Reusable `web/src/components/ui/` primitives (`FormField`,
  `StatusPill`, `EmptyState`, `ActionGroup`) keep labels, empty states,
  verification chips, and wrapped action rows consistent across modes.
- **Feedback & help:** the UI is minimalist — essential labels and
  chips only, with explanations in hover/focus tooltips (inline SVG
  icon buttons, no external assets) plus `title`/`aria-label`. Every
  result/error is mirrored as a one-line summary in the sticky “Last
  result” bar at the top, with full text in the collapsible output at
  the bottom. Auto-refresh updates status silently, without moving your
  scroll. The header *Guide* button starts an optional short
  [driver.js](https://driverjs.com) tour (bundled locally into
  `app.js`/`app.css`; it positions via CSSOM styles, so the strict
  panel CSP is unchanged) covering preview, transport, timeline,
  library, inspector, and the token/viewer inputs — hidden until
  requested. The header **Help** button opens the **Help Center**
  slide-over (also hidden until requested) with four sections:
  a **Minecraft render checklist** (server known/on, camera body
  online, viewer URL saved/embedded — all verified live; resources
  loaded, viewer joined, and Minecraft pixels visible are marked as
  **manual/external checks**, because the cockpit cannot inspect a
  cross-origin viewer's DOM or pixels and *Viewer ready* only means
  the iframe `load` fired); a **Preview setup / autoplay URL
  builder** (viewer base — default the saved viewer URL or
  `http://127.0.0.1:8080/`, an explicit path like `/horizon.html`
  preserved — server address default `127.0.0.1:25565`, relay default
  `ws://127.0.0.1:8081/`, camera name defaulting to the `/v1/status`
  `camera_player` then the header player field; it emits exactly
  `<base>?autoplay=1&camera=1&resources=local-resources.zip&env=HORIZON_COSMETICS%3D0&relay=<encodeURIComponent(relay)>&args=<encodeURIComponent("--control --server <addr> --name <camera> --render-distance 2")>`
  with **Apply to preview** (saves + shows), **Copy URL**, and
  **Open in new tab**; builder inputs persist as non-secret
  `localStorage` only, never the token); **Viewer compatibility**
  guidance (for embedded one-thread previews use a `--no-threads`
  build or compatible single-file/JSPI page, while the normal threaded
  build needs cross-origin isolation from both the viewer host and the
  embedding page — the cockpit cannot make an external threaded viewer
  isolated; no COOP/COEP headers were added to the panel; the builder
  automatically sends `env=HORIZON_COSMETICS=0` — the one-thread
  cosmetics-fetch crash workaround, harmless for a camera preview —
  and a low `--render-distance 2` for embeds, raiseable manually once
  the preview works; hardware GPU WebGPU is strongly recommended
  because software SwiftShader may join but often loses the WebGPU
  device — on this VM Chrome needed
  `--enable-unsafe-webgpu --enable-features=Vulkan,UseSkiaRenderer --ignore-gpu-blocklist`
  for NVIDIA Turing); launch
  buttons for four more bundled tours (**Render setup**, **Camera
  path**, **Timelapse**, **Editor layout** — missing targets skip
  safely, header *Guide* still runs the general tour); and a
  **Troubleshooting** accordion (blank/black viewer, stuck resources,
  joins without chunks/mobs, active server without a camera body,
  timelapse video black, GPU/SwiftShader performance). Minecraft
  therefore appears in the preview only after the server is on, a
  viewer joins as the camera player, resources finish loading, and
  terrain streams in — all inside that external viewer, never
  rendered by this mod. Pane sections are collapsible (chevron headers; Advanced
  and Share·Export start collapsed), both rails collapse to an icon
  strip, and on desktop the rail widths and timeline height are
  drag-resizable (keyboard-adjustable splitters) within clamped
  bounds. Pane sizes and collapse state persist in this browser's
  `localStorage` as non-secret layout data only — never the token.
  Token, CSP, and external-rendering constraints are unchanged
  (see [Security / trust boundary](#security--trust-boundary));
  browser/client recording is still required for timelapses.

## Browser recording validation (dev harness)

`tools/validate_browser_recording.ts` is a **development-only validation
harness**; it is not part of the runtime mod and is never loaded by the
server. Given a running Horizon server (with this mod installed and a token
available), a Horizon web checkout (a built `web/dist` plus
`target/debug/horizon-web-relay`), and a resources file/directory, it:

1. starts the web server and the web relay on free localhost ports (the
   static web server is implemented in TypeScript in the harness itself —
   Horizon Web's `web/serve.py` is never invoked),
2. launches Chromium (headed when `$DISPLAY` is set, e.g. under
   `xvfb-run -a`; WebGPU/SwiftShader flags either way) autoplaying as the
   camera player and waits until it has joined and finished terrain loading,
3. drives a short timelapse through this mod's HTTP API
   (`POST /v1/timelapse/start`, then `.../stop` in a `finally`), interleaved
   with the browser client's own `studio record start|status|stop` controls,
4. pulls the resulting `.mcpr` out of the browser's OPFS, checks it is a zip
   containing `metaData.json` and a non-empty `recording.tmcpr`, saves a
   screenshot next to it, and prints a compact JSON summary (the mod token
   is never printed).

A successful run therefore proves only that the pieces exercised above line
up end-to-end for that run: the browser client joined as the camera player,
the mod accepted the timelapse and reported its recording note, the client
recorded packets, and the client-written `.mcpr` was recoverable and
structurally valid. No results are claimed here; run the harness against
your own server/web checkout to validate your setup:

```bash
bun install   # once: installs Playwright 1.65.2 (see package.json) and JSZip
LIVECAM_TOKEN=... bun run tools/validate_browser_recording.ts \
  --server HOST:PORT \
  --web-root /path/to/horizon-web-checkout \
  --resources /path/to/resources \
  --out /tmp/livecamweb.mcpr
```

It needs the npm package `playwright` from `bun install` (then either
`bunx playwright install chromium` for Playwright's downloaded Chromium, or
`--chrome-path` / `$CHROME_PATH` pointing at a system Chrome/Chromium). The
operator websocket uses the global WebSocket API built into Bun — no extra
package. (Playwright `1.65.3` was not yet published when this harness was
migrated, so `package.json` pins `1.65.2`, the latest published 1.65.x;
bump the pin when 1.65.3 lands.) Headless runs use the SwiftShader software
renderer — and headed-under-Xvfb runs still used SwiftShader in the VM
probe — so it validates plumbing and recording, not GPU performance or
shader appearance. For cinematic
*looking* shots, connect a real GPU browser through the external Horizon
Web/relay setup and follow
[`docs/cinematic-production.md`](docs/cinematic-production.md).

## Multi-biome cinematic video (production harness)

`tools/cinematic_video.ts` chains the two halves into one real video:
it records **one** `.mcpr` across the six seed-1234 scenes
(`tools/cinematic_scenes_seed1234.json`, summoning each scene's tagged
entities and capturing exact per-scene elapsed-ms timing into a
manifest; village records 10 s at tick rate 80, the other scenes 7 s at
20). Per scene it also bakes the shot orbit into the recording as a
server-driven camera path (`POST /v1/camera/path`, ~250 ms samples of
`[x, y, z, yaw, pitch]` from `tools/cinematic_shots_seed1234.json` —
radii/heights/angles per scene, yaw/pitch always aimed at the scene
target; village starts at -20deg with radius 42 and height 32, and
cherry meadow uses the scouted -98deg to -82deg move at the
corrected [-406, 124, 750] center — radius 24 -> 16, height 20 -> 12,
camera-target distances 31.2 -> 20.0, canopy framing but not
occluding), started with a 200 ms
camera-path pre-roll
(`CAMERA_PATH_PREROLL_MS`) slept after the path starts and before
the segment start is captured — so the path-activation/teleport
packets are already in the `.mcpr` at `start_ms`, instead of racing
the first teleport — and stopped (best effort) after the segment
end. The total sent path duration is unchanged: the pre-roll head
is deliberately discarded (the initial teleport is not visible as a
jump), the post-start hold is `shot_ms - preroll_ms`, and the
exported segment is the shot duration minus the pre-roll. Manifest
`frames_expected` and the export frame count are computed from the
actual segment duration (`segment.duration_ms`, via
`segmentFrameCountForDurationMs`), not the full shot duration — e.g.
at 12 fps a 10000 ms shot exports 118 frames (9800 ms segment), not 120,
and a 7000 ms shot exports 82, not 84; old full-duration manifests
are unaffected because their `duration_ms` is the full shot duration.
The sent
`duration_ms` is tick-rate-compensated (`wall_ms * tick_rate / 20`,
e.g. village 10000 ms at 80 → 40000 ms) because the mod converts at
nominal 20 TPS; the manifest segment records it as `camera_path`
(wall/server durations, tick rate, sample interval, point count,
`preroll_ms`, and a `start_pose` sampled at the pre-roll time, not
the path's first t=0 point).
Orbit poses are camera/eye positions, but the server path teleports
the player entity origin (feet), so dense server points (and
`start_pose`) subtract the 1.62-block player eye height from Y
(`PLAYER_EYE_HEIGHT`) — the recording player's eye, and its audio
listener, then land exactly on the intended orbit. Export camera
poses stay at eye positions; sound-cue positions are world
positions and are never converted.
Roll/fov are not supported by the server API, so they are not baked:
an orbit's optional `fov_start`/`fov_end` optical zoom interpolates
only the export-pose FOV (see below) and never changes the server
body path or the audio listener position.
Export scene-aware readiness expects the baked `start_pose` (falling
back to the scene vantage for old recordings) and verifies only the
horizontal x/z position by default: while the replay is paused for
readiness the local body still simulates and can fall (real exports:
expected y=95 but status y=68 with exactly correct x/z), even though
the chunk columns have streamed in — vertical body Y is not a
reliable readiness signal and is irrelevant to chunk-column
streaming, so export waits treat the vertical tolerance as
effectively unbounded (`EXPORT_REPLAY_VERTICAL_TOLERANCE`; pass an
explicit vertical tolerance to a wait to keep the strict check) —
and that whole position gate is skipped for warmup-shifted seeks,
which capture from before the shot (see below).
Exports deliberately pass `--no-settle` to `export start` and
capture a warmup head that is discarded before proof/copy/encode —
a harness workaround, not a claim that upstream behaviour is
correct. Horizon's native settle is not compatible with segmented
replay export here: while export terrain is not ready,
`export_draw` calls `settle_export_replay()`, which advances the
replay without consuming a capture, and `export start` also
pre-rolls standalone replays (seeking 1000ms before the position
and replaying ticks to force remeshing), so native settle can
consume/advance the replay clock while waiting for terrain and
destroy the segment (a real run sought to 36485ms, queued one
frame step, and ended at the 249060ms recording end with zero
frames written). Instead each scene exports `frames +
warmupFrames` in total (`--export-warmup-ms`, default 2000ms =
24 warmup frames at 12fps; cap 10000ms, `0` disables): warmup
handles settle/pre-roll only — terrain finishing meshing after the
export starts under `--no-settle`. It cannot fix the village dark
opening: a control experiment with a radically higher village
camera produced the exact same first kept-frame brightness (mean
7.695), and frames before the bright transition are pixel-identical
across different camera poses until the transition (≈1.58s into
the production segment), so the opening is not caused by the
deterministic pose being inside terrain and the 5deg camera tuning
did not fix it. The transition is tied to replay-time/body
movement/lighting reaching the target area; warmup shifted before
the production segment cannot fix it (even 4000ms leaves the first
production frame dark) because that movement has not happened yet.
Production instead trims the unusable opening editorially: each
shot may set `trim_start_ms` (default 0, must be below the shot
duration), and after the warmup head is discarded the first
`ceil(trim_start_ms * fps / 1000)` production frames are discarded
too (village: 1700ms, just after the observed ≈1583ms transition
at 12fps; no extra tail recording is needed). Proof-frame
validation still fails a segment whose first kept (post-trim)
frame is near-black/flat (opening frame), even if the middle/last
proof frames are healthy, as a regression guard. The replay seek is shifted
to `max(0, segment.start_ms - warmup_ms)` so the warmup head
consumes recording time *before* the shot instead of the shot
tail (which otherwise overruns the end of a finite `.mcpr` on the
final segment), pose mode freezes the first real shot pose during
the warmup head so terrain meshes without visible camera motion
(so the real first pose lands at the original segment start when
the head finishes), replay mode sends no camera commands but
captures the same extra frames, the collected count is validated
against the total (production + warmup, before trimming), exactly
the warmup frames are discarded, the `trim_start_ms` production
frames are trimmed, and only the post-trim kept production frames
are proof-analyzed, copied, sequenced, and encoded
(`frames_found`/proof/video describe post-trim frames;
`frames_requested` stays the pre-trim count and `summary.json`
segment/export metadata carry `warmup_ms`, `warmup_frames`, total
exported/collected, discarded counts, plus `trim_start_ms`,
`trim_start_frames`, and `frames_trimmed`, with
`seek_ms`/`segment_start_ms` staying the production segment start
and the shifted seek reported separately as
`capture_seek_ms`/`warmup_seek_ms` plus `warmup_shift_ms`).
Because the shifted capture position is before the baked
body/path start, warmup-shifted seeks skip the shot-start
expected-position readiness gate (player/chunk readiness still
applies); warmup `0` or an unshifted seek keeps that gate strict.
The production export mode is the explicit `--export-camera pose`:
rendering uses deterministic per-frame client camera poses, not the
simulated replay body, so a fallen paused body does not corrupt the
frames and no keepalive is needed (the baked server path exists
mainly to move the body for chunk/entity tracking). The CLI default
remains `--export-camera replay` for compatibility with existing
invocations: no camera commands are sent and one bulk `export
step N` follows `export start`. Baked replay mode is fragile
precisely because paused replay physics can let the body fall —
ignoring the vertical mismatch in readiness does not fix frames
rendered from a fallen baked camera. Pose mode also covers
recordings without baked motion. In pose mode an orbit may zoom
optically over the shot via `fov_start`/`fov_end` (degrees, 10..170):
the export-pose FOV lerps linearly from start to end (start > end
zooms in, the reverse zooms out), while a plain constant `fov`
stays backward compatible. Exact defaults: `fov_start` falls back
to `fov`, then the shot-config `defaults.fov`, then 55; `fov_end`
falls back to `fov`, then the resolved `fov_start` (so a lone
`fov_start` is a constant framing). Combining `fov` with either
start/end field is rejected as ambiguous during shot-config
validation. This zoom is export-pose only — it does not enter the
server body path, so it cannot affect recording audio/listener
position. Segments are exported as clean
cuts, frames are renumbered into one sequence, and a single MP4 is
encoded with ffmpeg (`libx264`/`yuv420p`, `--crf` configurable).
Prerequisites: a running server with this mod (`$LIVECAM_TOKEN` or
`--mod-token`), the native `horizon-client` binary + its prepared
resources, and `ffmpeg` on `PATH` (or `--ffmpeg-path`; the harness
fails clearly if it is absent).

**Opt-in live recording audio (`--audio`, native recorder).** Add
`--audio` to record the game audio a real player receives, exactly
as received, and mux it as an AAC track (`--audio-bitrate`, default
`160k`). The capture backend is selected with `--audio-capture
auto|control|pulse` (default `auto`): `control` captures through
the recording client's control API (`hello` must advertise the
`audio` feature — this needs a compatible/custom Horizon client
build with a live output stream) into `recording-audio.wav`
(32-bit float WAV at the live output's actual rate/channels), while
`pulse` forces the legacy ffmpeg PulseAudio monitor capture into
`recording-audio.raw` (raw s16le, `44100Hz`, stereo); `auto` prefers
control and falls back to pulse, logging the selected backend. The
*recording* client — not the export client — is launched with
`HORIZON_AUDIO=1` and no `HORIZON_NO_AUDIO`, and the capture runs
for the whole live recording: started just before
`studio record start`, stopped after `studio record stop`, in
`--out-dir`. No parity with a vanilla Java client is claimed for
the control API beyond what the custom client's output mix proves;
the pulse fallback remains available everywhere.
Positional attenuation/panning therefore follows the recording
player's eye (the game sets its audio listener from the render
camera every frame), and its timing is recording time, 1:1 with a
verification player following the same body path. The manifest's
`recording_audio.clock_sync` maps recording elapsed ms onto capture
time (recording-zero estimated by intersecting the zero intervals
of bracketed `studio record status` replies with the
`studio record start` bracket and capture-start lower bound;
`studio_record_status` stays the authoritative elapsed source — see
`docs/cinematic-production.md` for the exact semantics and
tolerance). The capture origin
`capture_started_at_ms` is never a process spawn time: in `pulse`
mode it is the Pulse input stream's wallclock initial PTS parsed
from ffmpeg's input header (`Duration: ..., start: <epoch
seconds>`, with `-wallclock 1 -fragment_size 4096 -frame_size 1024`
passed before `-i`), with spawn kept only as diagnostic
`process_spawned_at_ms` and startup waiting a bounded time for that
header (failing clearly if missing/malformed rather than falling
back to spawn); in `control` mode it is the capture's
`started_unix_ms` from `audio record start`, which removes the
ffmpeg startup latency from the origin. Both modes stay
control-plane synchronization with residual uncertainty in tens of
ms under CPU load, not sample-accurate hardware timestamps (and
`--skip-record` recomputes the estimate from the stored raw
samples, so older takes benefit). Manifest `recording_audio`
`bytes` is always the actual sidecar file size (WAV header included
for control captures, so exact-size relocation validation is
unchanged); control captures additionally record header-excluded
`data_bytes` and the capture counters (`capture_mode:
horizon_control_audio_api`, vs `live_recording_player_audio` for
pulse). Export launches silently and only trims the sidecar at
each segment's kept-frame recording interval (accounting for
`trim_start_ms`; the export warmup head never shifts production
audio) — decoding control float WAVs as self-describing WAVs with
the same trim/pad/resample chain (no raw `-f s16le/-ar/-ac` input
overrides, no tempo adjustment anywhere) and legacy pulse raw
sidecars exactly as before — pads an exact-duration tail only if
the capture ends short, concatenates, and muxes AAC; the old
frame-stepped export capture is gone. A capture that cannot start,
that reports failure/error or zero data, whose ffmpeg Pulse
stream-start header is missing/malformed, that produces no bytes,
or that cannot be clock-synced fails clearly; `--skip-record
--audio` accepts either sidecar format (by manifest capture mode)
and requires the matching sidecar + metadata, otherwise
instructing a re-record with `--audio`. Requirements: for
`control`, a compatible/custom client build advertising the
`audio` feature with a live output stream; for `pulse`, a
PulseAudio server with a monitor source (`pactl` is probed via
`pactl get-default-source`, falling back to `devin_output.monitor`;
override with `--audio-source SOURCE`); when `PULSE_SERVER` is
unset the harness resolves it from the caller's
`~/.config/pulse/*-runtime` symlinks (the client's isolated
`XDG_CONFIG_HOME` is not used for discovery). Browser
recording rejects `--audio` (native only); `--record-only --audio`
records the sidecar for a later export. Sound assets must be
prepared before recording (`horizon-prepare sounds`) — without them
the track is still the valid recorded audio (silent/quiet), reported
via `peak`/warnings in the `audio` section of `summary.json`;
silent/quiet windows (sparse Minecraft music included) warn but
never fail:

```bash
LIVECAM_TOKEN=... bun run tools/cinematic_video.ts \
  --recorder native --export-camera pose --audio --audio-bitrate 160k \
  --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
  --horizon-client /path/to/horizon-client --horizon-resources /path/to/horizon-client/26.3 \
  --scene-config tools/cinematic_scenes_seed1234.json --shot-config tools/cinematic_shots_seed1234.json \
  --out-dir /tmp/cinematic-video --width 640 --height 360
```

**Per-shot time and sound cues (`time_set` / `sound_events`).** A shot
may set `time_set` (integer ticks, 0..24000) to record at an exact
world time instead of the default; omitting it preserves the
historical `time set day` exactly. A shot may also schedule
`sound_events`: each cue has `at_ms` (nonnegative offset from the
segment-start capture, not past the shot duration), a resource-location
`sound` (e.g. `minecraft:music.overworld.meadow`, no whitespace/control),
and optional `source` (vanilla category `master`/`music`/`record`/
`weather`/`block`/`hostile`/`neutral`/`player`/`ambient`/`voice`,
default `master`), `target` (default the recording `--name` player),
`pos` `[x,y,z]`, `volume`, and `pitch` (finite positive, ≤10), and
`min_volume` (finite, 0..1; vanilla `minVolume`). Unknown
or malformed fields are rejected during shot-config validation:

```json
{
  "record_seconds": 7,
  "time_set": 7000,
  "sound_events": [
    {"at_ms": 0, "sound": "minecraft:music.overworld.forest", "source": "music", "volume": 0.5, "min_volume": 0.12},
    {"at_ms": 900, "sound": "minecraft:entity.wolf.ambient", "source": "master", "volume": 1, "min_volume": 0.5}
  ]
}
```

Cues run through the server admin API as
`playsound <sound> <source> <target>` (plus the trailing
`<x> <y> <z> <volume> <pitch>` group when pos/volume/pitch/min_volume
are given, with a final `<minVolume>` argument when `min_volume` is
supplied; a volume/pitch/min_volume cue without `pos` uses the scene
center as its pos, and a missing volume/pitch defaults to `1`).
`min_volume` is the standard vanilla way to keep a cue audible beyond
the 16-block base range — with `volume` ≤ 1 a target farther than
16 blocks hears nothing without it, while the camera body orbits
~23–50 blocks from the scene center — without making `volume` huge:
out-of-range listeners hear the cue at that controlled quieter level
near them, so making music quieter for an orbiting body means
lowering its `min_volume` (the production fixture uses 0.12 for
music vs 0.5/0.45 for accents). They execute only **after** the segment-start capture
(`startCap`), chunked into the hold sleep that follows it with admin
execution time absorbed into later sleeps (real elapsed time, so the
hold/path end is not overrun by cue latency), and are logged with
their command/status in `sceneLog["sound_events"]`; a failed cue
fails the scene rather than being silently dropped. The
placement is deliberate: sound is a transient packet, so a cue started
before recording or before the segment start will not necessarily
exist when seeking to that segment in replay — do not move cues
earlier. When any cue in a shot has `source` `music`, the harness
also automatically sends `stopsound <target> music` 250 ms before the
end of the logical hold (at 0 ms when the hold is no longer than
250 ms; target is the music cue's `target`, else the recording
player), through the same checked admin path with the same
real-elapsed absorption, logged as a cue entry in
`sceneLog["sound_events"]` and failing the scene on error; shots
without a music cue get no stop. This end-of-scene stop must be
inside each recorded segment because vanilla/Horizon music is a
long-lived client sound, while segmented replay export seeks forward
through one continuous replay session and does not reset/stop client
audio on ordinary forward seeks — without the recorded `stopsound`
packet, music from earlier scenes (e.g. meadow/forest) would continue
underneath later scenes. Finite one-shot accents (e.g. the 900 ms
`master` cue) need no such stop. The production fixture (`tools/cinematic_shots_seed1234.json`)
uses this for every scene: deliberately quiet biome music at 0 ms
(volume 0.5, `min_volume` 0.12, `music` — out-of-range listeners
hear `min_volume`, so this is what keeps the bed below the accents),
a primary accent at 900 ms (volume 1, `min_volume` 0.5, `master` —
village bell, forest wolf, ice rabbit, cherry bee loop, mountain
goat, desert camel), and a second mob-ambience accent around 3 s
(volume 1, `min_volume` 0.45, `master` — village cat, forest fox,
ice polar bear, cherry sheep, mountain llama, desert rabbit),
relying on the center-pos and recording-player defaults; with
`--audio` those cues are heard live by the recording player and
land in the whole-record sidecar, so export only trims them onto
the kept frames (re-exporting without a sidecar cannot recover
them — re-record with `--audio` instead).

**Verifying live-audio parity (`tools/verify_audio_parity.ts`).** The
production claim is that cinematic `--audio` captures the *recording*
player's live audio — exactly what a real player receives at the
recording pose. This harness checks that claim with a second real
player: it runs the camera role (`CameraBot`) and a verification role
(`VerifyBot`) as **sequential** native-client passes on the same server
(they must not run simultaneously, or both would mix into the same
PulseAudio monitor), teleports each pass's player to the exact same
body pose, primes the cue sound (see below), then fires one identical
deterministic cue matrix through the server admin API and compares
the two PulseAudio captures (`camera.raw` / `verification.raw`) plus a
report (`audio-parity-report.json`) in `--out-dir`:

```bash
LIVECAM_TOKEN=... bun run tools/verify_audio_parity.ts \
  --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
  --horizon-client /path/to/horizon-client --horizon-resources /path/to/horizon-client/26.3 \
  --out-dir /tmp/audio-parity
```

The default pose is a high empty-sky body pose for seed 1234
(`x=0 y=180 z=0 yaw=0 pitch=0`; override with `--x/--y/--z/--yaw/--pitch`);
sound positions are derived from the eye height `bodyY + 1.62`, so the
center cue sits at the player's eye exactly as a real player hears it.
Every matrix cue is the same fixed single-file sound
(`minecraft:block.note_block.bell`, volume 2, pitch 1, `master`,
targeted only at the active pass player) — center, +8x, −8x, +12y,
+16z, +24z — under deterministic clear-weather/day conditions with any
music bed stopped first. Volume 2 (not 1) is deliberate: in
Horizon/vanilla semantics `playsound` volume above 1 extends the
attenuation range (≈16×volume blocks, so 32 here) instead of
amplifying, putting every matrix cue inside the falloff (vanilla-style
gains ≈1, 0.75, 0.75, 0.625, 0.5, 0.25) with no `min_volume` floor
masking the positional attenuation; the old volume-1 matrix sat the
+16z cue exactly on the zero-gain boundary and floored the far cue
with `min_volume 0.5`, testing neither. Each pass also **primes** the
exact bell sound twice — *early*, immediately after the join/world-ready
wait and before gamemode/teleport, at the controlled eye coordinates
with a prime-only `min_volume` of exactly 0.01 (`PRIME_MIN_VOLUME`;
matrix cues carry no `min_volume` at all and are unchanged — without
a positive `minVolume`, Horizon/vanilla suppresses a positional sound
for a target outside the 32-block range, and a fresh player joining
at the world surface can be far outside that range from the sky eye
pose before teleport, so a no-`minVolume` prime might never reach the
client and the decode cache would not be warmed; priming is not
positionally meaningful and may be repositioned/attenuated by vanilla
`minVolume` semantics from the stale pre-teleport listener — it exists
only to force delivery/decode-cache warming before teleport) — then
teleports, waits for the pose under
explicit tight tolerances (0.1 blocks horizontal rather than the
shared helper's loose 5-block default; the observed
position/yaw/pitch from the native `status` reply is gated and
recorded per pass in the report as `observed_pose`), stops
music/master sounds, and waits a fixed long slack (8s, ≳11s from the
first prime to the capture) before capturing: Horizon's engine
decodes static sounds asynchronously, so a fresh client's first play
can attach seconds late under load, skewing the first onset
intervals — or, worst case, leaking a prime panned from the stale
pre-teleport pose into the capture to mask the center cue, including
when both passes are contaminated identically. Time, not `stopsound`
(stop-before-attach is unproven), is the guarantee, backed by a
pre-matrix guard: the window before the earliest legitimate center
onset is measured (`pre_cue` in the report) and any cue group
beginning materially before its scheduled time hard-fails instead of
counting as a matrix cue. Priming runs per pass (the cache is per
client) and outside the capture, which then starts immediately before
the matrix and holds exactly the six cues. Detection uses a −45dB RMS
absolute floor above observed low-level Pulse/client noise (~0.003
RMS) while still passing the quietest real cues. The passes are
compared by cue onset spacing (≤150ms between passes), peak/RMS
(≤3dB), and stereo balance sign/shape (±x cues opposite-signed, far
quieter than center are hard checks; center/above/ahead cues landing
off-center in *both* passes is a reported warning, since the harness
validates equivalence of two real clients rather than idealized
vanilla pan correctness — while any pass-vs-pass disagreement stays a
hard failure; read a both-passes-off-center warning alongside the
passes' `observed_pose`/`pre_cue` report evidence before accepting
the shared-pan explanation, since a delayed-prime leak or stale pose
can make both passes agree on the same wrong balance); samples are
never required to be bit-identical, since
two live client/CPAL/Pulse sessions jitter. A PASS proves a
sequential controlled fixed-cue comparison of two real player clients
at the same body/eye pose validating positional
attenuation/panning/timing equivalence within those tolerances — not
every random ambient/music variant (which is exactly why the cues are
fixed). Exit code 0 means parity passed; nonzero means parity failed
or setup failed, with per-cue measurements and failure reasons in the
report. Prerequisites: a running server with this mod plus its admin
API file, the mod token (`--mod-token`/`$LIVECAM_TOKEN`), prepared
sound resources (`horizon-prepare sounds` — without them the bell cues
are silent and the count check fails), PulseAudio with a monitor
source, and `ffmpeg` (`--ffmpeg-path`).

Recording defaults to `--recorder native`: the `horizon-client` joins
the server directly (no web root/resources, relay, browser, or OPFS)
and `studio record` runs over its control socket — this is the
reliable production recorder. `--recorder browser` keeps the original
Horizon Web path as an explicit web-validation mode; it additionally
needs `--web-root`/`--resources`, and browser recording can time out
on CPU/SwiftShader during biome jumps (terrain meshing stalls), so
treat browser mode as validation, not production. The browser
viewport size (`--browser-width`/`--browser-height`, default 320×180)
is decoupled from the export size (`--width`/`--height`, default
640×360); `--render-distance` (native recording, default 6, valid
2..32) sets the recording client's render distance:

```bash
LIVECAM_TOKEN=... bun run tools/cinematic_video.ts \
  --recorder native \
  --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
  --horizon-client /path/to/horizon-client --horizon-resources /path/to/horizon-client/26.3 \
  --scene-config tools/cinematic_scenes_seed1234.json --shot-config tools/cinematic_shots_seed1234.json \
  --out-dir /tmp/cinematic-video --name CameraBot --fps 8 --width 640 --height 360 --render-distance 6 --export-camera pose
```

Artifacts in `--out-dir`: `cinematic.mp4` (the deliverable; with
`--audio` it carries the muxed AAC track),
`multibiome.mcpr` + `recording-manifest.json` (reusable recording and
its per-scene timing; with `--audio` the manifest also carries
`recording_audio` clock-sync metadata), `recording-audio.wav`
(control backend) or `recording-audio.raw` (pulse backend) (with
`--audio`: the whole-record live-audio sidecar export trims),
`audio/` (with `--audio`: per-segment trimmed `.wav` files and
`combined.wav` behind the mux; `summary.json`'s `audio` section
reports `capture_mode` (`horizon_control_audio_api` or
`live_recording_player_audio`), the backend, the source,
sidecar/clock-sync, per-segment recording-interval trims/durations/
peak, and warnings), `summary.json`
(full run evidence), `frames/`
(per-scene exported frames), `frames-sequence/` (the renumbered
sequence fed to ffmpeg), `proof/` (first/last frame of every segment),
`.native-scratch-*/` / `.native-record-scratch-*/` (isolated
native-client game/home/XDG dirs; the caller's `HOME` is preserved for
X/EGL and isolation uses the `--home` flag plus `HORIZON_HOME`/XDG).
`--skip-record` reuses an existing `.mcpr` + manifest (`--mcpr` /
`--manifest`, defaulting to the files above) and runs only the export
phase (with `--audio`, only when the matching recording-audio
sidecar — `.wav` or `.raw` by manifest capture mode — plus manifest
clock-sync metadata are present — otherwise it
fails instructing a re-record with `--audio`); `--record-only` stops
after the manifest (and the sidecar, with `--audio`).

## Documentation map

- [`docs/control-api.md`](docs/control-api.md) — endpoint contracts, error
  codes, CLI reference, and the `studio record` split. Start here for exact
  request/response shapes.
- [`docs/cinematic-production.md`](docs/cinematic-production.md) — operator
  workflow: prepare the server/world, scout biomes and mob scenes, frame
  shots, move the camera, record, and reset safely; includes a
  troubleshooting table.
- [`docs/validation-matrix.md`](docs/validation-matrix.md) — planned
  multi-biome validation scenes (biomes, mobs, day/night, paths, shaders,
  streaming vs. timelapse) with expected evidence and failure signatures.
  Marked as a plan until executed.

## Limitations

Hard limits — plan shoots around these; they are not bugs to "fix" by
retrying:

- **The server mod does not render or encode video.** It controls the camera
  body, loaded/ticking chunks, and the tick rate only. Live viewing still
  needs the browser/real client connected as the camera player; recording
  needs that client's `studio record` (`.mcpr`), OBS, or `MediaRecorder`.
  Timelapse responses say so explicitly (`recording_note`).
- **One active path per camera body at a time** (one server-wide active
  path): starting a new path replaces the old one. There is no multi-camera
  choreography in one mod instance.
- **A real player body is required.** The camera account must actually be
  online (it is a normal player body); a missing/offline player returns
  `404`. The mod does not fake a disembodied camera.
- **Entity visibility follows the body, not just the view center.** View
  center steers chunk streaming around a look target, but mobs/players are
  tracked around the body position. If the body is far from the subject,
  entities can be missing even while terrain renders — move/teleport the
  body near the subject (see the shooting notes in
  [`docs/cinematic-production.md`](docs/cinematic-production.md)).
- **The control plane must stay local/private.** Plaintext HTTP, bearer
  token, loopback by default. Do not expose it to a network you do not
  fully trust.
- **Browser WebGPU performance depends on the GPU.** Low FPS, stutter, or a
  black canvas in the browser are client/GPU/relay symptoms first; the mod
  has no render-resolution, FPS, or shader controls.
- **Shader support is Horizon Web/client-side and not controlled by this
  mod.** A shader-pack problem (e.g. black/garbled frame with shaders on,
  correct with them off) belongs to the web/client checkout, not here.
- Requests are HTTP/1.1 with `Connection: close` and a bounded body
  (256 KiB); at most 32 connections are handled concurrently (excess
  connections are closed before authentication, without spawning a thread);
  there is no TLS, WebSocket, or chunked upload.
- Tick-rate changes use the vanilla `tick rate N` command (1..10000); very
  high rates advance the world (and block-entity/random ticks) fast and can
  overload a server. Timelapse speed also compresses path wall-clock time —
  see [`docs/control-api.md`](docs/control-api.md).

## License

MIT — see [`LICENSE`](LICENSE) (Copyright 2026 nglmercer).
