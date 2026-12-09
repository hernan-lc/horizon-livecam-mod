/**
 * Pure helpers for the Help Center: the Minecraft-render checklist,
 * the preview autoplay URL builder, and troubleshooting data.
 * Framework-free so Bun tests exercise exactly what the Vue UI runs.
 *
 * Security invariant: autoplay settings (viewer base, server address,
 * relay URL, camera name) are non-secret and may be persisted under
 * `AUTOPLAY_SETTINGS_KEY`. The stored object is rebuilt field by
 * field, so a stray `token` property can never reach storage — the
 * bearer token stays in page memory only (see `panelLogic.ts`).
 *
 * Honesty invariant: the cockpit cannot inspect a cross-origin
 * viewer's DOM or pixels. The checklist therefore marks resources,
 * viewer join, and visible pixels as external/manual checks and
 * never claims the iframe `load` event proves Minecraft rendered.
 */

import { isBlank, type StorageLike } from "./panelLogic.ts";
import type { ViewerEmbedState } from "./editorLayout.ts";

export const AUTOPLAY_SETTINGS_KEY = "livecam.autoplay.v1";

export const DEFAULT_VIEWER_BASE = "http://127.0.0.1:8080/";
export const DEFAULT_SERVER_ADDRESS = "127.0.0.1:25565";
export const DEFAULT_RELAY_URL = "ws://127.0.0.1:8081/";
export const DEFAULT_CAMERA_NAME = "CameraBot";
export const AUTOPLAY_RESOURCES = "local-resources.zip";
/** Sent as `env=HORIZON_COSMETICS%3D0`: the one-thread WASM build crashes
 *  fetching cosmetics unless disabled — harmless for a camera preview. */
export const AUTOPLAY_ENV = "HORIZON_COSMETICS=0";
/** Intentionally low embedded render distance; raise manually once the preview works. */
export const AUTOPLAY_RENDER_DISTANCE = 2;

export interface AutoplaySettings {
  viewerBase: string;
  serverAddress: string;
  relayUrl: string;
  cameraName: string;
}

export const DEFAULT_AUTOPLAY_SETTINGS: AutoplaySettings = {
  viewerBase: DEFAULT_VIEWER_BASE,
  serverAddress: DEFAULT_SERVER_ADDRESS,
  relayUrl: DEFAULT_RELAY_URL,
  cameraName: DEFAULT_CAMERA_NAME,
};

function trimStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : isBlank(value) ? "" : String(value).trim();
}

/** A single-token value (host:port, player name): no whitespace allowed. */
function validToken(value: unknown): string | null {
  const text = trimStr(value);
  if (!text || /\s/.test(text)) return null;
  return text;
}

/**
 * Viewer base (origin + explicit path, query/hash dropped) for a URL,
 * so a previously saved autoplay URL can seed the builder's base
 * field. Blank/invalid input falls back to the default base.
 */
export function viewerBaseFromUrl(raw: unknown): string {
  const text = trimStr(raw);
  if (!text) return DEFAULT_VIEWER_BASE;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_VIEWER_BASE;
    return `${url.origin}${url.pathname}`;
  } catch {
    return DEFAULT_VIEWER_BASE;
  }
}

/** Strict viewer-base normalization for URL building (throws when invalid). */
function viewerBaseForBuild(raw: unknown): string {
  const text = trimStr(raw);
  if (!text) return DEFAULT_VIEWER_BASE;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("viewer base URL must be a valid http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("viewer base URL must be a valid http(s) URL");
  }
  // Preserve an explicit path such as /horizon.html; drop any old query.
  return `${url.origin}${url.pathname}`;
}

/** Canonical relay URL (ws/wss only); blank falls back to the default. */
function relayForBuild(raw: unknown): string {
  const text = trimStr(raw);
  if (!text) return DEFAULT_RELAY_URL;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("relay URL must be a valid ws(s) URL");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("relay URL must be a valid ws(s) URL");
  }
  return url.href;
}

