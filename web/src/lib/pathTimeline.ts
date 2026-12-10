import type { Translate } from "../i18n";
import type { StatusJson } from "./api";
import { type Keyframe, parseDurationMs } from "./panelLogic";

export const MS_PER_SECOND = 1000;
export const NOMINAL_TPS = 20;
export const MS_PER_NOMINAL_TICK = MS_PER_SECOND / NOMINAL_TPS;
export const PROGRESS_POLL_WINDOW_MS = 450;

export function displayedProgress(confirmed: number, ageMs: number, durationTicks: number, tickRate: number): number {
  if (!Number.isFinite(ageMs) || !Number.isFinite(durationTicks) || durationTicks <= 0 || !Number.isFinite(tickRate) || tickRate <= 0) return confirmed;
  if (confirmed >= 1) return 1;
  const tickAdvance = Math.min(Math.max(0, ageMs), PROGRESS_POLL_WINDOW_MS) * tickRate / MS_PER_SECOND;
  return Math.min(Math.max(confirmed, 1 - 1 / durationTicks), confirmed + tickAdvance / durationTicks);
}

export const MIN_DURATION_STEP_S = 1 / MS_PER_SECOND;
const SECONDS_PER_MINUTE = 60;
const MIN_LANE_PX = 220;
const LANE_PADDING_PX = 104;
const KEY_GAP_PX = 88;
const DETAIL_ZOOM = 2;

export function timelineDuration(raw: unknown): number | null {
  try { return parseDurationMs(raw); } catch { return null; }
}

export function timecode(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
  const totalSeconds = Math.floor(total / MS_PER_SECOND);
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(total % MS_PER_SECOND).padStart(3, "0")}`;
}

export function labelKeyframe(keyframe: Keyframe, index: number, t: Translate): string {
  return keyframe.name?.trim() || t("timeline.key", { number: index + 1 });
}

/** The server divides its nominal duration evenly across N−1 segments. */
export function keyFraction(index: number, count: number): number {
  if (count < 2) return 0;
  return Math.max(0, Math.min(1, index / (count - 1)));
}

export function serverProgress(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : null;
}

function nominalTicks(durationMs: number): number {
  return Math.max(1, Math.ceil(durationMs / MS_PER_NOMINAL_TICK));
}

export function wallTimeEstimate(durationMs: number, tickRate: unknown): number | null {
  if (typeof tickRate !== "number" || !Number.isFinite(tickRate) || tickRate <= 0) return null;
  return nominalTicks(durationMs) * MS_PER_SECOND / tickRate;
}

export function pathMetrics(durationInput: unknown, status: StatusJson | null) {
  const draft = timelineDuration(durationInput);
  const progress = serverProgress(status?.active_path?.progress);
  const activeTicks = status?.active_path?.duration_ticks;
  const liveDuration = progress !== null && typeof activeTicks === "number" && Number.isFinite(activeTicks) && activeTicks > 0
    ? activeTicks * MS_PER_NOMINAL_TICK
    : null;
  return {
    duration: draft,
    progress,
    // Never draw live timing on a draft with a different nominal length.
    progressOnDraft: draft !== null && activeTicks === nominalTicks(draft) ? progress : null,
    displayDuration: liveDuration ?? draft,
    wallTime: draft === null ? null : wallTimeEstimate(draft, status?.current_tick_rate),
  };
}

export function timelineZoomWidth(count: number, detailed: boolean): number {
  return Math.max(MIN_LANE_PX, (count - 1) * KEY_GAP_PX + LANE_PADDING_PX) * (detailed ? DETAIL_ZOOM : 1);
}

export function rulerTicks(duration: number, divisions: number): Array<{ fraction: number; label: string }> {
  return Array.from({ length: divisions + 1 }, (_, i) => ({
    fraction: i / divisions,
    label: timecode(duration * i / divisions),
  }));
}
