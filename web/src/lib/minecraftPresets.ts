export const WORLD_PRESETS = {
  time: ["dawn", "day", "sunset", "night"],
  weather: ["clear", "rain", "thunder"],
  daylight: ["freeze_daylight", "unfreeze_daylight"],
} as const;
export const CAMERA_SPECTATOR = "camera_spectator";
type WorldPreset = (typeof WORLD_PRESETS)[keyof typeof WORLD_PRESETS][number];
export type MinecraftPreset = WorldPreset | typeof CAMERA_SPECTATOR;
export type MinecraftGrants = { world: boolean; camera_player: boolean };

export function canRunPreset(preset: MinecraftPreset, grants: MinecraftGrants): boolean {
  return preset === CAMERA_SPECTATOR ? grants.camera_player : grants.world;
}
