import { expect, test } from "bun:test";
import { demoTemplate, loadDemo, verifiedBytes } from "./studio_demo";
import type { WorldScene } from "./world_scene";

test("demo download requests only pinned data files, with no redirects or credentials", async () => {
  const seen: string[] = [];
  await expect(loadDemo(async (url, options) => {
    seen.push(url);
    expect(options).toMatchObject({ redirect: "error", credentials: "omit", decompress: false });
    return new Response(null, { status: 404 });
  })).rejects.toThrow("HTTP 404");
  expect(seen.sort()).toEqual(["palette.gz", "scene.json", "surface.gz"]
    .map(file => "https://nglmercer.github.io/horizon-livecam-mod/" + file));
});

test("demo integrity checks catch short, oversized and same-length modified data", async () => {
  const pin = { length: 3, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" };
  const check = (body: string) => verifiedBytes("test", new Response(body), pin);
  expect(await check("abc")).toEqual(new TextEncoder().encode("abc"));
  await expect(check("ab")).rejects.toThrow("size");
  await expect(check("abcd")).rejects.toThrow("size");
  await expect(check("abd")).rejects.toThrow("SHA-256");
});

test("demo template preserves the relative flight, clears credits and checks both decoded sizes", () => {
  const first = { t: 0, x: 2, y: 4, z: 3, yaw: 20, pitch: 0, fov: 60 };
  const scene: WorldScene = {
    title: "Test", publisher: "Original author", contact: "Original contact",
    path: { smooth: true, frames: [first, { ...first, t: 1, z: 4 }] },
    local: false, size: [8, 8, 8], views: [], initial: 0, quads: 1, materials: 1, water: 0,
  };
  const surface = Bun.gzipSync(new Uint8Array(20));
  const palette = Bun.gzipSync(new Uint8Array(1024));
  expect(demoTemplate(scene, surface, palette)).toEqual({ ...scene, publisher: "", contact: "" });
  expect(() => demoTemplate({ ...scene, local: true }, surface, palette)).toThrow("public flight");
  expect(() => demoTemplate({ ...scene, quads: 2 }, surface, palette)).toThrow("do not match");
  expect(() => demoTemplate({ ...scene, materials: 2 }, surface, palette)).toThrow("do not match");
});
