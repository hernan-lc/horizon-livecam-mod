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
  oxeye_daisy: 0xfff7df, dandelion: 0xffdc31, allium: 0xc57cf3, blue_orchid: 0x56d5ed,
  lily_of_the_valley: 0xfffced, wither_rose: 0x483449, torchflower: 0xff8d37,
  peony: 0xff92af, sunflower: 0xffca24, rose_bush: 0xd92b50, lilac: 0xc876d5,
};
// Three pigments for each species: cut timber, bark and canopy.
const timber: Record<string, [number, number, number]> = {
  oak: [0xd19a5a, 0x825333, 0x439249], dark_oak: [0x774632, 0x573728, 0x337745],
  spruce: [0xa26b42, 0x633727, 0x277458], birch: [0xe8cb91, 0xeadbc2, 0x89b842],
  mangrove: [0xb0584c, 0x6b473c, 0x35764a], cherry: [0xf5b8ac, 0x603849, 0xffb3c8],
  pale_oak: [0xe3dcd1, 0x685d5e, 0x849084], acacia: [0xd47748, 0x716963, 0x729233],
  jungle: [0xcb895d, 0x835338, 0x4c9b34], bamboo: [0xe5bc5d, 0xa48939, 0x9eb44a],
  crimson: [0x9d465f, 0x703448, 0xaa3445], warped: [0x339093, 0x336468, 0x24a997],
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
const fleck = stamps(["...8", "799.", ".43.", "2..."], 4, 89);
const bark = stamps([".7..", ".83.", ".73.", "73..", "82..", "6..."], 4, 37);
const fibre = stamps(["..8676", "643..."], 4, 28);
const strata = stamps(["...766.", "8974...", "432...."], 4, 98);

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
  red_sandstone: 0xd57843, red_sand: 0xd98247, blackstone: 0x43374b, tuff: 0x757b71,
  smooth_stone: 0xa7a8ae, polished_granite: 0xb17061, polished_diorite: 0xc8c7bd,
  polished_andesite: 0x878c97, polished_tuff: 0x727668, prismarine: 0x509b92,
  dark_prismarine: 0x29695e, calcite: 0xe5e1da, end_stone: 0xe3dfac, netherrack: 0x82383b,
  obsidian: 0x322647, crying_obsidian: 0x412468, bedrock: 0x53525c, basalt: 0x565561,
  deepslate: 0x464758, cobbled_deepslate: 0x444555, polished_deepslate: 0x505060,
  cobblestone: 0x86878b, mossy_cobblestone: 0x798276,
  packed_ice: 0x94cbed, blue_ice: 0x608fed, ice: 0xaddff4,
};
const masonry: Record<string, number> = {
  bricks: 0xc15b43, stone_bricks: 0x878a91, mossy_stone_bricks: 0x7d8577,
  deepslate_bricks: 0x46465a, deepslate_tiles: 0x39394c, mud_bricks: 0xa16c53,
  nether_bricks: 0x552f42, red_nether_bricks: 0x922e39, end_stone_bricks: 0xd7d493,
  tuff_bricks: 0x6b766c, polished_blackstone_bricks: 0x45394c, quartz_bricks: 0xe4dace,
  prismarine_bricks: 0x5eafa1, purpur_block: 0xb887c4, resin_bricks: 0xe88139,
};
const ore: Record<string, number> = {
  coal_ore: 0x3f4053, copper_ore: 0xc48161, lapis_ore: 0x3866ad, iron_ore: 0xba9181,
  gold_ore: 0xf9bd42, diamond_ore: 0x53dbd8, redstone_ore: 0xe9423d, emerald_ore: 0x25ce7d,
  nether_gold_ore: 0xefb24a, nether_quartz_ore: 0xf1dec4,
};
const refined: Record<string, number> = {
  iron_block: 0xbfc6cb, gold_block: 0xf7bc38, diamond_block: 0x4fd8db, redstone_block: 0xc33035,
  emerald_block: 0x28bf6e, lapis_block: 0x2e60af, coal_block: 0x393440, netherite_block: 0x514352,
  copper_block: 0xd7815c, exposed_copper: 0xb07f65, weathered_copper: 0x64a087, oxidized_copper: 0x48ae9a,
  quartz_block: 0xf2e8da, smooth_quartz: 0xeee4d9, amethyst_block: 0x9969c8,
};

