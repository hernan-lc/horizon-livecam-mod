import { parseDurationMs } from "./panelLogic.ts";

export function timelineDuration(raw: unknown): number | null {
  try { return parseDurationMs(raw); } catch { return null; }
}

export function timecode(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  const minutes = Math.floor(total / 60_000);
  const seconds = Math.floor(total / 1000) % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(total % 1000).padStart(3, "0")}`;
}

/** The server divides its nominal duration evenly across N−1 segments. */
export function keyFraction(index: number, count: number): number {
  if (count < 2) return 0;
  return Math.max(0, Math.min(1, index / (count - 1)));
}

export function serverProgress(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : null;
}

export function wallTimeEstimate(durationMs: number, tickRate: unknown): number | null {
  if (typeof tickRate !== "number" || !Number.isFinite(tickRate) || tickRate <= 0) return null;
  return Math.max(1, Math.ceil(durationMs / 50)) * 1000 / tickRate;
}

export function rulerTicks(duration: number, divisions: number): Array<{ fraction: number; label: string }> {
  return Array.from({ length: divisions + 1 }, (_, i) => ({
    fraction: i / divisions,
    label: timecode(duration * i / divisions),
  }));
}
