# Publish a camera-only 3D scene

Studio can build an interactive website from a region of a saved world. The browser draws a static surface mesh in WebGL 2 each time the camera changes. Visitors can orbit, reframe, zoom and switch between points of interest. There is no simulation, game client, server connection, avatar or block editing. This workflow needs neither FFmpeg nor an open game.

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

Set up to 32 views with distances in blocks and angles in degrees. At yaw zero the camera faces positive Z. Positive pitch puts the eye above its target. Choose a safe minimum pitch to keep the orbit above terrain. The default minimum is zero or the starting pitch if negative. The field of view on the shorter screen dimension ranges from 6 to 82 degrees. Set `panX` and `panY` to shift the lens in projection units if needed. Both default to zero.

## Edit and compare

Open the Studio URL printed by the command. The local helper binds to 127.0.0.1 and generates fresh paths at startup. The 3D dialog opens automatically for this session. Standalone viewer URLs are available for both material sets.

- Drag to orbit. Use the mouse wheel over a detail to zoom toward it. Hold Shift and drag to reframe.
- On a touchscreen, drag with one finger and pinch with two. The keyboard supports arrows, plus, minus and Home.
- Choose a point of interest and switch between **Local textures** and **Web version** to compare the same framing.
- **Download web ZIP** uses the active camera and point of interest as the opening view. The file at `--out` keeps the original config. Use `--build-only` to build that file without starting Studio.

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
