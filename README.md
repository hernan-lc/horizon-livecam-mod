# LiveCam Studio

A camera-path editor for a **Horizon 26.3 dedicated server**. Pick poses
from the world, arrange them as keyframes, and play them back on a
spectator account. An external Horizon client renders the world; the
server mod moves the camera. The optional local Studio helper can
[render 360° MP4 video for YouTube](docs/video-360.md) with Horizon and FFmpeg.

[Install](docs/install.md) · [Make your first shot](docs/studio.md) ·
[Fly the camera](docs/studio.md#fly-the-camera) · [Record a sequence](docs/studio.md#record-and-watch-the-sequence) · [HTTP API](docs/control-api.md)

## Interactive demo · Entre globos

**[Open the 20-second flight](https://nglmercer.github.io/horizon-livecam-mod/)** · [Build and edit your own flight](docs/web-3d.md)

Look around as the camera passes the balloons. Drag to turn, scroll or pinch
to zoom, and scrub the timeline to watch the clouds and the balloons' shadows
move across the landscape as the sun sets.
The browser draws the scene in WebGL 2 using a compact mesh and original
materials. Visitors need no game installation or account.

### Make a flight from a saved world

The local 3D editor works offline after setup, without a running game or Horizon server.

```sh
bun install --frozen-lockfile
bun run build:web
bun run studio:3d
```

Open the printed Studio URL. After setup you can also launch the picker
with [LiveCam-Studio.sh](LiveCam-Studio.sh) on Linux or macOS, or run
`bun run studio:3d --open` to open the local URL in your browser.
Choose a modern Java Edition or Horizon world
folder or select its overworld `.mca` files. If a scene is already open,
choose **Escena 3D → Abrir mundo**. Drag the square on the map, resize it by
its corners and use the wheel to zoom. Choose **Crear recorrido** to start
with two editable camera points.

To edit Entre globos without a saved world, run `bun run studio:demo` after
setup. This downloads the verified scene data. Choose **Editar vuelo**.

Move points on the overhead map, aim in the preview and adjust the light
and wind. Choose **Aplicar vuelo** to try the result. Export **ZIP web**
or a flat or 360° MP4. To share the interactive flight directly, use
**Publicar → Revisar publicación** and confirm the destination in
[GitHub Pages](docs/web-3d.md#publish-from-studio). Only the public
viewer files go to Pages. The saved world and soundtrack stay local.

## Demo: The Lookout

A slow move past the lookout, followed by an aerial reveal of the village.
Captured in Horizon's native client. **10 seconds · 720p · 24 fps · no audio.**

https://github.com/user-attachments/assets/a24893d9-df88-4d97-b722-6e0c6b96ce25

[Demo notes and both editable camera paths](docs/demo-lookout.md)

## From the editor

Import the original lookout and village paths, play them as one sequence,
and record the preview without leaving Studio. The walkthrough uses a
real Horizon single-player world over a loopback test bridge, not a
dedicated-server compatibility test.

https://github.com/user-attachments/assets/7a4357a1-fbbf-4867-9891-f991818be8ec

## Recorded from Studio

Both shots in one browser recording. The preview's original idle lead-in
was trimmed for this demo.

https://github.com/user-attachments/assets/9db010f8-23ca-4de7-9f76-9d6bb8aa367c

## Quick start

1. [Build and install the mod](docs/install.md) on a local test server.
2. Join as the configured camera player in spectator mode. Open
   [LiveCam Studio](http://127.0.0.1:8765/) on the server machine and enter
   the token under **Connection**.
3. Use **Connect viewer** for a Horizon Web preview, or keep the native
   Horizon client open beside Studio.
4. Load a player pose or enter one in the inspector, then add a key.
   Add a second key and set the duration. Use **New shot** to keep editing
   on the same timeline; the project autosaves in this browser. Export a
   backup only when you need to move the project.

## From camera path to video

| I want to… | Use |
|---|---|
| Frame a shot by hand | **Fly camera** for keyboard, mouse and touch controls |
| Compose and repeat a camera move | Studio's scene library, inspector, and timeline |
| Give a local agent camera-only access | [Scoped camera control](docs/camera-agent.md) |
| Set time, weather or spectator mode | [Optional Minecraft operator controls](docs/minecraft-controls.md) |
| Record and review a sequence | **Record sequence** in desktop Chrome, then open **Saved takes** inside Studio |
| Record a 360° video | [**360° video**](docs/video-360.md) for a player view, paused replay or supported camera path. Preview by dragging, then download a 2:1 spherical MP4 |
| Share a 3D build | [**3D scene viewer**](docs/web-3d.md) turns a saved world region into a small static website with interactive shot playback, a sunset timelapse, zoom and optional 1080p or 360° MP4 export |
| Publish a lightweight panorama | [**Web viewer**](docs/web-360.md) exports a static website from a single still or selected views, without a video or a game client |
| Watch a saved 360° MP4 | [**Open 360° MP4**](docs/video-360.md#play-a-saved-mp4-in-studio) in Studio or run `bun run studio:360 --preview video.mp4` without a running game |
| Pilot the configured spectator from a local agent | [Scoped camera token and JSON CLI](docs/camera-agent.md) |
| Watch or stream the shot | Horizon Web or the native client; capture the rendered view in OBS |
| Save a replay for later | Horizon's client-side `studio record` to save an `.mcpr` packet replay |
| Produce a quality-controlled MP4 | The [native production harness](docs/cinematic-harness.md#running-the-harness) and FFmpeg, currently outside Studio |

## Server-side limitations

- The camera player must be online. Chunks can be loaded around a view
  center, but players and mobs are tracked around the camera body's position.
- Only one server-side path runs at a time. The timeline reports path
  progress; it doesn't scrub a video or animate actors.
- At more than 20 server ticks per second, a path finishes faster in real
  time. Use **Stop timelapse** to restore 20 TPS after a timelapse.
- Shaders, FPS, resolution, and recording depend on the connected renderer.
- Keep the [HTTP control listener](docs/install.md#local-only-access) on
  loopback and the bearer token private.

[Develop and test](docs/development.md) · [Validation results and planned tests](docs/validation-matrix.md)

MIT · [License](LICENSE)
