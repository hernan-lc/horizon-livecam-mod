/** Offline, read-only extraction of block names from modern Anvil overworld saves. */
import { open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { buildMaterials } from "./world_materials";

type Bounds = { x: number; y: number; z: number; sx: number; sy: number; sz: number };
type Section = { y?: number; names?: string[]; indices?: Buffer };
const SECTOR = 4096;
const MAX_CHUNK = 16 * 1024 * 1024;

// NBT is big endian. Skip every value outside sections[].block_states,
// including inventories and block entity text, without constructing an object tree.
class Chunk {
  private position = 0;
  constructor(private readonly bytes: Buffer) {}

  private take(n: number) {
    const start = this.position;
    if (n < 0 || start + n > this.bytes.length) throw Error("Invalid NBT length");
    this.position += n;
    return start;
  }
  private byte() { return this.bytes[this.take(1)]; }
  private int() { return this.bytes.readInt32BE(this.take(4)); }
  private string() {
    const length = this.bytes.readUInt16BE(this.take(2));
    return this.bytes.toString("utf8", this.take(length), this.position);
  }
  private list(limit: number) {
    const type = this.byte(), count = this.int();
    if (count < 0 || count > limit || (count && !type)) throw Error("Invalid NBT list");
    return { type, count };
  }
  private skip(type: number, depth = 0) {
    if (depth > 64) throw Error("NBT nesting too deep");
    switch (type) {
      case 1: case 2: case 3: case 4: case 5: case 6:
        this.take([0, 1, 2, 4, 8, 4, 8][type]); break;
      case 7: case 11: case 12:
        this.take(this.int() * (type === 7 ? 1 : type === 11 ? 4 : 8)); break;
      case 8: this.take(this.bytes.readUInt16BE(this.take(2))); break;
      case 9: {
        const list = this.list(this.bytes.length);
        for (let i = 0; i < list.count; i++) this.skip(list.type, depth + 1);
        break;
      }
      case 10:
        for (let tag = this.byte(); tag; tag = this.byte()) {
          this.skip(8);
          this.skip(tag, depth + 1);
        }
        break;
      default: throw Error("Invalid NBT tag");
    }
  }
  private compound(read: (name: string, type: number) => void) {
    for (let type = this.byte(); type; type = this.byte()) read(this.string(), type);
  }
  private palette() {
    const { type, count } = this.list(4096);
    if (!count || (type !== 8 && type !== 10)) throw Error("Invalid block palette");
    return Array.from({ length: count }, () => {
      // Horizon 26.4 stores simple states as strings, or wraps them in
      // empty-name tags in mixed lists. Older Java saves use Name.
      let id = "";
      if (type === 8) id = this.string();
      else this.compound((name, tag) => {
        if (tag === 8 && (name === "" || name === "id" || name === "Name")) id = this.string();
        else this.skip(tag);
      });
      if (!/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(id)) throw Error("Invalid block name");
      id = id.replace(/^minecraft:/, "");
      return id === "cave_air" || id === "void_air" ? "air" : id;
    });
  }
  private section() {
    const out: Section = {};
    this.compound((key, type) => {
      if (key === "Y" && type === 1) out.y = this.bytes.readInt8(this.take(1));
      else if (key === "block_states" && type === 10) this.compound((name, tag) => {
        if (name === "palette" && tag === 9) out.names = this.palette();
        else if (name === "data" && tag === 12) {
          const start = this.take(this.int() * 8);
          out.indices = this.bytes.subarray(start, this.position);
        } else this.skip(tag);
      });
      else this.skip(type);
    });
    return out;
  }
  sections() {
    if (this.byte() !== 10) throw Error("Expected NBT compound");
    this.skip(8);
    let sections: Section[] | undefined;
    this.compound((name, type) => {
      if (name === "sections" && type === 9) {
        const entries = this.list(256);
        if (entries.count && entries.type !== 10) throw Error("Invalid sections");
        sections = Array.from({ length: entries.count }, () => this.section());
      } else this.skip(type);
    });
    if (!sections) throw Error("Expected modern Anvil sections");
    return sections;
  }
}

function decode(record: Buffer) {
  const length = record.readUInt32BE(0);
  if (length < 2 || length + 4 > record.length) throw Error("Invalid chunk length");
  const data = record.subarray(5, length + 4);
  const opts = { maxOutputLength: MAX_CHUNK };
  switch (record[4]) {
    case 1: return gunzipSync(data, opts);
    case 2: return inflateSync(data, opts);
    case 3: return data;
    default: throw Error("Unsupported Anvil compression or external chunk");
  }
}

async function read(file: FileHandle, offset: number, size: number) {
  const out = Buffer.allocUnsafe(size);
  const { bytesRead } = await file.read(out, 0, size, offset);
  if (bytesRead !== size) throw Error("Truncated Anvil region");
  return out;
}

function locationOf(location: number) {
  const sector = location >>> 8, count = location & 255;
  if (sector < 2 || count === 0) throw Error("Invalid Anvil location");
  return { sector, count };
}

/** Check the sector table before making an uploaded region available to the builder. */
export async function validateRegion(path: string) {
  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    if (size < 2 * SECTOR || size % SECTOR) throw Error("Invalid Anvil region size");
    const header = await read(file, 0, SECTOR);
    const used = new Uint8Array(size / SECTOR);
    for (let i = 0; i < 1024; i++) {
      const value = header.readUInt32BE(i * 4);
      if (!value) continue;
      const { sector, count } = locationOf(value);
      if (sector + count > used.length) throw Error("Truncated Anvil region");
      for (let j = sector; j < sector + count; j++) {
        if (used[j]) throw Error("Overlapping Anvil sectors");
        used[j] = 1;
      }
    }
  } finally { await file.close(); }
}

