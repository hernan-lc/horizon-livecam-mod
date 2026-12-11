import { translator } from "../i18n";
const english = translator("en");
/**
 * Tests for the Help Center pure helpers: autoplay URL generation
 * (exact shape, encoding, defaults, path preservation), non-secret
 * persistence, the render-checklist state mapping (truthful about
 * what cross-origin inspection cannot know), and troubleshooting data.
 */

import { describe, expect, test } from "bun:test";
import { memoryStorage } from "./panelLogic.ts";
import * as H from "./helpCenter.ts";

describe("autoplay URL builder", () => {
  test("defaults produce the exact documented shape", () => {
    expect(H.buildAutoplayViewerUrl({})).toBe(
      "http://127.0.0.1:8080/?autoplay=1&camera=1&resources=local-resources.zip" +
        "&env=HORIZON_COSMETICS%3D0" +
        "&relay=ws%3A%2F%2F127.0.0.1%3A8081%2F" +
        "&args=--control%20--server%20127.0.0.1%3A25565%20--name%20CameraBot%20--render-distance%202",
    );
    expect(H.AUTOPLAY_ENV).toBe("HORIZON_COSMETICS=0");
    expect(H.AUTOPLAY_RENDER_DISTANCE).toBe(2);
    expect(H.DEFAULT_SERVER_ADDRESS).toBe("127.0.0.1:25565");
    expect(H.DEFAULT_VIEWER_BASE).toBe("http://127.0.0.1:8080/");
    expect(H.DEFAULT_RELAY_URL).toBe("ws://127.0.0.1:8081/");
  });

  test("preserves an explicit viewer path such as /horizon.html", () => {
    const url = H.buildAutoplayViewerUrl({ viewerBase: "http://127.0.0.1:8080/horizon.html" });
    expect(url.startsWith("http://127.0.0.1:8080/horizon.html?autoplay=1&camera=1&resources=local-resources.zip&")).toBe(true);
    // An existing query on the base is replaced, not duplicated.
    const replaced = H.buildAutoplayViewerUrl({ viewerBase: "https://viewer.example/play?old=1#frag" });
    expect(replaced.startsWith("https://viewer.example/play?autoplay=1&")).toBe(true);
    expect(replaced).not.toContain("old=1");
    expect(replaced).not.toContain("#frag");
  });

  test("relay and args are encodeURIComponent-encoded and round-trip", () => {
    const url = H.buildAutoplayViewerUrl({
      viewerBase: "http://127.0.0.1:8080/",
      serverAddress: "127.0.0.1:25571",
      relayUrl: "ws://127.0.0.1:9999/relay?token=a&b=c d",
      cameraName: "CameraBot",
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get("autoplay")).toBe("1");
    expect(parsed.searchParams.get("camera")).toBe("1");
    expect(parsed.searchParams.get("resources")).toBe("local-resources.zip");
    expect(parsed.searchParams.get("env")).toBe("HORIZON_COSMETICS=0");
    expect(parsed.searchParams.get("relay")).toBe("ws://127.0.0.1:9999/relay?token=a&b=c%20d");
    expect(parsed.searchParams.get("args")).toBe("--control --server 127.0.0.1:25571 --name CameraBot --render-distance 2");
    // The raw URL carries the encoded forms, never a bare second '?'.
    // (The relay href canonicalizes the space to %20 first, so it
    // double-encodes to %2520 in the outer URL.)
    expect(url).toContain("env=HORIZON_COSMETICS%3D0");
    expect(url).toContain("relay=ws%3A%2F%2F127.0.0.1%3A9999%2Frelay%3Ftoken%3Da%26b%3Dc%2520d");
    expect(url).toContain("args=--control%20--server%20127.0.0.1%3A25571%20--name%20CameraBot%20--render-distance%202");
  });

  test("invalid viewer/relay/token inputs throw instead of misbuilding", () => {
    expect(() => H.buildAutoplayViewerUrl({ viewerBase: "javascript:alert(1)" })).toThrow(/http\(s\)/);
    expect(() => H.buildAutoplayViewerUrl({ viewerBase: "not a url" })).toThrow(/viewer base/);
    expect(() => H.buildAutoplayViewerUrl({ relayUrl: "http://127.0.0.1:8081/" })).toThrow(/ws\(s\)/);
    expect(() => H.buildAutoplayViewerUrl({ serverAddress: "127.0.0.1 25565" })).toThrow(/must not contain spaces/);
    expect(() => H.buildAutoplayViewerUrl({ cameraName: "two words" })).toThrow(/must not contain spaces/);
  });

  test("viewerBaseFromUrl strips a saved autoplay query back to the base", () => {
    expect(H.viewerBaseFromUrl("http://127.0.0.1:8080/?autoplay=1&camera=1&relay=x")).toBe("http://127.0.0.1:8080/");
    expect(H.viewerBaseFromUrl("http://127.0.0.1:8080/horizon.html?autoplay=1")).toBe("http://127.0.0.1:8080/horizon.html");
    expect(H.viewerBaseFromUrl("")).toBe(H.DEFAULT_VIEWER_BASE);
    expect(H.viewerBaseFromUrl("javascript:alert(1)")).toBe(H.DEFAULT_VIEWER_BASE);
    expect(H.viewerBaseFromUrl(undefined)).toBe(H.DEFAULT_VIEWER_BASE);
  });
});

describe("autoplay settings resolution + persistence (non-secret only)", () => {
  test("resolve defaults: saved viewer base, status camera, then player input", () => {
    expect(
      H.resolveAutoplaySettings({
        savedViewerUrl: "http://127.0.0.1:8080/horizon.html?autoplay=1",
        statusCameraPlayer: "StatusCam",
        playerInput: "TypedCam",
      }),
    ).toEqual({
      viewerBase: "http://127.0.0.1:8080/horizon.html",
      serverAddress: H.DEFAULT_SERVER_ADDRESS,
      relayUrl: H.DEFAULT_RELAY_URL,
      cameraName: "StatusCam",
    });
    expect(H.resolveAutoplaySettings({ playerInput: " TypedCam " }).cameraName).toBe("TypedCam");
    expect(H.resolveAutoplaySettings({}).cameraName).toBe("CameraBot");
    expect(H.resolveAutoplaySettings({ savedViewerUrl: "" }).viewerBase).toBe(H.DEFAULT_VIEWER_BASE);
  });

  test("stored settings win per field over live defaults", () => {
    const resolved = H.resolveAutoplaySettings({
      stored: { serverAddress: "10.0.0.5:25599", cameraName: "StoredCam" },
      savedViewerUrl: "http://127.0.0.1:8080/",
      statusCameraPlayer: "StatusCam",
      playerInput: "TypedCam",
    });
    expect(resolved.serverAddress).toBe("10.0.0.5:25599");
    expect(resolved.cameraName).toBe("StoredCam");
    expect(resolved.viewerBase).toBe("http://127.0.0.1:8080/");
  });

  test("save/load round-trips normalized settings", () => {
    const store = memoryStorage();
    expect(H.saveAutoplaySettings(store, {
      viewerBase: "http://127.0.0.1:8080",
      serverAddress: "127.0.0.1:25571",
      relayUrl: "ws://127.0.0.1:8081",
      cameraName: "Cam",
    })).toBe(true);
    expect(H.loadAutoplaySettings(store)).toEqual({
      viewerBase: "http://127.0.0.1:8080/",
      serverAddress: "127.0.0.1:25571",
      relayUrl: "ws://127.0.0.1:8081/",
      cameraName: "Cam",
    });
    expect(H.loadStoredAutoplaySettings(store)?.cameraName).toBe("Cam");
  });

  test("a stray token on the runtime object never reaches storage", () => {
    const store = memoryStorage();
    const sentinel = "sentinel-token-must-never-be-stored";
    const settings = { ...H.DEFAULT_AUTOPLAY_SETTINGS, token: sentinel } as unknown as H.AutoplaySettings;
    H.saveAutoplaySettings(store, settings);
    const raw = store.getItem(H.AUTOPLAY_SETTINGS_KEY) ?? "";
    expect(raw).not.toContain(sentinel);
    expect(H.AUTOPLAY_SETTINGS_KEY).not.toContain("token");
    expect(Object.keys(JSON.parse(raw))).toEqual(["viewerBase", "serverAddress", "relayUrl", "cameraName"]);
  });

  test("corrupt stored data degrades to defaults (stored load is null)", () => {
    const store = memoryStorage();
    expect(H.loadStoredAutoplaySettings(store)).toBeNull();
    expect(H.loadAutoplaySettings(store)).toEqual(H.DEFAULT_AUTOPLAY_SETTINGS);
    store.setItem(H.AUTOPLAY_SETTINGS_KEY, "{not json");
    expect(H.loadStoredAutoplaySettings(store)).toBeNull();
    expect(H.loadAutoplaySettings(store)).toEqual(H.DEFAULT_AUTOPLAY_SETTINGS);
    store.setItem(H.AUTOPLAY_SETTINGS_KEY, JSON.stringify({ serverAddress: "two words", relayUrl: "http://x/", token: "t" }));
    const loaded = H.loadAutoplaySettings(store);
    expect(loaded.serverAddress).toBe(H.DEFAULT_SERVER_ADDRESS);
    expect(loaded.relayUrl).toBe(H.DEFAULT_RELAY_URL);
  });
});

describe("render checklist", () => {
  const base = {
    serverKnown: true,
    serverActive: true,
    cameraPlayer: "CameraBot",
    cameraOnline: true,
    viewer: "embedded" as const,
    frameLoaded: true,
  };

  test("has the six documented items in order", () => {
    const items = H.renderChecklist(base);
    expect(items.map((i) => i.id)).toEqual(["server", "camera", "viewer", "resources", "joined", "pixels"]);
    for (const item of items) {
      expect(item.label.trim().length).toBeGreaterThan(0);
      expect(item.detail.trim().length).toBeGreaterThan(0);
    }
  });

  test("all-verified path: server/camera/viewer/joined pass, resources+pixels manual", () => {
    const items = H.renderChecklist(base);
    expect(items.map((i) => i.status)).toEqual(["pass", "pass", "pass", "manual", "pass", "manual"]);
    // Truthfulness: manual items admit cross-origin blindness.
    expect(items[3]!.detail).toMatch(/external viewer/);
    expect(items[5]!.detail).toMatch(/external viewer/);
    expect(items[2]!.detail).toMatch(/does not verify rendered pixels/);
  });

  test("unknown status is unknown everywhere knowable, never a false pass", () => {
    const items = H.renderChecklist({ ...base, serverKnown: false, cameraOnline: false, frameLoaded: false });
    expect(items.map((i) => i.status)).toEqual(["unknown", "unknown", "unknown", "manual", "unknown", "manual"]);
  });

  test("inactive server / offline camera / missing+hidden viewer fail", () => {
    const items = H.renderChecklist({ ...base, serverActive: false, cameraOnline: false, viewer: "no-url" });
    expect(items[0]!.status).toBe("fail");
    expect(items[1]!.status).toBe("fail");
    expect(items[1]!.detail).toContain("CameraBot");
    expect(items[2]!.status).toBe("fail");
    expect(items[4]!.status).toBe("fail");

    const hidden = H.renderChecklist({ ...base, viewer: "hidden" });
    expect(hidden[2]!.status).toBe("fail");
    expect(hidden[2]!.detail).toMatch(/Show preview/);

    const loading = H.renderChecklist({ ...base, frameLoaded: false });
    expect(loading[2]!.status).toBe("unknown");
  });

  test("resources and pixels stay manual regardless of cockpit-verified state", () => {
    for (const input of [base, { ...base, serverKnown: false }, { ...base, cameraOnline: false }]) {
      const items = H.renderChecklist(input);
      expect(items[3]!.status).toBe("manual");
      expect(items[5]!.status).toBe("manual");
    }
  });
});

describe("troubleshooting data", () => {
  test("covers the six documented topics with concise bodies", () => {
    expect(H.troubleshooting(english).map((i) => i.id)).toEqual([
      "blank-black",
      "resources-stuck",
      "no-chunks",
      "no-camera-body",
      "timelapse-black",
      "performance",
    ]);
    for (const item of H.troubleshooting(english)) {
      expect(item.title.trim().length).toBeGreaterThan(0);
      expect(item.body.trim().length).toBeGreaterThan(0);
      expect(item.body.length).toBeLessThan(420);
    }
    const byId = new Map(H.troubleshooting(english).map((i) => [i.id, i]));
    expect(byId.get("blank-black")!.body).toMatch(/Open in new tab/);
    expect(byId.get("blank-black")!.body).toMatch(/no-threads/);
    expect(byId.get("blank-black")!.body).toMatch(/HORIZON_COSMETICS=0/);
    expect(byId.get("no-camera-body")!.body).toMatch(/pause-when-empty/);
    expect(byId.get("timelapse-black")!.body).toMatch(/renders nothing|studio record/);
    expect(byId.get("no-chunks")!.body).toMatch(/--render-distance 2/);
    expect(byId.get("no-chunks")!.body).toMatch(/raise it manually/);
    expect(byId.get("performance")!.body).toMatch(/hardware GPU WebGPU/);
    expect(byId.get("performance")!.body).toMatch(/SwiftShader may join but often loses the WebGPU device/);
    expect(byId.get("performance")!.body).toMatch(/--enable-unsafe-webgpu --enable-features=Vulkan,UseSkiaRenderer --ignore-gpu-blocklist/);
    expect(byId.get("performance")!.body).toMatch(/NVIDIA Turing/);
  });
});
