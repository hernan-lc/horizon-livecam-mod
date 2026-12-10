import { describe, expect, test } from "bun:test";
import { keyFraction, rulerTicks, serverProgress, timecode, timelineDuration, wallTimeEstimate } from "./pathTimeline.ts";

describe("camera path timeline", () => {
  test("matches equally timed server segments, with a single key at zero", () => {
    expect([0, 1, 2, 3].map((i) => keyFraction(i, 4))).toEqual([0, 1 / 3, 2 / 3, 1]);
    expect(keyFraction(0, 1)).toBe(0);
    expect(rulerTicks(8000, 4)[1]).toEqual({ fraction: 0.25, label: "00:02.000" });
    expect(timecode(60_999.8)).toBe("01:01.000");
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
