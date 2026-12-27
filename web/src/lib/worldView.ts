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

export function cameraQuery(view?: CameraView) {
  if (!view) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(view)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return "?" + params.toString();
}