function tokenForBuild(raw: unknown, fallback: string, label: string): string {
  const text = trimStr(raw);
  if (!text) return fallback;
  if (/\s/.test(text)) throw new Error(`${label} must not contain spaces`);
  return text;
}

/**
 * Build the Horizon Web autoplay camera URL in exactly this shape:
 *
 *   <viewer-base>?autoplay=1&camera=1&resources=local-resources.zip
 *     &env=<encodeURIComponent(HORIZON_COSMETICS=0)>
 *     &relay=<encodeURIComponent(relay)>
 *     &args=<encodeURIComponent(--control --server <addr> --name <camera> --render-distance 2)>
 *
 * Blank fields fall back to the documented defaults; invalid
 * non-blank fields throw so the UI can show the error instead of
 * silently generating a wrong URL.
 */
export function buildAutoplayViewerUrl(input: Partial<AutoplaySettings> = {}): string {
  const base = viewerBaseForBuild(input.viewerBase);
  const server = tokenForBuild(input.serverAddress, DEFAULT_SERVER_ADDRESS, "server address");
  const relay = relayForBuild(input.relayUrl);
  const camera = tokenForBuild(input.cameraName, DEFAULT_CAMERA_NAME, "camera name");
  const args = `--control --server ${server} --name ${camera} --render-distance ${AUTOPLAY_RENDER_DISTANCE}`;
  return (
    `${base}?autoplay=1&camera=1&resources=${AUTOPLAY_RESOURCES}` +
    `&env=${encodeURIComponent(AUTOPLAY_ENV)}` +
    `&relay=${encodeURIComponent(relay)}&args=${encodeURIComponent(args)}`
  );
}

/** Normalize untrusted data into complete settings; junk degrades to defaults. */
export function normalizeAutoplaySettings(raw: unknown): AutoplaySettings {
  const source =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  let viewerBase = DEFAULT_VIEWER_BASE;
  try {
    viewerBase = viewerBaseForBuild(source.viewerBase);
  } catch {
    viewerBase = DEFAULT_VIEWER_BASE;
  }
  let relayUrl = DEFAULT_RELAY_URL;
  try {
    relayUrl = relayForBuild(source.relayUrl);
  } catch {
    relayUrl = DEFAULT_RELAY_URL;
  }
  return {
    viewerBase,
    serverAddress: validToken(source.serverAddress) ?? DEFAULT_SERVER_ADDRESS,
    relayUrl,
    cameraName: validToken(source.cameraName) ?? DEFAULT_CAMERA_NAME,
  };
}

export interface ResolveAutoplayInput {
  stored?: unknown;
  savedViewerUrl?: unknown;
  statusCameraPlayer?: unknown;
  playerInput?: unknown;
}

/**
 * Resolve builder defaults: stored non-secret settings win per field;
 * otherwise the viewer base comes from the saved viewer URL (or the
 * default) and the camera name from `/v1/status` `camera_player`,
 * then the header player input, then `CameraBot`.
 */
export function resolveAutoplaySettings(input: ResolveAutoplayInput = {}): AutoplaySettings {
  const stored =
    input.stored && typeof input.stored === "object" && !Array.isArray(input.stored)
      ? (input.stored as Record<string, unknown>)
      : {};
  return normalizeAutoplaySettings({
    viewerBase: validToken(stored.viewerBase) ? stored.viewerBase : viewerBaseFromUrl(input.savedViewerUrl),
    serverAddress: validToken(stored.serverAddress) ?? DEFAULT_SERVER_ADDRESS,
    relayUrl: validToken(stored.relayUrl) ? stored.relayUrl : DEFAULT_RELAY_URL,
    cameraName:
      validToken(stored.cameraName) ??
      validToken(input.statusCameraPlayer) ??
      validToken(input.playerInput) ??
      DEFAULT_CAMERA_NAME,
  });
}

/** Stored autoplay settings, or null when nothing was ever saved. */
export function loadStoredAutoplaySettings(
  storage: StorageLike,
  key: string = AUTOPLAY_SETTINGS_KEY,
): AutoplaySettings | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return normalizeAutoplaySettings(parsed);
  } catch {
    return null;
  }
}

