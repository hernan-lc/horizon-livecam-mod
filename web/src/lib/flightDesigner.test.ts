import { describe, expect, test } from "bun:test";
import type { Point, View } from "../../../tools/world_scene";
import { addKey, alignYaw, closestKey, keyMarkers, loadFlight, newFlight, removeKey, retime, scaleDuration, wrap } from "./flightDesigner";

const size: Point = [64, 40, 80];
const start = { t: 0, x: 0, y: 20, z: 30, yaw: 170, pitch: -10 };
const finish = { t: 8, x: 40, y: 30, z: 50, yaw: -170, pitch: 30, fov: 74 };
const makeFlight = (smooth = false) => loadFlight({ frames: [start, finish], smooth }, size);
const times = (frames: { t: number }[]) => frames.map(frame => frame.t);

describe("visual flight designer", () => {
  test("dense paths limit visible markers while retaining selection and endpoints",()=>{
    const markers = keyMarkers(18001, 1234);
    expect(markers.length).toBeLessThan(163);
    expect(markers).toContain(1234);
    expect(markers[0]).toBe(0);
    expect(markers.at(-1)).toBe(18000);
    expect(keyMarkers(3,2)).toEqual([0,1,2]);
  });
  test("loads relative eye coordinates without adding player height or retaining unrelated data", () => {
    const path = loadFlight({ frames: [{ ...start, owner: "local" }, finish], token: "private" }, size);
    expect(path).toEqual({
      frames: [{ ...start, fov: 54 }, { ...finish, yaw: 190 }],
      smooth: false, sky: { start: 0, end: 1, wind: 1 },
    });
    expect(loadFlight(path, size)).toEqual(path);
  });

  test("rejects invalid coordinates, timings and lenses in relative scene space", () => {
    for (const patch of [
      { x: -1 }, { x: 64 }, { y: 40 }, { z: 80 }, { t: 0 }, { t: 601 },
      { pitch: -91 }, { yaw: NaN }, { fov: 5 }, { fov: 101 },
    ]) expect(() => loadFlight({ frames: [start, { ...finish, ...patch }] }, size)).toThrow();
    expect(() => loadFlight({ frames: [{ ...start, t: 1 }, finish] }, size)).toThrow();
    expect(() => loadFlight({ frames: [start] }, size)).toThrow();
  });

  test("keeps a reversed sky cycle and still wind, rejects incomplete and invalid settings", () => {
    const sky = { start: 1, end: 0, wind: 0 };
    const path = loadFlight({ frames: [start, finish], sky }, size);
    expect(path.sky).toEqual(sky);
    expect(path.sky).not.toBe(sky);
    for (const patch of [{ start: -0.01 }, { end: 1.1 }, { wind: -1 }, { wind: 4.1 }, { wind: Infinity }, { start: undefined }]) {
      expect(() => loadFlight({ frames: [start, finish], sky: { ...sky, ...patch } }, size)).toThrow();
    }
  });

  test("auto-key reuses a nearby key and samples a new pose in time and across the yaw seam", () => {
    const path = makeFlight();
    expect(closestKey(path.frames, 3)).toBe(0);
    expect(closestKey(path.frames, 7)).toBe(1);
    expect(addKey(path, 0.00001, false)).toBe(0);
    expect(path.frames.length).toBe(2);
    expect(addKey(path, 2, false)).toBe(1);
    expect(path.frames[1]).toEqual({ t: 2, x: 10, y: 22.5, z: 35, yaw: 175, pitch: 0, fov: 59 });
    expect(addKey(path, 2, false)).toBe(1);
    expect(times(path.frames)).toEqual([0, 2, 8]);

    const smooth = makeFlight(true);
    addKey(smooth, 2, false);
    // The two end tangents vanish, so the quarter-time position is 15.625% of this segment.
    expect(smooth.frames[1]!.x).toBeCloseTo(6.25);
  });

  test("explicit add splits the next segment or appends a distinct hold up to ten minutes", () => {
    const path = makeFlight();
    expect(addKey(path, 0, true)).toBe(1);
    expect(addKey(path, 4, true)).toBe(2);
    expect(addKey(path, 8, true)).toBe(4);
    expect(times(path.frames)).toEqual([0, 4, 6, 8, 11]);
    expect(path.frames[4]).toEqual({ ...path.frames[3]!, t: 11 });
    expect(path.frames[4]).not.toBe(path.frames[3]);
    retime(path.frames, 4, 599);
    expect(addKey(path, 599, true)).toBe(5);
    expect(addKey(path, 600, true)).toBe(5);
    expect(times(path.frames)).toEqual([0, 4, 6, 8, 599, 600]);
  });

  test("remove keeps the first key at zero, a valid selection and at least two keys", () => {
    const path = makeFlight();
    addKey(path, 2, false);
    addKey(path, 6, false);
    expect(removeKey(path.frames, 0)).toBe(0);
    expect(times(path.frames)).toEqual([0, 6, 8]);
    expect(path.frames[0]!.x).toBe(10);
    expect(removeKey(path.frames, 2)).toBe(1);
    expect(removeKey(path.frames, 1)).toBe(1);
    expect(times(path.frames)).toEqual([0, 6]);
  });

  test("retiming protects endpoints and neighboring keys, including tightly spaced intervals", () => {
    const path = makeFlight();
    addKey(path, 3, false);
    const { frames } = path;
    retime(frames, 0, 2);
    retime(frames, 1, -2);
    expect(times(frames)).toEqual([0, 0.01, 8]);
    retime(frames, 1, 12);
    expect(frames[1]!.t).toBeCloseTo(7.99);
    retime(frames, 2, 900);
    expect(frames[2]!.t).toBe(600);
    retime(frames, 2, 3);
    expect(frames[2]!.t).toBeCloseTo(8);
    addKey(path, 7.995, false);
    retime(frames, 2, 4);
    expect(frames[2]!.t).toBe(7.995);
  });

  test("scaling a duration preserves relative timing, poses and sky across both limits", () => {
    const path = makeFlight();
    addKey(path, 2, false);
    const initial = structuredClone(path);
    scaleDuration(path.frames, 12);
    expect(times(path.frames)).toEqual([0, 3, 12]);
    scaleDuration(path.frames, 0);
    expect(times(path.frames)).toEqual([0, 0.025, 0.1]);
    scaleDuration(path.frames, 1000);
    expect(times(path.frames)).toEqual([0, 150, 600]);
    scaleDuration(path.frames, 8);
    expect(path).toEqual(initial);
  });

  test("editing a middle yaw keeps the shorter arc on both sides, even after revolutions", () => {
    const frames = [530, -175, 170, -530, 160].map((yaw, t) => ({ ...start, fov: 54, t, yaw }));
    alignYaw(frames);
    expect(frames.map(p => p.yaw)).toEqual([170, 185, 170, 190, 160]);
    frames[1]!.yaw = -179;
    alignYaw(frames);
    expect(frames.map(p => p.yaw)).toEqual([170, 181, 170, 190, 160]);
    expect([180, -180, -540, 900].map(wrap)).toEqual([-180, -180, -180, -180]);
  });

  test("new flight starts at the orbit eye and sweeps 30 degrees around its target", () => {
    const view: View = {
      target: [32, 16, 40], distance: 10, yaw: 0, pitch: 30, fov: 61,
      minPitch: 0, panX: 0, panY: 0, name: "Overlook",
    };
    const path = newFlight(view, size);
    expect(path.smooth).toBe(true);
    expect(times(path.frames)).toEqual([0, 10]);
    expect(path.frames[0]).toMatchObject({ x: 32, y: 21, yaw: 0, pitch: 30, fov: 61 });
    expect(path.frames[0]!.z).toBeCloseTo(40 - 5 * Math.sqrt(3));
    expect(path.frames[1]).toMatchObject({ y: 21, yaw: 30, pitch: 30, fov: 61 });
    expect(path.frames[1]!.x).toBeCloseTo(32 + 2.5 * Math.sqrt(3));
    expect(path.frames[1]!.z).toBeCloseTo(32.5);
    const edge = newFlight({ ...view, target: [63, 39, 0] }, size);
    expect(edge.frames[1]).toMatchObject({ x: 63.99, y: 39.99, z: 0 });
    expect(loadFlight(edge, size)).toEqual(edge);
  });
});
