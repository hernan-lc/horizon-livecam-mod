/**
 * Tests for the minimalist editor-layout helpers: pane clamping,
 * layout persistence (non-secret, field-by-field), collapse defaults,
 * verification chips, and guide step targets.
 */

import { describe, expect, test } from "bun:test";
import { memoryStorage } from "./panelLogic.ts";
import * as E from "./editorLayout.ts";

describe("responsive viewport modes", () => {
  test("uses compact for narrow or portrait viewports", () => {
    expect(E.viewportModeForSize(390, 844)).toBe("compact");
    expect(E.viewportModeForSize(767, 900)).toBe("compact");
    expect(E.viewportModeForSize(768, 1024)).toBe("compact");
  });

  test("uses square/intermediate for tablets, medium widths, and near 1:1 aspect ratios", () => {
    expect(E.viewportModeForSize(900, 900)).toBe("square");
    expect(E.viewportModeForSize(1024, 768)).toBe("square");
    expect(E.viewportModeForSize(1279, 900)).toBe("square");
    expect(E.viewportModeForSize(1400, 1000)).toBe("square");
  });

  test("uses wide only for wide desktop landscape", () => {
    expect(E.viewportModeForSize(1440, 900)).toBe("wide");
    expect(E.viewportModeForSize(1920, 1080)).toBe("wide");
  });

  test("invalid sizes safely fall back to compact", () => {
    expect(E.viewportModeForSize(0, 900)).toBe("compact");
    expect(E.viewportModeForSize(900, 0)).toBe("compact");
    expect(E.viewportModeForSize(Number.NaN, 900)).toBe("compact");
    expect(E.viewportModeForSize("900", "900")).toBe("square");
  });
});

describe("pane sizing", () => {
  test("clamps widths/heights to pane bounds and falls back on junk", () => {
    expect(E.clampPaneSize("left", 10)).toBe(E.LEFT_RAIL_MIN);
    expect(E.clampPaneSize("left", 9999)).toBe(E.LEFT_RAIL_MAX);
    expect(E.clampPaneSize("right", 300.6)).toBe(301);
    expect(E.clampPaneSize("timeline", Number.NaN)).toBe(E.TIMELINE_DEFAULT);
    expect(E.clampPaneSize("left", "nope")).toBe(E.LEFT_RAIL_DEFAULT);
    expect(E.clampPaneSize("timeline", undefined)).toBe(E.TIMELINE_DEFAULT);
  });

  test("paneSizeFromDelta applies a drag delta then clamps", () => {
    expect(E.paneSizeFromDelta("left", 290, 40)).toBe(330);
    expect(E.paneSizeFromDelta("left", 290, -500)).toBe(E.LEFT_RAIL_MIN);
    expect(E.paneSizeFromDelta("right", 330, 500)).toBe(E.RIGHT_RAIL_MAX);
    expect(E.paneSizeFromDelta("timeline", 190, Number.NaN)).toBe(190);
    expect(E.paneSizeFromDelta("timeline", "junk", 10)).toBe(E.TIMELINE_DEFAULT + 10);
  });

  test("collapsed rails shrink to the strip width regardless of stored size", () => {
    const open = E.normalizeLayout({ leftWidth: 400, rightWidth: 500 });
    expect(E.railColumnWidth(open, "left")).toBe(400);
    expect(E.railColumnWidth(open, "right")).toBe(500);
    const shut = { ...open, leftCollapsed: true, rightCollapsed: true };
    expect(E.railColumnWidth(shut, "left")).toBe(E.RAIL_COLLAPSED_WIDTH);
    expect(E.railColumnWidth(shut, "right")).toBe(E.RAIL_COLLAPSED_WIDTH);
  });
});

