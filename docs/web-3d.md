# Publish a camera-only 3D scene

[Try Entre globos in your browser](https://nglmercer.github.io/horizon-livecam-mod/). During the 20-second flight, drag to look around, scroll or pinch to zoom and scrub the timeline to follow the sunset. The camera keeps moving along the authored route while you look in another direction.

Studio builds an interactive website from a saved world region. The browser draws the surface mesh in WebGL 2. A timed camera track drives the sky, cloud shadows, water and changing light. There is no game simulation, avatar or block editing. The viewer connects only to the static host for its files. MP4 export runs in the local Studio helper.

## Edit the published demo locally

Run these commands in a checkout with Bun installed.

```sh
bun install --frozen-lockfile
bun run build:web
bun run studio:demo
```

Open the printed Studio URL and choose **Editar vuelo**. This template needs no game or saved world. The command downloads only the three scene data files from Pages, verifies their sizes and SHA-256 checksums, and runs the viewer from the checkout. The template clears the publisher and contact. Set your own public details before distributing a new ZIP. If you update the public scene, also refresh the three pins in `tools/studio_demo.ts` after checking the assets.

## Prepare a different scene

Use a copy of a saved Java Edition or Horizon overworld with modern Anvil block states. Finish saving before starting. The command accepts the world directory or the directory containing the region files. For local PNGs use a version of Bun with `Bun.Image` (tested with Bun 1.4.4).

Create `recordings/3d/scene.json` under the repository root. Use a project title, a public publisher name and a project contact approved for publication. The following example uses the coordinates of the balloon test world. Adjust them for your world.

```json
{
  "title": "Entre globos",
  "publisher": "Example studio",
  "contact": "contact@example.org",
  "views": [
    { "name": "Globo rojo", "target": [195.5,79.7,541.5], "distance": 24, "yaw": -78, "pitch": 7, "fov": 54 },
    { "name": "Vista aérea", "target": [209,76,533], "distance": 55, "yaw": 25, "pitch": 40, "minPitch": 12, "fov": 64 }
  ]
}
```

```sh
bun install --frozen-lockfile
bun run build:web
bun run studio:3d --world /path/to/saved/world \
  --center 208,80,528 --radius 96 --height 70 \
  --config recordings/3d/scene.json \
  --out recordings/3d/site.zip
```

The export covers a square of side twice the radius with the specified height. The example reads 192 × 70 × 192 blocks. Each target is an absolute block position inside the box. The builder converts targets to relative positions and discards the absolute origin. Without a config file, the viewer orbits the center of the box. Set the publisher and contact before sharing. Anyone with the site can read them.

Set up to 32 views with distances in blocks and angles in degrees. At yaw zero the camera faces positive Z. Positive pitch puts the eye above its target. Choose a safe minimum pitch to keep the orbit above terrain. The default minimum is zero or the starting pitch if negative. Static views support 6 to 82 degrees on the shorter screen dimension. A moving camera supports 6 to 100 degrees. Set `panX` and `panY` to shift the lens in projection units if needed. Both default to zero.

## Design a flight in Studio

Open the Studio URL printed by the command. The helper listens on 127.0.0.1 and generates fresh URLs at startup. The local 3D dialog opens automatically. The steps below use the Spanish labels.

1. Open **Escena 3D → Editar vuelo**. In **Cámara**, select a key on the overhead map and drag it to change its X and Z coordinates. Arrow keys move a focused point by one block. Hold Shift to move five. Use the map corner button to switch between the route and the full region.
2. Drag on the 3D preview to aim the selected camera. Use the wheel to adjust its field of view. Doing either between keys creates a point at the playback cursor. Check that the eye clears both the terrain and your build.
3. Add or remove keys, adjust their times and set the flight duration. Keep at least two keys, with strictly increasing times. Try smoothing for gentler turns. Play the route and inspect the transition between keys.
4. In **Cielo**, set the initial and final light and the wind speed. For a sunset, start in daylight and finish in warm light. Scrub the timeline to check which clouds and shadows line up with each shot.
5. The pencil next to **Cielo** opens **Proyecto**. Set the title, publisher and public contact. Only the web ZIP includes these details. To begin a different route, select a view and use **Nuevo vuelo**. Undo restores the previous route.
6. Choose **Aplicar vuelo**. Drag and zoom in the player to check what a visitor sees. Export **ZIP web** for the interactive version or choose a video format and **Exportar MP4** for a rendered movie.

Export the flight JSON from the designer to keep an editable copy. Import it into **Editar vuelo** for the same region, review the framing and apply it again. Positions in this file are relative to the region's minimum X, Y and Z. A different region or crop changes what those coordinates point to. The JSON stores the flight separately from the world and materials. Keep a copy of the source region to rebuild the same scene later.

## Compare fixed views

Choose **Encuadre fijo** when a scene has a default flight. Static mode uses the points of interest in `views`.

- Drag to orbit. Use the mouse wheel over a detail to zoom toward it. Hold Shift and drag to reframe.
- On a touchscreen, drag with one finger and pinch with two. The keyboard supports arrows, plus, minus and Home.
- With optional local textures, switch between **Texturas locales** and **Versión web** to compare the same framing.
- **ZIP web** uses the active camera and point of interest as the opening view. The archive written at startup to `--out` keeps the original config. Download a fresh ZIP in Studio after editing.

## Use an existing timeline shot

In the 3D dialog, choose the diamond next to **Editar vuelo**, select or create a shot, add two or more camera keys within the exported region and set its duration. Return to **Escena 3D** and choose **Usar recorrido**. The default follows the editor’s evenly spaced keys, with a 1.62-block eye offset above the stored feet and short turns across the yaw boundary. **Suavizar curvas** applies monotone cubic interpolation through those keys. The camera must remain inside the scene. The maximum duration is ten minutes.

During playback, dragging rotates the view about the moving eye. Zoom stays relative to the current lens. The visitor cannot move away from the path. Use Space to pause or resume, Shift + left/right to jump two seconds, and Home or a double click to reset the view at the current time. The scrubber, speed selector and animated lighting work together. Motion starts paused if the browser requests reduced motion. The ZIP contains the entire selected camera track in relative coordinates. A visitor's temporary viewing offsets do not change the authored route.

## Configure a default route for the command line

Add a top-level `path` object to the scene config. This input uses **absolute world coordinates** for eye positions. If you start with the designer's relative flight JSON, add the minimum world coordinates of the exported region to each position before using the frames here. In the example the offset is `[112,45,432]`. Times start at zero and increase in seconds. Omit `fov` for 54 degrees.

The optional `sky` settings follow normalized playback time. Set `start` and `end` from 0 (daylight) to 1 (sunset). Equal values hold the lighting steady. Set `wind` from 0 (still) to 4, with 1 for the default cloud speed.

```json
{
  "path": {
    "smooth": true,
    "sky": { "start": 0, "end": 1, "wind": 1 },
    "frames": [
      {"t":0,"x":217.5,"y":75.62,"z":523.5,"yaw":34,"pitch":0,"fov":54},
      {"t":5,"x":202,"y":80.12,"z":527,"yaw":24,"pitch":2,"fov":60},
      {"t":10,"x":186,"y":82,"z":531,"yaw":-32,"pitch":7,"fov":69},
      {"t":16,"x":170.5,"y":86.5,"z":537,"yaw":-77,"pitch":10,"fov":54}
    ]
  }
}
```

The local Studio helper keeps the last 12 uploaded paths in memory. Save your editable flight JSON and download a ZIP before stopping it. A standalone ZIP has no editor, job endpoints or route IDs.

## Render a movie

Install FFmpeg with libx264 and the Playwright Chromium build (`bunx playwright install chromium`). While a camera path is active, choose 1080p (1920 × 1080 at 30 fps) or 360° 4K (3840 × 1920 at 24 fps) and **Exportar MP4**. Both buttons for ZIP and MP4 use the web materials. The helper renders one job at a time. You can close the dialog, return to check progress, cancel or download the finished video. Completed MP4s also remain next to the ZIP on disk.

For a soundtrack, open the music note next to the MP4 format, select a mono or stereo file you have permission to use and adjust the volume. Studio accepts up to 128 MiB and ten minutes. The browser decodes the track and sends stereo samples only to the local helper. It trims long tracks or pads short tracks with silence and encodes AAC at 48 kHz. The web ZIP and saved camera route stay silent. Remove the track to export silent video.

From the CLI, use the web viewer link printed by the helper or copy the URL from **Abrir visor en otra pestaña** with **Versión web** selected. Keep the path parameter to render a custom editor take. CLI renders use the material set in the supplied URL. Use the web URL for a shareable render.

```sh
bun run movie:3d --url 'http://127.0.0.1:PORT/KEY/web/' --out recordings/3d/flight-1080p.mp4
bun run movie:3d --url 'http://127.0.0.1:PORT/KEY/web/' --spherical --width 3840 --height 1920 --fps 24 --out recordings/3d/flight-360-4K.mp4
```

Use `--start 4 --seconds 2` to check a short interval. The CLI uses an offline clock, hides controls and emits silent H.264 video. Spherical mode renders six views at each timestamp, keeps the horizon level, follows yaw and tags the equirectangular MP4 with spherical metadata. If you mux audio or edit the movie separately, verify that the resulting file still carries its spherical metadata.

The finished demo uses two local files. They include a separately added audio track and are excluded from the source repository and the website.

| Local filename | Format |
| --- | --- |
| `recordings/3d/Entre-globos-voxel-360-4K.mp4` | 3840 × 1920, 24 fps, spherical, 20 s |
| `recordings/3d/Entre-globos-voxel-1080p.mp4` | 1920 × 1080, 30 fps, flat, 20 s |

## Replace temporary assets

Use `--textures` for a local block PNG directory or the resource folder containing `assets/minecraft/textures/block/`. The local server keeps the resulting texture array in memory and makes it available to the local preview. Keep that URL private.

The command prints the exact material names the geometry uses. To replace a material, put a PNG you own in the separate `--replacements` directory, for example `red_wool.png` or `oak_planks.png`. Run the same command again. Replacements take priority in both views. For all remaining materials the local preview uses installed PNGs when available and the web version generates original patterns. Omitting both paths gives an entirely procedural palette.

Use square pixel art. Materials are normalized to 16 × 16 texels with nearest-neighbor sampling. Vertical animation strips use their first frame. Grayscale foliage, grass and water receive color tints. Separate grass side overlays are supported. Magnifying a surface reveals individual texels.

## Build and publish the public viewer

For a fully procedural build, omit `--textures` and `--replacements`. Use a scene config with the intended default route and only public credits. Run the following from the repository root after installing dependencies. To publish the exact flight you just applied in Studio, use its downloaded ZIP instead of rebuilding from the startup config.

```sh
bun run studio:3d --world /path/to/saved/world \
  --center 208,80,528 --radius 96 --height 70 \
  --config recordings/3d/scene.json --build-only \
  --out recordings/3d/public.zip
```

The [demo](https://nglmercer.github.io/horizon-livecam-mod/) uses GitHub Pages from the root of the `gh-pages` branch. Stage a clean directory with the five viewer files and an empty `.nojekyll` marker. If you downloaded a ZIP in Studio, use its path in the extraction command.

```sh
site=$(mktemp -d)
unzip recordings/3d/public.zip index.html render.js scene.json surface.gz palette.gz -d "$site"
touch "$site/.nojekyll"
cat "$site/scene.json"
```

1. Review the manifest. Use an approved public project contact and check the title, camera route and credits. The visible geometry is accessible to visitors. Inspect the scene for private details.
2. Preview the staging directory on a local static HTTP server. Verify playback, zoom and the opening view. Direct `file://` URLs may block module or data requests.
3. Publish only those six files at the root of a separate `gh-pages` branch and choose that branch's root as the Pages source. The deployment leaves `main` untouched. Keep the original world, PNGs, local config, access tokens, editor links, private contact details, video renders and project backups outside the publishing directory.
4. Check the public URL. The browser should request only `index.html`, `render.js`, `scene.json`, `surface.gz` and `palette.gz` from the same host. The script needs a JavaScript MIME type. Keep both compressed files next to it. Other static HTTP(S) hosts can serve the same five files without the GitHub Pages marker.

The public ZIP excludes local game PNGs, the editor, save files, entity data and block inventories. The page displays a non-affiliation notice. Review the [Minecraft Usage Guidelines](https://www.minecraft.net/en-us/usage-guidelines) and [EULA](https://www.minecraft.net/en-us/eula) for your intended use. The tool cannot verify rights to files placed in the replacements folder.

## Current limits

This is a static model of a selected region. Missing chunks are air. Baked shading combines with the moving sun and cloud shadows. Deep water is simplified after four blocks and unsupported block models use approximations. Some block orientations, transparent surfaces, fluids and foliage can look different from the game. Entities, dynamic changes and player movement are omitted. The camera has no collision simulation. Check the entire orbit and allow extra room around each target. Use a smaller region if the scene exceeds 256 materials or the device has limited GPU memory.

## Verify

Run `bun test` and `bun run typecheck`. With Chromium installed for Playwright and the local helper running, test the editor, camera, ZIP download and isolated mobile-sized page with the printed Studio URL.

```sh
bun tools/check_world_3d.ts --studio 'http://127.0.0.1:PORT/KEY/studio/'
```

With the published template running via `studio:demo`, verify the map, timeline, sky, credits, saved flight and ZIP.

```sh
bun tools/check_flight_designer.ts --studio 'http://127.0.0.1:PORT/KEY/studio/'
```

To test audio, choose a local audio file and run this check with FFmpeg and ffprobe installed. It exports two short samples, checks timing and spherical metadata, and leaves both MP4s in the local output directory.

```sh
bun tools/check_flight_audio.ts --studio 'http://127.0.0.1:PORT/KEY/studio/' --audio /path/to/track.wav
```

For a local balloon scene with the sample route and local textures, run the additional end-to-end check. It uses a fresh browser profile, makes a short Studio shot, checks its archive, cancels a render and verifies a two-second MP4.

```sh
bun tools/check_world_flight.ts --studio 'http://127.0.0.1:PORT/KEY/studio/'
```
