import { formatProject, type StudioProject } from "./studioProject";

export const sphericalAvailable = typeof location !== "undefined" && location.origin === "http://127.0.0.1:8766";
export type SphericalJob = {
  id: string;
  state: "running" | "done" | "failed" | "cancelled";
  frames: number;
  total: number;
  error?: string;
};

const endpoint = "/render/360";
function jobUrl(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid render ID");
  return endpoint + "/" + id;
}

async function send(url: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  const key = new URLSearchParams(location.hash.slice(1)).get("render");
  if (key) headers.set("X-LiveCam-Render", key);
  const res = await fetch(url, { ...init, headers, redirect: "error", cache: "no-store" });
  if (!res.ok) throw new Error((await res.json())?.error || "Render unavailable");
  return res;
}

export async function capturePanorama(width: number) {
  return (await send(endpoint + "/still?width=" + width, { method: "POST" })).blob();
}

async function request<T = SphericalJob>(url: string, init?: RequestInit): Promise<T> {
  return (await send(url, init)).json();
}

export function startSpherical(project: StudioProject | null, width: number, fps: number, durationMs?: number, replay = false) {
  return request(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ project: project ? JSON.parse(formatProject(project)) : null, width, fps, durationMs, replay }),
  });
}

export const getSpherical = (id: string) => request(jobUrl(id));
export const latestSpherical = () => request<SphericalJob | null>(endpoint);
export const cancelSpherical = (id: string) => request(jobUrl(id), { method: "DELETE" });
export const sphericalDownload = (id: string) => jobUrl(id) + "/video";
export const sphericalPreview = (id: string) => jobUrl(id) + "/preview";
