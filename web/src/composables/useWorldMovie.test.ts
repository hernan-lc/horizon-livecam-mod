import { expect, test } from "bun:test";
import { effectScope } from "vue";
import { useWorldMovie } from "./useWorldMovie";

const running = { state: "running", current: 3, total: 24 };
const ready = { ...running, current: 24, state: "ready" };

function movie(send: (url: string, init?: RequestInit) => Promise<Response>) {
  const scope = effectScope();
  const render = scope.run(() => useWorldMovie("/studio/", send as typeof window.fetch))!;
  return { ...render, dispose: () => scope.stop() };
}

test("render a web path once, retain projection and offer a download only when ready", async () => {
  const calls: [string, string | undefined][] = [];
  const renderer = movie(async (url, init) => {
    calls.push([url, init?.body as string | undefined]);
    if (url === "/studio/movie") return Response.json({ id: "abc-123" });
    return Response.json(calls.length === 2 ? running : ready);
  });
  try {
    const start = renderer.start("shot-1", true);
    await renderer.start(undefined, false);
    await start;
    expect(calls).toEqual([
      ["/studio/movie", JSON.stringify({ path: "shot-1", spherical: true })],
      ["/studio/movie/abc-123", undefined],
    ]);
    expect(renderer.download.value).toBeUndefined();
    expect(renderer.job.value).toMatchObject({ ...running, path: "shot-1", spherical: true });
    await renderer.refresh();
    expect(renderer.download.value).toBe("/studio/movie/abc-123/video.mp4");
    expect(renderer.running.value).toBe(false);
  } finally { renderer.dispose(); }
});

test("demo render omits path ID and a late status cannot overwrite cancellation", async () => {
  let resolve!: (r: Response) => void;
  let reads = 0;
  const renderer = movie(async (url, init) => {
    if (url === "/studio/movie") {
      expect(init?.body).toBe(JSON.stringify({ spherical: false }));
      return Response.json({ id: "demo" });
    }
    if (url.endsWith("/cancel")) {
      expect(init?.body).toBe("{}");
      return new Response(null, { status: 204 });
    }
    if (++reads === 2) return new Promise(done => { resolve = done; });
    return Response.json(reads === 1 ? running : { ...running, state: "cancelled" });
  });
  try {
    await renderer.start(undefined, false);
    const stale = renderer.refresh();
    await renderer.cancel();
    resolve(Response.json(ready));
    await stale;
    expect(renderer.job.value?.state).toBe("cancelled");
    expect(renderer.download.value).toBeUndefined();
  } finally { renderer.dispose(); }
});

test("untrusted IDs never form URLs, HTTP failures can be checked again", async () => {
  const replies = [
    Response.json({ id: "../../elsewhere" }),
    Response.json({ id: "safe" }),
    Response.json({ error: "Temporary failure" }, { status: 503 }),
    Response.json({ ...ready, state: "error", error: "Cannot encode" }),
  ];
  const renderer = movie(async () => replies.shift()!);
  try {
    await renderer.start(undefined, false);
    expect(replies.length).toBe(3);
    expect(renderer.job.value).toBeUndefined();
    await renderer.start(undefined, true);
    expect(renderer.problem.value?.status).toBe(503);
    expect(renderer.problem.value?.message).toBe("Temporary failure");
    await renderer.refresh();
    expect(renderer.job.value?.error).toBe("Cannot encode");
    expect(renderer.download.value).toBeUndefined();
    expect(renderer.running.value).toBe(false);
    expect(renderer.problem.value).toBeUndefined();
  } finally { renderer.dispose(); }
});
