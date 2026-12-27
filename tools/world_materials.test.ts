import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { buildMaterials } from "./world_materials";

// Synthetic sprites only. The suite doesn't require any game files.
function chunk(kind: string, payload: Buffer) {
  const bytes = Buffer.alloc(payload.length + 12);
  bytes.writeUInt32BE(payload.length);
  bytes.write(kind, 4);
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), payload.length + 8);
  return bytes;
}
function sprite(pixel: (x: number, y: number) => number[], frames = 1) {
  const height = 16 * frames;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(16);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * 65);
  for (let y = 0; y < height; y++) for (let x = 0; x < 16; x++) rows.set(pixel(x, y), 65 * y + 1 + 4 * x);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "studio-materials-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("procedural layers are deterministic and have sensible colours and cutouts without any PNGs", async () => {
  const names = ["red_wool", "blue_wool", "oak_leaves", "poppy", "tall_grass_top", "water_still", "spruce_planks"];
  const { rgba, localCount, matched } = await buildMaterials(names);
  expect(localCount).toBe(0);
  expect(matched).toEqual(names.map(() => false));
  expect(rgba.length).toBe(names.length * 1024);
  expect(rgba).toEqual((await buildMaterials(names)).rgba);
  expect(rgba[0]!).toBeGreaterThan(rgba[2]!);
  expect(rgba[1026]!).toBeGreaterThan(rgba[1024]!);
  const alpha = (layer: number) => new Set(rgba.slice(layer * 1024, layer * 1024 + 1024).filter((_, i) => i % 4 === 3));
  for (const i of [2, 3, 4]) expect(alpha(i)).toEqual(new Set([0, 255]));
  expect(alpha(5)).toEqual(new Set([195]));
  expect(alpha(6)).toEqual(new Set([255]));
});

test("read only the named PNG, top row first, frame zero, and allow a missing sprite", async () => {
  writeFileSync(join(root, "sample.png"), sprite((x, y) => [x, y, y < 16 ? 73 : 210, 255], 2));
  writeFileSync(join(root, "unused.png"), "invalid");
  const { rgba, localCount, matched } = await buildMaterials(["stone", "sample"], root);
  expect(localCount).toBe(1);
  expect(matched).toEqual([false, true]);
  expect(rgba.slice(0, 1024)).toEqual((await buildMaterials(["stone"])).rgba.slice());
  expect(Array.from(rgba.slice(1024, 1028))).toEqual([0, 0, 73, 255]);
  expect(Array.from(rgba.slice(-4))).toEqual([15, 15, 73, 255]);
});

test("nested pack tints grayscale leaves and water, respects colours and composites the grass overlay", async () => {
  const dir = join(root, "assets/minecraft/textures/block");
  mkdirSync(dir, { recursive: true });
  const gray = [144, 144, 144, 255], custom = [124, 27, 63, 255];
  writeFileSync(join(dir, "oak_leaves.png"), sprite(x => x === 0 ? custom : [144, 144, 144, x * 16]));
  writeFileSync(join(dir, "water_still.png"), sprite(() => gray));
  writeFileSync(join(dir, "grass_block_side.png"), sprite(() => custom));
  writeFileSync(join(dir, "grass_block_side_overlay.png"), sprite((_, y) => y < 3 ? gray : [0, 0, 0, 0]));
  const { rgba, localCount, matched } = await buildMaterials(["oak_leaves", "water_still", "grass_block_side"], root);
  expect(localCount).toBe(3);
  expect(matched).toEqual([true, true, true]);
  expect(Array.from(rgba.slice(0, 4))).toEqual(custom);
  expect(rgba[7]).toBe(0);
  expect(rgba[63]).toBe(255);
  expect(rgba[61]!).toBeGreaterThan(rgba[60]!);
  expect(rgba[1026]!).toBeGreaterThan(rgba[1024]!);
  expect(rgba[1027]).toBe(195);
  expect(rgba[2049]!).toBeGreaterThan(rgba[2048]!);
  expect(Array.from(rgba.slice(-4))).toEqual(custom);
});

test("reject paths and symlinks outside the selected directory", async () => {
  const inside = join(root, "materials");
  mkdirSync(inside);
  writeFileSync(join(root, "other.png"), sprite(() => [72, 81, 214, 255]));
  symlinkSync(join(root, "other.png"), join(inside, "outside.png"));
  await expect(buildMaterials(["../other"], inside)).rejects.toThrow("texture name");
  await expect(buildMaterials(["outside"], inside)).rejects.toThrow("outside");
});

test("reject nested resource directories pointing outside the selected pack", async () => {
  const pack = join(root, "pack");
  const textures = join(pack, "assets/minecraft/textures");
  mkdirSync(textures, { recursive: true });
  symlinkSync(root, join(textures, "block"), "dir");
  writeFileSync(join(root, "stone.png"), sprite(() => [1, 2, 3, 255]));
  await expect(buildMaterials(["stone"], pack)).rejects.toThrow("outside");
});

test("reject PNG links escaping the block directory even within the selected pack", async () => {
  const block = join(root, "assets/minecraft/textures/block");
  mkdirSync(block, { recursive: true });
  writeFileSync(join(root, "other.png"), sprite(() => [1, 2, 3, 255]));
  symlinkSync(join(root, "other.png"), join(block, "stone.png"));
  await expect(buildMaterials(["stone"], root)).rejects.toThrow("outside");
});

