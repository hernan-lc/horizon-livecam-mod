import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { inflateSync } from "node:zlib";

const SIDE = 16;
const STRIDE = SIDE * 4;
const LAYER = SIDE * STRIDE;
const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

// Original, deterministic palettes and patterns. The public build never needs a resource directory.
const pigment: Record<string, number> = {
  white: 0xfff5de, light_gray: 0xb2b6c5, gray: 0x545668, black: 0x2d293d,
  pink: 0xff84ab, red: 0xda3d42, orange: 0xf87827, yellow: 0xffc738,
  lime: 0x9ace3d, green: 0x3e9958, cyan: 0x0ea9bc, light_blue: 0x6ad9ef,
  blue: 0x4358c7, purple: 0x6740b6, magenta: 0xcc50b8, brown: 0x94573a,
};
const flower: Record<string, number> = {
  poppy: 0xf04445, cornflower: 0x568af8, azure_bluet: 0xc7e6fa,
  oxeye_daisy: 0xfff7df, dandelion: 0xffdc31,
};

function noise(x: number, y: number): number {
  let n = Math.imul(x + 37, 0x45d9f3b) ^ Math.imul(y + 17, 0x119de1f3);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return ((n ^ (n >>> 16)) & 255) / 255;
}

function procedural(name: string) {
  const layer = new Uint8Array(LAYER);
  const dye = pigment[name.replace(/_(wool|concrete|terracotta|stained_glass|carpet|bed)$/, "")];
  const petals = flower[name];
  const reed = /grass|fern|vine|kelp|sugar_cane/.test(name);
  const aquatic = /kelp|seagrass/.test(name);
  const wood = name.includes("birch") ? 0xecd7a8 : name.includes("spruce") ? 0x95603a :
    name.includes("dark_oak") ? 0x774632 : name.includes("cherry") ? 0xf5b8ac : 0xc08a51;
  const base = dye ?? (name.includes("sand") ? 0xf2da98 : name.includes("snow") ? 0xe8f6ff :
    /dirt|mud|soil/.test(name) ? 0x926143 : /deepslate|coal/.test(name) ? 0x424453 :
    name.includes("granite") ? 0xb6775d : name.includes("lava") ? 0xff7314 : 0x8e9095);
  for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
    let color = base, alpha = 255;
    const fine = noise(x, y) - .5, patch = noise(x >> 1, y >> 1) - .5;
    let light = fine * 25 + patch * 23;
    if (name.startsWith("water")) {
      color = 0x298ed6;
      alpha = 195;
      light = noise(x >> 2, y) * 21 - 10 + ((x + 3 * y) % 13 < 3 && y % 3 === 0 ? 25 : 0);
    } else if (name.includes("leaves")) {
      color = name.includes("birch") ? 0x88b549 : name.includes("spruce") ? 0x2a8157 : 0x509c42;
      light = patch * 58 + ((x + y) % 3 === 0 ? 17 : -6);
      alpha = fine + patch * .55 < -.34 ? 0 : 255;
    } else if (name.startsWith("grass_block")) {
      const blades = y < 3 + Math.floor(noise(x, 0) * 4);
      color = name.endsWith("_top") || blades ? 0x76b544 : 0x94603c;
      if (!blades && name.endsWith("_overlay")) alpha = 0;
    } else if (petals) {
      const radius = Math.hypot(x - 7.5, y - 5);
      const stem = y > 5 && x === (y < 10 ? 8 : 7);
      const leaf = Math.abs(y - 12 + Math.abs(x - 7) * .55) < 1.3 && Math.abs(x - 7) <= 4;
      color = radius < 1.8 ? 0xf6a11d : radius < 3.5 ? petals : 0x61a436;
      alpha = stem || leaf || radius < 3.5 ? 255 : 0;
    } else if (name.endsWith("bush")) {
      color = 0x529c42;
      alpha = Math.hypot(x - 7.5, y - 12) < 7 + patch * 6 ? 255 : 0;
      if (name === "firefly_bush" && fine > .46) color = 0xfbff81;
    } else if (/leaf_litter|glow_lichen|lily_pad/.test(name)) {
      color = name === "leaf_litter" ? 0xa86632 : name === "lily_pad" ? 0x42905b : 0x95d4be;
      alpha = patch + fine * .45 > .2 ? 255 : 0;
    } else if (reed) {
      const cane = name === "sugar_cane", vine = name === "vine";
      const bend = cane ? 0 : Math.round(Math.sin(y * Math.PI / 8));
      const xx = x + bend + 16;
      color = cane ? 0x9cc457 : aquatic ? 0x288650 : 0x71b748;
      const full = cane || vine || name.endsWith("_bottom") || name === "kelp_plant";
      const blade = xx % 5 < (cane || vine || y > 9 ? 3 : 2);
      alpha = blade && (full || y >= 2 + noise(xx, 2) * 8) ? 255 : 0;
      light += cane && y % 6 === 0 ? -38 : 16 - 2 * y;
    } else if (/planks|fence/.test(name)) {
      color = wood;
      light = y % 4 === 0 || (x + (y >> 2) * 7) % 16 === 0 ? -42 : (y % 4 === 1 ? 20 : 0) + fine * 13;
    } else if (/_log|_wood|_stem/.test(name)) {
      color = wood;
      light = name.endsWith("_top") ? (Math.floor(Math.hypot(x - 7, y - 8)) % 3 === 0 ? -30 : 8) :
        noise(x, y >> 3) * 48 - 65;
    } else if (/wool|carpet|bed/.test(name)) {
      light = fine * 12 + (((x + (y % 2 ? 1 : -1)) & 3) === 1 ? 11 : -5);
    } else if (name === "iron_block") {
      color = 0xa0a7ad;
    } else if (name.startsWith("bee_nest")) {
      color = y % 4 === 0 ? 0xd5953d : 0xf3bd54;
      if (name.endsWith("_front") && x >= 5 && x < 11 && y >= 8 && y < 11) color = 0x583718;
    } else if (name === "magma") {
      color = patch > .25 ? 0xff7330 : 0x7a312d;
    } else if (/lantern|torch/.test(name)) {
      color = x === 5 || x === 10 ? 0x6d493c : name.startsWith("soul_") ? 0x58fadc : 0xffca54;
    } else if (name.includes("glass")) {
      color = dye ?? 0xb2e9ff;
      alpha = x === 0 || y === 0 ? 180 : 73;
    }
    const i = (y * SIDE + x) * 4;
    layer[i] = clamp((color >> 16) + light);
    layer[i + 1] = clamp(((color >> 8) & 255) + light);
    layer[i + 2] = clamp((color & 255) + light);
    layer[i + 3] = alpha;
  }
  return layer;
}

