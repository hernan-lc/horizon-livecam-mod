# Record 360° video for YouTube

LiveCam Studio can direct a local Horizon client to render a silent,
monoscopic panorama at each video frame. Each panorama covers all
360° horizontally and 180° vertically. The native client renders six
square world views and stitches them into a 2:1 image. The helper pipes
one image at a time to FFmpeg and adds Google Spherical Video metadata
to the H.264 MP4.

![Studio showing a draggable 360° replay and the MP4 download button](media/studio-360.png)

This preview shows a four-second test recorded from a native Horizon
26.3 packet replay in a disposable single-player world. The fixture
used spectator teleports to create movement. The Studio test chose
the paused replay, rendered and downloaded the clip through the visible
controls, then verified 96 frames at 4096 × 2048 and 24 fps locally.
It did not use a dedicated server or upload the clip to YouTube.

## Play a saved MP4 in Studio

Select **360° video → Open 360° MP4** (**Vídeo 360° → Abrir MP4 360°**)
and choose a local 2:1 equirectangular recording. This works in the
embedded editor, even after the rendering session has ended. Studio uses
a browser object URL and does not upload the file. The viewer checks the
aspect ratio, which alone does not establish that the file has spherical
metadata. Use the [upload checks](#upload-and-verify) to confirm it.

Press Play or focus the panorama and press Space. Drag to look around,
use Home to recenter and enable **Loop** to keep exploring a short shot.
Fullscreen is available on supported browsers. Closing the dialog pauses
the video. Reopen it to restart, or use **Close video** to clear the file.

To open an existing file directly in a fresh editor, run these commands
in the LiveCam checkout. This mode needs Bun and a browser with H.264
playback. It does not require Horizon, FFmpeg or a game socket.

```sh
bun install --frozen-lockfile
bun run build:web
bun run studio:360 --preview "/path/to/recording.mp4"
```

Open the private loopback link from the terminal. This read-only server
serves the editor and the selected video. Keep the link private and stop
the process with Ctrl+C when done.

## Choose a source

| Studio source | What moves | When to use it |
| --- | --- | --- |
| Player view | The camera follows the player's eye and yaw at each capture. The world keeps running. | A stationary panorama, a timelapse, or a first test. Keep the player still for a steady view. |
| Paused replay | Studio advances the replay to the time of each frame, starting at the paused playhead. | Use a compatible packet replay for repeatable timing. Leave playback paused until the render ends. |
| Project path | Studio samples all shots in order, including cuts, from a view-only camera. The world keeps running. | Use a client with the [camera fix](#camera-support) for planned moves over nearby, loaded terrain. |

**Render time and video time differ.** A five-second clip at 30 fps
needs 150 panoramas and 900 world views. On a live world, game time can
advance much faster in the finished video. Even in a replay, effects and
animated textures can change between faces. There is no captured sound.
Use the [browser recorder](studio.md#record-and-watch-the-sequence)
for ordinary flat video with optional tab audio. A flat take cannot
supply the other viewing directions.

## Start the local helper

Use a local desktop with a Unix control socket, Bun and FFmpeg with
`libx264`. The Horizon client needs the `panorama` command, prepared
resources, a working renderer and SDR output. LiveCam's server SDK pin
does not select or install this renderer. Check that the client matches
the game or replay version. The helper also works with single-player
worlds, without running a dedicated server.

1. Start a test client with control enabled. Add the following options to
   your normal native launch, choosing a private socket path. Use a
   normal window or `--offscreen` with a working display. A headless
   client has no renderer.

   ```sh
   horizon-client --control --control-socket "$XDG_RUNTIME_DIR/horizon.sock"
   ```

2. Open the world and wait for terrain. For replay mode, open a
   compatible `.mcpr` in Horizon and pause at the starting frame.
   Keep the same client running. Close any active view-only camera.
3. In the LiveCam checkout, install dependencies and build the editor
   once, then start the helper with the same socket path.

   ```sh
   bun install --frozen-lockfile
   bun run build:web
   bun run studio:360 --socket "$XDG_RUNTIME_DIR/horizon.sock"
   ```

4. Open the **private link** printed in the terminal. Keep the terminal
   open. The page runs on `127.0.0.1:8766`. On systems without
   `XDG_RUNTIME_DIR`, use a socket in a private directory in both commands.
   In this editor, **Connection** can optionally reach a local LiveCam
   mod on port 8765. The offline badge describes that server connection.
5. Select **360° video** (**Vídeo 360°**). Choose the source. For the first
   test, try one second at 2048 × 1024 and 24 fps. For a detailed upload
   choose 4096 × 2048. Both sizes support 24 or 30 fps, up to ten minutes.
6. Start rendering. Closing the dialog leaves the render running.
   Reopening it or reloading the same tab recovers progress. Cancel stops
   further captures after the current Horizon command returns. A replay
   stays paused at the last sampled frame.
7. Drag the preview, use the arrow keys or touch to look around. Home
   recenters the view and Space toggles playback. If WebGL 2 is disabled,
   Studio uses a lower-resolution software preview. This does not change
   the exported video. **Download MP4** works independently.
   Completed videos remain in `recordings/360/` after the helper exits.

Keep the link, socket, recording links and any server token private.
The helper binds only to loopback and only accepts render settings and
project data. The operator selects the socket at startup. Starting a
new helper invalidates its previous session links. Avoid running another
camera controller during a render.

## Camera support

The Horizon 26.3 client at [7ec3f5b](https://github.com/horizon-rust/horizon/commit/7ec3f5b46c2cd06bff377e8080bffef3e7edff19)
supports player and replay capture. Its panorama command ignores the
view-only camera. Studio checks the reported eye and yaw on every path
frame and stops if they differ from the requested pose. This prevents
saving a stationary player view in place of a moving shot.

For a project path, use a client that includes
[the merged camera fix](https://github.com/horizon-rust/horizon/commit/f2440ac76591a2bdc4b74a8475a56f76e259daea)
from [Horizon PR #29013](https://github.com/horizon-rust/horizon/pull/29013).
We tested the patched 26.4.1 client in a local world by creating a
two-key shot in Studio, rendering 24 frames at 2048 × 1024, playing
the result in the interactive viewer and decoding the downloaded MP4.
The control camera switched off at the end of the render.

For developers on 26.3, the [backport](patches/panorama-26.3.patch)
targets exactly 7ec3f5b. Apply it in a clean checkout of that revision
and build the client following Horizon's build instructions. The patch
modifies Horizon client code under
[LGPL-3.0-or-later](https://github.com/horizon-rust/horizon/blob/7ec3f5b46c2cd06bff377e8080bffef3e7edff19/LICENSE).
It does not change the server mod or its SDK pin.

```sh
git apply --check /path/to/horizon-livecam-mod/docs/patches/panorama-26.3.patch
git apply /path/to/horizon-livecam-mod/docs/patches/panorama-26.3.patch
cargo build --profile fast -p horizon-game
```

Create shots directly in the helper or use **Backups** to transfer a
project from the server editor. Browser storage is separate for each
port. Each shot needs at least two keys and enough time for one video
frame. Positions use player feet plus 1.62 blocks of eye height. Yaw
takes the shortest arc. Pitch stays level so the viewer can look up or
down. A camera path does not move the player or load distant chunks.
Horizon world views omit HUD, hands, sun, moon, stars, weather, clouds
and particles. Check the preview for missing terrain or visible seams.

## Upload and verify

Upload the downloaded MP4 directly. Follow
[YouTube's 360° upload guide](https://support.google.com/youtube/answer/6178631)
and wait for processing before checking that dragging changes the view.
The helper adds both [Google V1](https://github.com/google/spatial-media/blob/master/docs/spherical-video-rfc.md)
and [V2](https://github.com/google/spatial-media/blob/master/docs/spherical-video-v2-rfc.md)
metadata. An editor or transcoder can discard it. Verify the final file
after any additional processing.

```sh
ffprobe -v error -select_streams v:0 \
  -show_entries stream=codec_name,width,height,avg_frame_rate,nb_frames:stream_side_data \
  -of json recording.mp4
```

Look for `Spherical Mapping` and `projection: equirectangular`, H.264
and a width twice the height. A plain video player may show the entire
flattened panorama. Local verification cannot confirm how YouTube
processed an upload.
