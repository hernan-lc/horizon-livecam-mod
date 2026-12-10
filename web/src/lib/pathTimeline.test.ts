import { translator } from "../i18n";
import { describe, expect, test } from "bun:test";
import { labelKeyframe, pathMetrics, timelineZoomWidth, keyFraction, rulerTicks, serverProgress, timecode, timelineDuration, wallTimeEstimate } from "./pathTimeline.ts";

describe("camera path timeline", () => {
  test("matches equally timed server segments, with a single key at zero", () => {
    expect([0, 1, 2, 3].map((i) => keyFraction(i, 4))).toEqual([0, 1 / 3, 2 / 3, 1]);
    expect(keyFraction(0, 1)).toBe(0);
    expect(rulerTicks(8000, 4)[1]).toEqual({ fraction: 0.25, label: "00:02.000" });
    expect(timecode(60_999.8)).toBe("01:01.000");
  });
  test("only localizes the fallback name, not a user-supplied key name", () => {
    const pose = { x: 0, y: 80, z: 0, yaw: 0, pitch: 0 };
    const t = translator("es");
    expect(labelKeyframe(pose, 1, t)).toBe("Clave 2");
    expect(labelKeyframe({ ...pose, name: "Wide shot" }, 1, t)).toBe("Wide shot");
  });
  test("preserves server time when the draft has a different duration", () => {
    const status = { active_path: { duration_ticks: 160, progress: 0.45 }, current_tick_rate: 80 };
    expect(pathMetrics("8000", status)).toEqual({
      duration: 8000, progress: 0.45, progressOnDraft: 0.45, displayDuration: 8000, wallTime: 2000,
    });
    expect(pathMetrics("4000", status)).toEqual({
      duration: 4000, progress: 0.45, progressOnDraft: null, displayDuration: 8000, wallTime: 1000,
    });
    expect(timelineZoomWidth(3, true)).toBeGreaterThan(timelineZoomWidth(3, false));
  });
  test("rejects invalid durations and reports only valid server progress", () => {
    expect(timelineDuration("")).toBeNull();
    expect(timelineDuration("8000")).toBe(8000);
    expect(serverProgress(undefined)).toBeNull();
    expect(serverProgress(0.4)).toBe(0.4);
    expect(serverProgress(1.1)).toBe(1);
    expect(wallTimeEstimate(8000, 80)).toBe(2000);
    expect(wallTimeEstimate(8101, 20)).toBe(8150);
  });
});
