import { expect, test } from "bun:test";
import { studioWorker } from "./studio_360";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const origin = "http://127.0.0.1:8766";
const request = (method: string, path = "", body?: object, headers: Record<string, string> = {}) =>
  new Request(origin + "/render/360" + path, {
    method,
    headers: { host: "127.0.0.1:8766", origin, "content-type": "application/json", "x-livecam-render": "private", ...headers },
    body: body && JSON.stringify(body),
  });
const input = { project: null, width: 2048, fps: 24, durationMs: 1000 };
const opts = { key: "private", socket: "/unused", folder: "/unused" };

test("the 360 worker rejects cross-origin, unauthenticated, malformed and oversized requests before rendering", async () => {
  let ran = false;
  const worker = studioWorker({ ...opts, async render() { ran = true; } });
  for (const headers of [{ host: "untrusted.local" }, { origin: "null" }, { "x-livecam-render": "" },
    { origin: "http://127.0.0.1:8765" }] as Record<string, string>[]) {
    expect((await worker.fetch(request("POST", "", input, headers))).status).toBe(403);
  }
  expect((await worker.fetch(request("POST", "", input, { "content-type": "text/plain" }))).status).toBe(415);
  expect((await worker.fetch(request("POST", "", { ...input, durationMs: 601000 }))).status).toBe(400);
  expect((await worker.fetch(request("POST", "", { ...input, project: "foo" }))).status).toBe(400);
  expect((await worker.fetch(request("POST", "/still?width=4096", undefined, { "x-livecam-render": "" }))).status).toBe(403);
  expect((await worker.fetch(request("POST", "/still?width=8192"))).status).toBe(400);
  expect(ran).toBe(false);
});

test("the worker serializes renders, reports progress, and awaits cancellation before reuse", async () => {
  const worker = studioWorker({
    ...opts, async render(_, __, ___, signal, progress) {
      progress(3);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve()));
      signal.throwIfAborted();
    },
  });
  expect(await (await worker.fetch(request("GET"))).json()).toBeNull();
  const created = await worker.fetch(request("POST", "", input));
  expect(created.status).toBe(202);
  const { id } = await created.json();
  const path = "/" + id;
  expect((await (await worker.fetch(request("GET"))).json()).id).toBe(id);
  expect((await worker.fetch(request("POST", "", input))).status).toBe(409);
  expect((await worker.fetch(request("POST", "/still?width=2048"))).status).toBe(409);
  expect((await (await worker.fetch(request("GET", path))).json()).frames).toBe(3);
  expect((await worker.fetch(request("GET", path + "/video"))).status).toBe(404);
  await worker.fetch(request("DELETE", path));
  await worker.close();
  expect((await (await worker.fetch(request("GET", path))).json()).state).toBe("cancelled");
  expect((await worker.fetch(request("POST", "", input))).status).toBe(202);
  await worker.close();
});

test("a completed recording streams by job ID without disclosing the worker key", async () => {
  const folder = mkdtempSync(join(tmpdir(), "studio360-"));
  try {
    const worker = studioWorker({ ...opts, folder, async render(_, __, output) { await Bun.write(output, "video"); } });
    const { id } = await (await worker.fetch(request("POST", "", input))).json();
    await worker.close();
    const download = await worker.fetch(request("GET", "/" + id + "/video", undefined, { "x-livecam-render": "" }));
    expect(download.headers.get("content-disposition")).toContain(id + ".mp4");
    expect(download.headers.get("content-type")).toBe("video/mp4");
    expect(await download.text()).toBe("video");
    const preview = await worker.fetch(request("GET", "/" + id + "/preview", undefined, { range: "bytes=1-3" }));
    expect(preview.status).toBe(206);
    expect(preview.headers.get("content-range")).toBe("bytes 1-3/5");
    expect(await preview.text()).toBe("ide");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
