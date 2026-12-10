export const WORLD_PRESETS = {
  time: ["dawn", "day", "sunset", "night"],
  weather: ["clear", "rain", "thunder"],
  daylight: ["freeze_daylight", "unfreeze_daylight"],
} as const;
export const CAMERA_MODES = ["camera_spectator", "camera_adventure", "camera_survival", "camera_creative"] as const;
export const CAMERA_SPECTATOR = CAMERA_MODES[0];
export const CAMERA_HOTBAR = "camera_hotbar";
export const HOTBAR_SLOTS = [1,2,3,4,5,6,7,8,9] as const;
export type HotbarSlot = (typeof HOTBAR_SLOTS)[number];
type WorldPreset = (typeof WORLD_PRESETS)[keyof typeof WORLD_PRESETS][number];
export type MinecraftPreset = WorldPreset | (typeof CAMERA_MODES)[number] | typeof CAMERA_HOTBAR;
export type MinecraftAction = { action: Exclude<MinecraftPreset, typeof CAMERA_HOTBAR> } | { action: typeof CAMERA_HOTBAR; slot: HotbarSlot };
export function isCameraPreset(preset: MinecraftPreset): boolean { return preset.startsWith("camera_"); }
export type MinecraftGrants = { world: boolean; camera_player: boolean };

export function canRunPreset(preset: MinecraftPreset, grants: MinecraftGrants): boolean {
  return isCameraPreset(preset) ? grants.camera_player : grants.world;
}
