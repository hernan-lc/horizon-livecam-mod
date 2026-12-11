/** Pure geometry/ordering and keyboard rules shared by the two visual lanes. */
export interface DragBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const DRAG_ACTIVATION_PX = 7;
const DROP_GUTTER_PX = 12;

/** Drop onto the nearest item in this lane (the dragged item takes that slot). */
export function pointerDropTarget(x: number, y: number, lane: DragBox, itemCenters: readonly number[]): number {
  if (x < lane.left - DROP_GUTTER_PX || x > lane.right + DROP_GUTTER_PX ||
      y < lane.top - DROP_GUTTER_PX || y > lane.bottom + DROP_GUTTER_PX) return -1;
  let nearest = -1;
  let distance = Infinity;
  for (const [index, center] of itemCenters.entries()) {
    const next = Math.abs(center - x);
    if (next < distance) { nearest = index; distance = next; }
  }
  return nearest;
}

/** Keep a selected object selected when a different item passes it. */
export function selectionAfterMove(selection: number, from: number, to: number): number {
  if (selection === from) return to;
  if (from < to && from < selection && selection <= to) return selection - 1;
  if (from > to && to <= selection && selection < from) return selection + 1;
  return selection;
}

export type TimelineShortcut = "copy" | "paste" | "earlier" | "later" | "previous" | "next" | "first" | "last";

type TimelineKey = Pick<KeyboardEvent, "key" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "repeat" | "isComposing">;
/** Scope to a lane item and reject modified arrows unrelated to the editor. */
export function timelineShortcut(event: TimelineKey): TimelineShortcut | null {
  if (event.isComposing || event.shiftKey || (event.ctrlKey && event.metaKey)) return null;
  if (event.ctrlKey || event.metaKey) {
    if (event.altKey || event.repeat) return null;
    if (event.key.toLowerCase() === "c") return "copy";
    if (event.key.toLowerCase() === "v") return "paste";
    return null;
  }
  if (event.key === "ArrowLeft") return event.altKey ? "earlier" : "previous";
  if (event.key === "ArrowRight") return event.altKey ? "later" : "next";
  if (!event.altKey && event.key === "Home") return "first";
  if (!event.altKey && event.key === "End") return "last";
  return null;
}
