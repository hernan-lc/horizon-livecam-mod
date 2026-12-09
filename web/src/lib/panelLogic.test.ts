/**
 * Tests for the Vue cockpit's pure helpers in `./panelLogic.ts`
 * (ported from the former vanilla panel logic tests). These helpers
 * are framework-free, so importing them here exercises exactly the
 * logic the browser app runs.
 */

import { describe, expect, test } from "bun:test";
import * as L from "./panelLogic.ts";

describe("pose validation", () => {
  test("parses numeric strings and keeps blank yaw/pitch undefined", () => {
    expect(L.validatePose({ x: "10", y: "80", z: "-3.5", yaw: "", pitch: undefined })).toEqual({
      x: 10,
      y: 80,
      z: -3.5,
      yaw: undefined,
      pitch: undefined,
    });
  });

  test("rejects blank coordinates instead of treating them as zero", () => {
    expect(() => L.validatePose({ x: "", y: 80, z: 0 })).toThrow(/x is required/);
    expect(() => L.validatePose({ x: 0, y: "nope", z: 0 })).toThrow(/must be a finite number/);
  });

  test("rejects out-of-range pitch and coordinates (mirrors the server)", () => {
    expect(() => L.validatePose({ x: 0, y: 80, z: 0, pitch: 91 })).toThrow(/pitch must be within -90\.\.=90/);
    expect(() => L.validatePose({ x: 0, y: 80, z: 0, pitch: -90 })).not.toThrow();
    expect(() => L.validatePose({ x: 100_000_001, y: 80, z: 0 })).toThrow(/out of range/);
    expect(() => L.validatePose({ x: 0, y: 100_001, z: 0 })).toThrow(/out of range/);
  });
});

describe("request bodies", () => {
  test("teleport body omits blank rotation and trims the player", () => {
    expect(L.buildTeleportBody({ x: 1, y: 64, z: 2, yaw: "", pitch: "" }, " Cam ")).toEqual({
      player: "Cam",
      x: 1,
      y: 64,
      z: 2,
    });
    expect(L.buildTeleportBody({ x: 1, y: 64, z: 2, yaw: 90, pitch: 5 }, "")).toEqual({
      x: 1,
      y: 64,
      z: 2,
      yaw: 90,
      pitch: 5,
    });
  });

  test("path body needs >= 2 keyframes, a valid duration, and concrete points", () => {
    const keyframes = [
      { x: 0, y: 80, z: 0 },
      { name: "end", x: 10, y: 80, z: 0, yaw: 90, pitch: 10 },
    ];
    expect(L.buildPathBody(keyframes, "8000", "Cam")).toEqual({
      player: "Cam",
      duration_ms: 8000,
      points: [
        [0, 80, 0, 0, 0],
        [10, 80, 0, 90, 10],
      ],
    });
    expect(() => L.buildPathBody(keyframes.slice(0, 1), 1000)).toThrow(/at least 2/);
    expect(() => L.buildPathBody(keyframes, 0)).toThrow(/duration_ms/);
    expect(() => L.buildPathBody(keyframes, 1500.5)).toThrow(/integer/);
    expect(() =>
      L.buildPathBody([{ x: 0, y: 80, z: 0, pitch: 120 }, keyframes[1] as never], 1000),
    ).toThrow(/pitch/);
  });

  test("tick rate and chunk radius bounds mirror the server", () => {
    expect(L.parseTickRate("200")).toBe(200);
    expect(() => L.parseTickRate(0)).toThrow(/tick rate/);
    expect(() => L.parseTickRate(10001)).toThrow(/tick rate/);
    expect(L.parseChunkRadius(32)).toBe(32);
    expect(() => L.parseChunkRadius(33)).toThrow(/radius/);
  });
});

