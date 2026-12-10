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
5. Open **Project JSON** to generate, copy, or download the current
   path. To import a [demo path](demo-lookout.md), choose its JSON file
   or paste the contents, then select **Import scout JSON**. Save a copy
   before confirming the replacement of existing keys and bookmarks.

Project JSON contains camera data, duration, and optional non-secret viewer
settings, but no video or token. Keep credentials out of viewer URLs.

Studio follows the browser language when supported; use the header picker
to switch between English and Spanish. Select a key and use the arrow keys
(or Home/End) to change selection. Zoom changes only the timeline display.

On desktop, drag or use the keyboard on the dividers to resize the rails
and timeline. The narrow layout keeps the preview and timeline ahead of
the lower panels. The **Editor guide** and task tours under **Help center**
can point out the controls in place.

## Record and reset

1. With Minecraft visible in the embedded viewer, choose **Record preview**.
2. Choose **Choose Studio tab** and share this Studio tab in the browser picker.
   Studio records only the preview area and does not ask for audio or a microphone.
3. Click **Play camera path**. When the move ends, click **Stop recording** in the
   preview toolbar, then **Download video**.

Use desktop Chrome on localhost (or HTTPS) with support for
[Element Capture](https://developer.chrome.com/docs/web-platform/element-capture).
The video is captured at the current preview size, kept locally until it
is downloaded, and limited to 90 seconds per take. Download it before closing
Studio or recording another take. The browser will normally save a WebM.
Other browsers and separate-tab/native viewers can still be captured with OBS.

For a reusable packet replay, record in the Horizon client with `studio record`.
See the [production guide](cinematic-production.md#6-record-studio-record--mcpr-obs-or-mediarecorder)
for replay, native MP4 export, and optional audio.

After a regular move, **Stop camera path** cancels the path. After a timelapse, use
**Stop timelapse** specifically and verify that the server returned
to 20 TPS. If you explicitly set a chunk area, clear that separately.

| Symptom | Check |
|---|---|
| Studio is up, but the camera is missing | Confirm the exact player name and that the account joined the game server. |
| Preview is black or shows only a loading screen | Open the viewer directly; check resources, relay, and WebGPU, then wait for chunks. |
| Camera moves, but mobs are absent | Move the player body nearer the subjects; changing the view center alone won't move entity tracking. |
| Commands time out after the last player leaves | Check the server's pause-when-empty setting. Read status before retrying; a timed-out request can still execute later. |
