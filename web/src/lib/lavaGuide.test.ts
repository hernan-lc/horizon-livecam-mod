import { expect, test } from "bun:test";
import { translator } from "../i18n";
import { LAVA_GUIDE_FRAME, LAVA_GUIDE_STEPS, lavaGuideStep } from "./lavaGuide";

test("the illustrated frame has ten unique obsidian blocks and leaves a two-by-three opening", () => {
  const blocks = new Set(LAVA_GUIDE_FRAME.map(([x, y]) => `${x},${y}`));
  expect(blocks.size).toBe(10);
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 4; x++) {
      const edgeX = x === 0 || x === 3, edgeY = y === 0 || y === 4;
      expect(blocks.has(`${x},${y}`)).toBe(edgeX !== edgeY);
    }
  }
});

test("the offline reconstruction has bounded steps and localized actions and checks", () => {
  expect(lavaGuideStep(-1)).toBe(LAVA_GUIDE_STEPS[0]!);
  expect(lavaGuideStep(Number.NaN)).toBe(LAVA_GUIDE_STEPS[0]!);
  expect(lavaGuideStep(100).scene).toBe("portal");
  for (const entry of LAVA_GUIDE_STEPS) {
    for (const key of [entry.title, entry.detail, entry.action, entry.result]) {
      expect(translator("es")(key).length).toBeGreaterThan(3);
      expect(translator("es")(key)).not.toBe(translator("en")(key));
    }
  }
});