function mix(a: number, b: number, weight: number) {
  const channel = (shift: number) => Math.round(((a >> shift) & 255) * (1-weight) + ((b >> shift) & 255) * weight);
  return channel(16) << 16 | channel(8) << 8 | channel(0);
}

function procedural(name: string) {
  const layer = new Uint8Array(LAYER);
  const block = name.replace(/_(top|bottom|side)$/, "");
  const dye = pigment[name.replace(/_(wool|concrete|concrete_powder|terracotta|glazed_terracotta|stained_glass|carpet|bed)$/, "")];
  const petals = flower[block] ?? (block.endsWith("_tulip") ? pigment[block.slice(0, -6)] : undefined);
  const reed = /grass|fern|vine|kelp|sugar_cane/.test(name);
  const aquatic = /kelp|seagrass/.test(name);
  const species = block.replace(/^stripped_/, "").replace(/_(planks|log|wood|stem|hyphae|leaves|sapling)$/, "");
  const [wood, trunk, canopy] = Object.hasOwn(timber, species) ? timber[species] : timber.oak;
  const birch = species === "birch";
  const bricks = masonry[block.replace(/^cracked_/, "")];
  const inclusion = ore[block.replace(/^deepslate_/, "")];
  const metal = block.replace(/^waxed_/, "").replace(/_cut_copper$/, "_copper");
  const panel = refined[metal === "cut_copper" ? "copper_block" : metal];
  const earthy = /dirt|mud|soil|podzol|mycelium/.test(name);
  const turf = block === "grass_block" || block === "moss_block" || block === "pale_moss_block" ||
    block === "podzol" || block === "mycelium" || block === "dirt_path";
  const base = dye ?? mineral[block] ?? (name.includes("sand") ? 0xf2da98 : name.includes("snow") ? 0xe8f6ff :
    earthy ? 0x96654c : /deepslate/.test(name) ? 0x424453 : name.includes("lava") ? 0xff7314 : 0x8e9095);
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
      color = canopy;
      const vein = birch ? birchLeaf[k] : leaf[k];
      light = vein * 9 + rock.tone * 23 + sprig[k] * 3;
      if (vein > 1) color = mix(canopy, species === "cherry" ? 0xfff7dd : 0xc5c640, .15);
      if (species === "flowering_azalea" && fleck[k] >= 3) color = 0xf69bd8;
      if (vein <= 0 && grain.tone < -.415) alpha = 0;
    } else if (turf || (earthy && !bricks)) {
      const fringe = block === "dirt_path" ? 2 : 2 + Math.round(noise(x >> 1, 3)*3 + noise(x, 2)*2);
      const side = name.endsWith("_side");
      if (turf && (!side || y < fringe)) {
        color = block === "mycelium" ? 0x96838d : block === "podzol" ? 0x9c5e35 :
          block === "dirt_path" ? 0xc08d51 : block === "pale_moss_block" ? 0x909286 :
          block === "moss_block" ? 0x629246 : 0x70b44b;
        light = sprig[k] * 7.5 + rock.tone * 23 + grain.tone * 9 + tuft[k]*2;
        if (side) light += y === fringe-1 ? -21 : y < 2 ? 9 : -6;
      } else {
        color = block === "mud" ? 0x66515a : grain.tone > .40 ? 0xb18a6e : 0x936045;
        light = rock.tone * 23 + grain.tone * 24 + grain.bevel * 9;
        if (side && y === fringe) light -= 22;
        if (block === "coarse_dirt" && rock.tone < -.33) color = 0x765546;
      }
    } else if (/sand(stone)?$/.test(block)) {
      color = block.includes("red_sand") ? mineral.red_sandstone : base;
      light = rock.tone * 15 + grain.tone * 17 + ripple[k] * 3 + (grain.tone < -.43 ? -9 : 0);
      if (name.endsWith("sandstone")) light += strata[k]*4 + (y === 0 ? 13 : y === 15 ? -15 : 0);
      if (name.endsWith("sandstone_bottom")) light += rock.bevel*12 + rock.tone*14 - 8;
    } else if (bricks) {
      // Staggered courses with a narrow recessed bed and a chipped top arris.
      const small = block === "bricks" || block.endsWith("_tiles") || block.endsWith("nether_bricks");
      const h = small ? 4 : 8, w = h*2, row = Math.floor(y/h);
      const u = (x + (row & 1)*h) % w, v = y % h;
      const joint = !v || !u;
      color = block === "bricks" && joint ? 0xa88473 : bricks;
      const column = Math.floor(((x + (row & 1)*h) & 15) / w);
      light = (noise(column, row+5)-.5)*27 + grain.tone*12 + strata[k]*2;
      light += joint ? -31 : (v === 1 || u === 1) ? 16 : v === h-1 ? -6 : 0;
      if (block.startsWith("mossy") && rock.tone + grain.tone*.5 > .25) color = 0x65834a;
      if (block.startsWith("cracked") && rock.bevel < 0 && grain.tone < .14) light -= 42;
    } else if (mineral[block] || inclusion) {
      const cobble = /cobble|blackstone|bedrock/.test(block);
      const rough = /gravel|diorite|granite|tuff|andesite/.test(block);
      const polished = /^(polished_|smooth_)/.test(block);
      if (inclusion) color = block.startsWith("nether") ? mineral.netherrack :
        block.startsWith("deepslate") ? mineral.deepslate : mineral.stone;
      light = rock.tone * 29 + rock.bevel * (cobble ? 29 : 9) + grain.tone * (rough ? 40 : 14) + strata[k]*3;
      if (cobble && rock.bevel === -1) light -= 13;
      if (block.startsWith("mossy") && rock.tone + grain.tone*.5 > .24) color = 0x607e44;
      if (polished) light = light*.56 + (!x || !y ? 16 : x === 15 || y === 15 ? -24 : 0);
      if (inclusion && grain.tone > .23 && rock.tone < .24) {
        color = block.includes("copper") && rock.tone < -.14 ? 0x57a289 : inclusion;
        light = grain.bevel*26 + fleck[k]*6;
      }
    } else if (petals) {
      const dx = x-7.5, dy = y-5;
      const radius = Math.hypot(dx, dy);
      const stem = (y > 5 || name.endsWith("_bottom")) && x === (y < 10 ? 8 : 7);
      const blade = Math.abs(y - 12 + Math.abs(x - 7) * .65 + (x > 7 ? 1 : 0)) < 1.3 && Math.abs(x - 7) <= 4;
      const bloom = !name.endsWith("_bottom") && radius < (block === "sunflower" ? 5 : 3.7) + Math.cos(5*Math.atan2(dy,dx))*.9;
      color = !bloom ? 0x61a436 : radius > 1.5 ? petals : block === "sunflower" ? 0x8c4721 : 0xffbd22;
      light = bloom ? -dy*7 + grain.tone*14 : (12-y)*7 + fleck[k]*3;
      alpha = stem || blade || bloom ? 255 : 0;
    } else if (name.endsWith("_mushroom")) {
      const cap = y < 10 && Math.hypot(x-7.5, y-10) < 5.5;
      color = !cap || fleck[k] > 2 ? 0xf1dfb8 : name === "red_mushroom" ? 0xe44136 : 0xab7250;
      light += 8*(7-y);
      alpha = cap || (y >= 10 && x >= 7 && x <= 8) ? 255 : 0;
    } else if (name.endsWith("_sapling")) {
      const crown = Math.hypot(x-7.5, y-7) + leaf[k]*.45 < 5;
      color = crown ? canopy : trunk;
      light = crown ? leaf[k]*9 : (x-8)*17;
      alpha = crown || (y >= 8 && (x === 7 || x === 8)) ? 255 : 0;
    } else if (name.endsWith("bush")) {
      color = name === "dead_bush" ? 0xa37940 : 0x529c42;
      alpha = Math.hypot(x - 7.5, y - 12) < 7 + patch * 6 && leaf[k] > -3 ? 255 : 0;
      light = leaf[k]*8 + (10-y)*3;
      if (name === "firefly_bush" && fine > .46) color = 0xfbff81;
    } else if (name === "leaf_litter") {
      color = rock.tone < 0 ? 0xad793b : 0xc49a55;
      alpha = birchLeaf[k] >= 3 ? 255 : 0;
      light = grain.tone * 21;
    } else if (/glow_lichen|lily_pad/.test(name)) {
      color = name === "lily_pad" ? 0x42905b : 0x95d4be;
      alpha = (name === "lily_pad" ? Math.hypot(x-7.5, y-7.5)<7 && !(x>8 && y<5) : patch + fine*.45>.2) ? 255 : 0;
      light = leaf[k]*6;
    } else if (name === "vine" || name.startsWith("kelp")) {
      // The hanging and aquatic ribbons join seamlessly across repeated blocks.
      const hanging = name === "vine", terminal = name === "kelp";
      const bend = Math.round(Math.sin(y*Math.PI/7.5)*1.6);
      const dx = (x + bend + 4) % 8 - 4;
      const blade = leaf[k] >= 0 && Math.abs(dx) <= 2 && (y % 6) > 1;
      alpha = (dx === 0 || blade || (!hanging && dx === 1)) && (!terminal || y >= 3) ? 255 : 0;
      color = hanging ? 0x4d953d : 0x318753;
      light = leaf[k]*8 + (dx === 0 ? 10 : -8) + (terminal ? 15-y : 0);
    } else if (name.includes("fern")) {
      const width = Math.abs(x-7.5), top = name.endsWith("_bottom") ? 0 : 2;
      const blade = (y + Math.round(width*.7)) % 4 < 2 && width <= (y-top)*.62;
      alpha = y >= top && (width < 1 || blade) ? 255 : 0;
      color = 0x449e48;
      light = 19 - y*2 + sprig[k]*5;
    } else if (reed) {
      const cane = name === "sugar_cane";
      const tall = name.startsWith("tall_");
      color = cane ? 0x99c860 : aquatic ? 0x288650 : tall ? 0x6daa3c : 0x78b847;
      alpha = 0;
      const full = cane || name.endsWith("_bottom");
      for (let i = 0; i < 6; i++) {
        const top = full ? 0 : Math.round((tall ? 1 : 4) + noise(i, aquatic ? 14 : 4) * 7);
        if (y < top) continue;
        const spread = full ? Math.sin(y*Math.PI/15)*3 : (15-y)*.6;
        const bend = cane ? 0 : Math.round((noise(i, aquatic ? 12 : 9) - .5) * spread);
        const offset = x - (i*3+bend);
        if (offset < 0 || offset > (y < top+4 && !full ? 0 : y > 11 && !cane && !tall ? 2 : 1)) continue;
        alpha = 255;
        light = 19 - y*2.8 - offset*15 + 23*noise(i, 11);
        if (cane && (y+i) % 8 === 0) light -= 29;
        if (tall) light = light*.6 + (full ? -8 : 14);
      }
    } else if (name === "bookshelf") {
      const board = y % 8 === 0 || y % 8 === 7;
      const column = (x + (y >> 3)*3) & 15;
      const spine = Math.floor(column/2), top = 1 + Math.floor(noise(spine, y >> 3)*3);
      color = board ? wood : y % 8 < top ? 0x4e2d22 :
        [0x9f3532,0x457669,0xc38632,0x476281,0xac6044,0x795285,0x663c35,0x81a882][spine];
      light = board ? (y % 8 ? 15 : -28) : column % 2 ? -15 : y % 8 === top+1 ? 48 : 6;
    } else if (/planks|fence/.test(name)) {
      const plank = y < 5 ? 0 : y < 11 ? 1 : 2;
      const seam = (x + [6, 0, 11][plank]) & 15;
      const edge = y - [0, 5, 11][plank];
      const grainLine = Math.round(y + ripple[k]*.4);
      color = wood;
      light = (noise(x >> 2, grainLine)-.5)*23 + fibre[k]*3.8 + (plank-1)*6;
      if (edge === 0 || seam === 0) light -= 43;
      else if (edge === 1 || seam === 1) light += 16;
      else if (plank === 1 && edge === 3 && Math.abs(seam-10) < 3) light -= seam === 10 ? 41 : 19;
    } else if (/_log|_wood|_stem|_hyphae/.test(name)) {
      const stripped = name.startsWith("stripped_");
      color = stripped ? wood : trunk;
      if (name.endsWith("_top")) {
        const radius = Math.hypot(x-7.3, y-7.9) + rock.tone*.9;
        if (stripped || (x && y && x < 15 && y < 15)) {
          color = wood;
          light = Math.floor(radius) % 3 === 0 ? -29 : 7;
          light += 12 * grain.tone;
        }
      } else if (birch && !stripped) {
        const notch = (x + [0,6,13,4][y >> 2]) & 15;
        light = (noise(x >> 2, y)-.5)*18 + 2*ripple[k];
        if ((y & 3) === 1 && notch < 3) color = 0x80634e;
        else if ((y & 3) === 0 && notch < 4) light -= 18;
      } else {
        const ridge = (x + Math.round((noise(x >> 2, y >> 2)-.5)*2)) & 15;
        light = (noise(ridge, 7)-.5)*46 + (noise(x >> 1, y >> 2)-.5)*24 + bark[k]*6;
        if (stripped) light *= .51;
      }
    } else if (/wool|carpet|bed/.test(name)) {
      // Lit loops overlap the foot of the previous stitch. The broad dye
      // variations survive the first mip levels without a regular dot grid.
      light = Math.max(-23, Math.min(23, tuft[k]*5.7 + rock.tone*13 + fibre[k]*1.8));
    } else if (/terracotta|concrete/.test(name)) {
      const ceramic = name.endsWith("terracotta");
      color = ceramic ? mix(dye ?? 0xb46b53, 0x995641, .44) : base;
      light = ceramic ? strata[k]*2 + rock.tone*10 : grain.tone * (name.endsWith("_powder") ? 37 : 13) + fine*7;
      if (name.includes("glazed")) {
        const diamond = Math.abs(7.5-x) + Math.abs(7.5-y);
        if (diamond === 7 || diamond < 3) color = mix(color, 0xffdf9b, .52);
        if (diamond === 5 || diamond > 12) color = mix(color, 0x2a4759, .54);
      }
    } else if (panel) {
      const size = name.includes("cut_copper") ? 8 : 16;
      const u = x % size, v = y % size;
      color = panel;
      light = (!u || !v ? 19 : u === size-1 || v === size-1 ? -33 : ((x+y)&15) < 3 ? 10 : 0) + strata[k]*1.7;
      if (/weathered|exposed/.test(name) && rock.tone < -.21) color = 0x60a890;
    } else if (block === "hay_block" || block === "cactus") {
      color = block === "cactus" ? 0x468849 : name.endsWith("_side") && (y === 3 || y === 12) ? 0xa64632 : 0xd7af45;
      light = name.endsWith("_side") ? (noise(x, 2)-.5)*49 + bark[k]*4 : grain.tone*36;
    } else if (name.startsWith("bee_nest")) {
      color = y % 4 === 0 ? 0xd5953d : 0xf3bd54;
      if (name.endsWith("_top")) color = rock.bevel === -1 ? 0xc18a3e : 0xeeb851;
      if (name.endsWith("_bottom")) color = rock.bevel === -1 ? 0xaa7234 : 0xc8934d;
      if (name.endsWith("_front") && x >= 5 && x < 11 && y >= 8 && y < 11) color = 0x583718;
    } else if (name === "magma") {
      color = patch > .25 ? 0xff7330 : 0x7a312d;
    } else if (/lantern|torch/.test(name)) {
      color = x === 5 || x === 10 ? 0x6d493c : name.startsWith("soul_") ? 0x58fadc : 0xffca54;
    } else if (name === "iron_bars") {
      color = 0x95a2b1;
      alpha = (x % 5 === 2 || x % 5 === 3 || y % 8 === 4) ? 255 : 0;
      light = x % 5 === 2 ? 17 : -24;
    } else if (name.includes("glass")) {
      color = dye ?? (name === "tinted_glass" ? 0x874aa2 : 0xa8d6e9);
      const glint = (x + y === 6 && x > 0 && y > 0) || (x + y === 22 && y < 14 && x < 14);
      alpha = !x || !y || glint ? 255 : 0;
      light = glint ? 44 : -9;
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
