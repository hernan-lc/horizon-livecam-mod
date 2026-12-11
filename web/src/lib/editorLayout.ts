import type { MessageKey } from "../i18n";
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
export const LEFT_RAIL_DEFAULT = 226;
export const RIGHT_RAIL_MIN = 240;
export const RIGHT_RAIL_MAX = 560;
export const RIGHT_RAIL_DEFAULT = 282;
export const TIMELINE_MIN = 156;
export const TIMELINE_MAX = 420;
export const TIMELINE_DEFAULT = 214;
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

/** Responsive shell modes. `square` is the intermediate/tablet mode,
 * intentionally including near-1:1 viewport aspect ratios even when the
 * pixel width would otherwise look desktop-sized. */
export type ViewportMode = "compact" | "square" | "wide";

export const COMPACT_WIDTH_MAX = 767;
export const WIDE_WIDTH_MIN = 1280;
export const PORTRAIT_RATIO_MAX = 0.85;
export const SQUARE_RATIO_MAX = 1.45;

/** Classify a viewport into the cockpit's three layout modes. Width alone
 * is not enough: a 1000×1000 editor window is closer to a tablet/square
 * workspace than to a wide three-column video editor. Invalid inputs fall
 * back to the least-surprising compact mode. */
export function viewportModeForSize(width: unknown, height: unknown): ViewportMode {
  const w = typeof width === "number" ? width : Number(width);
  const h = typeof height === "number" ? height : Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return "compact";
  const ratio = w / h;
  if (w <= COMPACT_WIDTH_MAX || ratio < PORTRAIT_RATIO_MAX) return "compact";
  if (w < WIDE_WIDTH_MIN || ratio <= SQUARE_RATIO_MAX) return "square";
  return "wide";
}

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

export function isCameraOnline(players: unknown, cameraPlayer: unknown): boolean {
  const name = typeof cameraPlayer === "string" ? cameraPlayer.trim() : "";
  if (!name || !Array.isArray(players)) return false;
  return players.some((p) => {
    if (!p || typeof p !== "object") return false;
    const n = (p as Record<string, unknown>).name;
    return typeof n === "string" && n.trim() === name;
  });
}

/* ---------------- optional guide (driver.js steps) ---------------- */

export interface GuideStepInfo {
  /** CSS selector the tour highlights. */
  element: string;
  title: MessageKey;
  description: MessageKey;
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
    title: "guide.general.preview.title",
    description: "guide.general.preview.note",
    side: "bottom",
  },
  {
    element: "#transport-bar",
    title: "guide.general.transport.title",
    description: "guide.general.transport.note",
    side: "top",
  },
  {
    element: "#editor-timeline",
    title: "guide.general.timeline.title",
    description: "guide.general.timeline.note",
    side: "bottom",
  },
  {
    element: "#library-rail",
    title: "guide.general.library.title",
    description: "guide.general.library.note",
    side: "right",
  },
  {
    element: "#inspector-rail",
    title: "guide.general.inspector.title",
    description: "guide.general.inspector.note",
    side: "left",
  },
  {
    element: "#connection-open",
    title: "guide.general.connection.title",
    description: "guide.general.connection.note",
    side: "bottom",
  },
  {
    element: "#viewer-settings",
    title: "guide.general.viewer.title",
    description: "guide.general.viewer.note",
    side: "top",
  },
];

/** Guide targets that currently resolve to an element in the document. */
export function guideStepsPresent(select: (selector: string) => boolean): GuideStepInfo[] {
  return GUIDE_STEPS.filter((step) => select(step.element));
}

/* ---------------- named guide tours (Help Center) ---------------- */

export type GuideTourId = "general" | "render-setup" | "camera-path" | "timelapse" | "layout";

export interface GuideTour {
  id: GuideTourId;
  label: MessageKey;
  description: MessageKey;
  steps: readonly GuideStepInfo[];
}

export const GUIDE_TOUR_IDS: readonly GuideTourId[] = [
  "general",
  "render-setup",
  "camera-path",
  "timelapse",
  "layout",
];

/**
 * Named tours launchable from the Help Center (the header Guide button
 * launches `general`, i.e. `GUIDE_STEPS`). Pure data: every step
 * targets a stable `#id` already in the DOM; missing/hidden targets
 * are filtered out by `guideStepsForTour` before driver.js runs.
 */
