import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { worldImport } from "./world_import";
import { readVolume } from "./world_region";

const binary = "application/octet-stream";
const emptyRegion = new Uint8Array(8192);
let now: number, imports: ReturnType<typeof worldImport>;
beforeEach(() => {
  now = 0;
  imports = worldImport(() => now);
});
afterEach(async () => { await imports.close(); });

function request(path: string, method: string, body?: BodyInit, type = binary, length?: number) {
  const headers = new Headers({ "Content-Type": type });
  if (length !== undefined) headers.set("Content-Length", String(length));
  const req = new Request("http://127.0.0.1/studio/" + path, { method, body, headers });
  return imports.handle(req, path.split("?")[0]);
}
async function start() {
  const res = await request("import", "POST", "{}", "application/json");
  expect(res.status).toBe(200);
  const { id } = await res.json() as { id: string };
  return { id, path: "import/" + id, dir: imports.directory(id)! };
}

test("a streamed region belongs only to its session, supports the builder and is deleted on request", async () => {
  const { id, path, dir } = await start();
  if (process.platform !== "win32") expect(statSync(dir).mode & 0o077).toBe(0);
  const region = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(emptyRegion.subarray(0, 900));
      controller.enqueue(emptyRegion.subarray(900));
      controller.close();
    },
  });
  expect((await request(path + "/r.-2.1.mca", "POST", region)).ok).toBe(true);
  expect(statSync(join(dir, "r.-2.1.mca")).size).toBe(8192);
  const result = await readVolume(dir, { x: -700, y: 80, z: 512, sx: 1, sy: 1, sz: 1 });
  expect(result.palette).toEqual(["air"]);
  expect((await request(path + "/map?x=-2&z=0", "GET")).status).toBe(404);
  const tile = await request(path + "/map?x=-2&z=1", "GET");
  expect(tile.headers.get("Content-Type")).toBe(binary);
  const data = await tile.arrayBuffer();
  expect(data.byteLength).toBe(512 * 512 * 6);
  expect(new DataView(data).getInt16(data.byteLength - 2, true)).toBe(-32768);
  const other = await start();
  expect((await request(other.path + "/map?x=-2&z=1", "GET")).status).toBe(404);
  expect((await request(path, "DELETE")).ok).toBe(true);
  expect(imports.directory(id)).toBeUndefined();
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(other.dir)).toBe(true);
});

test("only canonical filenames, valid coordinates, sizes and request types are accepted", async () => {
  expect((await request("import", "POST", '{"dir":"/tmp"}', "application/json")).status).toBe(400);
  const { path, dir } = await start();
  for (const action of ["r.0.0.mca.tmp", "../r.1.1.mca", "r.0.1.MCA", "r.-0.0.mca", "r.58594.0.mca", "r.001.0.mca", "r.0.1%2f.mca"]) {
    expect((await request(path + "/" + action, "POST", emptyRegion)).ok).toBe(false);
  }
  for (const query of ["x=0", "x=0&z=+", "x=/&z=0", "x=0&z=1e2"]) {
    expect((await request(path + "/map?" + query, "GET")).status).toBe(400);
  }
  const file = path + "/r.0.0.mca";
  expect((await request(file, "POST", emptyRegion, "text/plain")).status).toBe(415);
  expect((await request(file, "POST", emptyRegion, binary, 120_000_001)).status).toBe(413);
  expect((await request(file, "POST", emptyRegion, binary, 8193)).status).toBe(400);
  expect((await request(file, "POST", new Uint8Array(4096))).status).toBe(422);
  expect(readdirSync(dir)).toEqual([]);
});

test("failed replacement preserves the original and a malformed chunk yields a controlled error", async () => {
  const { path, dir } = await start();
  const file = path + "/r.0.0.mca";
  expect((await request(file, "POST", emptyRegion)).ok).toBe(true);
  const invalid = Buffer.alloc(3 * 4096);
  invalid.writeUInt32BE(0x401, 0);
  expect((await request(file, "POST", invalid)).status).toBe(422);
  expect(readdirSync(dir)).toEqual(["r.0.0.mca"]);
  expect(statSync(join(dir, "r.0.0.mca")).size).toBe(8192);
  invalid.writeUInt32BE(0x201, 0);
  expect((await request(file, "POST", invalid)).ok).toBe(true);
  const tile = await request(path + "/map?x=0&z=0", "GET");
  expect(tile.status).toBe(422);
  expect(await tile.text()).not.toContain(dir);
});

test("quota counts unique regions across sessions and is released on deletion", async () => {
  const first = await start(), second = await start();
  for (let x = 0; x < 16; x++) {
    expect((await request(first.path + "/r." + x + ".0.mca", "POST", emptyRegion)).ok).toBe(true);
  }
  expect((await request(first.path + "/r.1.0.mca", "POST", emptyRegion)).ok).toBe(true);
  const another = second.path + "/r.0.0.mca";
  expect((await request(another, "POST", emptyRegion)).status).toBe(413);
  await request(first.path, "DELETE");
  expect((await request(another, "POST", emptyRegion)).ok).toBe(true);
});

test("only idle sessions expire and closing removes the remaining directories", async () => {
  const stale = await start(), current = await start();
  now += 29 * 60_000;
  expect(imports.directory(current.id)).toBe(current.dir);
  now += 60_000;
  expect(imports.directory(stale.id)).toBeUndefined();
  expect(imports.directory(current.id)).toBe(current.dir);
  await imports.close();
  expect(existsSync(stale.dir)).toBe(false);
  expect(existsSync(current.dir)).toBe(false);
  expect(imports.directory(current.id)).toBeUndefined();
  expect((await request("import", "POST", "{}", "application/json")).ok).toBe(false);
});
