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
  pink: 0xff91b9, red: 0xea3441, orange: 0xfc771f, yellow: 0xffcc36,
  lime: 0x96da35, green: 0x22965a, cyan: 0x11b3d6, light_blue: 0x64d1f0,
  blue: 0x3553d2, purple: 0x783acd, magenta: 0xcf43ab, brown: 0x94573a,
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

// Small pixel motifs overlap and wrap around the tile. Spacing and reflected
// strokes vary with a fixed seed, keeping the same material across rebuilds.
function stamps(pattern: string[], step: number, seed: number) {
  const field = new Int8Array(SIDE * SIDE);
  for (let row = 0; row < SIDE / step; row++) for (let col = 0; col < SIDE / step; col++) {
    const u = col * step + Math.floor(noise(row, seed) * step);
    const v = row * step + Math.round(noise(col + seed, row) * 2);
    const dir = noise(row + seed, col) > .5 ? 1 : -1;
    const lift = Math.round((noise(col, row + seed) - .5) * 3);
    pattern.forEach((line, j) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === ".") continue;
        field[((u + dir*i) & 15) + ((v+j) & 15) * SIDE] = Number(line[i]) - 5 + lift;
      }
    });
  }
  return field;
}

const tuft = stamps(["..87.", ".8764", "67432", "4432.", ".2..."], 4, 33);
const leaf = stamps(["..77.", ".8864", "79554", "56432", ".432."], 4, 53);
const birchLeaf = stamps(["..7..", ".986.", "7643.", "5532.", ".3..."], 4, 19);
const sprig = stamps(["...7.", ".68..", "754.6", ".42.."], 4, 11);
const ripple = stamps(["..6755", "54...."], 4, 72);

// Irregular mineral faces with a brighter upper rim. Wrapping cell indices
// makes the pebbles at one edge continue on the opposite edge.
function aggregate(x: number, y: number, step: number) {
  let first = Infinity, next = Infinity, tone = 0, slope = 0;
  const period = SIDE / step;
  const cx = Math.floor(x/step), cy = Math.floor(y/step);
  for (let v = cy-1; v <= cy+1; v++) {
    for (let u = cx-1; u <= cx+1; u++) {
      const i = (u + period) % period, j = (v + period) % period;
      const dx = x - (u + .12 + .76 * noise(i, j)) * step;
      const dy = y - (v + .12 + .76 * noise(i+8, j)) * step;
      const d = dx*dx + dy*dy;
      if (d < first) {
        next = first;
        first = d;
        tone = noise(i, j+8) - .5;
        slope = (.4 * dx + dy) / step;
      } else if (d < next) next = d;
    }
  }
  return { tone, bevel: next - first < step ? (slope < 0 ? 1 : -1) : 0 };
}
const rocks = Array.from({length:256}, (_, i) => aggregate(i & 15, i >> 4, 4));
const grit = Array.from({length:256}, (_, i) => aggregate(i & 15, i >> 4, 2));

const mineral: Record<string, number> = {
  andesite: 0x7c8089, stone: 0x878996, clay: 0x9cabbc, gravel: 0x998e8a,
  granite: 0xb57662, diorite: 0xbdbeb9, sandstone: 0xe5c48c, sand: 0xf2d9a4,
};
const ore: Record<string, number> = {
  coal_ore: 0x3f4053, copper_ore: 0xc48161, lapis_ore: 0x3866ad, iron_ore: 0xba9181,
};