export const GUIDE_TOURS: Record<GuideTourId, GuideTour> = {
  general: {
    id: "general",
    label: "guide.tour.general.label",
    description: "guide.tour.general.note",
    steps: GUIDE_STEPS,
  },
  "render-setup": {
    id: "render-setup",
    label: "guide.tour.setup.label",
    description: "guide.tour.setup.note",
    steps: [
      {
        element: "#connection-open",
        title: "guide.setup.connection.title",
        description: "guide.setup.connection.note",
        side: "bottom",
      },
      {
        element: "#preview-stage",
        title: "guide.setup.status.title",
        description: "guide.setup.status.note",
        side: "bottom",
      },
      {
        element: "#preview-verify",
        title: "guide.setup.refresh.title",
        description: "guide.setup.refresh.note",
        side: "bottom",
      },
      {
        element: "#viewer-settings",
        title: "guide.setup.viewer.title",
        description: "guide.setup.viewer.note",
        side: "top",
      },
      {
        element: "#help-open",
        title: "guide.setup.help.title",
        description: "guide.setup.help.note",
        side: "bottom",
      },
    ],
  },
  "camera-path": {
    id: "camera-path",
    label: "guide.tour.path.label",
    description: "guide.tour.path.note",
    steps: [
      {
        element: "#x",
        title: "guide.path.pose.title",
        description: "guide.path.pose.note",
        side: "left",
      },
      {
        element: "#teleport",
        title: "guide.path.apply.title",
        description: "guide.path.apply.note",
        side: "top",
      },
      {
        element: "#path-add-current",
        title: "guide.path.add.title",
        description: "guide.path.add.note",
        side: "top",
      },
      {
        element: "#editor-timeline",
        title: "guide.path.timeline.title",
        description: "guide.path.timeline.note",
        side: "bottom",
      },
      {
        element: "#path-duration",
        title: "guide.path.duration.title",
        description: "guide.path.duration.note",
        side: "bottom",
      },
      {
        element: "#path-send",
        title: "guide.path.transport.title",
        description: "guide.path.transport.note",
        side: "top",
      },
    ],
  },
  timelapse: {
    id: "timelapse",
    label: "guide.tour.timelapse.label",
    description: "guide.tour.timelapse.note",
    steps: [
      {
        element: "#section-advanced-server-toggle",
        title: "guide.timelapse.rate.title",
        description: "guide.timelapse.rate.note",
        side: "left",
      },
      {
        element: "#section-studio-timelapse-toggle",
        title: "guide.timelapse.start.title",
        description: "guide.timelapse.start.note",
        side: "top",
      },
      {
        element: "#section-studio-timelapse-toggle",
        title: "guide.timelapse.stop.title",
        description: "guide.timelapse.stop.note",
        side: "top",
      },
      {
        element: "#preview-stage",
        title: "guide.timelapse.record.title",
        description: "guide.timelapse.record.note",
        side: "bottom",
      },
    ],
  },
  layout: {
    id: "layout",
    label: "guide.tour.layout.label",
    description: "guide.tour.layout.note",
    steps: [
      {
        element: "#library-rail",
        title: "guide.layout.library.title",
        description: "guide.layout.library.note",
        side: "right",
      },
      {
        element: "#resize-left-rail",
        title: "guide.layout.resize.title",
        description: "guide.layout.resize.note",
        side: "right",
      },
      {
        element: "#inspector-rail",
        title: "guide.layout.inspector.title",
        description: "guide.layout.inspector.note",
        side: "left",
      },
      {
        element: "#resize-timeline",
        title: "guide.layout.timeline.title",
        description: "guide.layout.timeline.note",
        side: "bottom",
      },
      {
        element: "#section-advanced-server-toggle",
        title: "guide.layout.sections.title",
        description: "guide.layout.sections.note",
        side: "left",
      },
    ],
  },
};

/** Ordered tour catalogue for the Help Center launch buttons. */
export const GUIDE_TOUR_LIST: readonly GuideTour[] = GUIDE_TOUR_IDS.map((id) => GUIDE_TOURS[id]);

/**
 * Steps for one tour that currently resolve to an element. Unknown
 * tour ids (untrusted callers) safely fall back to the general tour.
 */
export function guideStepsForTour(
  tourId: GuideTourId,
  select: (selector: string) => boolean,
): GuideStepInfo[] {
  const tour = GUIDE_TOURS[tourId] ?? GUIDE_TOURS.general;
  return tour.steps.filter((step) => select(step.element));
}