// Bun.Image resolves palettes, interlacing, tRNS and grayscale. Its terminal
// returns encoded bytes, so read the first 16 rows of its normalized RGBA PNG.
async function firstFrame(file: string) {
  const image = new Bun.Image(file, { maxPixels: 16 * 1024 * 1024, autoOrient: false });
  const { width, height, format } = await image.metadata();
  if (format !== "png" || height < width || height % width || height / width > 1024)
    throw new Error("Expected a square PNG or vertical strip of square frames");
  const png = await image.resize(SIDE, SIDE * height / width, { filter: "nearest" })
    .png({ compressionLevel: 0 }).buffer();
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) throw new Error("Expected 8-bit RGBA output");
  const data: Buffer[] = [];
  for (let i = 8; i + 12 <= png.length;) {
    const n = png.readUInt32BE(i);
    if (png.toString("ascii", i + 4, i + 8) === "IDAT") data.push(png.subarray(i + 8, i + 8 + n));
    i += n + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const pixels = new Uint8Array(LAYER);
  for (let y = 0; y < SIDE; y++) {
    const row = y * (STRIDE + 1);
    if (raw[row] !== 0) throw new Error("Expected unfiltered RGBA output from Bun.Image");
    pixels.set(raw.subarray(row + 1, row + 1 + STRIDE), y * STRIDE);
  }
  return pixels;
}

