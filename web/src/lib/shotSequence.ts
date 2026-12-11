import type { StatusJson } from "./api";
import { MS_PER_SECOND, NOMINAL_TPS } from "./pathTimeline";
import { MAX_PROJECT_BYTES, buildPathBody, moveItem, parseScoutExportImport, type PathBody } from "./panelLogic";

export const MAX_SHOTS = 12;
export const MAX_SHOT_NAME = 64;
export const SHOTS_KEY = "livecam.shots.v1";
export const SHOT_LIST_KIND = "livecam-shot-sequence";
export const SHOT_LIST_VERSION = 1;
export const SHOT_LIST_FILE = "livecam-sequence.json";

const POSITION_EPSILON = 0.15; // match the end position, not a browser timer
const SHOT_POLL_MS = 100;
const MAX_STATUS_ERRORS = 4;
const MIN_STALL_MS = 5_000;
const STALL_TICKS = 20;

export type Shot = Readonly<{ name: string; durationMs: number; points: PathBody["points"] }>;
type Point = PathBody["points"][number];
export type ShotCheck = "pending" | "complete" | "interrupted";
export type SequenceIssue = "failed" | "busy" | "camera" | "interrupted" | "stalled";
export const SEQUENCE_MIN_SETTLE_MS = 100;
export const SEQUENCE_MAX_SETTLE_MS = 2500;

function atPosition(point: Point, actual?: [number, number, number]): boolean {
  return Boolean(actual?.length === 3 && actual.every(Number.isFinite) &&
    Math.hypot(...actual.map((value, index) => value - point[index]!)) <= POSITION_EPSILON);
}

export function inspectSequenceStatus(status: StatusJson | null, playerOverride: string): { player: string } | { issue: SequenceIssue } {
  if (!status?.server_active) return { issue: "failed" };
  if (status.active_path || status.timelapse_player) return { issue: "busy" };
  const player = playerOverride.trim() || status.camera_player;
  return player && status.players?.some(value => value.name === player) ? { player } : { issue: "camera" };
}

export function fromPath(name: string, path: PathBody): Shot {
  const title = name.trim().slice(0, MAX_SHOT_NAME);
  if (!title) throw new Error("A shot name is required");
  return { name: title, durationMs: path.duration_ms, points: path.points.map(point => [...point]) };
}

export function fromScoutJson(name: string, text: string): Shot {
  const project = parseScoutExportImport(text);
  return fromPath(name, buildPathBody(project.keyframes, project.durationMs));
}

