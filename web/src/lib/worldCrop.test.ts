import { expect, test } from "bun:test";
import { keyOf, overworld, readMap, regionAt, regionKeys } from "./worldCrop";

function picked(path: string, size = 1) {
  const file = new File([new Uint8Array(size)], path.split("/").at(-1)!);
  Object.defineProperty(file, "webkitRelativePath", { value: path.includes("/") ? path : "" });
  return file;
}

test("the directory picker isolates modern Overworld chunks from other dimensions and save metadata", () => {
  const overworldFile = picked("World/dimensions/minecraft/overworld/region/r.-12.45.mca");
  const candidates = overworld([
    picked("World/r.0.0.mca"), picked("World/region/r.-12.45.mca"), overworldFile,
    picked("World/dimensions/minecraft/overworld/poi/r.0.2.mca"),
    picked("World/dimensions/minecraft/overworld/entities/r.0.3.mca"),
    picked("World/dimensions/minecraft/the_nether/region/r.0.4.mca"),
    picked("World/DIM1/region/r.0.5.mca"), picked("World/level.dat"),
  ]);
  expect([...candidates.keys()]).toEqual(["r.-12.45.mca"]);
  const chosen = candidates.get(keyOf(-12, 45))!;
  expect(chosen.file).toBe(overworldFile);
  expect([chosen.x, chosen.z]).toEqual([-12, 45]);
});

test("legacy saves, direct region folders and loose files require canonical nonempty region names", () => {
  expect([...overworld([picked("Save/region/r.0.0.mca"), picked("Save/r.1.0.mca")]).keys()])
    .toEqual(["r.0.0.mca"]);
  expect([...overworld([picked("region/r.-1.-1.mca")]).keys()]).toEqual(["r.-1.-1.mca"]);
  const loose = overworld([
    picked("r.0.1.mca"), picked("r.0.2.mca", 0), picked("r.0.3.mca.bak"),
    picked("r.001.1.mca"), picked("r.-0.1.mca"), picked("r.100000.1.mca"),
    picked("Save/poi/r.1.1.mca"), picked("Save/entities/r.1.1.mca"),
  ]);
  expect([...loose.keys()]).toEqual(["r.0.1.mca"]);
});

test("crop coverage uses signed region coordinates and excludes the far boundary", () => {
  expect(regionAt(-1, -513)).toBe("r.-1.-2.mca");
  expect(regionAt(512, -512)).toBe("r.1.-1.mca");
  expect(regionKeys(208, 528, 96)).toEqual(["r.0.0.mca", "r.0.1.mca"]);
  expect(regionKeys(508, -4, 4)).toEqual(["r.0.-1.mca"]);
  expect(regionKeys(0, 0, 4)).toEqual(["r.-1.-1.mca", "r.0.-1.mca", "r.-1.0.mca", "r.0.0.mca"]);
  for (const radius of [NaN, 3, 8.5, 161]) expect(regionKeys(0, 0, radius)).toEqual([]);
});

test("map decoding preserves RGBA and signed elevations and centers on a real, populated column", () => {
  const bytes = new ArrayBuffer(512 * 512 * 6);
  const heights = new DataView(bytes, 512 * 512 * 4);
  for (let i = 0; i < 512 * 512; i++) heights.setInt16(i * 2, -32768, true);
  expect(() => readMap(bytes)).toThrow(/No blocks/);
  expect(() => readMap(bytes.slice(1))).toThrow(/Invalid map/);
  heights.setInt16(0, 0, true);
  heights.setInt16((511 + 511 * 512) * 2, 320, true);
  const index = 237 + 271 * 512;
  heights.setInt16(index * 2, -42, true);
  new Uint8Array(bytes).set([23, 140, 75, 255], index * 4);
  const map = readMap(bytes);
  expect([map.x, map.z, map.extent]).toEqual([237, 271, 512]);
  expect([...map.pixels.slice(index * 4, index * 4 + 4)]).toEqual([23, 140, 75, 255]);
  expect([map.heights[0], map.heights[1], map.heights[index], map.heights.at(-1)]).toEqual([0, -32768, -42, 320]);
});
