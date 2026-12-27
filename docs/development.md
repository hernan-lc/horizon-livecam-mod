# Development and validation

## Source map

- `web/src/`: Vue/TypeScript Studio; components, API client, and tested
  editor helpers. Locale catalogs live in `web/src/i18n/`; new locales
  must match the English keys and interpolation parameters. Open `/` on
  the mod to use the embedded build.
- `src/http.rs`: loopback HTTP, authorization, asset routes, and bounded
  command queue. Mutations run on the game thread at tick end in
  `src/host_ops.rs`; HTTP handlers never touch `ServerHost`.
- `src/state.rs`: live snapshots and camera-path interpolation.
- `tools/`: Bun CLI, native cinematic runner, and validation harnesses.

## Add a Studio language

1. Add a locale catalog under `web/src/i18n/` typed against the English
   keys, like the Spanish catalog. Keep interpolation names unchanged;
   the wording and the order of those names can change.
2. Register the catalog and the language's own display name in
   `web/src/i18n/index.ts`. Studio matches regional browser preferences
   (for example, `es-PE` uses Spanish), and the header picker takes priority.
3. Run `bun test web/src/i18n/index.test.ts` and the browser smoke test.
   Format display numbers and dates with the selected locale; keep API
   numbers, protocol values, user names, and file formats unchanged.
   For JS-off accessibility, add a labeled fallback to `web/index.html`.

## Build and check the editor

```bash
bun install --frozen-lockfile
bun run build:web
bun run generate:panel
bun run check:panel
bun run typecheck
bun test
```

Commit `src/control_panel_inlined.rs` with any change to `web/`. Horizon's
native-build staging only copies Rust source. The generator embeds the
deterministically named files in `web/dist/`; don't hand-edit the generated
file. Run `cargo fmt --check`, `cargo check`, and `cargo test` for Rust
changes after setting up the SDK path in [Cargo.toml](../Cargo.toml).
Use the exact revision in [horizon-mod.toml](../horizon-mod.toml).

## Studio browser smoke test

```bash
bunx playwright install chromium
bun run build:web
bun run tools/check_editor_workspace.ts
```

This serves the production build with the mod's CSP and local API/viewer
fixtures. It checks the editor workflow, including the path request and
project JSON, and tests narrow and wide viewports. It does not launch a
game server, real viewer, or recorded take. Set `LIVECAM_SCREENSHOTS`
to a directory to save screenshots.

Set `LIVECAM_CAPTURE_SMOKE=1` to also exercise desktop Chromium's real
preview capture and video download. Use a disposable graphical session
(for example, `xvfb-run -a bun run tools/check_editor_workspace.ts` on
Linux) and do not point the test at a personal browsing session.

Set `LIVECAM_CAPTURE_AUDIO_SMOKE=1` to add an audible embedded test viewer.
This mode requires FFmpeg and ffprobe. It verifies a silent recording with
audio switched off and a two-shot recording with non-silent tab audio and
no warm-up gap in either track. The tone is a test fixture, not game audio.

## Browser recording validation

### Native 360° smoke test

After building Studio, start a disposable native client with a control
socket, a renderer and an open world. Leave port 8766 free. The test
starts a local worker, drives the visible Studio controls in Chromium,
downloads the result and checks the decoded video and its projection.

```sh
bun run tools/check_spherical_studio.ts --socket /path/to/horizon.sock --width 4096
```

Add `--viewer` to exercise WebGL 2 and H.264 playback. With a paused
replay, add `--replay --seconds 4` to sample the next four seconds.
Alternatively, with a [camera-compatible client](video-360.md#camera-support),
use `--project-from X,Y,Z` with numeric player coordinates in loaded
terrain. That creates a one-second path via the inspector and timeline.
The CLI accepts only one source per test. Results stay in `recordings/360/`.
The regular Bun tests use synthetic PNGs and a simulated native control
surface. They never launch the game.

To check the saved-file flow independently, use an existing 2:1 MP4
longer than one second after building Studio:

```sh
bun run tools/check_spherical_preview.ts --file /path/to/recording.mp4
```

This exercises read-only streaming, drag, seek, playback, looping,
fullscreen, the file picker, reopening and download in Chromium.

### Packet recording

This separate harness needs the running dedicated server with LiveCam,
the Horizon Web checkout (built `web/dist` and
`target/debug/horizon-web-relay`), and prepared resources. It starts a
loopback web host and relay, joins as the camera, runs a short timelapse,
and checks that the browser's `.mcpr` is a zip with `metaData.json` and
non-empty `recording.tmcpr`. That is structural evidence, not replay
fidelity or GPU performance.

```bash
# Set LIVECAM_TOKEN in your local environment first.
bun run tools/validate_browser_recording.ts \
  --server HOST:PORT \
  --web-root /path/to/horizon-web-checkout \
  --resources /path/to/resources \
  --out /tmp/livecamweb.mcpr
```

Use Playwright's Chromium or pass `--chrome-path` to use a local browser.
For real scene coverage and the required artifacts, see the
[validation matrix](validation-matrix.md).


## Record a user-facing demo

Follow the [UI-first demo rule](../AGENTS.md#ui-first-demos). Use the
published editor controls for movement, keyframes, playback, and capture.
An automated browser test may drive these same controls. If one part
requires a local camera command, include it in the demo notes and say why
the UI couldn't do it. Keep CLI and authorization tests separate from
the video evidence.