test("own replacements override the private preview without leaking untouched textures to the web",async()=>{
  const { materialSets }=await import("./world_3d");
  const local=join(root,"private"), own=join(root,"own");
  mkdirSync(local);
  mkdirSync(own);
  const names=["stone","dirt"];
  for (const name of names) writeFileSync(join(local,name+".png"),sprite(()=>[4,5,6,255]));
  writeFileSync(join(own,"stone.png"),sprite(()=>[8,9,10,255]));
  const built=await materialSets(names,local,own);
  expect(built.localCount).toBe(1);
  expect(built.own.localCount).toBe(1);
  expect([...built.original!.rgba.slice(0,4)]).toEqual([8,9,10,255]);
  expect([...built.original!.rgba.slice(1024,1028)]).toEqual([4,5,6,255]);
  expect(built.own.rgba).toEqual((await materialSets(names,undefined,own)).own.rgba);
  await expect(materialSets(names,local,local)).rejects.toThrow("separate folder");
});

test("textile highlights stay subtle and terrain materials have distinct details", async () => {
  const names = ["red_wool", "yellow_wool", "lime_wool", "oak_log", "oak_log_top", "birch_log", "spruce_planks",
    "grass_block_top", "grass_block_side", "stone", "andesite", "granite", "sand", "gravel", "dirt"];
  const { rgba } = await buildMaterials(names);
  const unique = new Set<string>();
  for (const [index, name] of names.entries()) {
    const tile = rgba.subarray(index * 1024, (index + 1) * 1024);
    unique.add(Buffer.from(tile).toString("base64"));
    expect(tile.every((n, i) => i % 4 !== 3 || n === 255)).toBe(true);
    const green = tile.filter((_, i) => i % 4 === 1);
    expect(new Set(green).size).toBeGreaterThan(12);
    if (name.endsWith("_wool")) expect(Math.max(...green) - Math.min(...green)).toBeLessThan(48);
  }
  expect(unique.size).toBe(names.length);
});

test("leaf clusters keep species-specific silhouettes and mostly opaque canopies", async () => {
  const { rgba } = await buildMaterials(["oak_leaves", "birch_leaves"]);
  const alpha = rgba.filter((_, i) => i % 4 === 3);
  expect(alpha.slice(0, 256)).not.toEqual(alpha.slice(256));
  for (const layer of [alpha.slice(0, 256), alpha.slice(256)]) {
    const holes = layer.filter(a => a === 0).length;
    expect(holes).toBeGreaterThan(10);
    expect(holes).toBeLessThan(32);
  }
});

test("building finishes and timber variants have distinct opaque tiles independent of palette order", async () => {
  const names = ["oak_planks", "cherry_planks", "mangrove_planks", "stripped_oak_log", "oak_log",
    "bookshelf", "bricks", "stone_bricks", "mossy_stone_bricks", "deepslate_tiles", "cobblestone",
    "deepslate", "diamond_ore", "deepslate_diamond_ore", "red_sandstone", "oxidized_cut_copper",
    "blue_concrete", "blue_concrete_powder", "blue_terracotta", "blue_glazed_terracotta"];
  const { rgba } = await buildMaterials(names);
  const reversed = (await buildMaterials([...names].reverse())).rgba;
  const unique = new Set<string>();
  for (let i = 0; i < names.length; i++) {
    const tile = rgba.subarray(i * 1024, (i+1) * 1024);
    const offset = (names.length-1-i)*1024;
    expect(tile).toEqual(reversed.subarray(offset, offset+1024));
    expect(tile.every((v, j) => j % 4 !== 3 || v === 255)).toBe(true);
    unique.add(Buffer.from(tile).toString("base64"));
  }
  expect(unique.size).toBe(names.length);
});

test("cutout plants and panes leave holes with crisp alpha and paired stems meet at block edges", async () => {
  const names = ["tall_grass_top", "tall_grass_bottom", "tall_seagrass_top", "tall_seagrass_bottom",
    "vine", "fern", "oak_sapling", "red_tulip", "red_mushroom", "sugar_cane", "iron_bars", "cyan_stained_glass"];
  const { rgba } = await buildMaterials(names);
  const alpha = rgba.filter((_, i) => i % 4 === 3);
  for (let i = 0; i < names.length; i++)
    expect(new Set(alpha.subarray(i * 256, (i+1) * 256))).toEqual(new Set([0, 255]));
  for (const i of [256, 768]) expect(alpha.slice(i-16, i)).toEqual(alpha.slice(i, i+16));
});

test("grass top and side meet in a green fringe over warm dirt, with visible relief on bark", async () => {
  const { rgba } = await buildMaterials(["grass_block_top", "grass_block_side", "oak_log"]);
  const green = (i: number) => rgba[i+1] > rgba[i];
  for (let x = 0; x < 16; x++) {
    expect(green(x*4)).toBe(true);
    expect(green(1024+x*4)).toBe(true);
    expect(green(1024+(15*16+x)*4)).toBe(false);
  }
  const reds = rgba.subarray(2048).filter((_, i) => i % 4 === 0);
  expect(Math.max(...reds)-Math.min(...reds)).toBeGreaterThan(60);
});
