import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, gzipSync } from "node:zlib";
import { readVolume } from "./world_region";

const joinBytes = (...parts: Buffer[]) => Buffer.concat(parts);
const bytes = (...parts: number[]) => Buffer.from(parts);
const int = (n: number) => bytes(n >>> 24, n >>> 16, n >>> 8, n);
const string = (text: string) => joinBytes(bytes(0, text.length), Buffer.from(text));
const tag = (type: number, key: string, value: Buffer) => joinBytes(bytes(type), string(key), value);
const compound = (...tags: Buffer[]) => joinBytes(...tags, bytes(0));
const list = (type: number, entries: Buffer[]) => joinBytes(bytes(type), int(entries.length), ...entries);
function chunk(y: number, names: Buffer, data?: Buffer) {
  const states = compound(tag(9, "palette", names), data ? tag(12, "data", joinBytes(int(data.length / 8), data)) : bytes());
  const section = compound(tag(10, "block_states", states), tag(1, "Y", bytes(y)));
  return tag(10, "", compound(
    tag(9, "block_entities", list(10, [compound(tag(8, "id", string("not_a_block")))])),
    tag(9, "sections", list(10, [section])),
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
