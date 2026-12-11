/**
 * Tests for the editor-cockpit pure helpers: inline SVG icon data,
 * timeline keyframe labels/selection, and path-play readiness. These
 * are framework-free so Bun exercises exactly what the Vue UI runs.
 */

import { describe, expect, test } from "bun:test";
import * as L from "./panelLogic.ts";
import { ICON_NAMES, ICON_PATHS, iconPaths, isIconName } from "./icons.ts";

describe("inline SVG icons", () => {
  test("every named icon has at least one non-empty path", () => {
    expect(ICON_NAMES.length).toBeGreaterThan(15);
    for (const name of ICON_NAMES) {
      const paths = ICON_PATHS[name];
      expect(paths.length, name).toBeGreaterThan(0);
      for (const d of paths) expect(d.trim().length, `${name}: ${d}`).toBeGreaterThan(0);
      expect(iconPaths(name)).toBe(paths);
    }
  });

  test("the transport/library action icons exist", () => {
    for (const name of ["play", "stop", "refresh", "teleport", "diamond", "trash", "eye", "external", "bookmark", "user", "download", "upload", "copy", "save", "film", "camera", "clock", "grid", "center", "power", "help", "chevronDown", "chevronRight"] as const) {
      expect(isIconName(name), name).toBe(true);
    }
    expect(isIconName("nope")).toBe(false);
    expect(isIconName(undefined)).toBe(false);
  });

  test("no icon requires an external asset (no url/http references in paths)", () => {
    const all = Object.values(ICON_PATHS).flat().join("\n");
    expect(all).not.toContain("http");
    expect(all).not.toContain("url(");
    expect(all).not.toContain("<");
  });
});

describe("editor timeline helpers", () => {

  test("formatCompactPose renders X/Y/Z only, tolerating null", () => {
    expect(L.formatCompactPose({ x: 1.5, y: 80, z: -2 })).toBe("X 1.5 · Y 80 · Z -2");
    expect(L.formatCompactPose(null)).toBe("-");
    expect(L.formatCompactPose(undefined)).toBe("-");
  });

  test("clampKeyframeSelection keeps selection in range and -1 when empty", () => {
    expect(L.clampKeyframeSelection(0, 0)).toBe(-1);
    expect(L.clampKeyframeSelection(3, 1)).toBe(1);
    expect(L.clampKeyframeSelection(3, 99)).toBe(2);
    expect(L.clampKeyframeSelection(3, -5)).toBe(0);
    expect(L.clampKeyframeSelection(3, "x")).toBe(0);
    expect(L.clampKeyframeSelection(undefined, 2)).toBe(-1);
  });

  test("canPlayPath needs 2..MAX keyframes", () => {
    const kf = { x: 0, y: 80, z: 0, yaw: 0, pitch: 0 };
    expect(L.canPlayPath([])).toBe(false);
    expect(L.canPlayPath([kf])).toBe(false);
    expect(L.canPlayPath([kf, kf])).toBe(true);
    expect(L.canPlayPath("nope")).toBe(false);
    expect(L.canPlayPath(null)).toBe(false);
  });

  test("keysNeededToPlay counts up to the 2-key minimum (count or list)", () => {
    const kf = { x: 0, y: 80, z: 0, yaw: 0, pitch: 0 };
    expect(L.keysNeededToPlay(0)).toBe(2);
    expect(L.keysNeededToPlay(1)).toBe(1);
    expect(L.keysNeededToPlay(2)).toBe(0);
    expect(L.keysNeededToPlay(9)).toBe(0);
    expect(L.keysNeededToPlay([])).toBe(2);
    expect(L.keysNeededToPlay([kf])).toBe(1);
    expect(L.keysNeededToPlay([kf, kf])).toBe(0);
    expect(L.keysNeededToPlay(undefined)).toBe(2);
    expect(L.keysNeededToPlay(-3)).toBe(2);
  });
});
