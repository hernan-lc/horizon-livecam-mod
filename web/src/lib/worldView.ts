import { keyFraction, MS_PER_SECOND } from "./pathTimeline";
import { playbackShot, type StudioShot } from "./studioProject";

/** Keep the frame and all download/navigation links inside the local scene route. */
export function worldBase(path?: string) {
  return path && /^\/[a-zA-Z0-9_-]+\/$/.test(path) ? path : "";
}

export type CameraView = {
  index: number;
  yaw: number;
  pitch: number;
  fov: number;
  panX?: number;
  panY?: number;
};

export function cameraView(data: unknown): CameraView | undefined {
  if (!data || typeof data !== "object" || !("type" in data) || data.type !== "world-view") return;
  const { index, yaw, pitch, fov, panX, panY } = data as CameraView & { type: string };
  if (!Number.isSafeInteger(index) || index < 0 || index >= 32 || ![yaw, pitch, fov].every(Number.isFinite)
      || Math.abs(yaw) > 360 || pitch < -24 || pitch > 83 || fov < 6 || fov > 82) return;
  for (const offset of [panX, panY]) {
    if (offset !== undefined && (!Number.isFinite(offset) || Math.abs(offset) > 2)) return;
  }
  return { index, yaw, pitch, fov, panX, panY };
}

export const MAX_PATH_SECONDS = 600;
export type PlaybackState = { t: number; playing: boolean };

export function playbackState(data: unknown): PlaybackState | undefined {
  if (!data || typeof data !== "object" || !("type" in data) || data.type !== "world-playback") return;
  const { t, playing } = data as PlaybackState & { type: string };
  if (!Number.isFinite(t) || t < 0 || t > MAX_PATH_SECONDS || typeof playing !== "boolean") return;
  return { t, playing };
}

export function worldPathId(value: unknown): string | undefined {
  if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)) return value;
}

export function cameraQuery(view?: CameraView, pathId?: string, still = false, playback?: PlaybackState) {
  const params = new URLSearchParams();
  if (still) params.set("still", "1");
  else {
    if (worldPathId(pathId)) params.set("path", pathId!);
    if (playback) {
      params.set("t", String(playback.t));
      params.set("playing", playback.playing ? "1" : "0");
    }
  }
  if (view && (still || (!pathId && !playback))) {
    for (const [key, value] of Object.entries(view)) {
      if (value !== undefined) params.set(key, String(value));
    }
  }
  return params.size ? "?" + params.toString() : "";
}

// Studio stores feet like the server path. Match spherical_render.sampleEye,
// then let the viewer interpolate these exact timestamps at its own refresh rate.
const EYE_HEIGHT = 1.62;
export function worldPath(shot?: StudioShot) {
  const path = shot && playbackShot(shot);
  if (!path || path.durationMs > MAX_PATH_SECONDS * MS_PER_SECOND) return;
  const { points, durationMs } = path;
  return points.map(([x, y, z, yaw, pitch], index) => ({
    t: keyFraction(index, points.length) * durationMs / MS_PER_SECOND,
    x, y: y + EYE_HEIGHT, z, yaw: ((yaw % 360 + 540) % 360) - 180, pitch,
  }));
}
