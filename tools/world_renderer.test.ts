import { expect, test } from "bun:test";
import { bytes } from "./world_renderer";

const url = (body: Uint8Array) => "data:application/gzip;base64," + Buffer.from(body).toString("base64");

test("a three-quad mesh can be exactly 60 bytes both raw and gzipped", async () => {
  // Fixed gzip fixture so changes to the compressor cannot remove this edge case.
  const packed = Buffer.from("H4sIAAAAAAAAA2NgMGBgYBBgMGBQYGBiAIH/DAwMCmAxBQYFBmawWDdYTAGqjgUsdpkBAF/Kwzw8AAAA", "base64");
  const mesh = new Uint16Array([
    0,48,0,16,48,32,2,0,0,255,
    0,32,0,16,32,32,3,0,0,139,
    0,32,32,16,48,32,4,0,0,211,
  ]);
  expect(packed.byteLength).toBe(mesh.byteLength);
  expect(new Uint16Array(await bytes(url(packed), mesh.byteLength))).toEqual(mesh);
  expect(new Uint16Array(await bytes(url(new Uint8Array(mesh.buffer)), mesh.byteLength))).toEqual(mesh);
});

test("a decoded palette may start with the gzip signature in its first pixel", async () => {
  const palette = new Uint8Array(1024);
  palette.set([31,139,8,255]);
  const packed = Bun.gzipSync(palette);
  for (const body of [packed, palette]) {
    expect(new Uint8Array(await bytes(url(body), palette.byteLength))).toEqual(palette);
    await expect(bytes(url(body), palette.byteLength + 1)).rejects.toThrow();
  }
});