function tint(pixels: Uint8Array, name: string) {
  const leaves = name.endsWith("_leaves"), water = name.startsWith("water");
  const green = /grass_block_(top|side_overlay)|short_grass|tall_grass|fern|vine|bush|leaf_litter/.test(name);
  if (!leaves && !water && !green) return;
  const hue = water ? [43, 135, 224] : name === "leaf_litter" ? [155, 96, 48] : green ? [116, 188, 65] :
    name.startsWith("spruce") ? [63, 139, 94] : name.startsWith("birch") ? [134, 177, 70] : [83, 159, 55];
  for (let i = 0; i < LAYER; i += 4) {
    const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
    // Respect supplied colours (e.g. flowers on flowering leaves).
    if (Math.max(r, g, b) - Math.min(r, g, b) <= 12) {
      const brightness = (r + g + b) / (water ? 540 : 432);
      for (let c = 0; c < 3; c++) pixels[i + c] = clamp(brightness * hue[c]!);
    }
    if (water && pixels[i + 3]) pixels[i + 3] = 195;
    if (leaves) pixels[i + 3] = pixels[i + 3]! >= 128 ? 255 : 0;
  }
}

async function containedPath(root: string, path: string): Promise<string | undefined> {
  let file: string;
  try {
    file = await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const rel = relative(root, file);
  if (rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel)) throw new Error("Texture outside material directory");
  return file;
}

async function materialDirectory(root: string): Promise<string> {
  let nested = root;
  for (const part of ["assets", "minecraft", "textures", "block"]) {
    const dir = await containedPath(root, join(nested, part));
    if (!dir || !(await stat(dir)).isDirectory()) return root;
    nested = dir;
  }
  return nested;
}

async function localLayer(root: string, name: string): Promise<Uint8Array | undefined> {
  const file = await containedPath(root, join(root, name + ".png"));
  if (!file) return;
  const image = await firstFrame(file);
  tint(image, name);
  // A lantern's PNG is a model sheet. Its illuminated panel occupies a
  // 6×6 patch. The mesh uses world-aligned UVs for both hanging and floor lamps.
  if (name.endsWith("lantern") && image[3] === 0) {
    const sheet = image.slice();
    for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
      const a = ((2 + (y + 1) % 6) * SIDE + (x + 1) % 6) * 4;
      image.set(sheet.subarray(a, a + 4), (y * SIDE + x) * 4);
    }
  }
  if (name === "grass_block_side") {
    const overlay = await localLayer(root, "grass_block_side_overlay");
    if (overlay) for (let i = 0; i < LAYER; i += 4) {
      const alpha = overlay[i + 3]! / 255;
      for (let c = 0; c < 3; c++) image[i + c] = clamp(image[i + c]! * (1 - alpha) + overlay[i + c]! * alpha);
    }
  }
  return image;
}

/** Texture-array layers in input order. Each is 16 × 16, RGBA8, top row first.
 * matched[i] is true only when the layer came from a supplied PNG.
 * Only an explicit directory enables local PNGs. Keep private layers in memory. */
export async function buildMaterials(textures: string[], localRoot?: string): Promise<{
  rgba: Uint8Array; localCount: number; matched: boolean[];
}> {
  if (textures.some(name => !/^[a-z0-9_-]+$/.test(name))) throw new Error("Invalid block texture name");
  let root: string | undefined;
  if (localRoot !== undefined) {
    if (!localRoot.trim()) throw new Error("Empty texture directory");
    root = await materialDirectory(await realpath(localRoot));
  }
  const rgba = new Uint8Array(textures.length * LAYER);
  const matched: boolean[] = [];
  for (const [index, name] of textures.entries()) {
    const local = root ? await localLayer(root, name) : undefined;
    matched.push(local !== undefined);
    rgba.set(local ?? procedural(name), index * LAYER);
  }
  return { rgba, localCount: matched.filter(Boolean).length, matched };
}
