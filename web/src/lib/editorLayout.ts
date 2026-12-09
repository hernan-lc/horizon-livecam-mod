/**
 * Pure editor-layout helpers: collapsible sections, rail collapse,
 * desktop pane widths, and the preview verification-strip state.
 * Framework-free so Bun tests exercise exactly what the Vue UI runs.
 *
 * Security invariant: layout state is the ONLY new thing persisted
 * here, and it is non-secret by construction — `saveLayout` builds the
 * stored object field by field from known keys, so a stray `token`
 * property on the runtime object can never reach localStorage. The
 * bearer token stays in page memory only (see `panelLogic.ts`).
 */

import { isBlank, type StorageLike } from "./panelLogic.ts";

export const LAYOUT_KEY = "livecam.layout.v1";

export const LEFT_RAIL_MIN = 180;
export const LEFT_RAIL_MAX = 520;
export const LEFT_RAIL_DEFAULT = 290;
export const RIGHT_RAIL_MIN = 240;
export const RIGHT_RAIL_MAX = 560;
export const RIGHT_RAIL_DEFAULT = 330;
export const TIMELINE_MIN = 96;
export const TIMELINE_MAX = 420;
export const TIMELINE_DEFAULT = 190;
/** Collapsed rails shrink to an icon strip instead of disappearing. */
export const RAIL_COLLAPSED_WIDTH = 44;
/** Keyboard resize step for the splitter handles (Shift = x3). */
export const RESIZE_KEY_STEP = 16;

/** Sections collapsed by default: noisy/advanced only. Core manual and
 * automatic controls (and the live players/bookmarks) start expanded. */
export const DEFAULT_COLLAPSED_SECTIONS: Readonly<Record<string, boolean>> = {
  "advanced-server": true,
  "share-export": true,
};

export interface EditorLayout {
  leftWidth: number;
  rightWidth: number;
  timelineHeight: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  collapsedSections: Record<string, boolean>;
}

export const DEFAULT_LAYOUT: EditorLayout = {
  leftWidth: LEFT_RAIL_DEFAULT,
  rightWidth: RIGHT_RAIL_DEFAULT,
  timelineHeight: TIMELINE_DEFAULT,
  leftCollapsed: false,
  rightCollapsed: false,
  collapsedSections: { ...DEFAULT_COLLAPSED_SECTIONS },
};

export type PaneId = "left" | "right" | "timeline";

const PANE_BOUNDS: Record<PaneId, { min: number; max: number; fallback: number }> = {
  left: { min: LEFT_RAIL_MIN, max: LEFT_RAIL_MAX, fallback: LEFT_RAIL_DEFAULT },
  right: { min: RIGHT_RAIL_MIN, max: RIGHT_RAIL_MAX, fallback: RIGHT_RAIL_DEFAULT },
  timeline: { min: TIMELINE_MIN, max: TIMELINE_MAX, fallback: TIMELINE_DEFAULT },
};

/** Clamp one pane size to its bounds; non-finite input falls back. */
export function clampPaneSize(pane: PaneId, value: unknown): number {
  const { min, max, fallback } = PANE_BOUNDS[pane];
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** New size after a pointer/keyboard delta from a drag start. */
export function paneSizeFromDelta(pane: PaneId, startSize: unknown, delta: unknown): number {
  const start = typeof startSize === "number" && Number.isFinite(startSize) ? startSize : PANE_BOUNDS[pane].fallback;
  const d = typeof delta === "number" && Number.isFinite(delta) ? delta : 0;
  return clampPaneSize(pane, start + d);
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeCollapsedSections(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = { ...DEFAULT_COLLAPSED_SECTIONS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    // Section ids are short kebab-case tokens; anything else is dropped
    // so corrupt/hostile storage cannot grow unbounded junk keys.
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(key)) continue;
    if (typeof value === "boolean") out[key] = value;
  }
  return out;
}

/** Merge untrusted stored data over the defaults, clamping every size. */
export function normalizeLayout(raw: unknown): EditorLayout {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    leftWidth: clampPaneSize("left", source.leftWidth),
    rightWidth: clampPaneSize("right", source.rightWidth),
    timelineHeight: clampPaneSize("timeline", source.timelineHeight),
    leftCollapsed: asBoolean(source.leftCollapsed, DEFAULT_LAYOUT.leftCollapsed),
    rightCollapsed: asBoolean(source.rightCollapsed, DEFAULT_LAYOUT.rightCollapsed),
    collapsedSections: normalizeCollapsedSections(source.collapsedSections),
  };
}