/** Complete settings: stored values when present, documented defaults otherwise. */
export function loadAutoplaySettings(
  storage: StorageLike,
  key: string = AUTOPLAY_SETTINGS_KEY,
): AutoplaySettings {
  return loadStoredAutoplaySettings(storage, key) ?? { ...DEFAULT_AUTOPLAY_SETTINGS };
}

/**
 * Persist autoplay settings only. The stored object is rebuilt field
 * by field — any other property on `settings` (e.g. a stray token)
 * never reaches storage. Returns false when storage throws.
 */
export function saveAutoplaySettings(
  storage: StorageLike,
  settings: Partial<AutoplaySettings>,
  key: string = AUTOPLAY_SETTINGS_KEY,
): boolean {
  try {
    const normalized = normalizeAutoplaySettings(settings);
    const stored: AutoplaySettings = {
      viewerBase: normalized.viewerBase,
      serverAddress: normalized.serverAddress,
      relayUrl: normalized.relayUrl,
      cameraName: normalized.cameraName,
    };
    storage.setItem(key, JSON.stringify(stored));
    return true;
  } catch {
    return false;
  }
}

/* ---------------- Minecraft render checklist ---------------- */

export type RenderChecklistStatus = "pass" | "fail" | "unknown" | "manual";

export type RenderChecklistId = "server" | "camera" | "viewer" | "resources" | "joined" | "pixels";

export interface RenderChecklistInput {
  serverKnown: boolean;
  serverActive: boolean;
  cameraPlayer: string;
  cameraOnline: boolean;
  viewer: ViewerEmbedState;
  frameLoaded: boolean;
}

export interface RenderChecklistItem {
  id: RenderChecklistId;
  label: string;
  detail: string;
  status: RenderChecklistStatus;
}

/**
 * When can Minecraft actually be seen in the preview? Only when every
 * step passes — and the last steps happen inside the external viewer,
 * which this page cannot inspect cross-origin. Items 1-3 are verified
 * from `/v1/status` + the iframe `load` event; resources and pixels
 * are always manual checks; join is knowable only as "the server
 * player list shows the camera player" (any client looks the same).
 */
