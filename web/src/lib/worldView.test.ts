import { expect, test } from "bun:test";
import { cameraQuery, cameraView, playbackState, worldBase, worldPath, worldPathId } from "./worldView";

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


const shot = {
  id: "id1", name: "Private shot", duration: "8123",
  keyframes: [
    { x: 100, y: 70, z: 6, yaw: 530, pitch: 14, name: "Private key" },
    { x: 88, y: 72, z: -13, yaw: -530, pitch: -21 },
    { x: 93, y: 74, z: 2, yaw: 1080, pitch: 15 },
  ],
};

test("use Studio timing, feet-to-eye conversion, wrapped yaw and no private shot data", () => {
  expect(worldPath(shot)).toEqual([
    { t: 0, x: 100, y: 71.62, z: 6, yaw: 170, pitch: 14 },
    { t: 4.0615, x: 88, y: 73.62, z: -13, yaw: -170, pitch: -21 },
    { t: 8.123, x: 93, y: 75.62, z: 2, yaw: 0, pitch: 15 },
  ]);
  expect(worldPath({ ...shot, duration: "600000" })?.at(-1)?.t).toBe(600);
});

test("a draft or an out-of-range shot cannot become a viewer path", () => {
  expect(worldPath()).toBeUndefined();
  expect(worldPath({ ...shot, keyframes: shot.keyframes.slice(0, 1) })).toBeUndefined();
  for (const duration of ["", "0", "600001", "-10"]) expect(worldPath({ ...shot, duration })).toBeUndefined();
  expect(worldPath({ ...shot, keyframes: [...shot.keyframes, { ...shot.keyframes[0]!, pitch: 91 }] })).toBeUndefined();
});

test("viewer links carry playback state and the export keeps the entire path", () => {
  const state = playbackState({ type: "world-playback", t: 2.75, playing: false, extra: 5 });
  expect(state).toEqual({ t: 2.75, playing: false });
  expect(cameraQuery(undefined, "a-b_1", false, state)).toBe("?path=a-b_1&t=2.75&playing=0");
  expect(cameraQuery(undefined, undefined, false, { t: 0, playing: true })).toBe("?t=0&playing=1");
  expect(cameraQuery(cameraView(input), "a-b_1")).toBe("?path=a-b_1");
  expect(cameraQuery(cameraView(input), undefined, true, state)).toBe("?still=1&index=0&yaw=-142.84&pitch=0&fov=46");
});

test("validate helper path IDs and messages before updating the iframe or playback links", () => {
  expect(worldPathId("ABC_123-a")).toBe("ABC_123-a");
  for (const id of [true, undefined, "", "a/../../", "abc&still=1", "//external", "a".repeat(129)])
    expect(worldPathId(id)).toBeUndefined();
  for (const change of [{ t: -1 }, { t: NaN }, { t: 601 }, { playing: 1 }, { playing: "true" }, { type: "other" }])
    expect(playbackState({ type: "world-playback", t: 0, playing: true, ...change })).toBeUndefined();
});
