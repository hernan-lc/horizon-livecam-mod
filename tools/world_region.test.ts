import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, gzipSync } from "node:zlib";
import { readRegionMap, readVolume, validateRegion } from "./world_region";

const joinBytes = (...parts: Buffer[]) => Buffer.concat(parts);
const bytes = (...parts: number[]) => Buffer.from(parts);
const int = (n: number) => bytes(n >>> 24, n >>> 16, n >>> 8, n);
const string = (text: string) => joinBytes(bytes(0, text.length), Buffer.from(text));
const tag = (type: number, key: string, value: Buffer) => joinBytes(bytes(type), string(key), value);
const compound = (...tags: Buffer[]) => joinBytes(...tags, bytes(0));
const list = (type: number, entries: Buffer[]) => joinBytes(bytes(type), int(entries.length), ...entries);
function section(y: number, names: Buffer, data?: Buffer) {
  const states = compound(tag(9, "palette", names), data ? tag(12, "data", joinBytes(int(data.length / 8), data)) : bytes());
  return compound(tag(10, "block_states", states), tag(1, "Y", bytes(y)));
}
function chunk(y: number, names: Buffer, data?: Buffer, ...others: Buffer[]) {
  return tag(10, "", compound(
    tag(9, "block_entities", list(10, [compound(tag(8, "id", string("not_a_block")))])),
    tag(9, "sections", list(10, [section(y, names, data), ...others])),
  ));
}

let world: string, region: string;
beforeEach(() => {
  world = mkdtempSync(join(tmpdir(), "world-region-"));
  region = join(world, "dimensions/minecraft/overworld/region");
  mkdirSync(region, { recursive: true });
});
afterEach(() => rmSync(world, { force: true, recursive: true }));

function save(nbt: Buffer, cx = 0, cz = 0, compression = 2) {
  const data = compression === 1 ? gzipSync(nbt) : compression === 2 ? deflateSync(nbt) : nbt;
  const sectors = Math.ceil((5 + data.length) / 4096);
  const file = Buffer.alloc((sectors + 2) * 4096);
  file.writeUInt32BE(2 * 256 + sectors, 4 * ((cx & 31) + 32 * (cz & 31)));
  file.writeUInt32BE(1 + data.length, 8192);
  file[8196] = compression;
  data.copy(file, 8197);
  writeFileSync(join(region, `r.${Math.floor(cx / 32)}.${Math.floor(cz / 32)}.mca`), file);
}

const bounds = { x: 0, y: 0, z: 0, sx: 1, sy: 1, sz: 1 };

test("selects signed region, chunk and section coordinates across the origin", async () => {
  save(chunk(-1, list(8, [string("minecraft:red_wool")])), -1, -1, 1);
  save(chunk(-1, list(8, [string("minecraft:water")])), 0, -1, 3);
  const { blocks, palette } = await readVolume(world, { x: -1, y: -1, z: -1, sx: 2, sy: 2, sz: 2 });
  expect(palette[0]).toBe("air");
  expect(Array.from(blocks, i => palette[i])).toEqual(["red_wool", "water", "air", "air", "air", "air", "air", "air"]);
});

test("decodes Horizon mixed palette, classic names, omitted air, and X/Z/Y stride", async () => {
  const data = Buffer.alloc(2048);
  data.writeBigUInt64BE(0x12n);
  data.writeBigUInt64BE(0x31n, 8);
  data.writeBigUInt64BE(0x23n, 128);
  const names = list(10, [
    compound(tag(8, "", string("minecraft:cave_air"))),
    compound(tag(8, "id", string("minecraft:red_wool")), tag(10, "properties", compound())),
    compound(tag(8, "Name", string("minecraft:leaves"))),
    compound(tag(8, "", string("example:wood"))),
    compound(tag(8, "", string("unused"))),
  ]);
  save(chunk(1, names, data));
  const { blocks, palette } = await readVolume(region, { ...bounds, y: 16, sx: 2, sy: 2, sz: 2 });
  expect(Array.from(blocks, i => palette[i])).toEqual([
    "leaves", "red_wool", "red_wool", "example:wood", "example:wood", "leaves", "air", "air",
  ]);
  expect(palette).not.toContain("unused");
  expect(palette).not.toContain("not_a_block");
});