export function renderChecklist(input: RenderChecklistInput): RenderChecklistItem[] {
  const cameraName = input.cameraPlayer.trim();
  const cameraLabel = cameraName || "camera player";

  const server: RenderChecklistItem = !input.serverKnown
    ? {
        id: "server",
        label: "Server known / on",
        detail: "Status not read yet — choose Verify or Refresh to read /v1/status.",
        status: "unknown",
      }
    : input.serverActive
      ? {
          id: "server",
          label: "Server known / on",
          detail: "Last /v1/status reported the server active.",
          status: "pass",
        }
      : {
          id: "server",
          label: "Server known / on",
          detail: "Last status reported the server inactive or unreachable.",
          status: "fail",
        };

  const camera: RenderChecklistItem = !input.serverKnown
    ? {
        id: "camera",
        label: "Camera body online",
        detail: "Unknown until status and players are refreshed.",
        status: "unknown",
      }
    : input.cameraOnline
      ? {
          id: "camera",
          label: "Camera body online",
          detail: `${cameraLabel} is in the last player list.`,
          status: "pass",
        }
      : {
          id: "camera",
          label: "Camera body online",
          detail: `${cameraLabel} is not online — it must join the server to be driven.`,
          status: "fail",
        };

  const viewer: RenderChecklistItem =
    input.viewer === "embedded"
      ? input.frameLoaded
        ? {
            id: "viewer",
            label: "Viewer URL saved / embedded",
            detail: "Viewer URL saved, embedded, and its iframe load event fired. “Viewer ready” means load only — not rendered pixels.",
            status: "pass",
          }
        : {
            id: "viewer",
            label: "Viewer URL saved / embedded",
            detail: "Embedded, waiting for the iframe load event. Rendering stays in the external viewer.",
            status: "unknown",
          }
      : input.viewer === "hidden"
        ? {
            id: "viewer",
            label: "Viewer URL saved / embedded",
            detail: "A viewer URL is saved but hidden — choose Show preview to embed it.",
            status: "fail",
          }
        : {
            id: "viewer",
            label: "Viewer URL saved / embedded",
            detail: "No viewer URL saved — build and apply one in Preview setup below.",
            status: "fail",
          };

  const resources: RenderChecklistItem = {
    id: "resources",
    label: "Viewer resources loaded (external)",
    detail:
      "Manual check in the external viewer: wait until resources (local-resources.zip) finished loading. This page cannot inspect the cross-origin viewer.",
    status: "manual",
  };

  const joined: RenderChecklistItem = !input.serverKnown
    ? {
        id: "joined",
        label: "Viewer joined — server shows camera player",
        detail: "Unknown until status is read; then confirm the camera player appears in the player list.",
        status: "unknown",
      }
    : input.cameraOnline
      ? {
          id: "joined",
          label: "Viewer joined — server shows camera player",
          detail: `Server shows ${cameraLabel} online. Confirm that entry is this viewer — native/other clients look identical here.`,
          status: "pass",
        }
      : {
          id: "joined",
          label: "Viewer joined — server shows camera player",
          detail: "Camera player not online yet — the viewer has not joined as it, or it disconnected.",
          status: "fail",
        };

  const pixels: RenderChecklistItem = {
    id: "pixels",
    label: "Minecraft pixels visible (external viewer)",
    detail:
      "Manual check: look at the external viewer itself. Minecraft appears there only after resources load and the player joins; this cockpit cannot see cross-origin pixels.",
    status: "manual",
  };

  return [server, camera, viewer, resources, joined, pixels];
}

/* ---------------- troubleshooting (Help Center accordion data) ---------------- */

export interface TroubleshootingItem {
  id: string;
  title: string;
  body: string;
}

export const HELP_TROUBLESHOOTING: readonly TroubleshootingItem[] = [
  {
    id: "blank-black",
    title: "Viewer blank or black",
    body: "Try “Open in new tab” to rule out framing. For embedded one-thread previews use a no-threads build; threaded builds need cross-origin isolation from both hosts. The builder sends env=HORIZON_COSMETICS=0 automatically (one-thread cosmetics crash fix). Hardware GPU WebGPU is strongly recommended.",
  },
  {
    id: "resources-stuck",
    title: "Resources stuck loading",
    body: "Confirm local-resources.zip is served by the viewer host and the relay is running, then reload with Verify. The builder URL requests resources=local-resources.zip; the cockpit cannot watch that download cross-origin.",
  },
  {
    id: "no-chunks",
    title: "Viewer joins but no chunks or mobs",
    body: "Wait for terrain to stream in, then teleport the camera body and set view-center/chunk-area around the subject. Check the pose is above ground and the viewer render distance covers the scene — the builder defaults to --render-distance 2 for embeds; raise it manually once the preview works.",
  },
  {
    id: "no-camera-body",
    title: "Server active but no camera body",
    body: "The viewer must join with the exact camera_player name. This page cannot start the server or join for you — fix the name in Preview setup, and keep pause-when-empty-seconds=0 so an empty server does not pause.",
  },
  {
    id: "timelapse-black",
    title: "Timelapse running but video black",
    body: "The mod moves the body and sets the tick rate only; it renders nothing. Start recording in the viewer/browser (studio record, OBS, or MediaRecorder) while the timelapse runs, and stop the timelapse last.",
  },
  {
    id: "performance",
    title: "Performance / GPU & SwiftShader",
    body: "Use hardware GPU WebGPU — software SwiftShader may join but often loses the WebGPU device and stalls meshing. On this VM, Chrome needed --enable-unsafe-webgpu --enable-features=Vulkan,UseSkiaRenderer --ignore-gpu-blocklist (NVIDIA Turing). Lower render distance/resolution for checks.",
  },
];
