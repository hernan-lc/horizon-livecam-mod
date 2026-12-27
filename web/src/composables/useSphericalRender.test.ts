import { expect, test } from "bun:test";
import { effectScope } from "vue";
import type { SphericalJob } from "../lib/spherical";
import { useSphericalRender } from "./useSphericalRender";

const active: SphericalJob = { id: "b878b615-98ef-4f99-a863-15eaeb068206", state: "running", frames: 10, total: 24 };

test("one 360° job at a time, cancel wins over a stale poll", async () => {
  const scope = effectScope();
  let starts = 0;
  let resolve!: (job: SphericalJob) => void;
  const render = scope.run(() => useSphericalRender({
    startSpherical: async () => { starts++; return active; },
    getSpherical: () => new Promise(done => { resolve = done; }),
    cancelSpherical: async id => ({ ...active, id, state: "cancelled" }),
  }))!;
  try {
    const first = render.start(null, 2048, 24, 1000);
    await render.start(null, 2048, 24, 1000);
    await first;
    expect(starts).toBe(1);
    const poll = render.refresh();
    await render.cancel();
    resolve(active);
    await poll;
    expect(render.running.value).toBeFalse();
    expect(render.job.value?.state).toBe("cancelled");
  } finally { scope.stop(); }
});

test("360° monitor resumes from the private worker without storing the job in the browser", async () => {
  const scope = effectScope();
  const restored = scope.run(() => useSphericalRender(undefined, async () => ({
    ...active, state: "done", frames: active.total,
  })))!;
  try {
    expect(restored.pending.value).toBe("restoring");
    await Promise.resolve();
    expect(restored.job.value?.state).toBe("done");
    restored.reset();
    expect(restored.job.value).toBeUndefined();
  } finally { scope.stop(); }
});

test("a 360° polling error keeps the job available to retry", async () => {
  const scope = effectScope();
  let unavailable = true;
  const render = scope.run(() => useSphericalRender({
    startSpherical: async () => active,
    getSpherical: async () => {
      if (unavailable) throw new Error("offline");
      return { ...active, state: "done" };
    },
    cancelSpherical: async () => active,
  }))!;
  try {
    await render.start(null, 2048, 24, 1000);
    await render.refresh();
    expect(render.error.value).toBe("offline");
    expect(render.running.value).toBeTrue();
    unavailable = false;
    await render.refresh();
    expect(render.error.value).toBe("");
    expect(render.job.value?.state).toBe("done");
  } finally { scope.stop(); }
});
