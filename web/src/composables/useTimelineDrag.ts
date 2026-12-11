import { onMounted, onScopeDispose, readonly, shallowRef } from "vue";
import { DRAG_ACTIVATION_PX, pointerDropTarget } from "../lib/timelineEditing";

export type TimelineLane = "shots" | "keys";

type DragOptions = {
  locked(): boolean;
  items(lane: TimelineLane): readonly HTMLElement[];
  surface(lane: TimelineLane): HTMLElement | null;
  commit(lane: TimelineLane, from: number, to: number): boolean;
};

interface Gesture {
  lane: TimelineLane;
  from: number;
  to: number;
  pointerId: number;
  x: number;
  y: number;
  active: boolean;
  source: HTMLElement;
}

const EDGE_SCROLL_PX = 32;
const MAX_SCROLL_STEP_PX = 18;

export function useTimelineDrag({ locked, items, surface, commit }: DragOptions) {
  const state = shallowRef<Gesture>();
  let frame = 0;
  let clickSuppressed = false;
  let latest = { x: 0, y: 0 };
  let capture: HTMLElement | undefined;
  let clearClick: ReturnType<typeof setTimeout> | undefined;

  function start(event: PointerEvent, lane: TimelineLane, index: number): void {
    if (locked() || state.value || !event.isPrimary || event.button !== 0 || items(lane).length < 2) return;
    const source = event.currentTarget as HTMLElement;
    if (!source) return;
    clickSuppressed = false;
    latest = { x: event.clientX, y: event.clientY };
    state.value = { lane, from: index, to: index, pointerId: event.pointerId,
      x: latest.x, y: latest.y, active: false, source };
  }

  function currentTarget(gesture: Gesture, target: HTMLElement): number {
    const centers = items(gesture.lane).map(element => {
      const rect = element.getBoundingClientRect();
      return rect.left + rect.width / 2;
    });
    return pointerDropTarget(latest.x, latest.y, target.getBoundingClientRect(), centers);
  }

  function step(): void {
    frame = 0;
    const gesture = state.value;
    if (!gesture?.active) return;
    const lane = surface(gesture.lane);
    if (!lane || locked()) { finish(); return; }
    const rect = lane.getBoundingClientRect();
    const valid = currentTarget(gesture, lane);
    if (valid !== gesture.to) state.value = { ...gesture, to: valid };
    if (valid < 0 || lane.scrollWidth <= lane.clientWidth) return;
    const roomLeft = latest.x - rect.left;
    const roomRight = rect.right - latest.x;
    const pixels = Math.max(1, Math.round(MAX_SCROLL_STEP_PX * (1 - Math.max(0, Math.min(roomLeft, roomRight)) / EDGE_SCROLL_PX)));
    const delta = roomLeft < EDGE_SCROLL_PX ? -pixels : roomRight < EDGE_SCROLL_PX ? pixels : 0;
    if (delta) {
      const previous = lane.scrollLeft;
      lane.scrollLeft += delta;
      if (previous !== lane.scrollLeft) frame = requestAnimationFrame(step);
    }
  }

  function move(event: PointerEvent): void {
    const gesture = state.value;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    if (locked()) { finish(); return; }
    latest = { x: event.clientX, y: event.clientY };
    if (!gesture.active) {
      if (Math.max(Math.abs(latest.x - gesture.x), Math.abs(latest.y - gesture.y)) < DRAG_ACTIVATION_PX) return;
      // Vertical gestures on touch scroll the page. Do not convert them
      // into shot moves, even if the browser sends one last pointermove.
      if (event.pointerType === "touch" && Math.abs(latest.y - gesture.y) > Math.abs(latest.x - gesture.x)) { finish(); return; }
      clickSuppressed = true;
      state.value = { ...gesture, active: true };
      try {
        gesture.source.setPointerCapture(event.pointerId);
        capture = gesture.source;
      } catch { /* window handlers still track active pointer moves */ }
    }
    if (event.cancelable) event.preventDefault();
    if (!frame) frame = requestAnimationFrame(step);
  }

  function finish(event?: PointerEvent, apply = false): void {
    const gesture = state.value;
    if (!gesture || (event && event.pointerId !== gesture.pointerId)) return;
    state.value = undefined;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    if (capture?.hasPointerCapture(gesture.pointerId)) capture.releasePointerCapture(gesture.pointerId);
    capture = undefined;
    if (gesture.active) {
      // The browser's synthesized click comes after pointerup; suppress it
      // without blocking the next intentional pointer or keyboard activation.
      clearTimeout(clearClick);
      clearClick = setTimeout(() => { clickSuppressed = false; }, 0);
      if (event && apply && !locked()) {
        latest = { x: event.clientX, y: event.clientY };
        const lane = surface(gesture.lane);
        const to = lane ? currentTarget(gesture, lane) : -1;
        if (to >= 0 && to !== gesture.from) commit(gesture.lane, gesture.from, to);
      }
    }
  }

  const up = (event: PointerEvent) => finish(event, true);
  const cancel = (event?: PointerEvent) => finish(event);
  function lostCapture(event: PointerEvent): void {
    // Touch initially captures on the hit-tested inner span. Transferring
    // capture to its button emits an expected, bubbling lost event on
    // that span. Only cancellation of the button's own capture ends drag.
    if (event.target === event.currentTarget) finish(event);
  }
  const blur = () => finish();
  const hidden = () => { if (document.hidden) finish(); };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !state.value?.active) return;
    event.preventDefault();
    event.stopPropagation();
    finish();
  };

  function allowClick(event: MouseEvent): boolean {
    return !clickSuppressed || event.detail === 0;
  }

  onMounted(() => {
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", escape, true);
    document.addEventListener("visibilitychange", hidden);
  });
  onScopeDispose(() => {
    if (typeof window === "undefined") return;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("blur", blur);
    window.removeEventListener("keydown", escape, true);
    document.removeEventListener("visibilitychange", hidden);
    finish();
    clearTimeout(clearClick);
  });

  return { state: readonly(state), start, cancel, lostCapture, allowClick };
}
