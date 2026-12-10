import { MAX_COORD_Y, validatePose } from "./panelLogic";

export type CameraPose = { x: number; y: number; z: number; yaw: number; pitch: number };
export type CameraPoseState = { player: string; pose: CameraPose; blocked?: "path" | "timelapse" | null };
export type Direction = "forward" | "back" | "left" | "right" | "up" | "down";
export const FLIGHT_PACES = { fine: 1, normal: 4, fast: 12 } as const;
export type FlightPace = keyof typeof FLIGHT_PACES;
export const SEND_INTERVAL_MS = 80;
// Match the pilot route's Minecraft world-coordinate limit.
export const PILOT_MAX_HORIZONTAL = 30_000_000;
export const MAX_TRAVEL_DELTA_SECONDS = 0.12;
const LOOK_DEGREES_PER_PIXEL = 0.24;
const MAX_LOOK_PER_UPDATE = 24;
const MAX_PITCH = 90;
const HALF_TURN = 180;
const FULL_TURN = HALF_TURN * 2;
const DEGREES_TO_RADIANS = Math.PI / HALF_TURN;

export const PILOT_KEYS: Readonly<Record<string, Direction>> = {
  KeyW: "forward", ArrowUp: "forward",
  KeyS: "back", ArrowDown: "back",
  KeyA: "left", ArrowLeft: "left",
  KeyD: "right", ArrowRight: "right",
  Space: "up", KeyQ: "down",
};

const clamp = (n: number, limit: number) => Math.max(-limit, Math.min(limit, n));
export function normalizeYaw(yaw: number): number {
  return ((yaw + HALF_TURN) % FULL_TURN + FULL_TURN) % FULL_TURN - HALF_TURN;
}

export function advanceCamera(
  current: CameraPose,
  directions: ReadonlySet<Direction>,
  pace: FlightPace,
  seconds: number,
  drag = { x: 0, y: 0 },
): CameraPose {
  const yaw = normalizeYaw(current.yaw + clamp(drag.x * LOOK_DEGREES_PER_PIXEL, MAX_LOOK_PER_UPDATE));
  const pitch = clamp(current.pitch + clamp(drag.y * LOOK_DEGREES_PER_PIXEL, MAX_LOOK_PER_UPDATE), MAX_PITCH);
  const forward = Number(directions.has("forward")) - Number(directions.has("back"));
  const right = Number(directions.has("right")) - Number(directions.has("left"));
  const up = Number(directions.has("up")) - Number(directions.has("down"));
  const angle = yaw * DEGREES_TO_RADIANS;
  const scale = FLIGHT_PACES[pace] * Math.max(0, Math.min(MAX_TRAVEL_DELTA_SECONDS, seconds)) /
    Math.max(1, Math.hypot(forward, right, up));
  // Minecraft yaw zero faces +Z, +90 faces −X. Strafe right at yaw zero is −X.
  return {
    x: clamp(current.x + (-forward * Math.sin(angle) - right * Math.cos(angle)) * scale, PILOT_MAX_HORIZONTAL),
    y: clamp(current.y + up * scale, MAX_COORD_Y),
    z: clamp(current.z + (forward * Math.cos(angle) - right * Math.sin(angle)) * scale, PILOT_MAX_HORIZONTAL),
    yaw, pitch,
  };
}

export function parseCameraPose(raw: unknown): CameraPose | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (!["x", "y", "z", "yaw", "pitch"].every(field => typeof p[field] === "number" && Number.isFinite(p[field]))) return null;
  try {
    const pose = validatePose(p);
    return { ...pose, yaw: normalizeYaw(pose.yaw!), pitch: pose.pitch! };
  } catch { return null; }
}
