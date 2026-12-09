export type TooltipSide = "top" | "bottom";

export interface TooltipAnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;
const MAX_WIDTH = 288;

export function tooltipStyleForAnchor(
  anchor: TooltipAnchorRect,
  viewportWidth: number,
  side: TooltipSide,
): Record<string, string> {
  const width = Math.max(120, Math.min(MAX_WIDTH, viewportWidth - VIEWPORT_MARGIN * 2));
  const center = anchor.left + anchor.width / 2;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - width - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, center - width / 2), maxLeft);
  const top = side === "bottom" ? anchor.top + anchor.height + ANCHOR_GAP : anchor.top - ANCHOR_GAP;
  return {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    width: `${Math.round(width)}px`,
    transform: side === "top" ? "translateY(-100%)" : "none",
  };
}