describe("players, bookmarks, and keyframes", () => {
  test("playerPose reads a server player snapshot and tolerates missing rotation", () => {
    expect(
      L.playerPose({ name: "Cam", position: [1, 64, 2], rotation: [90, 5] }),
    ).toEqual({ x: 1, y: 64, z: 2, yaw: 90, pitch: 5 });
    expect(L.playerPose({ name: "Cam", position: [1, 64, 2] })).toEqual({
      x: 1,
      y: 64,
      z: 2,
      yaw: 0,
      pitch: 0,
    });
    expect(L.playerPose({ name: "Cam", position: null })).toBeNull();
    expect(L.playerPose(null)).toBeNull();
  });

  test("formatStatusSummary renders tick/path/listener fields and tolerates null", () => {
    expect(L.formatStatusSummary(null)).toBe("No status received yet.");
    expect(
      L.formatStatusSummary({
        tick: 42,
        server_active: true,
        current_tick_rate: 80,
        camera_player: "CameraBot",
        active_path: { player: "CameraBot", progress: 0.25, elapsed_ticks: 5, duration_ticks: 20 },
        listener: { bind: "127.0.0.1:8765", enabled: true },
        last_error: null,
      }),
    ).toBe(
      "tick=42 | server_active=true | tick_rate=80 | camera_player=CameraBot | " +
        "active_path=CameraBot 25% (5/20 ticks) | listener=127.0.0.1:8765 enabled=true | last_error=none",
    );
  });

  test("tickRateInputFromStatus extracts a valid server rate and rejects invalid payloads", () => {
    expect(L.tickRateInputFromStatus({ current_tick_rate: 20 })).toBe("20");
    expect(L.tickRateInputFromStatus({ current_tick_rate: 40 })).toBe("40");
    expect(L.tickRateInputFromStatus({})).toBeNull();
    expect(L.tickRateInputFromStatus(null)).toBeNull();
    expect(L.tickRateInputFromStatus(undefined)).toBeNull();
    expect(L.tickRateInputFromStatus("nope")).toBeNull();
    expect(L.tickRateInputFromStatus({ current_tick_rate: 0 })).toBeNull();
    expect(L.tickRateInputFromStatus({ current_tick_rate: 10001 })).toBeNull();
    expect(L.tickRateInputFromStatus({ current_tick_rate: 20.5 })).toBeNull();
    expect(L.tickRateInputFromStatus({ current_tick_rate: "nope" })).toBeNull();
  });

  test("bookmarks normalize, overwrite by name, and delete", () => {
    const first = L.normalizeBookmark({ name: "  village dawn ", x: 1, y: 80, z: 2 });
    expect(first).toEqual({ name: "village dawn", x: 1, y: 80, z: 2, yaw: 0, pitch: 0 });
    expect(() => L.normalizeBookmark({ name: " ", x: 1, y: 80, z: 2 })).toThrow(/name is required/);

    let list = L.upsertBookmark([], first);
    list = L.upsertBookmark(list, { name: "village dawn", x: 9, y: 90, z: 9, yaw: 45, pitch: -5 });
    expect(list).toEqual([{ name: "village dawn", x: 9, y: 90, z: 9, yaw: 45, pitch: -5 }]);
    list = L.upsertBookmark(list, { name: "forest", x: 0, y: 70, z: 0 });
    expect(L.deleteBookmark(list, "village dawn").map((b) => b.name)).toEqual(["forest"]);
  });

  test("move/remove reorder without mutating the input list", () => {
    const items = [{ name: "a" }, { name: "b" }, { name: "c" }];
    expect(L.moveItem(items, 0, 1).map((i) => i.name)).toEqual(["b", "a", "c"]);
    expect(L.moveItem(items, 0, -1).map((i) => i.name)).toEqual(["a", "b", "c"]);
    expect(items.map((i) => i.name)).toEqual(["a", "b", "c"]);
    expect(L.removeItemAt(items, 1).map((i) => i.name)).toEqual(["a", "c"]);
  });
});

