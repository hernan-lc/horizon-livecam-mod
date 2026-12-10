# Native cinematic harness

Use `tools/cinematic_video.ts` to record paths as an `.mcpr` on a real
LiveCam server and export an MP4 with the native client. For a manual
take, start with the [cinematic production guide](cinematic-production.md).

[Run the harness](#running-the-harness) · [Record audio](#live-recording-audio) ·
[Verify audio parity](#verify-recording-audio-parity) ·
[Recording and export details](#how-the-harness-records-and-exports)

## Running the harness

You need the running dedicated server with LiveCam, its admin API descriptor
(`SERVER_DIR/.horizon/api.json`), the LiveCam token in `LIVECAM_TOKEN`,
Bun dependencies from `bun install --frozen-lockfile`, a compatible native
`horizon-client` with prepared resources, and FFmpeg. Keep both services on
a private test setup. The bundled scene/shot config below is for seed
`1234`; it is separate from the lookout demo. For fresh recordings with
audio, add `--audio` and see [live recording audio](#live-recording-audio)
for supported audio backends.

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

## How the harness records and exports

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
single MP4 with FFmpeg. The harness records with
`--recorder native` by default (the `horizon-client` joins directly;
no browser/relay/OPFS) and is the reliable production recorder;
`--recorder browser` remains a web-validation mode and can time out
on CPU/SwiftShader during biome jumps (terrain meshing stalls).
The dev harness
(`tools/validate_browser_recording.ts`) automates the `.mcpr` sequence
above against an external web checkout and structurally validates the
recovered file (zip with `metaData.json` + non-empty `recording.tmcpr`).

## Live recording audio

Adding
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

### Shot time and sound cues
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

#### Why cues stay inside the segment

A sound is a transient packet:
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

## Verify recording-audio parity

`tools/verify_audio_parity.ts` compares the recording to a second real
Horizon player. The claim to check is narrow and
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