describe("layout persistence (non-secret only)", () => {
  test("round-trips clamped sizes, rail flags, and section state", () => {
    const store = memoryStorage();
    E.saveLayout(store, {
      leftWidth: 99999,
      rightWidth: 260,
      timelineHeight: 240,
      leftCollapsed: true,
      rightCollapsed: false,
      collapsedSections: { "advanced-server": false, bookmarks: true },
    });
    const loaded = E.loadLayout(store);
    expect(loaded.leftWidth).toBe(E.LEFT_RAIL_MAX);
    expect(loaded.rightWidth).toBe(260);
    expect(loaded.timelineHeight).toBe(240);
    expect(loaded.leftCollapsed).toBe(true);
    expect(loaded.collapsedSections["advanced-server"]).toBe(false);
    expect(loaded.collapsedSections["share-export"]).toBe(true);
    expect(loaded.collapsedSections.bookmarks).toBe(true);
  });

  test("a stray token on the runtime object never reaches storage", () => {
    const store = memoryStorage();
    const sentinel = "sentinel-token-must-never-be-stored";
    const layout = { ...E.normalizeLayout(null), token: sentinel } as unknown as E.EditorLayout;
    E.saveLayout(store, layout);
    const raw = store.getItem(E.LAYOUT_KEY) ?? "";
    expect(raw).not.toContain(sentinel);
    expect(E.LAYOUT_KEY).not.toContain("token");
    expect(Object.keys(JSON.parse(raw))).not.toContain("token");
  });

  test("corrupt or hostile stored data degrades to clamped defaults", () => {
    const store = memoryStorage();
    store.setItem(E.LAYOUT_KEY, "{not json");
    expect(E.loadLayout(store)).toEqual(E.normalizeLayout(null));
    store.setItem(E.LAYOUT_KEY, JSON.stringify({ leftWidth: "huge", collapsedSections: { "bad key!": true, ok: "yes" } }));
    const loaded = E.loadLayout(store);
    expect(loaded.leftWidth).toBe(E.LEFT_RAIL_DEFAULT);
    expect(loaded.collapsedSections["bad key!"]).toBeUndefined();
    expect(loaded.collapsedSections.ok).toBeUndefined();
  });

  test("advanced/share start collapsed; core sections start expanded", () => {
    const layout = E.normalizeLayout(null);
    expect(E.isSectionCollapsed(layout, "advanced-server")).toBe(true);
    expect(E.isSectionCollapsed(layout, "share-export")).toBe(true);
    expect(E.isSectionCollapsed(layout, "manual-camera")).toBe(false);
    expect(E.isSectionCollapsed(layout, "automatic-path")).toBe(false);
    expect(E.isSectionCollapsed(layout, "unknown", true)).toBe(true);
  });

  test("withSectionCollapsed records one section without mutating the input", () => {
    const before = E.normalizeLayout(null);
    const after = E.withSectionCollapsed(before, "bookmarks", true);
    expect(before.collapsedSections.bookmarks).toBeUndefined();
    expect(after.collapsedSections.bookmarks).toBe(true);
    expect(E.withSectionCollapsed(after, "bookmarks", false).collapsedSections.bookmarks).toBe(false);
  });
});

describe("verification chips", () => {
  const base = {
    serverKnown: true,
    serverActive: true,
    cameraPlayer: "CameraBot",
    cameraOnline: true,
    viewer: "embedded" as const,
    frameLoaded: true,
  };

  test("all present: server/camera/viewer chips are ok and short", () => {
    const chips = E.verificationChips(base);
    expect(chips.map((c) => c.id)).toEqual(["server", "camera", "viewer"]);
    expect(chips.map((c) => c.tone)).toEqual(["ok", "ok", "ok"]);
    expect(chips[0]!.label).toBe("Server on");
    expect(chips[1]!.label).toContain("CameraBot");
    expect(chips[2]!.label).toBe("Viewer ready");
    for (const chip of chips) expect(chip.label.length).toBeLessThan(28);
  });

  test("unknown status is muted, not a false failure", () => {
    const chips = E.verificationChips({ ...base, serverKnown: false, cameraOnline: false });
    expect(chips[0]!.tone).toBe("muted");
    expect(chips[1]!.tone).toBe("muted");
    expect(chips[0]!.title).toMatch(/cannot power the server/);
  });

  test("inactive server and offline camera are warnings with the player name", () => {
    const chips = E.verificationChips({ ...base, serverActive: false, cameraOnline: false });
    expect(chips[0]!.label).toBe("Server off");
    expect(chips[0]!.tone).toBe("warn");
    expect(chips[1]!.label).toBe("Camera · CameraBot off");
    expect(chips[1]!.tone).toBe("warn");
  });

  test("viewer states: loading, hidden, and no-url are distinct", () => {
    expect(E.verificationChips({ ...base, frameLoaded: false })[2]!.label).toBe("Viewer loading");
    const hidden = E.verificationChips({ ...base, viewer: "hidden" })[2]!;
    expect(hidden.label).toBe("Viewer hidden");
    expect(hidden.tone).toBe("muted");
    const none = E.verificationChips({ ...base, viewer: "no-url" })[2]!;
    expect(none.label).toBe("No viewer URL");
    expect(none.tone).toBe("warn");
    expect(none.title).toMatch(/external/i);
  });

  test("viewerEmbedState maps url/visibility and treats blank as no-url", () => {
    expect(E.viewerEmbedState("http://127.0.0.1:8080/", true)).toBe("embedded");
    expect(E.viewerEmbedState("http://127.0.0.1:8080/", false)).toBe("hidden");
    expect(E.viewerEmbedState("", true)).toBe("no-url");
    expect(E.viewerEmbedState("  ", true)).toBe("no-url");
    expect(E.viewerEmbedState(null, true)).toBe("no-url");
  });

  test("isCameraOnline matches trimmed player names only", () => {
    const players = [{ name: "CameraBot" }, { name: "Steve" }];
    expect(E.isCameraOnline(players, "CameraBot")).toBe(true);
    expect(E.isCameraOnline(players, " CameraBot ")).toBe(true);
    expect(E.isCameraOnline(players, "Missing")).toBe(false);
    expect(E.isCameraOnline(players, "")).toBe(false);
    expect(E.isCameraOnline(null, "CameraBot")).toBe(false);
    expect(E.isCameraOnline([{ name: 42 }], "42")).toBe(false);
  });
});

