import type { CameraPath } from "./world_path";
/** Only this small, relative scene description goes to the browser. */
export type Point = [number, number, number];
export interface Camera {
  yaw: number;
  pitch: number;
  fov: number;
  panX: number;
  panY: number;
}
export interface View extends Camera {
  name: string;
  minPitch: number;
  target: Point;
  distance: number;
}
export interface WorldScene {
  path?: CameraPath;
  title: string;
  publisher: string;
  contact: string;
  size: Point;
  local: boolean;
  materials: number;
  quads: number;
  water: number;
  views: View[];
  initial: number;
}

export function cameraOverride(scene: WorldScene, query: URLSearchParams) {
  const integer = query.get("index");
  if (!integer || !/^\d+$/.test(integer)) return;
  const index = Number(integer);
  const view = scene.views[index];
  if (!view) return;
  const camera: Camera = { yaw: view.yaw, pitch: view.pitch, fov: view.fov, panX: 0, panY: 0 };
  for (const [key, min, max] of [
    ["yaw",-360,360], ["pitch",view.minPitch,83], ["fov",6,82], ["panX",-2,2], ["panY",-2,2],
  ] as const) {
    const raw = query.get(key);
    if (!raw && (key === "panX" || key === "panY")) continue;
    if (!raw || !Number.isFinite(Number(raw)) || Number(raw) < min || Number(raw) > max) return;
    camera[key] = Number(raw);
  }
  return { index, camera };
}
