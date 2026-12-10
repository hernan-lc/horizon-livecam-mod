# Cinematic production guide

Operator workflow for shooting a multi-biome cinematic with the livecam
server mod: prepare the server, scout scenes, place the camera body, move
it, record in the browser/client, and reset safely. Endpoint shapes and
error codes are **not** repeated here — see
[`control-api.md`](control-api.md). Hard limits (one path at a time, real
player body required, server renders no video, entity tracking follows the
body, shaders/GPU belong to the client) are summarized in the README's
[Limitations](../README.md#limitations); plan around them rather than
fighting them.

Status: a village timelapse has been validated end-to-end in prior project
work, and `tools/validate_browser_recording.ts` can smoke-test a short
`.mcpr` recording against your own setup. The multi-biome scene set below,
and the matrix in [`validation-matrix.md`](validation-matrix.md), are the
**plan to execute** — do not report a scene as validated until you have run
it and kept the artifacts listed in
[Artifacts per scene](#9-artifacts-per-scene).

## 1. Prepare the server, world, and config

Do this once per machine/world, before scouting:

1. **Keep the server ticking when empty.** On a dedicated livecam server,
   set `pause-when-empty-seconds=0`. Otherwise Horizon/vanilla pauses an
   empty server (default 60 s after the camera disconnects) and mutating
   commands — including the timelapse stop you need after a disconnect —
   can no longer run:

   ```bash
   horizon-server --dir SERVER config set properties.pause-when-empty-seconds=0
   ```

2. **Enable the listener.** In `livecam-server.toml` (fallback
   `SERVER/config/livecam-server.toml`, or per-world override
   `SERVER/world/serverconfig/livecam-server.toml` — see
   [`control-api.md`](control-api.md#configuration-file-location)) set a
   random `token` of at least 16 characters, keep `bind = "127.0.0.1:8765"`,
   and set `camera_player` to the account the browser/client will join as
   (default `CameraBot`). Restart the server; the listener stays off while
   the token is `change-me` or too short. Never commit or share the token.

3. **Use a disposable/test world.** Cinematic work teleports a body around,
   accelerates ticks, and may pen mobs or change time/weather with your
   normal operator tools. Shoot in a world you can afford to alter, and
   keep a clean copy to return to. (Time/weather/dressing commands are
   server-operator tools outside this mod — livecam has no time/weather
   endpoint.)

4. **Verify the control plane before involving the browser:**

   ```bash
   TOKEN=... # your livecam-server.toml token
   curl -s http://127.0.0.1:8765/v1/status -H "Authorization: Bearer $TOKEN"
   bun run tools/livecam_ctl.ts status   # needs $LIVECAM_TOKEN or --token
   ```

   Expect `"ok": true`, `"server_active": true`, a tick that advances
   between calls, and `"listener": {"enabled": true, ...}`. A frozen tick
   with an empty server usually means the pause setting above was missed.

5. **Optionally smoke-test without burning a shoot.** The dev harness
   drives an external Horizon Web checkout + a short timelapse and checks
   the resulting `.mcpr` structurally (see the README's
   [Browser recording validation](../README.md#browser-recording-validation-dev-harness)).
   It uses headless SwiftShader, so it proves plumbing/recording, not GPU
   look or performance.

## 2. Scout biomes and mob scenes

Scout **offline from the shoot**: join as the camera body, teleport around
the world, and build a scene card per location before any recording. For
each candidate scene, record the aiming coordinates (body position plus
yaw/pitch), what lives there, the light, and the framing exceptions. Pick
vantage points with clear lines to the subject and enough airspace for the
body to move without clipping terrain during a path.

Biome notes (framing risks to check while scouting, not guarantees):

| Biome/scene flavor | Scout for |
|---|---|
| Village / plains | Village structures give scale and occlusion; check villagers/golem are present and where they wander; open sightlines for wide establishing shots. (Prior validated timelapse: village.) |
| Forest | Canopy/trunk occlusion — find clearings and vertical gaps; animals partially hidden by leaves is a framing bug, not a mod bug. |
| Desert | Flat, bright, few landmarks at distance — yaw reference points are scarce; mark coordinates carefully and expect harsh contrast on a bright client. |
| Snow / ice | White-on-white subjects (e.g. pale mobs) can vanish; pick angles with tree/building contrast behind them; slippery-looking surfaces are cosmetic only. |
| Ocean / river / swamp | Water surface and fog cut visibility; the body needs to be near the action (see §3); swamp trees/fog need closer framing. |
| Mountain / cave edge | Cliff faces and cave mouths give strong reveals, but interiors go truly dark at night — scout the light you will actually shoot; do not assume client dynamic lighting helps. |

Mob scenes, in scout order:

- **Passive animals (cows, sheep, pigs, chickens, horses, etc.):** confirm
  a herd is actually in the chunk area you will keep loaded, note how fast
  they cross frame, and choose a body position close enough that they stay
  tracked (see §3). Moving animals are also your best timelapse subject:
  tick-rate speedup reads clearly on them.
- **Villagers + golem:** check the village is populated and the golem is
  spawned; wander loops mean the shot needs width or a slow path, not a
  tight fixed frame.
- **Hostile mobs (only if contained):** pen/fence an off-camera staging
  area first so the set piece is repeatable, and confirm in the scout pass
  how they behave around a spectator body in your build before rolling.
  Never rely on untamed hostile spawns for framing; if they despawn or
  wander off mid-take, that is a world-staging problem (see
  [Troubleshooting](#10-troubleshooting)).
- **Day / night / weather variants:** scout each lighting state you intend
  to shoot. Night needs visible light sources in frame (lamps, lava,
  village lights) or the shot is black regardless of camera work; weather
  and fog shorten usable sightlines — move the body closer instead of
  zooming (the server body path has no zoom; yaw/pitch only — the
  harness's export poses can additionally interpolate an optical
  `fov_start`/`fov_end` zoom, see §6, but that never moves the body).

Exit the scout pass with a shot list (§7) containing real coordinates.
Do not scout on the clock during a take.

## 3. Place the camera body; load chunks; keep entities visible

Two different systems place the world around the shot, and they are not
interchangeable:

- **The body position drives entity tracking.** Mobs and players are
  tracked around the body, so a body parked far from the subject can render
  terrain while the subject is missing. **Rule: put the body near the
  action.** View center alone does not bring entities to you.
- **View center steers chunk streaming.** `POST /v1/camera/view-center`
  points the body's chunk stream at a block `(x, z)` without moving the
  body — use it to pre-stream the terrain the camera will look at (e.g. a
  village at the end of a path) while the body is still staging.
- **Chunk areas keep chunks loaded (or ticking) away from the body.**
  `POST /v1/camera/chunk-area` keeps the square of chunks within
  `radius` (0..32) of a block center loaded, or *ticking* with
  `ticking: true`. Use loaded areas for static scenery that must not
  unload, and ticking areas for scenes whose mobs/block entities must keep
  simulating away from the body. Larger radii cost server work — size them
  to the scene, not to the world.

Practical placement sequence per scene:

1. Teleport the body to the scene vantage (yaw/pitch set; a missing
   rotation component keeps the current one). Teleport alone does not set
   spectator mode — `POST /v1/timelapse/start` does (fixed form), and is
   the usual way to open a shot.
2. Set view center on the subject chunk and, if the subject is beyond the
   body's neighborhood, a chunk area on the subject. For a moving path,
   cover the path corridor/endpoint, not just the start.
3. **Warm up before rolling:** wait until terrain has paged in and the
   subject entities are visibly present in the browser. Recording the
   chunk-pop-in is a scouting failure. (The dev harness automates an
   equivalent "joined and terrain loaded" wait before recording.)
4. Re-check after every teleport cut: new body position = new tracked
   entity set. An empty meadow after a cut usually means the body is not
   near the herd, not that the herd despawned.

Between scenes, clear what you set: `POST /v1/camera/stop` (or a timelapse
stop) clears the view center, but chunk areas are cleared only by
`POST /v1/camera/chunk-area` with `off: true` — areas from the last
scene otherwise linger. See [`control-api.md`](control-api.md).

## 4. Connect the browser / Horizon Web client and control the camera

Rendering, connection, and shaders belong to the external Horizon Web/relay
setup, not this mod. Manual setup follows your web checkout's own
instructions; the contract livecam needs is simply:

- the browser/client joins the game server **as the `camera_player`
  account** through your relay/web page, and
- that account shows up in `GET /v1/players` / `/v1/status` while you shoot.

If the body is not listed, every camera command returns `404` — the mod
never fakes an offline body. Confirm spectator state in status output
before a take (timelapse-start sets it; a bare teleport does not).

Control surfaces (all shapes in [`control-api.md`](control-api.md)):

- **Vue scouting cockpit** at `http://127.0.0.1:8765/` (no auth on the page
  itself; paste the token per session — page-memory only, never stored) for
  live player/status watch (manual or auto-refresh), teleports, view-center/
  chunk-area, bookmarks, path building, scout-JSON export/import, and an optional
  embedded/opened external viewer URL. The cockpit itself renders nothing:
  the external Horizon Web/native viewer beside it does the rendering. See
  [`control-api.md`](control-api.md#get--scouting-cockpit-panel).
- **curl** against `/v1/*` — the only surface besides the panel that covers
  view-center, chunk-area, path, and camera-stop.
- **`tools/livecam_ctl.ts`** — `status`, `teleport`, `tick-rate`,
  `timelapse-start` (fixed or `--points`), `timelapse-stop`. It has no
  view-center/chunk-area/path/camera-stop subcommands; use curl for those.

Keep exactly one operator driving the body at a time. There is a single
active path and a single timelapse owner: a successful timelapse start
records its player as owner, and a stop naming a different player returns
`409` (`active_timelapse_owner` in the body) without resetting anything —
handy against typos, fatal to "two operators" workflows. When in doubt,
stop with the player omitted and let it target the active owner.

## 5. Camera moves: cuts, paths, orbits, timelapse tick rates

- **Teleport = cut.** Instant, editorial. Use between scenes and to reset
  framing. No transition is rendered by the mod.
- **Path = continuous body move.** `POST /v1/camera/path` (or timelapse
  start with `points`) moves the body piecewise-linearly through
  `[x, y, z, yaw, pitch]` points: equal time per segment, shortest-angle
  yaw, body teleported to the first point immediately, then every
  `path_teleport_interval_ticks` (default 2, clamped 1..20 in config) and
  exactly onto the last point. Smaller interval tracks entities more
  accurately at more teleport/network cost. One path at a time; a new path
  replaces the old.
- **Orbit = sampled path.** Generate evenly spaced points on a circle
  around the subject, each yaw/pitch aimed at the subject; equal segment
  time then gives roughly equal angular speed. Keep the radius inside the
  chunk area you set. (You compute the points; the mod only interpolates.)
- **Duration is in nominal ticks, not wall-clock.** `duration_ms` converts
  at 20 tps (`duration_ms / 50` ticks, rounded up) and the path advances
  one tick per server tick. At the default 20 tps a `60000` ms path takes
  60 s; at tick rate 200 it lands in ~6 s of wall-clock and teleports far
  more often. **Always compute the wall-clock length at your chosen tick
  rate before rolling** — most "path/tick desync" reports are this
  arithmetic, not a bug. The same speedup applies to the world: crops,
  mobs, and block entities simply tick faster, which is the timelapse
  effect and also the overload risk at very high rates (1..10000).

Example path timelapse via the CLI (existing supported form; coordinates
are illustrative — use your scouted values):

```bash
LIVECAM_TOKEN="$TOKEN" bun run tools/livecam_ctl.ts timelapse-start \
  --tick-rate 200 --duration-ms 60000 \
  --points "0,80,0,0,0;50,80,50,90,0"
# wall-clock at 200 tps is ~6 s, not 60 s — see above
```

Start/stop discipline:

1. Start recording **before** the move (handles for chunk warm-up and the
   first teleport), and keep it running until the body settles.
2. Watch `GET /v1/status`: `active_path.progress` should advance
   monotonically; a frozen tick means a paused/stalled server (§1), not a
   slow path.
3. End takes with the matching stop (§6). `/v1/camera/stop` ends a path +
   view center but leaves an elevated tick rate running; only
   `/v1/timelapse/stop` resets the rate to 20 (even if the matched owner
   is offline — but it still needs a ticking server, hence §1).

## 6. Record: `studio record` / `.mcpr`, OBS, or MediaRecorder

Pick one capture method per take; the server side is identical. In all
cases the mod's timelapse response `recording_note` is correct: the server
does not render video.

| Method | What you get | Strengths | Limits |
|---|---|---|---|
| `studio record` → `.mcpr` (client) | Packet recording in the browser (OPFS), replayed client-side | Re-viewable/recapturable later; small; harness can validate structure | Not a video file; replay/export need the client; capture is only as good as the packets sent |
| OBS (window/display capture) | Finished video of the rendered tab | Editor-ready file; records exactly what the audience sees | Bounded by live browser FPS/resolution; no packet replay |
| Browser `MediaRecorder` (where the hosting page offers it) | Finished video from the tab | No extra install; same "what you see" property | Page-dependent availability; same live-render limits as OBS |

Canonical `.mcpr` take (client commands run in the browser/client, not
against this mod — there is no `/v1/...` route for them):

```
POST /v1/timelapse/start          (mod: spectator + tick rate + placement/path)
studio record start ...           (client: begin capture)
studio record status              (client: confirm active / packet count growing)
... take runs; watch /v1/status on the mod side ...
studio record stop                (client: finish; yields the .mcpr path)
POST /v1/timelapse/stop           (mod: stop path, clear view center, rate -> 20)
```

Real segment timing must come from the client's own recording clock:
the harness reads each segment's start/end from the `elapsed_ms` in
`studio record status` replies (manifest `start_elapsed_source` /
`end_elapsed_source` = `studio_record_status`). The harness's local
clock (`local_clock`) is a fallback only, used when a status reply
yields no elapsed time; it can be hundreds of milliseconds adrift of
the recording, which shifts exported segment boundaries and makes
sound cues/music start late. If a manifest shows `local_clock` for
every segment, treat its timing as suspect and check the status replies
(a successful reply carries `error: null` — that is not a failure).

For OBS/MediaRecorder, start the capture before timelapse-start, stop it
after timelapse-stop, and slate the scene id in the file name or log (§8).
To turn a `.mcpr` into video: replay it in the client and capture the
replay with OBS/MediaRecorder, or use the production harness
`tools/cinematic_video.ts`, which records one multi-scene `.mcpr` with
per-scene timing (`recording-manifest.json`): each shot's orbit is
baked into the recording as a dense server camera path
(`POST /v1/camera/path`, ~250ms `[x,y,z,yaw,pitch]` samples with a
tick-rate-compensated duration, stopped after the segment end). The
harness sleeps a 200ms camera-path pre-roll
(`CAMERA_PATH_PREROLL_MS`) after starting the path and *before*
capturing the segment start, so the path-activation/teleport packets
are already in the `.mcpr` at `start_ms`; capturing the start at the
POST instant raced the first teleport (replay still reported the
pre-path vantage and readiness waited for a pose that was not there
yet). The total sent path duration is unchanged — the first
pre-roll milliseconds are deliberately discarded so the initial
teleport is not visible as a jump, the hold after the start capture
is `shot_ms - preroll_ms` so the end capture aligns with the
original path end, and the exported segment is the shot duration
minus the pre-roll. Manifest `frames_expected` and the export frame
count are computed from the actual segment duration
(`segment.duration_ms`, via `segmentFrameCountForDurationMs`), not
the full shot duration — e.g. at 12 fps a 10000 ms shot exports 118
frames (9800 ms segment), not 120, and a 7000 ms shot exports 82, not
84; old full-duration manifests are unaffected because their
`duration_ms` is the full shot duration. Orbit poses are
camera/eye positions, but the server path teleports the player
entity origin (feet), so every dense server point (and the manifest
`start_pose`) subtracts the 1.62-block player eye height from Y
(`PLAYER_EYE_HEIGHT`): the body is placed so the rendered eye — and
the game audio listener, which follows the render camera — sits
exactly on the intended orbit. Export `camera pose` values stay at
eye positions; sound-cue positions are world positions and are
never converted. The manifest `camera_path` metadata therefore
records `preroll_ms` and a `start_pose` sampled from the orbit at
the pre-roll time (not the path's first t=0 point); a shot too short
to exceed the pre-roll fails validation. Export readiness expects
the manifest `camera_path` start pose, falling back to the scene
vantage, but verifies only the horizontal x/z position by default:
while the replay is paused for readiness the local body still
simulates and can fall (expected y=95 but status y=68 with exactly
 correct x/z in real exports) even though the chunk columns have
 streamed in, so vertical mismatch must not fail readiness (the
 export wait's vertical tolerance is effectively unbounded;
 `EXPORT_REPLAY_VERTICAL_TOLERANCE`) — and that whole position
 gate is skipped for warmup-shifted seeks, which capture from
 before the shot (see below). Exports deliberately pass
`--no-settle` to `export start` and capture a warmup head that is
discarded before proof/copy/encode — a harness workaround, not a
claim that upstream behaviour is correct. Horizon's native settle
is not compatible with segmented replay export here: while export
terrain is not ready, `export_draw` calls
`settle_export_replay()`, which advances the replay without
consuming a capture, and `export start` also pre-rolls standalone
replays (seeking 1000ms before the position and replaying ticks
to force remeshing), so native settle can consume/advance the
replay clock while waiting for terrain and destroy the segment
(a real run sought to 36485ms, queued one frame step, and ended
at the 249060ms recording end with zero frames written). Instead
each scene exports `frames + warmupFrames` in total
(`--export-warmup-ms`, default 2000ms = 24 warmup frames at
12fps; cap 10000ms, `0` disables): warmup handles settle/pre-roll
only — terrain finishing meshing after the export starts under
`--no-settle`. It cannot fix the village dark opening: a control
experiment with a radically higher village camera produced the
exact same first kept-frame brightness (mean 7.695), and frames
before the bright transition are pixel-identical across different
camera poses until the transition (≈1.58s into the production
segment), so the opening is not caused by the deterministic pose
being inside terrain and the 5deg camera tuning did not fix it.
The transition is tied to replay-time/body movement/lighting
reaching the target area; warmup shifted before the production
segment cannot fix it (even 4000ms leaves the first production
frame dark) because that movement has not happened yet. Production
instead trims the unusable opening editorially: each shot may set
`trim_start_ms` (default 0, must be below the shot duration), and
after the warmup head is discarded the first
`ceil(trim_start_ms * fps / 1000)` production frames are discarded
too (village: 1700ms in `tools/cinematic_shots_seed1234.json`, just
after the observed ≈1583ms transition at 12fps; no extra tail
recording is needed). Proof-frame validation still fails a
segment whose first kept (post-trim) frame is near-black/flat
(opening frame), even if the middle/last proof frames are healthy,
as a regression guard. The
replay seek is shifted to
`max(0, segment.start_ms - warmup_ms)` so the warmup head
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
carries `warmup_ms`, `warmup_frames`, total exported/collected,
discarded counts, plus `trim_start_ms`, `trim_start_frames`, and
`frames_trimmed`, with `seek_ms`/`segment_start_ms` staying the
production segment start and the shifted seek reported separately
as `capture_seek_ms`/`warmup_seek_ms` plus `warmup_shift_ms`).
Because the shifted capture position is before the baked
body/path start, warmup-shifted seeks skip the shot-start
expected-position readiness gate (player/chunk readiness still
applies); warmup `0` or an unshifted seek keeps that gate strict. The production export mode is
the explicit `--export-camera pose`, whose rendering uses
deterministic per-frame client camera poses rather than the
simulated replay body — a fallen paused body therefore does not
corrupt pose-mode frames and no keepalive is needed for it (the
baked server path exists mainly to move the body for
chunk/entity tracking). The CLI default stays
`--export-camera replay` (no camera commands, one bulk
`export step N`) for compatibility with existing invocations, but
baked replay mode remains fragile precisely because paused replay
physics can let the body fall — relaxing the readiness gate does
not fix frames rendered from a fallen baked camera. Pose mode also
covers old recordings without baked motion; roll/fov are
export-only (not in the server path API). An orbit may set
`fov_start`/`fov_end` (degrees, 10..170) instead of a constant
`fov` to zoom optically over the shot: the export-pose FOV lerps
linearly from start to end. Defaults are exact: `fov_start` falls
back to `fov`, then the shot-config `defaults.fov`, then 55;
`fov_end` falls back to `fov`, then the resolved `fov_start` (a
lone `fov_start` is therefore a constant framing, and a lone
`fov_end` zooms from the default/`fov` framing). Combining `fov`
with either start/end field is ambiguous and fails shot-config
validation. Optical FOV zoom is export-pose only: it does not
enter the server body path, so it does not affect the recording
body or the audio listener position (listener position depends on
the body path, never on FOV).
It then exports each segment in the native client and encodes a
single MP4 with ffmpeg — see the README's "Multi-biome cinematic video"
section for the exact command and artifacts. The harness records with
`--recorder native` by default (the `horizon-client` joins directly;
no browser/relay/OPFS) and is the reliable production recorder;
`--recorder browser` remains a web-validation mode and can time out
on CPU/SwiftShader during biome jumps (terrain meshing stalls).
The dev harness
(`tools/validate_browser_recording.ts`) automates the `.mcpr` sequence
above against an external web checkout and structurally validates the
recovered file (zip with `metaData.json` + non-empty `recording.tmcpr`).

**Opt-in live recording audio (`--audio`) — native recorder.** Adding
`--audio` records the game audio a real player receives, exactly as
received, and muxes it as an AAC track in `cinematic.mp4`
(`--audio-bitrate`, default `160k`). The capture backend is chosen
with `--audio-capture auto|control|pulse` (default `auto`):
`control` captures through the recording client's control API, and
`pulse` forces the legacy system-audio sidecar. The export camera
mode is irrelevant to audio (export only trims), `--record-only
--audio` records the sidecar for a later export, and a fresh browser
recording rejects `--audio` clearly. This replaces the removed
frame-stepped export capture: capturing during frame-stepped export
and tempo-adjusting (~1.2–1.6x) coupled timing/position to CPU
render-step wall time, not recording time, so it was not 1:1 with
what a player receives and could not be fairly compared with a
verification player.

- **Requirements (by backend):** `control` needs a compatible/custom
  Horizon client build whose control `hello` reply advertises the
  `audio` feature and whose live output stream is running — the
  upstream control audio API is not part of a vanilla Java client,
  and parity with vanilla beyond what the custom client's output mix
  proves should not be claimed. `pulse` needs PulseAudio running
  with a monitor source and `ffmpeg` with PulseAudio input support.
  The Pulse source is auto-detected with `pactl get-default-source`
  (fallback `devin_output.monitor`); override it with
  `--audio-source SOURCE`. With `auto` (the default) the harness
  probes `hello`, uses `control` when the feature is present, and
  otherwise falls back to `pulse`, logging which backend was
  selected; `--audio-capture control` instead fails clearly when
  the feature is unavailable. Either backend may be unavailable in
  a given environment — when neither works, omit `--audio` (the
  default video-only encode).
- **Environment handling:** the *recording* client is launched with
  `HORIZON_AUDIO=1` and no `HORIZON_NO_AUDIO`; the export client is
  launched silently. Without `PULSE_SERVER`, cpal/ALSA cannot reach
  the server, so the harness resolves it from the real
  `~/.config/pulse/*-runtime` symlinks (`<hash>-runtime ->
  /tmp/pulse-XXXX`, socket `native`) — discovery uses the caller's
  env/HOME, not the isolated scratch `XDG_CONFIG_HOME`. An explicit
  `PULSE_SERVER` you pass through is preserved. During recording
  there is only the one native client, so the monitor capture
  (pulse mode) — and likewise the control capture, which taps that
  one client's output stream — is unmixed.
- **Capture:** one whole-record capture runs for the live recording,
  started just before `studio record start` and stopped after
  `studio record stop`. In `control` mode the harness sends
  `audio record start <out-dir>/recording-audio.wav` (just before)
  and `audio record stop` (after) over the client control socket and
  spawns no external recorder: the client writes a standard WAV
  (32-bit little-endian float PCM, format 3) at the live output's
  actual sample rate/channels, and its capture counters/origin
  (`started_unix_ms`, `started_stream_frame`, `frames_written`,
  `bytes_written`, …) travel back in the replies. In `pulse` mode
  one raw s16le capture (`44100Hz`, stereo, no header to corrupt)
  runs into `<out-dir>/recording-audio.raw`: ffmpeg is invoked
  without a shell as `ffmpeg -y -f pulse -wallclock 1
  -fragment_size 4096 -frame_size 1024 -i SOURCE -f s16le -ac 2
  -ar 44100 recording-audio.raw` — the wallclock/fragment/frame
  options are Pulse *input* options before `-i`, so ffmpeg
  timestamps the input stream in wall time and the PCM timeline
  follows wall time closely (the recording client keeps a continuous
  cpal playback stream once launched, so the monitor emits
  continuous PCM, including silence). The game sets its audio
  listener from the render camera every frame, so positional
  attenuation/panning follows the recording player's eye (body path
  minus 1.62 eye height — see §6 above); a verification player
  following the same body path receives equivalent audio. A capture
  that cannot start, that reports `failed`/an error or zero audio
  data (control), whose input stream-start header is
  missing/malformed (pulse), or that produces no bytes fails the
  run — audio is never silently omitted. On interruption/error an
  active capture is stopped best-effort during cleanup without
  masking the original error. Manifest `recording_audio` records
  `capture_mode` (`horizon_control_audio_api` for control,
  `live_recording_player_audio` for pulse), the resolved
  `audio_backend`, actual format, and actual file byte count in
  `bytes` (WAV header included, so exact-size relocation validation
  is unchanged); control manifests also carry header-excluded
  `data_bytes` plus `frames_written`/`frames_pushed`/
  `started_stream_frame`/`ended_stream_frame`/`started_tick`/
  `duration_seconds` and, when known, the output device/sample
  format.
- **Clock sync (honest tolerance):** the manifest's
  `recording_audio.clock_sync` persists capture start/stop wall
  times, source, sample rate/channels, bytes, sync samples, the
  `studio record start` bracket, and a recording-zero estimate.
  Semantics: recording elapsed `E` ms (authoritative
  `studio_record_status`) maps to capture-relative
  `(capture_offset_ms + E) / 1000` seconds, where
  `capture_offset_ms = recording_zero_wall_ms −
  capture_started_at_ms` and `recording_zero_wall_ms` is estimated
  by intersecting per-sample zero intervals
  `[wall_before_ms − elapsed_ms, wall_after_ms − elapsed_ms]` from
  bracketed `studio record status` samples (5 by default), with the
  record-start bracket as an elapsed=0 interval and
  `capture_started_at_ms` as a lower bound (record start is only
  issued after the capture stream start is known, so the estimate
  never precedes it). The midpoint/uncertainty samples remain in
  the metadata for audit. Crucially,
  `capture_started_at_ms` is the origin of the PCM timeline in the
  sidecar — *not* any process spawn time. In `pulse` mode it is
  the Pulse input stream's wallclock initial PTS as reported by
  ffmpeg's stderr input header (`Duration: ..., start: <epoch
  seconds>`, parsed to epoch ms): ffmpeg initializes the Pulse
  input a little after spawn (tens of ms in measured runs), so
  spawn-time alignment would be systematically late by that startup
  latency; spawn is retained only as diagnostic
  `process_spawned_at_ms` and never used for alignment, and startup
  waits a bounded time (default 5 s) for the input header and fails
  clearly if it is missing or malformed — there is no spawn-time
  fallback. In `control` mode it is the capture's
  `started_unix_ms` returned by `audio record start`, which removes
  the ffmpeg startup/stream-start parsing from the origin entirely —
  but this does **not** make synchronization sample-accurate: the
  origin still arrives over the control plane, so the same
  tens-of-ms class of residual uncertainty below applies. Do not
  claim sample-accurate control sync either.
  The reply's elapsed value is generated somewhere inside its
  roundtrip, so each sample only brackets recording-zero to its
  interval; intersecting samples (plus the record-start bracket and
  capture-start lower bound) gives
  `offset_uncertainty_ms` as the intersection half-width when
  consistent, with a clamped median fallback (marked
  `interval_consistent: false`) when it is not. This is
  control-plane synchronization with residual uncertainty in tens
  of ms under CPU load — not sample-accurate hardware timestamps;
  do not claim sub-ms/few-ms or sample-accurate sync. On
  `--skip-record`/export the estimate is recomputed from the stored
  raw samples/bracket, so sidecars recorded with the older
  midpoint-median estimator benefit without a re-record.
- **Export/muxing:** export captures nothing. For each segment the
  sidecar is trimmed at the recording interval its kept frames
  represent — segment `start_ms` plus, when `trim_start_ms` is set,
  its discarded frame count (`ceil(trim_start_ms * fps / 1000)` —
  the export warmup head is export-only and never shifts production
  audio) — for exactly `kept_frames / fps` seconds; a tail shortfall
  is silence-padded to that exact duration (with a warning in
  `summary.json`), never tempo-warped. Legacy pulse sidecars keep
  decoding as headerless raw s16le with the historical
  `-f s16le -ar/-ac` input overrides, while control WAVs are decoded
  as self-describing WAVs (no raw input overrides; ffmpeg reads the
  file's own format/rate/channels) and normalized to `pcm_s16le`
  segment WAVs with the same trim/pad/resample chain. Duration and
  shortfall math uses audio-data bytes at the correct
  bytes-per-sample (2 for s16le, 4 for float WAV, header excluded),
  and peak/RMS analysis parses both formats. Segments are
  concatenated in scene order and muxed with
  `-map 0:v -map 1:a -c:a aac`.
  `--skip-record --audio` reuses a recording only when its matching
  sidecar (exact manifest byte count) and clock-sync metadata are
  present — searched alongside the manifest, then in `--out-dir`,
  then at the record-time path — and otherwise fails instructing a
  re-record with `--audio`.
- **Sound assets:** prepare them before recording
  (`horizon-prepare sounds`). Until then (the client logs
  `no sounds in the active resources`) the muxed track is still the
  valid recorded audio but silent/quiet; `summary.json`'s `audio`
  section reports `capture_mode` (`horizon_control_audio_api` or
  `live_recording_player_audio`), the resolved backend, the source,
  sidecar/clock-sync, per-segment recording-interval
  trims/durations/peak, and silent/quiet warnings instead of
  pretending sound exists. Silent/quiet windows — sparse Minecraft
  music included — warn only, never fail. Environments with neither
  a control-capable client nor a PulseAudio monitor should simply
  omit `--audio` (the default video-only encode); `--skip-record`
  export accepts either sidecar format by manifest `capture_mode`.

**Per-shot time (`time_set`) and scheduled sound cues (`sound_events`).**
Each shot in `tools/cinematic_shots_seed1234.json` may set `time_set`
(integer ticks 0..24000) to choose its lighting exactly — recording
sends `time set <time_set>` for that scene, and omits the field to keep
the historical default `time set day` unchanged. Production times are
village 5000, forest 7000, ice 6000, cherry 9500, mountain 3500, and
desert 10000.

A shot may also schedule `playsound` cues while it records:

```json
{"at_ms": 0, "sound": "minecraft:music.overworld.meadow", "source": "music", "volume": 0.5, "min_volume": 0.12}
```

`at_ms` is a nonnegative offset from the segment-start capture and
must not exceed the shot duration; `sound` is a resource location
(no whitespace/control); `source` is a vanilla category (`master`,
`music`, `record`, `weather`, `block`, `hostile`, `neutral`, `player`,
`ambient`, `voice`; default `master`); `target` defaults to the
recording `--name` player; `pos` is `[x,y,z]`; `volume`/`pitch` are
finite positive (≤10); `min_volume` is finite 0..1 (vanilla
`minVolume`). Unknown or malformed cue fields fail shot-config
validation. During recording the harness sends
`playsound <sound> <source> <target>` — plus the trailing
`<x> <y> <z> <volume> <pitch>` group when
pos/volume/pitch/min_volume are given (with a final `<minVolume>`
argument when `min_volume` is supplied), using the scene center as
pos when volume/pitch/min_volume lack one and `1` for a missing
volume/pitch — through the server admin API, sorted by `at_ms` and
chunked into the post-start hold sleep with admin execution time
absorbed into later sleeps (real elapsed time via `nowFn`, so cue
latency does not overrun the hold/path end). `min_volume` is the
standard vanilla way to keep a cue audible beyond the 16-block base
range — with `volume` ≤ 1 a target farther than 16 blocks hears
nothing without it, while the camera body orbits ~23–50 blocks from
the scene center — without making `volume` huge: out-of-range
listeners hear the cue at that controlled quieter level near them,
so making music quieter for an orbiting body means lowering its
`min_volume` (not just `volume`); the production fixture uses
`min_volume` 0.12 for music against 0.5/0.45 for the accents.
Commands and per-cue status land in
`sceneLog["sound_events"]`, and a failed cue fails the scene: with
production audio required, a silently dropped cue would ship as a
mystery silent segment. When a shot has any `music` cue, the harness
also automatically emits one end-of-scene `stopsound <target> music`
(the music cue's `target`, else the recording player) 250 ms before
the logical hold end — at 0 ms when the hold is no longer than
250 ms — through the same checked admin path, with admin latency
absorbed into the surrounding sleeps, logged as a cue entry in
`sceneLog["sound_events"]`, and failing the scene on error exactly
like a failed `playsound`. Shots without a music cue are unchanged
(no stop is emitted).

**Why cues stay inside the segment.** A sound is a transient packet:
started before recording begins, or before the segment-start capture,
it is not necessarily present when replay seeks to that segment, so
the exported segment would be silent (or start mid-sound) even though
the cue "played" on the server. Cues therefore fire only after
`startCap` — do not move them earlier to "warm up" the audio. The
same placement rule applies in reverse to the automatic music stop:
vanilla/Horizon music is a long-lived client sound, and segmented
replay export seeks forward through one continuous replay session
without resetting/stopping client audio on ordinary forward seeks,
so music started in one scene would keep playing underneath later
scenes unless the recording itself contains a `stopsound` packet.
The automatic `stopsound <target> music` therefore fires inside each
music scene's own recorded segment, 250 ms before its hold end (see
above); the finite one-shot accents need no stop. The
production fixture follows this design for every scene: deliberately
quiet biome music at 0 ms at volume 0.5 with `min_volume` 0.12
(`music`: meadow, forest, snowy slopes, cherry grove, jagged peaks,
desert) as the establishing bed, then a primary accent at 900 ms at
volume 1 with `min_volume` 0.5 (`master`: village bell, forest wolf,
ice rabbit, cherry bee loop, mountain goat, desert camel) and a
second mob-ambience accent around 3 s at volume 1 with
`min_volume` 0.45 (`master`: village cat, forest fox, ice polar
bear, cherry sheep, mountain llama, desert rabbit), all relying
on the scene-center pos and recording-player target defaults. The
scene fixture pairs this with denser animal presence (without
crowding) so the accents have visible sources. With `--audio`
(sound assets prepared before recording) the recording player hears
these cues live and they land in the recording-audio sidecar (`recording-audio.wav` in control mode, `recording-audio.raw` in pulse mode); export only
trims that sidecar onto the kept frames, so a recording made
without `--audio` must be re-recorded — re-exporting cannot recover
the cues. The default no-audio path is unchanged.

**Verifying recording-audio parity against a second real player
(`tools/verify_audio_parity.ts`).** The claim to check is narrow and
provable: with `--audio`, the recording client plays game audio as a
real player and the PulseAudio sidecar holds exactly the positional
sound that player receives at the recording body/eye. A verification
player following the same pose should receive equivalent audio. The
verifier runs that check as a controlled experiment rather than by
ear: (It exercises the PulseAudio monitor path for both players; a
`control`-backend sidecar is the custom client's own output mix as
reported by its `audio record` counters, which this tool does not
independently re-prove.)

```bash
LIVECAM_TOKEN=... bun run tools/verify_audio_parity.ts \
  --server HOST:PORT --server-api SERVER_DIR/.horizon/api.json \
  --horizon-client /path/to/horizon-client --horizon-resources /path/to/horizon-client/26.3 \
  --out-dir /tmp/audio-parity
```

(optional `--mod-base`, `--camera-name`/`--verification-name`,
`--x/--y/--z/--yaw/--pitch`, `--ffmpeg-path`, `--audio-source`).
Prerequisites: the running server with this mod and its admin API
file, the mod token, prepared sound resources
(`horizon-prepare sounds`, as for `--audio` recording), and a working
PulseAudio monitor + `ffmpeg` Pulse input (same requirements as
`--audio` above).

How a run works, per pass: set deterministic conditions over the admin
API (`weather clear` for a very long duration, `time set day`), launch
one native client with game audio enabled as the pass player, and wait
for world readiness. Then **prime** the cue sound *early*, before any
setup: Horizon's audio engine decodes static sounds asynchronously
before attaching them, so the first play of a sound in a fresh client
can be delayed under CPU load — by seconds on a cold decode — (early
onsets land late and inconsistently, distorting the first intervals),
and a prime still decoding when the capture starts can attach inside
the capture and overlap/mask the real center cue, panned from wherever
the listener then is. The pass therefore plays the exact bell sound
twice at the controlled eye coordinates immediately after the join
wait, before gamemode/teleport and before the pose wait, with a
prime-only `min_volume` of exactly 0.01 (`PRIME_MIN_VOLUME`). That
positive floor is load-bearing for delivery: Horizon/vanilla
suppresses a positional sound for a target outside the
volume-derived range (32 blocks at volume 2) when no positive
`min_volume` is given, and a fresh player joining at the world
surface can be far outside that range from the controlled sky eye
pose before teleport, so a no-`minVolume` prime might never reach
the client and the per-client decode cache would not be warmed
(a persistent player rejoining near the pose can mask this).
Priming is not positionally meaningful: vanilla `minVolume`
semantics may reposition/attenuate a prime heard from the stale
pre-teleport listener, and that heard level/pan is irrelevant — the
prime exists only to force delivery/decode-cache warming before
teleport. Only then does it put the player in
spectator mode so it holds the pose, teleport it through
`POST /v1/camera/teleport` to the controlled body pose, and wait for
readiness at that pose under explicit tight tolerances (0.1 blocks
horizontal — not the shared readiness helper's loose 5-block default;
1.72 blocks vertical, i.e. eye height plus 0.1, because the reported
`status` position may be the eye rather than the feet). The observed
position/yaw/pitch parsed from that `status` reply is recorded per
pass in the report (`observed_pose`, refreshed once more immediately
before the capture) and gated: a reported rotation or a position
outside those tolerances fails the pass instead of firing cues from a
stale pose that two equally contaminated passes could otherwise agree
on. The pass then stops any music bed and master sounds, and waits a
fixed long post-priming slack (8s; ≳11s from the first prime to the
capture once the prime spacing/tail, teleport round-trips, and the
pose-wait minimum are counted) before starting the raw s16le
PulseAudio capture into `camera.raw` (camera role) or
`verification.raw` (verification role) — immediately before firing
the identical cue matrix through the admin API, so the analyzed
capture contains exactly the six matrix cues and no teleport/setup
audio. The slack is time-based rather than relying on `stopsound`
alone, because a sound still decoding when `stopsound` fires may
attach afterwards (the stop-before-attach lifecycle is not proven); a
prime attaching anywhere in the slack still decays (~0.44s) long
before the capture. As a backstop, the capture's pre-matrix window
(the first 250ms before the earliest legitimate center onset) is
measured for significant audio (`pre_cue` in the report), and any
detected group beginning materially before its scheduled time fails
the `onset-not-early` check — a delayed prime must never silently
count as the center cue. Priming runs in each pass because the sound
cache is per client, and audible priming is fine because it happens
outside the capture. Both passes thus start from the same world state
and the same pose. The default pose is a high empty-sky body position
suitable for seed 1234, `x=0 y=180 z=0 yaw=0 pitch=0`; sound
positions are derived from the eye height `bodyY + 1.62` (the same eye
the game uses as its audio listener), so cue positions are
`eye + offset`. All matrix cues use the fixed single-file sound
`minecraft:block.note_block.bell` (volume 2, pitch 1, source `master`,
explicit position, targeted only at the active pass player): center
eye at 500ms, +8x at 2000ms, −8x at 3500ms, +12y (above) at 5000ms,
+16z (mid) at 6500ms, +24z (far) at 8000ms. Volume 2 with no
`min_volume` on the matrix cues is deliberate (the prime-only 0.01
delivery floor above never applies to a measured cue): in
Horizon/vanilla semantics a `playsound`
volume above 1 does not amplify — it extends the positional
attenuation range (≈16×volume blocks, 32 blocks here) over which the
level falls off, giving vanilla-style gains of ≈1 (center), 0.75
(±8x), 0.625 (+12y), 0.5 (+16z), and 0.25 (+24z), all inside the range
and predictable. The earlier volume-1 matrix put the +16z cue exactly
on the zero-attenuation boundary and kept +24z audible only through a
`min_volume 0.5` floor, so neither cue tested pure positional
attenuation. Fixed cues are deliberate: random music/mob sounds pick
different variants per session, which would make two healthy captures
look different.

The two passes run **sequentially**, never together: both clients
would play into the same shared PulseAudio monitor, so simultaneous
passes would mix into one unseparable recording. Sequential capture
plus identical cues/pose is what makes the comparison reproducible.
Each pass's raw capture is analyzed from ~10ms windows with an
adaptive (median/MAD) noise-aware threshold floored at −45dB RMS —
above the sustained low-level Pulse/client noise seen in real captures
(window RMS ~0.003, which a −60dB floor misdetected as long cues) yet
below the quietest valid attenuated bells — so sparse noise and clicks
do not count as cues, and a decaying bell tail does not merge into the
next cue. For each cue the report records onset, peak, RMS, and stereo
balance `(right−left)/(right+left)` over the first 200ms. The passes
must then agree on: cue count (all six in both), onset-spacing
intervals (within 150ms between passes — absolute onsets differ
because the captures start at different wall-clock offsets), peak and
RMS (within 3dB; bit-identical samples are not required, since two
live client/CPAL/Pulse sessions have clock/resampling jitter), and
stereo shape (the two ±x cues opposite-signed in each pass, and far
quieter than center — both hard checks). Absolute centeredness of the
center/above/ahead cues is a reported metric rather than a hard
failure when *both* passes agree on the same off-center balance: the
pass validates equivalence of two real clients, not idealized vanilla
pan correctness, so an engine pan law shared by both clients is a
warning (listed under `warnings` in the report, exit code unaffected),
while any pass-vs-pass disagreement remains a hard failure. The run
prints one compact JSON line and exits 0 only on PASS; `camera.raw`,
`verification.raw`, and a detailed `audio-parity-report.json` (pose
and pose tolerances, priming timing, per-pass observed pose and
pre-cue measurements, tolerances, per-cue measurements and checks,
failures) land in `--out-dir` either way, and clients/captures are
cleaned up on failure.

Interpretation: a PASS proves a sequential controlled fixed-cue
comparison of two real player clients at the same body/eye pose
validating positional attenuation/panning/timing equivalence within
the stated tolerances — equivalence of the two real clients, not
idealized vanilla physical correctness (positional sanity checks are
deliberately no stricter than the engine both clients share), not
every random ambient/music variant, and not sample-accurate sync.
Read failures by signature: a cue-count mismatch usually means the
cue never sounded (sound assets not prepared, cue missed its target,
or the player was not at the pose); an interval failure means
scheduling/playback latency differed between sessions (a first-interval
skew in a fresh client is the cold-decode signature priming guards
against); a stereo-sign failure means the passes panned a cue to
opposite ears (different listener orientation or a genuine
positional-audio bug); a level failure beyond 3dB means attenuation
or gain differed between the two real clients. A centered-stereo
*warning* (both passes agreeing off-center) is not a parity failure —
it records the clients' shared pan behavior; but read it alongside
each pass's `observed_pose` and `pre_cue` evidence before accepting
that explanation, because a delayed-prime leak (a `pre-cue-guard` or
`onset-not-early` failure, or significant `pre_cue` energy) or a stale
listener pose (an `observed_pose` away from the teleported pose) can
make both passes agree on the same wrong balance — e.g. a center cue
hard-left in both passes is a contamination signature to rule out
first, not by itself evidence about the shared pan law. Any hard
failure is a parity failure by design — compare the two `.raw`
captures and the report's per-cue numbers before claiming the
recording player's audio differs from a real player's in production.

## 7. Multi-scene shot list

Build the list from your scout cards. Template row:

```
SCENE <id> | biome/subject | body (x,y,z,yaw,pitch) | view-center/chunk-area | move (cut/path points+duration) | tick rate | capture (.mcpr/OBS) | light/weather | notes/risks
```

Illustrative full plan (coordinates are placeholders — substitute scouted
values; durations in ms are nominal, compute wall-clock per §5):

| Scene | Shot | Move | Capture |
|---|---|---|---|
| S1 Village dawn (establish) | Wide over rooftops toward square | Fixed timelapse at vantage; slow drift path | `.mcpr` + OBS backup |
| S2 Village life | Street level, villagers/golem crossing | Short lateral path at body-near distance | `.mcpr` |
| S3 Forest herd | Clearing, passive animals grazing/moving | Fixed or gentle orbit path | `.mcpr` |
| S4 Desert crossing | Lone mobs crossing flat; strong yaw landmarks needed | Long lateral path, landmarks scouted | OBS |
| S5 Snow field | Contrast-backed subject against trees | Fixed + tick-rate timelapse | `.mcpr` |
| S6 River/swamp | Water-edge tracking, body kept close | Path parallel to bank/shore | `.mcpr` |
| S7 Mountain reveal | Cave edge/cliff, tilt from dark mouth to lit face | Vertical-ish path, scouted light | OBS |
| S8 Night village (night variant of S1/S2) | Lit windows/lamps only | Repeat S1 framing at night | `.mcpr` |

Order scenes to minimize world dressing changes (group by biome/light),
and end with S8-style night work only if §2 scouting showed readable
light. This list is a production template; execution evidence belongs in
[`validation-matrix.md`](validation-matrix.md) rows.

## 8. Per-scene checklist and safe reset

**Before rolling:** body online + spectator; pause setting verified;
view-center/chunk-area set for this scene only; warm-up done (terrain in,
subject visible); capture method armed; tick-rate wall-clock math checked;
previous scene's areas cleared.

**During:** status tick advancing; `active_path.progress` moving as
expected; capture actually recording (`studio record status` active, or
OBS file growing).

**After — always reset, even on failure:**

1. Stop the client capture (`studio record stop`, or OBS/MediaRecorder).
2. `POST /v1/timelapse/stop` (omit `player` to target the active owner;
   a named mismatch returns `409` and resets nothing).
3. Clear chunk areas with `off: true` if the scene set any (timelapse-stop
   does not).
4. Verify with `GET /v1/status`: `current_tick_rate` back to `20`,
   `active_path` null — before starting the next scene. A leftover fast
   tick rate silently compresses the next scene's timing (§5).

If the browser dies mid-take, the server may keep running at timelapse
speed with nobody watching: stop it from curl/CLI promptly (this is why
§1's pause setting is mandatory).

## 9. Artifacts per scene

Keep one folder per scene, named by scene id. Minimum per take:

- Scene card: shot-list row with the exact body coords, yaw/pitch, move
  points/duration, tick rate, view-center/chunk-area settings, light/weather.
- Mod status JSON **before** and **after** (`GET /v1/status` /
  `/v1/players` output). Never store the token in artifacts.
- Capture output: `.mcpr` path + size (and client-reported packet count if
  shown), or OBS/MediaRecorder file + duration; a still screenshot of the
  settled frame is cheap insurance (the dev harness saves one automatically).
- Server log tail covering the take and any `last_error` from status.
- Observed quality notes as *observations* (e.g. "browser tab felt
  stuttery at this vantage"), not benchmark claims — FPS depends on the
  viewing GPU, and this repo publishes no performance numbers.
- Verdict: pass / fail with the failure signature (§10) and which
  component owns it.

## 10. Troubleshooting

| Symptom | Check first | Likely owner | Action |
|---|---|---|---|
| Black screen in browser | Is a GPU-backed client connected as `camera_player`? Does the view change if shaders are toggled client-side? Is terrain loaded (wait longer)? | Browser/client, relay, or shader pack — usually not the mod | Rule out shaders by turning them off in the client; check the client console/relay; confirm body online + terrain warm-up. A black frame *only with shaders on* is a Horizon Web/client issue (see README limitations). |
| Missing entities, terrain fine | Is the **body** near the subject? View center alone does not track entities. | Camera placement (operator) | Teleport the body next to the subject; re-warm; then judge. |
| Missing/unloaded chunks | View center and chunk-area set for the look target/corridor? Warm-up finished? | Mod settings → world streaming | Set view-center/chunk-area per §3, wait for pop-in, then roll. |
| Commands time out (`504`), tick frozen | `pause-when-empty-seconds` = 0? Tick advancing in status? | Server (paused empty server) | Apply §1 setting and restart/recover; check status before retrying — a `504` command may still apply. |
| Stop returns `409` | `active_timelapse_owner` in the response vs the name you sent | Operator error | Retry stop with the owner name, or omit `player`. Nothing was reset by the `409`. |
| `404` player not found | Body account actually joined and listed in `/v1/players`? Name matches `camera_player`? | Connection/client | Reconnect the browser as the camera account; fix the name. |
| `401` / listener disabled | Token ≥16 chars, not `change-me`, same token in header/config? | Config | Fix `livecam-server.toml`, restart; never debug with a shared/committed token. |
| Garbled/black only with shaders on | Same scene correct with shaders off? | Horizon Web client/fork | File against the web checkout; this mod has no shader controls. Produce shader-off evidence per the validation matrix. |
| Low FPS / stutter in browser | Other tabs/GPU load? Render distance/viewport in client? Server tick healthy? | Browser GPU/client, relay bandwidth | Lower client load (external settings), move to a GPU-backed browser; the mod cannot raise client FPS. Note the observation; do not extrapolate benchmarks. |
| Path finishes far too fast/slow vs recording | Recompute: wall-clock = `duration_ms/50` ticks ÷ actual tick rate | Operator math (§5) | Recompute duration at the chosen tick rate; re-roll. Also confirm no leftover elevated tick rate from a missed stop (§8). |
| Path steps/jumps instead of gliding | `path_teleport_interval_ticks` value; tick rate (higher rate = teleports more often) | Config/operator | Lower the interval (min 1) for tighter tracking, accepting more teleport traffic; verify with status positions. |
| `.mcpr` empty/invalid or too few packets | `studio record status` while rolling; capture stopped cleanly? | Client recording | Re-roll with status checks; use the dev harness to isolate client recording vs. mod timelapse. |
| Browser terrain timeout at a biome jump (`browser terrain did not become ready`) | SwiftShader/CPU meshing stalls while recording in the browser | Browser recorder environment | Re-record with `--recorder native` (default); keep browser mode (`--browser-width`/`--browser-height` 320×180 default) for web validation only. |
| Elevated tick rate left behind | Last take ended with camera-stop instead of timelapse-stop, or browser died | Operator reset | `POST /v1/timelapse/stop` (owner or omitted), verify `current_tick_rate: 20` in status. |
| `--audio` recording fails to start capture (including "stream-start timed out" / "missing or malformed ffmpeg Pulse input stream-start header" for pulse, or a control capture that fails/reports an error/zero data, or `--audio-capture control` with a client whose `hello` lacks the `audio` feature), `--skip-record --audio` rejects the take, or track is silent | PulseAudio monitor source/server unreachable (`PULSE_SERVER` unset and no `~/.config/pulse/*-runtime` socket); ffmpeg could not initialize the Pulse input or printed no usable wallclock `Duration: ..., start: <epoch seconds>` header within the bounded startup wait (no spawn-time fallback is used, deliberately); the recording client is not a compatible/custom build advertising the control `audio` feature, or its live output stream is not running; the take lacks the matching sidecar/`recording_audio` metadata (recorded without `--audio`); or sound assets were not prepared before recording | Recording environment / client build / ffmpeg+PulseAudio input / prepared resources / take provenance | For pulse: confirm `pactl get-default-source` (or pass `--audio-source`) and a reachable `PULSE_SERVER`, verify the same ffmpeg invocation (`-f pulse -wallclock 1 -fragment_size 4096 -frame_size 1024 -i <source>`) prints an input header `start:` line and runs successfully by hand. For control: use a client build whose `hello` features include `audio` (or fall back with `--audio-capture pulse`/`auto`). Then run `horizon-prepare sounds` and re-record with `--audio --recorder native` (re-exporting alone cannot recover live audio); check the `audio` peak/warnings and `recording_audio.clock_sync` (plus `process_spawned_at_ms` diagnostics for pulse) in `summary.json`/manifest. |

## See also

- [`control-api.md`](control-api.md) — endpoints, errors, CLI.
- [`validation-matrix.md`](validation-matrix.md) — planned scenes and
  pass/fail evidence.
- [`../README.md`](../README.md) — architecture, install, trust boundary,
  limitations.
