# Make your first shot in LiveCam Studio

Start with a [local LiveCam server](install.md) and a world you can
change safely. Join as the configured camera player and switch it to
spectator mode. A normal teleport doesn't change game mode.

![LiveCam Studio with the scene library at left, inspector at right, and three camera keys on the timeline below the preview](media/studio-workspace.webp)

*Studio previewed with a sample frame. A real preview requires a connected Horizon viewer.*

## Connect the control panel and viewer

1. Open [LiveCam Studio](http://127.0.0.1:8765/). In **Connection**,
   enter the session token and choose **Connect / refresh**. Leave
   **Camera player** blank to use the configured account.
2. For an embedded preview, choose **Connect viewer** and save the
   Horizon Web viewer URL. Use the **Help center** to build the URL
   for your web host, relay, and game server. The web client needs
   to join as the camera account; avoid joining twice as that player.
3. Check that you actually see Minecraft in the viewer. An iframe load
   only confirms that the page opened. If framing or cross-origin
   isolation blocks it, keep the viewer in a separate tab or use a native
   client beside Studio.

## Frame, play, and save

1. Set a starting pose in the **Inspector**, or load one from **Players**
   or **Bookmarks** in the scene library. Choose **Apply pose to camera**
   if you want to check the framing live.
2. Choose **Add key** in the timeline. Add a second pose with enough
   room around it to avoid terrain clipping.
3. Select a key to edit it and use **Update key** to save the change.
   Reorder keys to change the flight path. Selecting a key doesn't move
   the camera in the game.
4. Set **Duration** and press **Play camera path** under the preview. Watch both
   the external viewer and the timeline's progress. Duration is
   nominal at 20 ticks per second, and the server gives every
   pair of adjacent keys the same amount of time.
5. To keep editing, switch to another shot in the timeline. Changes are
   saved locally. Use **Backups** to import or save a portable copy. Raw
   JSON lives under **Advanced: scouting JSON** for older tooling.

Backups contain project data, not video or tokens. The legacy single-shot
format can contain optional non-secret viewer settings. Keep credentials
out of viewer URLs.

Studio follows the browser language when supported; use the header picker
to switch between English and Spanish. Select a key and use the arrow keys
(or Home/End) to change selection. Zoom changes only the timeline display.

On desktop, drag or use the keyboard on the dividers to resize the rails
and timeline. The narrow layout keeps the preview and timeline ahead of
the lower panels. The **Editor guide** and task tours under **Help center**
can point out the controls in place.

## Edit the whole sequence in one session

1. Choose **New shot** on the timeline. Give it a name, add at least two
   camera keys and set its duration.
2. Add the next shot from the same timeline. Select any shot to continue
   editing its keys and duration in place, or undo a change. Studio saves
   the project locally in this browser.
3. Drag the shot chips or keyframes to reorder them. The destination
   highlights before you release. A keyframe snaps to an order slot,
   so total duration stays the same and keys are still evenly spaced.
4. Use the copy and paste buttons to reuse a shot or keyframe. You can
   copy a keyframe in one shot, select another shot, and paste it there.
   The focused timeline also accepts Ctrl/Cmd+C and Ctrl/Cmd+V. Text
   fields keep their normal clipboard behavior. Use the move buttons
   instead of dragging when preferred.
5. Use **Shots** to play the sequence or remove an unwanted shot. Undo
   reverses a drop or paste as a single edit. File import is optional;
   the [lookout demo](demo-lookout.md) includes older files to try.

A failed or interrupted shot stops sequence playback. Studio checks the
server's confirmed endpoint before continuing.

## Play the lava lake tutorial

Open **Help → Lava lake → Nether portal**. The visual guide shows the
tools, water turning lava sources into obsidian, the ten-block frame,
and the expected result after ignition. It runs without a connected
game and does not send commands. Its stone diagram is a reconstruction,
not a recorded player input stream.

A real player can perform the same moves in a game client independently
of Studio's camera. The current Studio operator permissions do not give
the camera buttons the ability to use a bucket or place blocks.

## Record and watch the sequence

1. Check the live embedded preview and open the capture control in the
   preview toolbar. Choose **Record sequence**.
2. Select this Studio tab in the desktop browser picker once. Studio
   crops the video to the preview area and runs the shots
   from the beginning.
3. Open the saved takes from the preview toolbar and play the result in
   Studio. Download it only if you want a copy outside the editor.

The sequence stages the start of each shot before recording it and pauses
capture between shots. Studio checks the camera pose and gives the viewer a
short head start, but an external iframe does not confirm that its terrain
is fully rendered. Watch difficult cuts in the preview first. If a shot
fails or the capture is stopped, any usable footage is saved as a partial
take with the affected shot identified.

Recording is silent by default. To include sound from the embedded game,
turn on **Include tab audio** and enable sharing tab audio in the same
browser picker. The video stays cropped to the viewer but the audio is
tab-wide. No microphone or system-wide audio is requested. If audio is
not available the video continues and the take is marked silent. The
viewer must actually play game sound; the video-only native window
preview does not transmit native game audio.

The preview recorder requires a browser with
[Element Capture](https://developer.chrome.com/docs/web-platform/element-capture)
(desktop Chrome on localhost or HTTPS). It records at the live preview
size and is limited to 90 seconds per run, including preparation. Takes
are kept in browser-local storage and can be removed by storage cleanup;
download anything you need to keep. You can still use manual preview
capture in the same dialog. For browsers without Element Capture and
separate-tab/native previews, use OBS.

For a 360° MP4, open **360° video** in the header and follow
[the local renderer guide](video-360.md). It uses the native client's
panorama command and FFmpeg. You can look around the finished video
before downloading it. The browser takes above remain separate.

After a regular move, **Stop camera path** cancels the path. After a timelapse, use
**Stop timelapse** specifically and verify that the server returned
to 20 TPS. If you explicitly set a chunk area, clear that separately.

| Symptom | Check |
|---|---|
| Studio is up, but the camera is missing | Confirm the exact player name and that the account joined the game server. |
| Preview is black or shows only a loading screen | Open the viewer directly; check resources, relay, and WebGPU, then wait for chunks. |
| Camera moves, but mobs are absent | Move the player body nearer the subjects; changing the view center alone won't move entity tracking. |
| Commands time out after the last player leaves | Check the server's pause-when-empty setting. Read status before retrying; a timed-out request can still execute later. |

### Diagnose choppy motion

- **The whole preview drops frames:** check the viewer itself, GPU use and
  relay before changing the path. A low-rate screenshot stream can make a
  30 fps recording look choppy; its encoder can only repeat those frames.
- **The image is fluid but the camera steps:** the dedicated mod teleports
  the camera body every `path_teleport_interval_ticks` ticks. New configs
  default to 1 (up to 20 pose moves per second at normal TPS). Older
  configs set to 2 keep that value (up to 10 moves per second).
  Reduce an old interval to 1 on a test server if it can handle the traffic.
  Do not raise the world tick rate just to improve camera motion.
- **A cut opens on empty or blurry terrain:** check both start poses
  in the live viewer before recording. A hard cut may need time for new
  chunks, especially over long distances.
- For an exact FPS and offline per-frame camera poses, use the
  [native export harness](cinematic-harness.md#running-the-harness);
  the live browser take cannot force the renderer to generate missing frames.


### Optional native window preview (Linux)

If your real Horizon client renders smoothly but the browser viewer/relay
does not, the [native window preview tool](native-window-preview.md) can use
that client's game window as the preview. It is a local capture source only:
the game must already be running, and Studio still needs its own control
server. Most users should start with the usual Horizon Web viewer.

## Fly the camera

Select **Fly camera** in the preview toolbar. You can use the keyboard
controls, direction buttons, exact pose and aiming even with no viewer. The mode always uses the
server's configured spectator camera, not another player selected in the
inspector.

- With the flight controls focused, use **WASD** or the arrows to move, **Space**
  to rise, and **Q** to descend. Use **Alt + arrows** or the look buttons
  to turn without a viewer; drag the preview for mouse/touch framing.
- On touch screens, hold the direction buttons and drag the preview to
  look around. Pick a fine, normal, or fast speed.
- **Aim at coordinates** turns the camera toward an exact point without
  moving it. **Add key** saves the last confirmed position and view into the
  current timeline. Press **Esc** or close the flight controls to exit.

Flight is for framing, not for animating an active path. Stop a path or
timelapse before flying. Movement releases when the tab loses focus or the
pointer is cancelled. Control rate is limited by network latency and the
game tick rate. If an agent is also moving the same camera, take turns.


## Viewer and Minecraft controls

Use the preview toolbar to reconnect, hide/show, open in another tab, or
enter full screen. **Minecraft controls** in the header shows only the
presets allowed by the server. The owner must explicitly enable world
presets or the configured camera player’s mode and hotbar controls. See the
[Minecraft controls and permissions guide](minecraft-controls.md).
