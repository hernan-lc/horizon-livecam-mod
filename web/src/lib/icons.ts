/**
 * Inline SVG icon paths for the editor cockpit (24x24 viewBox, stroke
 * based, `currentColor`). Kept as pure data — no external icon font or
 * CDN asset — so the strict CSP / offline embedded panel keeps working
 * and Bun tests can assert every icon the UI references exists.
 * Each entry is a list of SVG path `d` strings rendered by IconButton.
 */

export const ICON_NAMES = [
  "play",
  "fullscreen",
  "pilot",
  "minus",
  "stop",
  "record",
  "refresh",
  "undo",
  "teleport",
  "center",
  "plus",
  "zoomIn",
  "zoomOut",
  "diamond",
  "trash",
  "eye",
  "eyeOff",
  "external",
  "chevronLeft",
  "chevronRight",
  "chevronUp",
  "chevronDown",
  "bookmark",
  "user",
  "download",
  "copy",
  "paste",
  "duplicate",
  "upload",
  "save",
  "grid",
  "clock",
  "film",
  "sphere",
  "camera",
  "x",
  "check",
  "layers",
  "edit",
  "gauge",
  "zap",
  "power",
  "help",
  "book",
] as const;

export type IconName = (typeof ICON_NAMES)[number];

const CIRCLE_7 = "M12 12m-7 0a7 7 0 1 0 14 0a7 7 0 1 0-14 0";
const CIRCLE_3 = "M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0";

export const ICON_PATHS: Record<IconName, readonly string[]> = {
  pilot: ["M12 3l8 18-8-4-8 4z", "M12 3v14"],
  minus: ["M5 12h14"],
  fullscreen: ["M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"],
  play: ["M7 4.5v15l13-7.5z"],
  record: [CIRCLE_7, CIRCLE_3],
  stop: ["M6 6h12v12H6z"],
  refresh: ["M20 12a8 8 0 1 1-2.34-5.66", "M20 3v5h-5"],
  undo: ["M3 10h12a5 5 0 0 1 0 10h-2M8 5l-5 5 5 5"],
  teleport: [CIRCLE_7, "M12 2v3M12 19v3M2 12h3M19 12h3", "M12 12h.01"],
  center: [CIRCLE_7, CIRCLE_3, "M12 2v3M12 19v3M2 12h3M19 12h3"],
  zoomIn: ["M10.5 10.5m-6.5 0a6.5 6.5 0 1 0 13 0a6.5 6.5 0 1 0-13 0", "M15.2 15.2L21 21M8 10.5h5m-2.5-2.5v5"],
  zoomOut: ["M10.5 10.5m-6.5 0a6.5 6.5 0 1 0 13 0a6.5 6.5 0 1 0-13 0", "M15.2 15.2L21 21M8 10.5h5"],
  plus: ["M12 5v14M5 12h14"],
  diamond: ["M12 3l8 9-8 9-8-9z"],
  trash: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13", "M10 11v6M14 11v6"],
  eye: ["M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z", CIRCLE_3],
  eyeOff: ["M3 3l18 18", "M10.6 6.1A9.8 9.8 0 0 1 12 5.5c6.5 0 10 6.5 10 6.5a17.6 17.6 0 0 1-3.2 3.9", "M6.6 6.9A16.4 16.4 0 0 0 2 12s3.5 6.5 10 6.5c1.5 0 2.9-.3 4.1-.9"],
  external: ["M14 4h6v6", "M20 4L11 13", "M9 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-4"],
  chevronLeft: ["M14.5 5L8 12l6.5 7"],
  chevronRight: ["M9.5 5L16 12l-6.5 7"],
  chevronUp: ["M5 14.5L12 8l7 6.5"],
  chevronDown: ["M5 9.5L12 16l7-6.5"],
  bookmark: ["M6 3h12v17l-6-4.2L6 20z"],
  user: ["M12 8m-4 0a4 4 0 1 0 8 0a4 4 0 1 0-8 0", "M5 21c1.4-3.6 4-5.5 7-5.5s5.6 1.9 7 5.5"],
  download: ["M12 3v11", "M6 10l6 6 6-6", "M4 21h16"],
  copy: ["M9 9h11v12H9z", "M5 15H4V3h11v1"],
  paste: ["M9 5H5v16h14V5h-4", "M9 3h6v5H9z", "M9 12h6m-6 4h6"],
  duplicate: ["M9 9h11v12H9z", "M5 15H4V3h11v1", "M14.5 12v6m-3-3h6"],
  upload: ["M12 14V3", "M6 9l6-6 6 6", "M4 21h16"],
  save: ["M5 3h11l3 3v15H5z", "M8 3v5h7V3", "M8 21v-7h8v7"],
  grid: ["M4 4h7v7H4z", "M13 4h7v7h-7z", "M4 13h7v7H4z", "M13 13h7v7h-7z"],
  clock: [CIRCLE_7, "M12 7v5l3.5 2"],
  film: ["M4 4h16v16H4z", "M8 4v16M16 4v16", "M4 9h4M4 15h4M16 9h4M16 15h4"],
  sphere: ["M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20", "M12 2c-6 4-6 16 0 20 6-4 6-16 0-20", "M2 12c4 4 16 4 20 0"],
  camera: ["M3 8a1 1 0 0 1 1-1h11v10H4a1 1 0 0 1-1-1z", "M15 10.5l6-3v9l-6-3"],
  x: ["M5 5l14 14M19 5L5 19"],
  check: ["M4 12.5l5 5L20 6.5"],
  layers: ["M12 3l9 4.5-9 4.5-9-4.5z", "M3 12.5l9 4.5 9-4.5", "M3 17.5l9 4.5 9-4.5"],
  edit: ["M4 20l1-4L16.5 4.5a2.12 2.12 0 0 1 3 3L8 19z", "M14.5 6.5l3 3"],
  gauge: ["M4 15a8 8 0 1 1 16 0", "M12 15l4.5-4.5", "M4 19h16"],
  zap: ["M13 2L4.5 13.5H11L10 22l8.5-11.5H12z"],
  power: ["M12 2v10", "M18.36 6.64a9 9 0 1 1-12.73 0"],
  help: [CIRCLE_7, "M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3", "M12 17h.01"],
  book: ["M12 6C10 4.5 7.5 4 5 4v16c2.5 0 5 .5 7 2 2-1.5 4.5-2 7-2V4c-2.5 0-5 .5-7 2z", "M12 6v16"],
};

export function iconPaths(name: IconName): readonly string[] {
  return ICON_PATHS[name];
}

export function isIconName(value: unknown): value is IconName {
  return typeof value === "string" && (ICON_NAMES as readonly string[]).includes(value);
}