/** Effective grid-column width for a rail (collapsed strip wins). */
export function railColumnWidth(layout: EditorLayout, side: "left" | "right"): number {
  if (side === "left") return layout.leftCollapsed ? RAIL_COLLAPSED_WIDTH : layout.leftWidth;
  return layout.rightCollapsed ? RAIL_COLLAPSED_WIDTH : layout.rightWidth;
}

/** Whether a section starts (or currently is) collapsed. Stored state
 * wins; the section's own default applies only when nothing stored. */
export function isSectionCollapsed(
  layout: EditorLayout,
  sectionId: string,
  defaultCollapsed = false,
): boolean {
  const stored = layout.collapsedSections[sectionId];
  return typeof stored === "boolean" ? stored : defaultCollapsed;
}

export function withSectionCollapsed(layout: EditorLayout, sectionId: string, collapsed: boolean): EditorLayout {
  return {
    ...layout,
    collapsedSections: { ...layout.collapsedSections, [sectionId]: collapsed },
  };
}

export function loadLayout(storage: StorageLike, key: string = LAYOUT_KEY): EditorLayout {
  try {
    const raw = storage.getItem(key);
    if (!raw) return normalizeLayout(null);
    return normalizeLayout(JSON.parse(raw) as unknown);
  } catch {
    return normalizeLayout(null);
  }
}

/**
 * Persist layout only. The stored object is rebuilt field by field —
 * any other property on `layout` (e.g. a stray token) never reaches
 * storage. Returns false when storage throws.
 */