describe("guide steps", () => {
  test("targets the preview, transport, timeline, rails, and token/viewer inputs", () => {
    const selectors = E.GUIDE_STEPS.map((s) => s.element);
    for (const required of ["#preview-stage", "#transport-bar", "#editor-timeline", "#library-rail", "#inspector-rail", "#connection-open", "#viewer-settings"]) {
      expect(selectors, required).toContain(required);
    }
    for (const step of E.GUIDE_STEPS) {
      expect(step.element.startsWith("#")).toBe(true);
      expect(step.title.trim().length).toBeGreaterThan(0);
      expect(step.description.trim().length).toBeGreaterThan(0);
      expect(step.description.length).toBeLessThan(180);
    }
  });

  test("guideStepsPresent filters to resolvable targets only", () => {
    const present = E.guideStepsPresent((sel) => sel === "#connection-open" || sel === "#preview-stage");
    expect(present.map((s) => s.element)).toEqual(["#preview-stage", "#connection-open"]);
    expect(E.guideStepsPresent(() => false)).toEqual([]);
  });
});

describe("named guide tours", () => {
  test("catalogue lists general + render-setup + camera-path + timelapse + layout", () => {
    expect(E.GUIDE_TOUR_IDS).toEqual(["general", "render-setup", "camera-path", "timelapse", "layout"]);
    expect(E.GUIDE_TOUR_LIST.map((t) => t.id)).toEqual([...E.GUIDE_TOUR_IDS]);
    // The general tour is exactly the long-standing GUIDE_STEPS.
    expect(E.GUIDE_TOURS.general.steps).toBe(E.GUIDE_STEPS);
    for (const tour of E.GUIDE_TOUR_LIST) {
      expect(tour.label.trim().length).toBeGreaterThan(0);
      expect(tour.description.trim().length).toBeGreaterThan(0);
      expect(tour.steps.length).toBeGreaterThanOrEqual(3);
      for (const step of tour.steps) {
        expect(step.element.startsWith("#"), `${tour.id}: ${step.element}`).toBe(true);
        expect(step.title.trim().length).toBeGreaterThan(0);
        expect(step.description.trim().length).toBeGreaterThan(0);
        expect(step.description.length).toBeLessThan(180);
      }
    }
  });

  test("render-setup covers token, verify strip, viewer URL, and help center", () => {
    const selectors = E.GUIDE_TOURS["render-setup"].steps.map((s) => s.element);
    for (const required of ["#connection-open", "#preview-stage", "#preview-verify", "#viewer-settings", "#help-open"]) {
      expect(selectors, required).toContain(required);
    }
  });

  test("camera-path covers manual pose, add key, timeline, duration, play/stop", () => {
    const selectors = E.GUIDE_TOURS["camera-path"].steps.map((s) => s.element);
    for (const required of ["#x", "#teleport", "#path-add-current", "#editor-timeline", "#path-duration", "#path-send"]) {
      expect(selectors, required).toContain(required);
    }
  });

  test("timelapse covers advanced tick rate, start/stop transport, external recording", () => {
    const selectors = E.GUIDE_TOURS.timelapse.steps.map((s) => s.element);
    for (const required of ["#section-advanced-server-toggle", "#section-studio-timelapse-toggle", "#preview-stage"]) {
      expect(selectors, required).toContain(required);
    }
    const text = E.GUIDE_TOURS.timelapse.steps.map((s) => s.description).join(" ");
    expect(text).toMatch(/tick rate/);
    expect(text).toMatch(/Record in the viewer/);
  });

  test("layout covers rail collapse/resize, timeline resize, collapsible sections", () => {
    const selectors = E.GUIDE_TOURS.layout.steps.map((s) => s.element);
    for (const required of ["#library-rail", "#resize-left-rail", "#inspector-rail", "#resize-timeline", "#section-advanced-server-toggle"]) {
      expect(selectors, required).toContain(required);
    }
  });

  test("guideStepsForTour filters missing targets and falls back for unknown ids", () => {
    expect(E.guideStepsForTour("render-setup", () => false)).toEqual([]);
    expect(E.guideStepsForTour("render-setup", (sel) => sel === "#connection-open").map((s) => s.element)).toEqual(["#connection-open"]);
    expect(E.guideStepsForTour("camera-path", () => true).length).toBe(E.GUIDE_TOURS["camera-path"].steps.length);
    const unknown = "nope" as E.GuideTourId;
    expect(E.guideStepsForTour(unknown, () => true)).toEqual([...E.GUIDE_STEPS]);
    expect(E.guideStepsForTour(unknown, () => false)).toEqual([]);
  });
});