describe("storage (non-secret only)", () => {
  test("bookmark/keyframe round-trip, with corrupt data degrading to empty/filtered", () => {
    const store = L.memoryStorage();
    L.saveBookmarks(store, L.BOOKMARKS_KEY, [{ name: "hill", x: 1, y: 80, z: 2, yaw: 10, pitch: 0 }]);
    expect(L.loadBookmarks(store)).toEqual([{ name: "hill", x: 1, y: 80, z: 2, yaw: 10, pitch: 0 }]);

    L.saveKeyframes(store, L.KEYFRAMES_KEY, [
      { x: 0, y: 80, z: 0, yaw: 0, pitch: 0 },
      { x: 5, y: 80, z: 5, yaw: 90, pitch: 0 },
    ]);
    expect(L.loadKeyframes(store)).toEqual([
      { x: 0, y: 80, z: 0, yaw: 0, pitch: 0 },
      { x: 5, y: 80, z: 5, yaw: 90, pitch: 0 },
    ]);

    store.setItem(L.BOOKMARKS_KEY, "{not json");
    expect(L.loadBookmarks(store)).toEqual([]);
    store.setItem(L.BOOKMARKS_KEY, JSON.stringify([{ name: "bad", x: "nope" }, { name: "ok", x: 1, y: 2, z: 3 }]));
    expect(L.loadBookmarks(store)).toEqual([{ name: "ok", x: 1, y: 2, z: 3, yaw: 0, pitch: 0 }]);
  });

  test("viewer URL storage accepts blank/http(s) and rejects other schemes", () => {
    const store = L.memoryStorage();
    expect(L.normalizeViewerUrl("  ")).toBe("");
    expect(L.normalizeViewerUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
    expect(() => L.normalizeViewerUrl("javascript:alert(1)")).toThrow(/http\(s\)/);
    expect(() => L.normalizeViewerUrl("ftp://example.invalid")).toThrow(/http\(s\)/);
    expect(() => L.normalizeViewerUrl("not a url")).toThrow(/http\(s\)/);

    expect(L.saveViewerUrl(store, L.VIEWER_URL_KEY, "https://viewer.example/play")).toBe(
      "https://viewer.example/play",
    );
    expect(L.loadViewerUrl(store)).toBe("https://viewer.example/play");
    expect(L.saveViewerUrl(store, L.VIEWER_URL_KEY, "")).toBe("");
    expect(L.loadViewerUrl(store)).toBe("");
  });

  test("stored payloads never contain a token passed around the panel", () => {
    const store = L.memoryStorage();
    const sentinel = "sentinel-token-must-never-be-stored";
    L.saveBookmarks(store, L.BOOKMARKS_KEY, [{ name: "lookout", x: 1, y: 80, z: 2, yaw: 0, pitch: 0 }]);
    L.saveViewerUrl(store, L.VIEWER_URL_KEY, "http://127.0.0.1:8080/");
    const stored = [L.BOOKMARKS_KEY, L.KEYFRAMES_KEY, L.VIEWER_URL_KEY]
      .map((key) => store.getItem(key) ?? "")
      .join("\n");
    expect(stored).not.toContain(sentinel);
    expect(L.BOOKMARKS_KEY).not.toContain("token");
    expect(L.KEYFRAMES_KEY).not.toContain("token");
    expect(L.VIEWER_URL_KEY).not.toContain("token");
  });
});

describe("viewer open (noopener) handling", () => {
  test("a null handle with severing features is 'requested', not falsely blocked", () => {
    const outcome = L.viewerOpenOutcome(null, "noopener,noreferrer");
    expect(outcome.status).toBe("requested");
    expect(outcome.message).toMatch(/Requested the external viewer/);
    expect(outcome.message).not.toMatch(/browser blocked the new tab/);
    expect(outcome.message).toMatch(/allow popups/);
  });

  test("a returned handle is opened; a null handle without severing features is blocked", () => {
    expect(L.viewerOpenOutcome({}, "noopener").status).toBe("opened");
    expect(L.viewerOpenOutcome({}, "").status).toBe("opened");
    const blocked = L.viewerOpenOutcome(null, "");
    expect(blocked.status).toBe("blocked");
    expect(blocked.message).toMatch(/browser blocked the new tab/);
    expect(L.viewerOpenOutcome(undefined, "width=800").status).toBe("blocked");
  });

  test("severing-feature detection is token-based and case-insensitive", () => {
    expect(L.hasOpenerSeveringFeature("noopener")).toBe(true);
    expect(L.hasOpenerSeveringFeature("noreferrer")).toBe(true);
    expect(L.hasOpenerSeveringFeature("width=800, NOOPENER")).toBe(true);
    expect(L.hasOpenerSeveringFeature("xnoopener")).toBe(false);
    expect(L.hasOpenerSeveringFeature("")).toBe(false);
    expect(L.hasOpenerSeveringFeature(undefined)).toBe(false);
  });

  test("openViewerInNewTab always requests _blank with noopener,noreferrer (no reverse tabnabbing)", () => {
    const calls: unknown[][] = [];
    const outcome = L.openViewerInNewTab("http://127.0.0.1:8080/", (...args: unknown[]) => {
      calls.push(args);
      return null;
    });
    expect(calls).toEqual([["http://127.0.0.1:8080/", "_blank", "noopener,noreferrer"]]);
    expect(L.VIEWER_OPEN_FEATURES).toBe("noopener,noreferrer");
    expect(outcome.status).toBe("requested");
  });

  test("openViewerInNewTab reports an opener exception as an error outcome, not a throw", () => {
    const outcome = L.openViewerInNewTab("http://127.0.0.1:8080/", () => {
      throw new Error("popup glue failed");
    });
    expect(outcome.status).toBe("error");
    expect(outcome.message).toMatch(/popup glue failed/);
  });
});

describe("sticky feedback summary", () => {
  test("short single-line feedback is shown unchanged in the sticky bar", () => {
    expect(L.feedbackSummary('Saved bookmark "hill".')).toBe('Saved bookmark "hill".');
    expect(L.feedbackSummary("error: pitch must be within -90..=90")).toBe(
      "error: pitch must be within -90..=90",
    );
  });

  test("only the trimmed first line is mirrored; full text stays in #out", () => {
    expect(L.feedbackSummary("  error: bad pose  \nsecond line detail\nthird")).toBe("error: bad pose");
    expect(L.feedbackSummary(null)).toBe("");
    expect(L.feedbackSummary(undefined)).toBe("");
  });

  test("long single-line API responses are truncated to a bounded one-liner", () => {
    const long = `200 {"ok":true,"pad":"${"x".repeat(500)}"}`;
    const summary = L.feedbackSummary(long);
    expect(summary.length).toBeLessThanOrEqual(L.FEEDBACK_SUMMARY_MAX_LENGTH);
    expect(summary.endsWith("…")).toBe(true);
    expect(summary.startsWith('200 {"ok":true')).toBe(true);
    expect(summary).not.toContain("x".repeat(200));
  });
});

describe("scout export", () => {
  test("builds labelled scouting JSON with bookmarks, keyframes, and path points", () => {
    const options = {
      exportedAt: "2026-01-01T00:00:00.000Z",
      player: " Cam ",
      durationMs: "8000",
      viewerUrl: "http://127.0.0.1:8080/",
      bookmarks: [{ name: "village dawn", x: 1, y: 80, z: 2, yaw: 90, pitch: 0 }],
      keyframes: [
        { name: "start", x: 0, y: 80, z: 0 },
        { x: 10, y: 80, z: 0, yaw: 90, pitch: 10 },
      ],
      // A stray token field must never leak into the export.
      token: "sentinel-token-must-never-be-exported",
    };
    const data = L.buildScoutExport(options as unknown as L.ScoutExportOptions);
    expect(data.kind).toBe("livecam-scouting-data");
    expect(data.version).toBe(1);
    expect(data.exported_at).toBe("2026-01-01T00:00:00.000Z");
    expect(data.note).toContain("does not");
    expect(data.player).toBe("Cam");
    expect(data.duration_ms).toBe(8000);
    expect(data.viewer_url).toBe("http://127.0.0.1:8080/");
    expect(data.points).toEqual([
      [0, 80, 0, 0, 0],
      [10, 80, 0, 90, 10],
    ]);
    expect(JSON.stringify(data)).not.toContain("sentinel-token-must-never-be-exported");
  });

  test("export tolerates a blank duration (bookmarks-only) but rejects an invalid one", () => {
    expect(L.buildScoutExport({ bookmarks: [], keyframes: [], durationMs: "" }).duration_ms).toBeNull();
    expect(() => L.buildScoutExport({ durationMs: "0" })).toThrow(/duration_ms/);
  });

  test("round-trips through parseScoutExportImport without importing a token", () => {
    const exported = L.buildScoutExport({
      exportedAt: "2026-01-01T00:00:00.000Z",
      player: "Cam",
      durationMs: "4000",
      viewerUrl: "http://127.0.0.1:8080/",
      bookmarks: [{ name: "hill", x: 1, y: 80, z: 2 }],
      keyframes: [
        { x: 0, y: 80, z: 0 },
        { x: 5, y: 80, z: 5, yaw: 90 },
      ],
    });
    const payload = JSON.stringify({ ...exported, token: "sentinel-must-not-import" });
    const imported = L.parseScoutExportImport(payload);
    expect(imported.bookmarks).toEqual([{ name: "hill", x: 1, y: 80, z: 2, yaw: 0, pitch: 0 }]);
    expect(imported.keyframes).toEqual([
      { x: 0, y: 80, z: 0, yaw: 0, pitch: 0 },
      { x: 5, y: 80, z: 5, yaw: 90, pitch: 0 },
    ]);
    expect(imported.durationMs).toBe("4000");
    expect(imported.player).toBe("Cam");
    expect(imported.viewerUrl).toBe("http://127.0.0.1:8080/");
    expect(JSON.stringify(imported)).not.toContain("sentinel-must-not-import");
  });

  test("import rejects non-scout JSON and malformed entries", () => {
    expect(() => L.parseScoutExportImport("{nope")).toThrow(/not valid JSON/);
    expect(() => L.parseScoutExportImport(JSON.stringify({ kind: "other" }))).toThrow(/livecam-scouting-data/);
    expect(() =>
      L.parseScoutExportImport(JSON.stringify({ bookmarks: [{ name: "bad", x: "nope" }] })),
    ).toThrow(/finite number/);
  });

  test("formatPose renders a compact pose line", () => {
    expect(L.formatPose({ x: 1.5, y: 80, z: -2, yaw: 90, pitch: -5 })).toBe(
      "x=1.5, y=80, z=-2, yaw=90, pitch=-5",
    );
  });
});