export function saveLayout(storage: StorageLike, layout: EditorLayout, key: string = LAYOUT_KEY): boolean {
  try {
    const normalized = normalizeLayout(layout);
    storage.setItem(key, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

/* ---------------- preview verification strip ---------------- */

export type ViewerEmbedState = "embedded" | "hidden" | "no-url";

export function viewerEmbedState(viewerUrl: unknown, viewerVisible: unknown): ViewerEmbedState {
  if (isBlank(viewerUrl)) return "no-url";
  return viewerVisible ? "embedded" : "hidden";
}

export interface VerificationInput {
  serverKnown: boolean;
  serverActive: boolean;
  cameraPlayer: string;
  cameraOnline: boolean;
  viewer: ViewerEmbedState;
  frameLoaded: boolean;
}

export interface VerificationChip {
  id: "server" | "camera" | "viewer";
  label: string;
  title: string;
  tone: "ok" | "warn" | "muted";
}

/** True when a player with `cameraPlayer` appears in the player list. */
export function isCameraOnline(players: unknown, cameraPlayer: unknown): boolean {
  const name = typeof cameraPlayer === "string" ? cameraPlayer.trim() : "";
  if (!name || !Array.isArray(players)) return false;
  return players.some((p) => {
    if (!p || typeof p !== "object") return false;
    const n = (p as Record<string, unknown>).name;
    return typeof n === "string" && n.trim() === name;
  });
}

/**
 * Compact chips for the preview verification strip: server status,
 * camera-body presence, viewer embed state. The server chip is a
 * verification indicator only — this page cannot power the server on
 * (the mod runs inside the server); Refresh re-reads `/v1/status`.
 * Video rendering stays in the external viewer, never claimed here.
 */
export function verificationChips(input: VerificationInput): VerificationChip[] {
  const server: VerificationChip = !input.serverKnown
    ? {
        id: "server",
        label: "Server —",
        title: "No status yet. Choose Verify to read /v1/status. This page cannot power the server on or off.",
        tone: "muted",
      }
    : input.serverActive
      ? {
          id: "server",
          label: "Server on",
          title: "Last /v1/status reported the server active. Verify re-reads it; the mod server cannot be powered from inside itself.",
          tone: "ok",
        }
      : {
          id: "server",
          label: "Server off",
          title: "Last /v1/status reported the server inactive (or unreachable). Verify re-reads it.",
          tone: "warn",
        };

  const cameraName = input.cameraPlayer.trim();
  const camera: VerificationChip = !input.serverKnown
    ? {
        id: "camera",
        label: "Camera —",
        title: "Camera-body presence is unknown until status and players are refreshed.",
        tone: "muted",
      }
    : input.cameraOnline
      ? {
          id: "camera",
          label: cameraName ? `Camera · ${cameraName}` : "Camera on",
          title: `Camera body ${cameraName || "player"} is online in the last player list.`,
          tone: "ok",
        }
      : {
          id: "camera",
          label: cameraName ? `Camera · ${cameraName} off` : "Camera off",
          title: `Camera body ${cameraName || "(server default)"} was not in the last player list — it must join the server to be driven.`,
          tone: "warn",
        };

  const viewer: VerificationChip =
    input.viewer === "embedded"
      ? {
          id: "viewer",
          label: input.frameLoaded ? "Viewer ready" : "Viewer loading",
          title: input.frameLoaded
            ? "Viewer iframe fired its load event. Rendering is in that external Horizon Web/native viewer — pixels are not inspectable cross-origin from this page."
            : "Viewer iframe is embedded but its load event has not fired yet. Rendering is external (Horizon Web/native).",
          tone: input.frameLoaded ? "ok" : "muted",
        }
      : input.viewer === "hidden"
        ? {
            id: "viewer",
            label: "Viewer hidden",
            title: "A viewer URL is saved but the embedded preview is hidden. Choose Show to embed it again.",
            tone: "muted",
          }
        : {
            id: "viewer",
            label: "No viewer URL",
            title: "No viewer URL saved. Rendering is external: paste the Horizon Web/native viewer URL below, or open it in a new tab beside this editor.",
            tone: "warn",
          };

  return [server, camera, viewer];
}

/* ---------------- optional guide (driver.js steps) ---------------- */

export interface GuideStepInfo {
  /** CSS selector the tour highlights. */
  element: string;
  title: string;
  description: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
}

/**
 * Short tour steps for the bundled driver.js guide. Targets are stable
 * header/rail/section elements that stay in the DOM even when a rail
 * or section is collapsed. Descriptions stay one short sentence each:
 * details live in tooltips, not in the normal UI.
 */
export const GUIDE_STEPS: readonly GuideStepInfo[] = [
  {
    element: "#preview-stage",
    title: "Preview",
    description: "External viewer renders the video. The chips verify server, camera body, and viewer embed.",
    side: "bottom",
  },
  {
    element: "#transport-bar",
    title: "Transport",
    description: "Teleport, play the path, stop, add a key, timelapse, and verify — all on the server.",
    side: "top",
  },
  {
    element: "#editor-timeline",
    title: "Timeline",
    description: "Camera keys in playback order. Two or more keys make a playable path; drag the top edge to resize.",
    side: "bottom",
  },
  {
    element: "#library-rail",
    title: "Scene library",
    description: "Live players and saved bookmarks. Collapse or resize this rail from its edge.",
    side: "right",
  },
  {
    element: "#inspector-rail",
    title: "Inspector",
    description: "Manual pose on top, automatic path & timelapse below it. Advanced server controls start collapsed.",
    side: "left",
  },
  {
    element: "#token",
    title: "Token & player",
    description: "Token is session-only — never stored or exported. Player defaults to the server camera.",
    side: "bottom",
  },
  {
    element: "#viewer-url",
    title: "Viewer URL",
    description: "Optional saved viewer URL for the embedded preview; this page never renders video itself.",
    side: "top",
  },
];

/** Guide targets that currently resolve to an element in the document. */
export function guideStepsPresent(select: (selector: string) => boolean): GuideStepInfo[] {
  return GUIDE_STEPS.filter((step) => select(step.element));
}
