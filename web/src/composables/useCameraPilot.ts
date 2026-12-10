import { onScopeDispose, ref } from "vue";
import {
  advanceCamera, SEND_INTERVAL_MS, type CameraPose, type CameraPoseState, type Direction, type FlightPace,
} from "../lib/cameraPilot";

interface Dependencies {
  read(): Promise<CameraPoseState>;
  move(next: CameraPose): Promise<CameraPoseState>;
  aim(target: [number, number, number]): Promise<CameraPoseState>;
}
export type PilotIssue = "busy" | "camera" | "offline" | "unsupported" | "failed" | "rate";
export class PilotError extends Error {
  constructor(readonly issue: PilotIssue) { super(issue); }
}

export function useCameraPilot(api: Dependencies) {
  const enabled = ref(false);
  const loading = ref(false);
  const aiming = ref(false);
  const confirmed = ref<CameraPoseState | null>(null);
  const issue = ref<PilotIssue>();
  const pace = ref<FlightPace>("normal");
  const pressed = new Map<string, Direction>();
  let delta = { x: 0, y: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let inFlight = false;

  function release(): void {
    pressed.clear();
    delta = { x: 0, y: 0 };
  }
  function stop(reason?: PilotIssue): void {
    ++generation;
    clearTimeout(timer);
    release();
    loading.value = false;
    aiming.value = false;
    enabled.value = false;
    issue.value = reason;
  }
  function active(): boolean { return pressed.size > 0 || delta.x !== 0 || delta.y !== 0; }
  function schedule(): void {
    if (timer !== undefined || inFlight || !enabled.value || !active()) return;
    const run = generation;
    timer = setTimeout(() => {
      timer = undefined;
      if (run === generation) void tick(run);
    }, SEND_INTERVAL_MS);
  }
  async function tick(run: number): Promise<void> {
    if (!confirmed.value || !active() || !enabled.value || inFlight) return;
    const drag = delta;
    delta = { x: 0, y: 0 };
    const directions = new Set(pressed.values());
    const current = confirmed.value;
    const next = advanceCamera(current.pose, directions, pace.value, SEND_INTERVAL_MS / 1000, drag);
    if (Object.keys(next).every(key => next[key as keyof CameraPose] === current.pose[key as keyof CameraPose])) { schedule(); return; }
    inFlight = true;
    try {
      const accepted = await api.move(next);
      if (run !== generation) return;
      if (accepted.player !== current.player) { stop("camera"); return; }
      confirmed.value = accepted;
    } catch (error) {
      if (run === generation && (!(error instanceof PilotError) || error.issue !== "rate")) {
        stop(error instanceof PilotError ? error.issue : "failed");
      }
    } finally {
      inFlight = false;
      schedule();
    }
  }
  async function update(request: () => Promise<CameraPoseState>): Promise<boolean> {
    if (!enabled.value || inFlight || !confirmed.value) return false;
    release();
    const run = generation;
    const player = confirmed.value.player;
    inFlight = true;
    aiming.value = true;
    try {
      const state = await request();
      if (run !== generation) return false;
      if (state.player !== player) { stop("camera"); return false; }
      confirmed.value = state;
      issue.value = undefined;
      return true;
    } catch (error) {
      if (run === generation) issue.value = error instanceof PilotError ? error.issue : "failed";
      return false;
    } finally {
      inFlight = false;
      if (run === generation) aiming.value = false;
      schedule();
    }
  }
  async function start(): Promise<void> {
    if (enabled.value || loading.value || inFlight) return;
    const run = ++generation;
    loading.value = true;
    issue.value = undefined;
    confirmed.value = null;
    try {
      const state = await api.read();
      if (run !== generation) return;
      if (state.blocked) { stop("busy"); return; }
      confirmed.value = state;
      enabled.value = true;
    } catch (error) {
      if (run === generation) stop(error instanceof PilotError ? error.issue : "failed");
    } finally {
      if (run === generation) loading.value = false;
    }
  }
  async function saveConfirmed(save: (state: CameraPoseState) => void): Promise<boolean> {
    if (!enabled.value || inFlight || !confirmed.value) return false;
    release();
    const run = generation;
    const player = confirmed.value.player;
    inFlight = true;
    try {
      const state = await api.read();
      if (run !== generation) return false;
      if (state.player !== player || state.blocked) { stop(state.blocked ? "busy" : "camera"); return false; }
      confirmed.value = state;
      save(state);
      return true;
    } catch (error) {
      if (run === generation) stop(error instanceof PilotError ? error.issue : "failed");
      return false;
    } finally {
      inFlight = false;
      schedule();
    }
  }

  function hold(id: string, direction: Direction): void {
    if (!enabled.value) return;
    pressed.set(id, direction);
    schedule();
  }
  function unhold(id: string): void { pressed.delete(id); }
  function releaseKeyboard(): void {
    for (const id of pressed.keys()) if (!id.startsWith("pointer-")) pressed.delete(id);
    delta = { x: 0, y: 0 };
  }
  function look(x: number, y: number): void {
    if (!enabled.value) return;
    delta = { x: delta.x + x, y: delta.y + y };
    schedule();
  }
  onScopeDispose(() => stop());
  return { enabled, loading, aiming, confirmed, issue, pace, hold, unhold, look,
    aim: (target: [number, number, number]) => update(() => api.aim(target)),
    setPose: (pose: CameraPose) => update(() => api.move(pose)),
    release, releaseKeyboard, saveConfirmed, start, stop };
}