function procedural(name: string) {
  const layer = new Uint8Array(LAYER);
  const dye = pigment[name.replace(/_(wool|concrete|terracotta|stained_glass|carpet|bed)$/, "")];
  const petals = flower[name];
  const reed = /grass|fern|vine|kelp|sugar_cane/.test(name);
  const aquatic = /kelp|seagrass/.test(name);
  const birch = name.includes("birch"), spruce = name.includes("spruce");
  const wood = birch ? 0xe7cb99 : spruce ? 0xa26b42 :
    name.includes("dark_oak") ? 0x774632 : name.includes("cherry") ? 0xf5b8ac : 0xc89158;
  const earth = /dirt|mud|soil/.test(name);
  const block = name.replace(/_(top|bottom)$/, "");
  const base = dye ?? mineral[block] ?? (name.includes("sand") ? 0xf2da98 : name.includes("snow") ? 0xe8f6ff :
    earth ? 0x96654c : /deepslate/.test(name) ? 0x424453 : name.includes("lava") ? 0xff7314 : 0x8e9095);
  for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
    const k = x + y * SIDE;
    let color = base, alpha = 255;
    const fine = noise(x, y) - .5, patch = noise(x >> 1, y >> 1) - .5;
    const rock = rocks[k], grain = grit[k];
    let light = fine * 12 + patch * 17;
    if (name.startsWith("water")) {
      color = 0x2099c0;
      alpha = 195;
      light = ripple[k] * 2.2 + patch * 5;
    } else if (name.includes("leaves")) {
      // Cool understory beneath warm leaf pairs. Holes stay in the shade.
      color = birch ? 0x85b841 : spruce ? 0x277458 : 0x41974c;
      const vein = birch ? birchLeaf[k] : leaf[k];
      light = vein * 6 + rock.tone * 14 + patch * 5;
      if (vein <= 0 && grain.tone < -.415) alpha = 0;
    } else if (name.startsWith("grass_block") || earth) {
      const fringe = 3 + Math.round(noise(x >> 1, 3)*2 + noise(x, 2));
      if (!earth && (name.endsWith("_top") || y < fringe)) {
        color = 0x72af48;
        light = sprig[k] * 4.5 + rock.tone * 14 + grain.tone * 6;
        if (!name.endsWith("_top") && y === fringe-1) light -= 11;
      } else {
        color = grain.tone > .42 ? 0xa77d60 : 0x926248;
        light = rock.tone * 15 + grain.tone * 19 + grain.bevel * 4;
        if (!earth && y === fringe) light -= 14;
        if (name.endsWith("_overlay")) alpha = 0;
      }
    } else if (block === "sand" || block === "sandstone") {
      color = grain.tone < -.43 ? 0xe8c990 : base;
      light = rock.tone * 10 + grain.tone * 10 + ripple[k] * 1.8;
      if (name === "sandstone") light += Math.floor((y + ripple[k]*.45 + 1) / 4) % 2 ? 5 : -5;
    } else if (mineral[block] || ore[name]) {
      const rough = block === "gravel" || block === "diorite" || block === "granite";
      if (ore[name] && grain.tone > .29 && rock.tone < .25) color = ore[name];
      light = rock.tone * 24 + rock.bevel * 5 + grain.tone * (rough ? 31 : 11) + fine * 5;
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
    } else if (name === "leaf_litter") {
      color = rock.tone < 0 ? 0xad793b : 0xc49a55;
      alpha = birchLeaf[k] >= 3 ? 255 : 0;
      light = grain.tone * 21;
    } else if (/glow_lichen|lily_pad/.test(name)) {
      color = name === "lily_pad" ? 0x42905b : 0x95d4be;
      alpha = patch + fine * .45 > .2 ? 255 : 0;
    } else if (reed) {
      const cane = name === "sugar_cane";
      color = cane ? 0x99c860 : aquatic ? 0x288650 : 0x72b043;
      alpha = 0;
      const full = cane || name === "vine" || name.endsWith("_bottom") || name === "kelp_plant";
      for (let i = 0; i < 5; i++) {
        const top = full ? 0 : Math.round(1 + noise(i, 4) * 7);
        if (y < top) continue;
        const bend = cane ? 0 : Math.round((noise(i, 9) - .5) * (15-y) * .5);
        const offset = x - (i*3+bend);
        if (offset < 0 || offset > (y < top+4 && !full ? 0 : cane || y > 11 ? 2 : 1)) continue;
        alpha = 255;
        light = 18 - y*2 - offset*7 + 12*noise(i, 11);
        if (cane && y % 6 === 0) light -= 18;
      }
    } else if (/planks|fence/.test(name)) {
      const plank = y < 5 ? 0 : y < 11 ? 1 : 2;
      const seam = (x + [6, 0, 11][plank]) & 15;
      const edge = y - [0, 5, 11][plank];
      const grainLine = Math.round(y + ripple[k]*.4);
      color = wood;
      light = noise(x >> 2, grainLine)*14 + ripple[k]*2 - 6 + (plank-1)*4;
      if (edge === 0 || seam === 0) light -= 28;
      else if (edge === 1 || seam === 1) light += 11;
      else if (seam === 12 && edge === 3) light -= 16;
    } else if (/_log|_wood|_stem/.test(name)) {
      const bark = birch ? 0xe7d8c1 : spruce ? 0x704230 : 0x865334;
      color = bark;
      if (name.endsWith("_top")) {
        const radius = Math.hypot(x-7.3, y-7.9) + rock.tone*.9;
        if (x && y && x < 15 && y < 15) {
          color = wood;
          light = Math.floor(radius) % 3 === 0 ? -16 : 6;
          light += 4 * grain.tone;
        }
      } else if (birch) {
        const notch = (x + [0,6,13,4][y >> 2]) & 15;
        light = (noise(x >> 2, y)-.5)*18 + 2*ripple[k];
        if ((y & 3) === 1 && notch < 3) color = 0x80634e;
        else if ((y & 3) === 0 && notch < 4) light -= 18;
      } else {
        const ridge = (x + Math.round((noise(x >> 2, y >> 2)-.5)*2)) & 15;
        light = (noise(ridge, 7)-.5)*32 + (noise(x >> 1, y >> 2)-.5)*16 + fine*6;
      }
    } else if (/wool|carpet|bed/.test(name)) {
      // Lit loops overlap the foot of the previous stitch. The broad dye
      // variations survive the first mip levels without a regular dot grid.
      light = tuft[k]*3.4 + rock.tone*10 + grain.tone*5;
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
    // A little warmth in highlights, cooler hue in recessed strokes.
    layer[i] = clamp((color >> 16) + light*1.18);
    layer[i + 1] = clamp(((color >> 8) & 255) + light);
    layer[i + 2] = clamp((color & 255) + light*.63);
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
