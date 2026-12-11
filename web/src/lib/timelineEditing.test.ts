import { expect, test } from "bun:test";
import { pointerDropTarget, selectionAfterMove, timelineShortcut } from "./timelineEditing";

test("drop targets resolve nearest lanes and a visual drop outside cancels", () => {
  const lane = { left: 20, right: 360, top: 40, bottom: 78 };
  expect(pointerDropTarget(27, 46, lane, [60, 164, 390])).toBe(0);
  expect(pointerDropTarget(179, 69, lane, [60, 164, 390])).toBe(1);
  expect(pointerDropTarget(352, 75, lane, [60, 164, 390])).toBe(2);
  expect(pointerDropTarget(188, 100, lane, [60, 164, 390])).toBe(-1);
  expect(pointerDropTarget(0, 46, lane, [60, 164, 390])).toBe(-1);
  expect(pointerDropTarget(200, 67, lane, [])).toBe(-1);
});

test("a move across multiple keys preserves selection by content", () => {
  expect(selectionAfterMove(0, 0, 3)).toBe(3);
  expect(selectionAfterMove(1, 0, 3)).toBe(0);
  expect(selectionAfterMove(3, 0, 3)).toBe(2);
  expect(selectionAfterMove(1, 3, 0)).toBe(2);
  expect(selectionAfterMove(1, 2, 3)).toBe(1);
  expect(selectionAfterMove(-1, 2, 3)).toBe(-1);
});

test("keyboard scope honors platform modifiers and leaves browser shortcuts alone", () => {
  const key = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false, isComposing: false };
  expect(timelineShortcut({ ...key, key: "c", ctrlKey: true })).toBe("copy");
  expect(timelineShortcut({ ...key, key: "v", metaKey: true })).toBe("paste");
  expect(timelineShortcut({ ...key, key: "c", ctrlKey: true, shiftKey: true })).toBeNull();
  expect(timelineShortcut({ ...key, key: "v", ctrlKey: true, repeat: true })).toBeNull();
  expect(timelineShortcut({ ...key, key: "v", ctrlKey: true, isComposing: true })).toBeNull();
  expect(timelineShortcut({ ...key, key: "ArrowRight", altKey: true })).toBe("later");
  expect(timelineShortcut({ ...key, key: "ArrowRight", ctrlKey: true })).toBeNull();
  expect(timelineShortcut({ ...key, key: "ArrowRight" })).toBe("next");
});