test("5-bit palette indices span 32 bits but skip padding at each 64-bit boundary", async () => {
  const data = Buffer.alloc(342 * 8);
  data.writeBigUInt64BE((16n << 30n) | (9n << 55n) | (15n << 60n));
  data.writeBigUInt64BE(13n, 8);
  const names = list(8, Array.from({ length: 17 }, (_, i) => string(i ? "block_" + i : "air")));
  save(chunk(0, names, data));
  const { blocks, palette } = await readVolume(region, { ...bounds, x: 6, sx: 7 });
  expect(Array.from(blocks, i => palette[i])).toEqual(["block_16", "air", "air", "air", "air", "block_9", "block_13"]);
});

test("rejects malformed packed state lengths, indices and truncated NBT", async () => {
  const names = list(8, [string("air"), string("water")]);
  save(chunk(0, names, Buffer.alloc(8)));
  await expect(readVolume(region, bounds)).rejects.toThrow(/packed block/);
  save(chunk(0, names, Buffer.alloc(2048, 255)));
  await expect(readVolume(region, bounds)).rejects.toThrow(/palette index/);
  save(chunk(0, names).subarray(0, 14));
  await expect(readVolume(region, bounds)).rejects.toThrow(/NBT length/);
});

test("bounds are finite positive integral sizes and truncated regions fail", async () => {
  writeFileSync(join(region, "r.0.0.mca"), bytes(0));
  for (const sx of [Infinity, NaN, 0, -1, 2.5, 1e9])
    await expect(readVolume(world, { ...bounds, sx })).rejects.toThrow(/bounds/);
  await expect(readVolume(world, bounds)).rejects.toThrow(/Truncated/);
});

test("map uses the highest visible block per column across unordered sections and signed chunks", async () => {
  const packed = Buffer.alloc(2048);
  const offset = (5 * 16 + 3) * 8;
  packed.writeBigUInt64BE(1n << (2n * 4n), offset); // local x=2, y=5, z=3
  packed.writeBigUInt64BE(2n << (2n * 4n), offset + 16 * 8); // hidden light above water
  save(chunk(-2, list(8, [string("red_wool")]), undefined,
    section(2, list(8, [string("void_air")])),
    section(1, list(8, [string("air"), string("water"), string("light")]), packed),
  ), -1, -2, 1);
  const path = join(region, "r.-1.-1.mca");
  await validateRegion(path);
  const tile = await readRegionMap(path);
  expect(tile.length).toBe(512 * 512 * 6);
  const heights = new DataView(tile.buffer, 512 * 512 * 4);
  const pixel = (31 * 16 + 2) + (30 * 16 + 3) * 512;
  expect(heights.getInt16(pixel * 2, true)).toBe(21);
  expect(heights.getInt16((pixel + 1) * 2, true)).toBe(-17);
  expect(heights.getInt16(0, true)).toBe(-32768);
  expect(tile[3]).toBe(0);
  expect(tile[pixel * 4 + 3]).toBe(255);
  expect(tile[pixel * 4 + 2]).toBeGreaterThan(tile[pixel * 4]);
  expect(tile[(pixel + 1) * 4]).toBeGreaterThan(tile[(pixel + 1) * 4 + 2]);
});

test("map rejects malformed data and region tables cannot overlap or reference missing sectors", async () => {
  const path = join(region, "r.0.0.mca");
  save(chunk(0, list(8, [string("air"), string("stone")]), Buffer.alloc(8)));
  await expect(readRegionMap(path)).rejects.toThrow(/packed block/);
  const record = Buffer.alloc(3 * 4096);
  record.writeUInt32BE(3 * 256 + 1, 0);
  writeFileSync(path, record);
  await expect(validateRegion(path)).rejects.toThrow(/Truncated/);
  record.writeUInt32BE(2 * 256 + 1, 0);
  record.writeUInt32BE(2 * 256 + 1, 4);
  writeFileSync(path, record);
  await expect(validateRegion(path)).rejects.toThrow(/Overlapping/);
});
