import { expect, test } from "bun:test";
import { cameraQuery, cameraView, worldBase } from "./worldView";

test("only the read-only scene route can provide the iframe and ZIP base", () => {
  expect(worldBase("/0237b72c-c074-49db-b42d-c1f1d642b4ab/")).toBe("/0237b72c-c074-49db-b42d-c1f1d642b4ab/");
  for (const path of [undefined, "", "//other.site/", "/../", "/p/q/", "/a?q/", "https://remote.example/"])
    expect(worldBase(path)).toBe("");
});

const input = { type: "world-view", index: 0, yaw: -142.84, pitch: 0, fov: 46 };
test("camera links keep zero offsets and fractional angles, excluding other message fields", () => {
  expect(cameraQuery()).toBe("");
  const query = cameraQuery(cameraView({ ...input, panX: 0, panY: -1.1, private: "omit" }));
  expect(query).toBe("?index=0&yaw=-142.84&pitch=0&fov=46&panX=0&panY=-1.1");
  expect(cameraQuery(cameraView(input))).toBe("?index=0&yaw=-142.84&pitch=0&fov=46");
});

test("reject invalid camera messages without replacing valid framing", () => {
  for (const change of [
    { type: "other" }, { index: -1 }, { index: 1.2 }, { yaw: NaN }, { pitch: Infinity },
    { fov: 0 }, { panX: 2.1 }, { panY: "-1" },
  ]) expect(cameraView({ ...input, ...change })).toBeUndefined();
});
