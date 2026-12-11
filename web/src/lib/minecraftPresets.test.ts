import { expect, test } from "bun:test";
import { CAMERA_SPECTATOR, WORLD_PRESETS, canRunPreset } from "./minecraftPresets";

test("spectator and world presets never imply each other's permissions", () => {
  for (const preset of Object.values(WORLD_PRESETS).flat()) {
    expect(canRunPreset(preset, {world:false,camera_player:true})).toBe(false);
    expect(canRunPreset(preset, {world:true,camera_player:false})).toBe(true);
  }
  expect(canRunPreset(CAMERA_SPECTATOR, {world:true,camera_player:false})).toBe(false);
  expect(canRunPreset(CAMERA_SPECTATOR, {world:false,camera_player:true})).toBe(true);
});
