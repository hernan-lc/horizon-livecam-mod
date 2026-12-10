import { computed, onScopeDispose, ref } from "vue";
import type { MessageKey, Values } from "../i18n";
import { downloadBlob } from "../lib/downloadBlob";
import type { StorageLike } from "../lib/panelLogic";
import {
  formatSequence, fromPath, fromScoutJson, MAX_SHOTS, moveShot, parseShotSequence, playShots,
  SHOT_LIST_FILE, SHOTS_KEY, type SequencePlayer, type Shot,
} from "../lib/shotSequence";

interface SequenceDependencies {
  storage: StorageLike;
  transport: Omit<SequencePlayer, "signal" | "onShot" | "playerOverride">;
  draft(): Parameters<typeof fromPath>[1];
  player(): string;
  notify(key: MessageKey, values?: Values): void;
  load(shot: Shot): void;
}

export function useShotSequence(io: SequenceDependencies) {
  let initial: Shot[] = [];
  try { initial = parseShotSequence(io.storage.getItem(SHOTS_KEY) ?? "{}"); } catch { /* no valid saved sequence */ }
  const shots = ref<Shot[]>(initial);
  const active = ref<number | null>(null);
  const running = ref(false);
  const stopping = ref(false);
  const current = computed(() => active.value === null ? undefined : shots.value[active.value]);
  let controller: AbortController | undefined;
  let disposed = false;

  function save(next: Shot[]): void {
    shots.value = next;
    try { io.storage.setItem(SHOTS_KEY, formatSequence(next)); } catch { /* usable for the current session */ }
  }
  function append(shot: Shot): void {
    if (shots.value.length >= MAX_SHOTS) { io.notify("sequence.max", { count: MAX_SHOTS }); return; }
    save([...shots.value, shot]);
  }
  function addDraft(name: string): void {
    if (running.value) return;
    try { append(fromPath(name, io.draft())); } catch { io.notify("sequence.invalidDraft"); }
  }
  function importProject(name: string, text: string): void {
    if (running.value) return;
    try { append(fromScoutJson(name, text)); } catch { io.notify("sequence.invalidProject"); }
  }
  function importSequence(text: string): void {
    if (running.value) return;
    try {
      const incoming = parseShotSequence(text);
      if (!incoming.length) { io.notify("sequence.invalidProject"); return; }
      if (incoming.length + shots.value.length > MAX_SHOTS) { io.notify("sequence.max", { count: MAX_SHOTS }); return; }
      save([...shots.value, ...incoming]);
    } catch { io.notify("sequence.invalidProject"); }
  }
  function move(index: number, direction: -1 | 1): void {
    if (!running.value) save(moveShot(shots.value, index, direction));
  }
  function remove(index: number): void {
    if (!running.value) save(shots.value.filter((_, i) => i !== index));
  }
  function select(index: number): void {
    const shot = shots.value[index];
    if (shot && !running.value) io.load(shot);
  }
  function download(): void {
    downloadBlob(new Blob([formatSequence(shots.value)], { type: "application/json" }), SHOT_LIST_FILE);
  }
  async function play(): Promise<void> {
    if (running.value || !shots.value.length) return;
    running.value = true;
    const run = new AbortController();
    controller = run;
    try {
      const issue = await playShots(shots.value, {
        ...io.transport,
        playerOverride: io.player(),
        signal: run.signal,
        onShot(index, shot) {
          active.value = index;
          io.notify("sequence.playing", { shot: shot.name });
        },
      });
      if (!disposed) io.notify(issue ? `sequence.${issue}` : run.signal.aborted ? "sequence.stopped" : "sequence.finished");
    } catch {
      if (!disposed) io.notify("sequence.failed");
    } finally {
      controller = undefined;
      active.value = null;
      stopping.value = false;
      running.value = false;
    }
  }
  function stop(): void {
    if (!controller || stopping.value) return;
    stopping.value = true;
    controller.abort();
  }
  onScopeDispose(() => { disposed = true; stop(); });
  return { shots, running, stopping, current, addDraft, importProject, importSequence, move, remove, select, download, play, stop };
}