function parsePoint(raw: unknown): Point {
  if (!Array.isArray(raw) || raw.length !== 5 || raw.some(value => typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error("Invalid shot pose");
  }
  return raw as Point;
}

export function parseShotSequence(text: string): Shot[] {
  if (new TextEncoder().encode(text).length > MAX_PROJECT_BYTES) throw new Error("Sequence file is too large");
  const data = JSON.parse(text);
  if (data?.kind !== SHOT_LIST_KIND || data.version !== SHOT_LIST_VERSION || !Array.isArray(data.shots) || data.shots.length > MAX_SHOTS) {
    throw new Error("Invalid shot sequence");
  }
  return data.shots.map((shot: { name?: unknown; duration_ms?: unknown; points?: unknown }) => {
    if (typeof shot?.name !== "string" || !Array.isArray(shot.points)) throw new Error("Invalid shot");
    const keyframes = shot.points.map(raw => {
      const [x, y, z, yaw, pitch] = parsePoint(raw);
      return { x, y, z, yaw, pitch };
    });
    return fromPath(shot.name, buildPathBody(keyframes, shot.duration_ms));
  });
}

export function formatSequence(shots: readonly Shot[]): string {
  return JSON.stringify({
    kind: SHOT_LIST_KIND,
    version: SHOT_LIST_VERSION,
    shots: shots.map(shot => ({ name: shot.name, duration_ms: shot.durationMs, points: shot.points })),
  }, null, 2);
}

export const moveShot = (shots: readonly Shot[], index: number, offset: -1 | 1) => moveItem(shots, index, offset);

export function shotStatus(status: StatusJson, expected: {
  player: string; finalPoint: Point; startedTick?: number; wasActive: boolean; previousError?: string | null;
}): ShotCheck {
  if (!status.server_active || status.timelapse_player) return "interrupted";
  const path = status.active_path;
  if (path) {
    if (path.player !== expected.player || (
      expected.startedTick !== undefined && path.started_tick !== undefined && expected.startedTick !== path.started_tick
    )) return "interrupted";
    return "pending";
  }
  const point = status.players?.find(player => player.name === expected.player)?.position;
  if (status.last_error && status.last_error !== expected.previousError) return "interrupted";
  if (atPosition(expected.finalPoint, point)) {
    return "complete";
  }
  return expected.wasActive ? "interrupted" : "pending";
}

export interface SequencePlayer {
  signal: AbortSignal;
  playerOverride: string;
  status(): Promise<StatusJson | null>;
  send(path: PathBody): Promise<{ accepted: boolean; startedTick?: number }>;
  cancel(player: string): Promise<void>;
  onShot(index: number, shot: Shot): void;
  beforeShot?(index: number, shot: Shot, signal: AbortSignal): Promise<void> | void;
  afterShot?(index: number, shot: Shot): Promise<void> | void;
  stage?(point: Point, player: string): Promise<boolean>;
  settleMs?: number;
  onStatus(status: StatusJson): void;
  sleep?(milliseconds: number): Promise<void>;
  now?(): number;
}

/** Serialize camera moves. Next cut requires a fresh server snapshot and endpoint proof. */
export async function playShots(shots: readonly Shot[], io: SequencePlayer): Promise<SequenceIssue | null> {
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  if (!shots.length || io.signal.aborted) return null;
  const initial = await io.status();
  if (io.signal.aborted) return null;
  if (initial) io.onStatus(initial);
  const inspection = inspectSequenceStatus(initial, io.playerOverride);
  if ("issue" in inspection) return inspection.issue;
  const { player } = inspection;
  let previousError = initial?.last_error;
  const settleMs = io.settleMs && Number.isFinite(io.settleMs) && io.settleMs > 0
    ? Math.min(SEQUENCE_MAX_SETTLE_MS, Math.max(SEQUENCE_MIN_SETTLE_MS, io.settleMs)) : 0;
  for (const [index, shot] of shots.entries()) {
    if (io.signal.aborted) return null;
    io.onShot(index, shot);
    if (io.signal.aborted) return null;
    if (settleMs) {
      const origin = shot.points[0]!;
      if (!io.stage || !await io.stage(origin, player)) return io.signal.aborted ? null : "failed";
      await waitForSettle(settleMs, io.signal, io.sleep);
      if (io.signal.aborted) return null;
      const ready = await io.status();
      if (io.signal.aborted) return null;
      if (ready) io.onStatus(ready);
      const checked = inspectSequenceStatus(ready, player);
      if ("issue" in checked) return checked.issue;
      const pose = ready?.players?.find(value => value.name === player);
      if (!atPosition(origin, pose?.position) || (ready?.last_error && ready.last_error !== previousError)) return "interrupted";
    }
    await io.beforeShot?.(index, shot, io.signal);
    if (io.signal.aborted) return null;
    const sent = await io.send({ player, duration_ms: shot.durationMs, points: shot.points });
    if (io.signal.aborted) {
      // The POST may have been in flight when Stop was clicked.
      if (sent.accepted) await io.cancel(player);
      return null;
    }
    if (!sent.accepted) return "failed";

    let wasActive = false;
    let elapsed = -1;
    let errors = 0;
    let lastProgress = now();
    for (;;) {
      await sleep(SHOT_POLL_MS);
      if (io.signal.aborted) { await io.cancel(player); return null; }
      const status = await io.status();
      if (io.signal.aborted) {
        const path = status?.active_path;
        // Don't send a stop against a different operator's replacement path.
        if (!path || (path.player === player && (sent.startedTick === undefined || path.started_tick === undefined || sent.startedTick === path.started_tick))) await io.cancel(player);
        return null;
      }
      if (!status) {
        if (++errors >= MAX_STATUS_ERRORS) { await io.cancel(player); return "failed"; }
        continue;
      }
      errors = 0;
      io.onStatus(status);
      const check = shotStatus(status, { player, finalPoint: shot.points.at(-1)!, startedTick: sent.startedTick, wasActive, previousError });
      if (check === "complete") {
        previousError = status.last_error;
        await io.afterShot?.(index, shot);
        break;
      }
      if (check === "interrupted") return "interrupted";
      const next = status.active_path?.elapsed_ticks;
      if (Number.isFinite(next) && next! > elapsed) {
        lastProgress = now();
        elapsed = next!;
      }
      wasActive ||= Boolean(status.active_path);
      const stallMs = Math.max(MIN_STALL_MS, STALL_TICKS * MS_PER_SECOND / Math.max(1, status.current_tick_rate ?? NOMINAL_TPS));
      if (now() - lastProgress > stallMs) { await io.cancel(player); return "stalled"; }
    }
  }
  return null;
}

function waitForSettle(ms: number, signal: AbortSignal, sleep?: SequencePlayer["sleep"]): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  if (sleep) return sleep(ms);
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}
