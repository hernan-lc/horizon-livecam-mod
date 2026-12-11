import type { MessageKey } from "../i18n";

export const LAVA_GUIDE_FRAME = Object.freeze([
  [1, 0], [2, 0],
  [0, 1], [3, 1],
  [0, 2], [3, 2],
  [0, 3], [3, 3],
  [1, 4], [2, 4],
] as const);

export const LAVA_GUIDE_STEPS = [
  { title: "lava.gear", detail: "lava.gearNote", action: "lava.gearAction", result: "lava.gearResult", scene: "lake" },
  { title: "lava.cool", detail: "lava.coolNote", action: "lava.coolAction", result: "lava.coolResult", scene: "water" },
  { title: "lava.mine", detail: "lava.mineNote", action: "lava.mineAction", result: "lava.mineResult", scene: "mine" },
  { title: "lava.build", detail: "lava.buildNote", action: "lava.buildAction", result: "lava.buildResult", scene: "frame" },
  { title: "lava.light", detail: "lava.lightNote", action: "lava.lightAction", result: "lava.lightResult", scene: "portal" },
] as const satisfies readonly {
  title: MessageKey; detail: MessageKey; action: MessageKey; result: MessageKey;
  scene: "lake" | "water" | "mine" | "frame" | "portal";
}[];

export const LAVA_GUIDE_DELAY_MS = 4_800;

export function lavaGuideStep(index: number) {
  const safe = Number.isInteger(index) ? Math.min(LAVA_GUIDE_STEPS.length - 1, Math.max(0, index)) : 0;
  return LAVA_GUIDE_STEPS[safe]!;
}
