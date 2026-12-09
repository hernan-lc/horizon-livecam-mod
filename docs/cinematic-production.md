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
  zooming (there is no zoom in this mod; yaw/pitch only).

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

- **HTML panel** at `http://127.0.0.1:8765/` (no auth on the page itself;
  paste the token per session) for quick teleports/stops.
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
`duration_ms` is the full shot duration. The manifest `camera_path` metadata therefore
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
export-only (not in the server path API).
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

**Opt-in audio (`--audio`) — pose export only.** Adding `--audio`
(plus the production `--export-camera pose`; replay mode and
`--record-only` reject it clearly) captures the export client's game
audio and muxes it as an AAC track in `cinematic.mp4`
(`--audio-bitrate`, default `160k`):

- **Requirements:** PulseAudio running with a monitor source and
  `ffmpeg` with PulseAudio input support. The source is auto-detected
  with `pactl get-default-source` (fallback `devin_output.monitor`);
  override it with `--audio-source SOURCE`.
- **Environment handling:** the export client is launched with
  `HORIZON_AUDIO=1` and no `HORIZON_NO_AUDIO`. Without
  `PULSE_SERVER`, cpal/ALSA cannot reach the server, so the harness
  resolves it from the real `~/.config/pulse/*-runtime` symlinks
  (`<hash>-runtime -> /tmp/pulse-XXXX`, socket `native`) — discovery
  uses the caller's env/HOME, not the isolated scratch
  `XDG_CONFIG_HOME`. An explicit `PULSE_SERVER` you pass through is
  preserved.
- **Capture/alignment:** per segment, a raw s16le capture
  (`44100Hz`, stereo, no header to corrupt) runs into
  `audio/segment-NNN-<scene>.raw`, started just before `export start`
  and stopped after the export drains. Wall-clock timestamps around
  each `export step 1` trim the capture to the first/last kept frames
  (after warmup + `trim_start_ms`); the `afterMs` timestamp is taken
  at frame *completion* (after the held/idle wait returns), not when
  the step command merely queues the frame, and a small ffmpeg `atempo`
  adjustment makes each segment exactly match its post-trim video
  duration; segments are concatenated in scene order and muxed with
  `-map 0:v -map 1:a -c:a aac`. A capture that cannot start or
  produces no bytes fails the export — audio is never silently
  omitted.
- **Sound assets:** prepare them first (`horizon-prepare sounds`).
  Until then (the client logs `no sounds in the active resources`)
  the muxed track is still valid but silent/quiet; `summary.json`'s
  `audio` section reports the source, raw/processed/combined files,
  per-segment trim/tempo/durations/peak, and a silent-segment warning
  instead of pretending sound exists. Non-PulseAudio environments
  should simply omit `--audio` (the default video-only encode).

**Per-shot time (`time_set`) and scheduled sound cues (`sound_events`).**
Each shot in `tools/cinematic_shots_seed1234.json` may set `time_set`
(integer ticks 0..24000) to choose its lighting exactly — recording
sends `time set <time_set>` for that scene, and omits the field to keep
the historical default `time set day` unchanged. Production times are
village 5000, forest 7000, ice 6000, cherry 9500, mountain 3500, and
desert 10000.

A shot may also schedule `playsound` cues while it records:

```json
{"at_ms": 0, "sound": "minecraft:music.overworld.meadow", "source": "music", "volume": 1, "min_volume": 0.35}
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
listeners hear the cue at that controlled quieter level near them.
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
production fixture follows this design for every scene: biome music
at 0 ms at volume 1 with `min_volume` 0.35 (`music`: meadow, forest,
snowy slopes, cherry grove, jagged peaks, desert) as the establishing
bed, then one accent at 900 ms at volume 1 with `min_volume` 0.7
(`master`: village bell, forest wolf, ice rabbit, cherry bee loop,
mountain goat, desert camel), both relying
on the scene-center pos and recording-player target defaults. The
scene fixture pairs this with denser animal presence (without
crowding) so the accents have visible sources. Re-export with
`--audio --export-camera pose` (sound assets prepared) to capture the
recorded cues; the default no-audio path is unchanged.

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
| `--audio` export fails to start capture, or track is silent | PulseAudio monitor source/server unreachable (`PULSE_SERVER` unset and no `~/.config/pulse/*-runtime` socket), or sound assets not prepared | Export environment / prepared resources | Confirm `pactl get-default-source` (or pass `--audio-source`), set a reachable `PULSE_SERVER`, run `horizon-prepare sounds`, and re-export with `--audio --export-camera pose`; check the `audio` peak/warnings in `summary.json`. |

## See also

- [`control-api.md`](control-api.md) — endpoints, errors, CLI.
- [`validation-matrix.md`](validation-matrix.md) — planned scenes and
  pass/fail evidence.
- [`../README.md`](../README.md) — architecture, install, trust boundary,
  limitations.
