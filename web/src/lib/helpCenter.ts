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

import { translator, type MessageKey, type Translate } from "../i18n";
import { StudioInputError } from "../i18n/error";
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
    throw new StudioInputError("viewer base URL must be a valid http(s) URL", { key: "help.viewerInvalid" });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new StudioInputError("viewer base URL must be a valid http(s) URL", { key: "help.viewerInvalid" });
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
    throw new StudioInputError("relay URL must be a valid ws(s) URL", { key: "help.relayInvalid" });
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new StudioInputError("relay URL must be a valid ws(s) URL", { key: "help.relayInvalid" });
  }
  return url.href;
}

function tokenForBuild(raw: unknown, fallback: string, label: string, field: MessageKey): string {
  const text = trimStr(raw);
  if (!text) return fallback;
  if (/\s/.test(text)) throw new StudioInputError(`${label} must not contain spaces`, { key: "validation.noSpaces", values: t => ({ field: t(field) }) });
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
  const server = tokenForBuild(input.serverAddress, DEFAULT_SERVER_ADDRESS, "server address", "help.serverAddress");
  const relay = relayForBuild(input.relayUrl);
  const camera = tokenForBuild(input.cameraName, DEFAULT_CAMERA_NAME, "camera name", "help.camera");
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
const CHECKLIST_LABELS: Record<RenderChecklistId, MessageKey> = {
  server: "check.server", camera: "check.camera", viewer: "check.viewer",
  resources: "check.resources", joined: "check.joined", pixels: "check.pixels",
};
const english = translator("en");
export function renderChecklist(input: RenderChecklistInput, t: Translate = english): RenderChecklistItem[] {
  const name = input.cameraPlayer.trim() || t("workspace.cameraPlayer");
  const item = (id: RenderChecklistId, status: RenderChecklistStatus, detail: MessageKey): RenderChecklistItem => ({
    id, status, label: t(CHECKLIST_LABELS[id]), detail: t(detail, { name }),
  });
  return [
    !input.serverKnown ? item("server", "unknown", "check.serverUnknown")
      : input.serverActive ? item("server", "pass", "check.serverActive") : item("server", "fail", "check.serverIdle"),
    !input.serverKnown ? item("camera", "unknown", "check.cameraUnknown")
      : input.cameraOnline ? item("camera", "pass", "check.cameraOnline") : item("camera", "fail", "check.cameraOffline"),
    input.viewer === "embedded"
      ? input.frameLoaded ? item("viewer", "pass", "check.frameLoaded") : item("viewer", "unknown", "check.frameLoading")
      : input.viewer === "hidden" ? item("viewer", "fail", "check.frameHidden") : item("viewer", "fail", "check.frameMissing"),
    item("resources", "manual", "check.resourcesDetail"),
    !input.serverKnown ? item("joined", "unknown", "check.joinUnknown")
      : input.cameraOnline ? item("joined", "pass", "check.joinOnline") : item("joined", "fail", "check.joinOffline"),
    item("pixels", "manual", "check.pixelsDetail"),
  ];
}

/* ---------------- troubleshooting (Help Center accordion data) ---------------- */

export interface TroubleshootingItem {
  id: string;
  title: string;
  body: string;
}

export function troubleshooting(t: Translate): readonly TroubleshootingItem[] {
  return [
  {
    id: "blank-black",
    title: t("help.problem1Title"),
    body: t("help.problem1Body"),
  },
  {
    id: "resources-stuck",
    title: t("help.problem2Title"),
    body: t("help.problem2Body"),
  },
  {
    id: "no-chunks",
    title: t("help.problem3Title"),
    body: t("help.problem3Body"),
  },
  {
    id: "no-camera-body",
    title: t("help.problem4Title"),
    body: t("help.problem4Body"),
  },
  {
    id: "timelapse-black",
    title: t("help.problem5Title"),
    body: t("help.problem5Body"),
  },
  {
    id: "performance",
    title: t("help.problem6Title"),
    body: t("help.problem6Body"),
  },
  ];
}