async function readChunk(file: FileHandle, location: number) {
  const { sector, count } = locationOf(location);
  return decode(await read(file, sector * SECTOR, count * SECTOR));
}

// Since 1.16, values never straddle two longs. Each long starts at its
// least significant bit, with padding above the last whole index.
function paletteIndex(size: number, indices?: Buffer) {
  if (size === 1) return () => 0;
  const bits = Math.max(4, Math.ceil(Math.log2(size)));
  const perWord = Math.floor(64 / bits), mask = (1 << bits) - 1;
  if (!indices || indices.length !== 8 * Math.ceil(4096 / perWord)) throw Error("Invalid packed block states");
  return (i: number) => {
    const offset = Math.floor(i / perWord) * 8, shift = (i % perWord) * bits;
    let id: number;
    if (shift >= 32) id = indices.readUInt32BE(offset) >>> (shift - 32);
    else {
      id = indices.readUInt32BE(offset + 4) >>> shift;
      if (shift + bits > 32) id |= indices.readUInt32BE(offset) << (32 - shift);
    }
    id &= mask;
    if (id >= size) throw Error("Invalid block palette index");
    return id;
  };
}

async function regionDirectory(path: string) {
  for (const dir of [join(path, "dimensions/minecraft/overworld/region"), join(path, "region"), path]) {
    try {
      if ((await readdir(dir)).some(name => /^r\.-?\d+\.-?\d+\.mca$/.test(name))) return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  throw Error("No Anvil region files in the selected world");
}

/** Read only overlapping region sectors. Missing chunks/sections are air.
 * Coordinates are local to the inclusive minimum, X fastest, then Z, then Y. */
export async function readVolume(worldPath: string, bounds: Bounds): Promise<{ blocks: Uint16Array; palette: string[] }> {
  const { x, y, z, sx, sy, sz } = bounds;
  if (![x, y, z, sx, sy, sz].every(Number.isSafeInteger) || Math.min(sx, sy, sz) < 1 ||
      sx * sy * sz > 64 * 1024 * 1024 || Math.max(sx, sy, sz) > 4096 ||
      Math.max(Math.abs(x), Math.abs(z), Math.abs(y)) > 30_000_000) throw Error("Invalid block bounds");
  const dir = await regionDirectory(worldPath);
  const blocks = new Uint16Array(sx * sy * sz);
  const palette = ["air"], ids = new Map([["air", 0]]);
  function intern(name: string) {
    const existing = ids.get(name);
    if (existing !== undefined) return existing;
    if (palette.length > 65535) throw Error("Too many block types");
    const id = palette.push(name) - 1;
    ids.set(name, id);
    return id;
  }
  function copy(section: Section, bx: number, bz: number) {
    const { names, indices } = section;
    if (section.y === undefined || !names) return;
    const by = section.y * 16;
    if (by >= y + sy || by + 16 <= y || (names.length === 1 && names[0] === "air")) return;
    const index = paletteIndex(names.length, indices);
    const lookup: number[] = [];
    for (let wy = Math.max(y, by); wy < Math.min(y + sy, by + 16); wy++) {
      for (let wz = Math.max(z, bz); wz < Math.min(z + sz, bz + 16); wz++) {
        for (let wx = Math.max(x, bx); wx < Math.min(x + sx, bx + 16); wx++) {
          const id = index((wy - by) * 256 + (wz - bz) * 16 + wx - bx);
          blocks[wx - x + sx * (wz - z + sz * (wy - y))] = lookup[id] ??= intern(names[id]);
        }
      }
    }
  }

  for (let rz = Math.floor(z / 512); rz * 512 < z + sz; rz++) {
    for (let rx = Math.floor(x / 512); rx * 512 < x + sx; rx++) {
      const file = await open(join(dir, `r.${rx}.${rz}.mca`), "r").catch(e => {
        if (e.code !== "ENOENT") throw e;
      });
      if (!file) continue;
      try {
        const header = await read(file, 0, SECTOR);
        for (let index = 0; index < 1024; index++) {
          const bx = rx * 512 + (index % 32) * 16, bz = rz * 512 + (index >> 5) * 16;
          if (bx >= x + sx || bz >= z + sz || bx + 16 <= x || bz + 16 <= z) continue;
          const location = header.readUInt32BE(index * 4);
          if (!location) continue;
          const chunk = new Chunk(await readChunk(file, location));
          for (const section of chunk.sections()) copy(section, bx, bz);
        }
      } finally { await file.close(); }
    }
  }
  return { blocks, palette };
}

const SIDE = 512, AREA = SIDE * SIDE, EMPTY = -32768;
const invisible = /^(air|barrier|light|structure_void)$/;

function mapMaterial(name: string) {
  if (/^(kelp|kelp_plant|seagrass|tall_seagrass|bubble_column)$/.test(name)) return "water";
  if (name === "grass_block" || name.endsWith("_log")) return name + "_top";
  return /^[a-z0-9_-]{1,128}$/.test(name) ? name : "stone";
}

// Use the viewer's original materials, averaging only visible texels. No game assets needed.
async function mapColors(names: string[]) {
  const { rgba } = await buildMaterials(names);
  return names.map((_, i) => {
    let r = 0, g = 0, b = 0, weight = 0;
    for (let j = i * 1024; j < (i + 1) * 1024; j += 4) {
      const alpha = rgba[j + 3];
      weight += alpha;
      r += rgba[j] * alpha;
      g += rgba[j + 1] * alpha;
      b += rgba[j + 2] * alpha;
    }
    return weight ? [r / weight, g / weight, b / weight] : [128, 136, 142];
  });
}

/** A 512×512 tile in X + Z*512 order, RGBA8 followed by top block Y as signed
 * little-endian shorts. Unexplored columns are transparent with height -32768.
 * Work one chunk at a time so the preview never needs a full 3D region volume. */
export async function readRegionMap(path: string, signal?: AbortSignal) {
  const heights = new Int16Array(AREA).fill(EMPTY);
  const materials = new Uint16Array(AREA);
  const palette = new Map([["stone", 0]]);
  function intern(name: string) {
    const key = mapMaterial(name);
    if (!palette.has(key) && palette.size < 1024) palette.set(key, palette.size);
    return palette.get(key) ?? 0;
  }
  const file = await open(path, "r");
  try {
    const header = await read(file, 0, SECTOR);
    let decoded = 0;
    for (let i = 0; i < 1024; i++) {
      const location = header.readUInt32BE(i * 4);
      if (!location) continue;
      signal?.throwIfAborted();
      const bytes = await readChunk(file, location);
      decoded += bytes.length;
      if (decoded > 512 * 1024 * 1024) throw Error("Anvil region too large to preview");
      const sections = new Chunk(bytes).sections().sort((a, b) => (b.y ?? 0) - (a.y ?? 0));
      const base = (i & 31) * 16 + (i >> 5) * 16 * SIDE;
      let left = 256;
      for (const { y, names, indices } of sections) {
        if (!left) break;
        if (y === undefined || !names || (names.length === 1 && invisible.test(names[0]))) continue;
        const index = paletteIndex(names.length, indices);
        const lookup: number[] = [];
        for (let c = 0; c < 256; c++) {
          const pixel = base + (c & 15) + (c >> 4) * SIDE;
          if (heights[pixel] !== EMPTY) continue;
          for (let layer = 15; layer >= 0; layer--) {
            const id = index(layer * 256 + c);
            const color = lookup[id] ??= invisible.test(names[id]) ? -1 : intern(names[id]);
            if (color < 0) continue;
            heights[pixel] = y * 16 + layer;
            materials[pixel] = color;
            left--;
            break;
          }
        }
      }
    }
  } finally { await file.close(); }
  const colors = await mapColors([...palette.keys()]);
  const result = new Uint8ClampedArray(AREA * 6);
  const data = new DataView(result.buffer, AREA * 4);
  for (let p = 0; p < AREA; p++) {
    const y = heights[p];
    data.setInt16(p * 2, y, true);
    if (y === EMPTY) continue;
    // Low north-west light makes ridges legible, ignoring missing neighboring chunks.
    const north = p < SIDE || heights[p - SIDE] === EMPTY ? y : heights[p - SIDE];
    const west = p % SIDE === 0 || heights[p - 1] === EMPTY ? y : heights[p - 1];
    const light = 1 + Math.max(-.31, Math.min(.21, (y - north) * .08 + (y - west) * .055));
    const color = colors[materials[p]];
    for (let c = 0; c < 3; c++) result[p * 4 + c] = color[c] * light;
    result[p * 4 + 3] = 255;
  }
  return new Uint8Array(result.buffer);
}
