# Publish a camera-only 3D scene

Studio can build an interactive website from a region of a saved world. The browser draws a static surface mesh in WebGL 2 each time the camera changes. A timed camera track also drives the sky, cloud shadows, water and sunset. Visitors can orbit, reframe, zoom and switch between points of interest. There is no simulation, game client, server connection, avatar or block editing. The interactive viewer needs neither FFmpeg nor an open game. Optional MP4 export runs in the local Studio helper.

## Prepare the scene

Use a copy of a saved Java Edition or Horizon overworld with modern Anvil block states. Finish saving before starting. The command accepts the world directory or the directory containing the region files. For local PNGs use a version of Bun with `Bun.Image` (tested with Bun 1.4.4).

From the repository root, create `recordings/3d/scene.json` with your own title, public contact details and camera targets. The following example uses the coordinates of the balloon test world. Adjust them for your world.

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
mkdir -p recordings/3d/materials
bun run studio:3d --world /path/to/saved/world \
  --center 208,80,528 --radius 96 --height 70 \
  --config recordings/3d/scene.json \
  --textures /path/to/local/resources \
  --replacements recordings/3d/materials \
  --out recordings/3d/site.zip
```

The export covers a square of side twice the radius with the specified height. The example reads 192 × 70 × 192 blocks. Each target is an absolute block position inside the box. The builder converts targets to relative positions and discards the absolute origin. Without a config file, the viewer orbits the center of the box. Set the publisher and contact before sharing. Anyone with the site can read them.

Set up to 32 views with distances in blocks and angles in degrees. At yaw zero the camera faces positive Z. Positive pitch puts the eye above its target. Choose a safe minimum pitch to keep the orbit above terrain. The default minimum is zero or the starting pitch if negative. Static views support 6 to 82 degrees on the shorter screen dimension. A moving camera supports 6 to 100 degrees. Set `panX` and `panY` to shift the lens in projection units if needed. Both default to zero.

## Edit and compare

Open the Studio URL printed by the command. The local helper binds to 127.0.0.1 and generates fresh paths at startup. The 3D dialog opens automatically for this session. Standalone viewer URLs are available for both material sets.

- Drag to orbit. Use the mouse wheel over a detail to zoom toward it. Hold Shift and drag to reframe.
- On a touchscreen, drag with one finger and pinch with two. The keyboard supports arrows, plus, minus and Home.
- Choose a point of interest and switch between **Local textures** and **Web version** to compare the same framing.
- **Download web ZIP** uses the active camera and point of interest as the opening view. The file at `--out` keeps the original config. Use `--build-only` to build that file without starting Studio.

## Play an editor shot

In the 3D dialog, choose **Ir al editor**, select or create a shot, add two or more camera keys within the exported region and set its duration. Return to **Escena 3D** and choose **Usar recorrido**. The default follows the editor’s evenly spaced keys, with a 1.62-block eye offset above the stored feet and short turns across the yaw boundary. **Suavizar curvas** applies monotone cubic interpolation through those keys. The camera must remain inside the scene. The maximum duration is ten minutes.

During playback, dragging rotates the view about the moving eye. Zoom stays relative to the current lens. The visitor cannot move away from the path. Use Space to pause or resume, Shift + left/right to jump two seconds, and Home or a double click to reset the view at the current time. The scrubber, speed selector and animated lighting work together. Motion starts paused if the browser requests reduced motion. The ZIP contains the entire selected camera track in relative coordinates. A visitor's temporary viewing offsets do not change the authored route. **Encuadre fijo** switches a scene with a default route back to the static camera interface.

To author a default route in the scene JSON, add a top-level `path` object like the one below. Here the Y values already specify eye height. Each time is in seconds, starts at zero and strictly increases. Omit `fov` for 54 degrees. All lighting and cloud motion follows the normalized time of the track. The sky shader layers two procedural noise fields for the appearance of cloud depth.

```json
{
  "path": {
    "smooth": true,
    "frames": [
      {"t":0,"x":217.5,"y":75.62,"z":523.5,"yaw":34,"pitch":0,"fov":54},
      {"t":5,"x":202,"y":80.12,"z":527,"yaw":24,"pitch":2,"fov":60},
      {"t":10,"x":186,"y":82,"z":531,"yaw":-32,"pitch":7,"fov":69},
      {"t":16,"x":170.5,"y":86.5,"z":537,"yaw":-77,"pitch":10,"fov":54}
    ]
  }
}
```

The local Studio helper keeps the last 12 uploaded paths in memory. Save a ZIP before stopping it. A standalone ZIP has no editor, job endpoints or route IDs.

## Render a movie

Install FFmpeg with libx264 and the Playwright Chromium build (`bunx playwright install chromium`). While a camera path is active, choose 1080p (1920 × 1080 at 30 fps) or 360° 4K (3840 × 1920 at 24 fps) and **Exportar MP4**. Both buttons for ZIP and MP4 use the web materials. The helper renders one job at a time. You can close the dialog, return to check progress, cancel or download the finished video. Completed MP4s also remain next to the ZIP on disk.

From the CLI, use the web viewer link printed by the helper or copy the URL from **Abrir visor en otra pestaña** with **Versión web** selected. Keep the path parameter to render a custom editor take. CLI renders use the material set in the supplied URL. Use the web URL for a shareable render.

```sh
bun run movie:3d --url 'http://127.0.0.1:PORT/KEY/web/' --out recordings/3d/flat.mp4
bun run movie:3d --url 'http://127.0.0.1:PORT/KEY/web/' --spherical --width 3840 --height 1920 --fps 24 --out recordings/3d/sphere.mp4
```

Use `--start 4 --seconds 2` to check a short interval. The renderer uses an offline clock, hides controls and emits silent H.264 video. Spherical mode renders six views at each timestamp, keeps the horizon level, follows yaw and tags the equirectangular MP4 with spherical metadata. If you mux audio or edit the movie separately, verify that the resulting file still carries its spherical metadata. The public viewer and editor-generated videos do not bundle a soundtrack.

## Replace temporary assets

Use `--textures` for a local block PNG directory or the resource folder containing `assets/minecraft/textures/block/`. This option is optional. The local server keeps the resulting texture array in memory and makes it available to the local preview. Keep that URL private.

The command prints the exact material names the geometry uses. To replace a material, put a PNG you own in the separate `--replacements` directory, for example `red_wool.png` or `oak_planks.png`. Run the same command again. Replacements take priority in both views. For all remaining materials the local preview uses installed PNGs when available and the web version generates original patterns. Omitting both paths gives an entirely procedural palette.

Use square pixel art. Materials are normalized to 16 × 16 texels with nearest-neighbor sampling. Vertical animation strips use their first frame. Grayscale foliage, grass and water receive color tints. Separate grass side overlays are supported. Magnifying a surface reveals individual texels.

## Host the ZIP

Unpack the five files into the same directory on a static HTTP(S) host. Serve `render.js` as JavaScript and preserve both compressed files. Opening `index.html` through a local file URL can block module and data requests. The browser automatically loads the renderer, camera metadata, compressed geometry and material palette. No installation or external CDN is needed.

The public ZIP excludes local game PNGs, the editor, save files, entity data and block inventories. The visible build and any surfaces included in the mesh are inspectable by visitors. Check the scene, public contact details and rights to any replacement art before publishing. The page displays a non-affiliation notice. Review the [Minecraft Usage Guidelines](https://www.minecraft.net/en-us/usage-guidelines) and [EULA](https://www.minecraft.net/en-us/eula) for your intended use. The tool cannot verify rights to files placed in the replacements folder.

## Current limits

This is a static model of a selected region. Missing chunks are air. Lighting is baked, deep water is simplified after four blocks, and unsupported block models use approximations. Some block orientations, transparent surfaces, fluids and foliage can look different from the game. Entities, dynamic changes and player movement are omitted. The camera has no collision simulation. Check the entire orbit and allow extra room around each target. Use a smaller region if the scene exceeds 256 materials or the device has limited GPU memory.

## Verify

Run `bun test` and `bun run typecheck`. With Chromium installed for Playwright and the local helper running, test the editor, camera, ZIP download and isolated mobile-sized page with the printed Studio URL.

```sh
bun tools/check_world_3d.ts --studio 'http://127.0.0.1:PORT/KEY/studio/'
```

For a local balloon scene with the sample route and local textures, run the additional end-to-end check. It uses a fresh browser profile, makes a short Studio shot, checks its archive, cancels a render and verifies a two-second MP4.

```sh
bun tools/check_world_flight.ts --studio 'http://127.0.0.1:PORT/KEY/studio/'
```
