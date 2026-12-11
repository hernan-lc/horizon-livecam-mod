import { computed, onScopeDispose, ref, shallowRef } from "vue";
import { t, type MessageKey, type Translate } from "../i18n";
import type { MessageParams } from "../i18n/error";
import { downloadBlob } from "../lib/downloadBlob";
import { MAX_PROJECT_BYTES, moveItem, type Keyframe, type StorageLike } from "../lib/panelLogic";
import { inspectSequenceStatus, playShots, type SequenceIssue, type SequencePlayer, type Shot } from "../lib/shotSequence";
import {
  blankShot, DEFAULT_SHOT_DURATION_MS, displayShotName, formatProject, loadStudioProject, MAX_PROJECT_UNDO, MAX_STUDIO_SHOTS, parseShotBackup,
  playbackShot, projectId as makeId, sameKeyframes, shotDraft, shotName, STUDIO_PROJECT_FILE, STUDIO_PROJECT_KEY,
  type ShotDraft, type ShotSource, type StudioProject, type StudioShot,
} from "../lib/studioProject";

export type SequencePlaybackShot = Shot & { id: string; index: number; keyframes: readonly Keyframe[]; autoNumber?: number };
type PlaybackIssue = SequenceIssue | "invalidDraft";
export type SequencePlayResult =
  | { status: "finished" }
  | { status: "stopped"; shotId?: string }
  | { status: "failed"; issue: PlaybackIssue; shotId?: string };
interface SequencePlayOptions {
  startAt?: string;
  settleMs?: number;
  onShot?(shot: SequencePlaybackShot): void;
  beforeShot?(shot: SequencePlaybackShot, signal: AbortSignal): void | Promise<void>;
  afterShot?(shot: SequencePlaybackShot): void | Promise<void>;
}

interface SequenceDependencies {
  storage: StorageLike;
  isPersistent?: boolean;
  transport: Omit<SequencePlayer, "signal" | "onShot" | "beforeShot" | "afterShot" | "playerOverride" | "settleMs">;
  mutatingPath(): boolean;
  player(): string;
  notify(key: MessageKey, values?: MessageParams): void;
  onSelection(): void;
}

export function useShotSequence(io: SequenceDependencies) {
  const defaultName = (number: number) => t("sequence.defaultName", { number });
  const label = (shot: Pick<StudioShot, "name" | "autoNumber">, translate: Translate = t) =>
    displayShotName(shot, number => translate("sequence.defaultName", { number }));
  const initial = loadStudioProject(io.storage, defaultName);
  const project = shallowRef(initial.project);
  const projectId = initial.project.id;
  let lastStored = initial.stored;
  const blockedSave = ref(initial.recovery || io.isPersistent === false);
  const storageIssue = ref(blockedSave.value);
  const history = shallowRef<readonly StudioProject[]>([]);
  const copiedShot = shallowRef<ShotSource>();
  const active = shallowRef<SequencePlaybackShot>();
  const running = ref(false);
  const stopping = ref(false);
  // Keep localized display text out of persisted project state. Callers that
  // already read .name still see a useful name; custom names are never translated.
  const shots = computed(() => project.value.shots.map(shot => {
    const name = label(shot);
    return name === shot.name ? shot : { ...shot, name };
  }));
  const selectedId = computed(() => project.value.selectedId);
  const selected = computed(() => shots.value.find(shot => shot.id === selectedId.value));
  const editingLocked = computed(() => running.value || io.mutatingPath());
  const canUndo = computed(() => history.value.length > 0 && !editingLocked.value);
  const playable = computed(() => shots.value.map((shot, index): SequencePlaybackShot | null => {
    const path = playbackShot(shot);
    return path ? { ...path, id: shot.id, index, keyframes: shot.keyframes, autoNumber: shot.autoNumber } : null;
  }));
  let controller: AbortController | undefined;
  let disposed = false;

  function persist(): void {
    if (blockedSave.value) return;
    try {
      // Refuse to silently overwrite a different tab's edits.
      if (io.storage.getItem(STUDIO_PROJECT_KEY) !== lastStored) {
        blockedSave.value = true;
        storageIssue.value = true;
        return;
      }
      const encoded = formatProject(project.value);
      if (new TextEncoder().encode(encoded).length > MAX_PROJECT_BYTES) throw new Error("Project is too large");
      if (encoded !== lastStored) io.storage.setItem(STUDIO_PROJECT_KEY, encoded);
      lastStored = encoded;
      storageIssue.value = false;
    } catch { storageIssue.value = true; }
  }

  function setProject(next: StudioProject, recordHistory: boolean): void {
    if (recordHistory) history.value = [...history.value.slice(-(MAX_PROJECT_UNDO - 1)), project.value];
    project.value = next;
    persist();
  }

  function select(id: string): void {
    if (editingLocked.value || id === selectedId.value || !shots.value.some(shot => shot.id === id)) return;
    setProject({ ...project.value, selectedId: id }, false);
    io.onSelection();
  }

  function newBlankShot(existing: readonly StudioShot[] = project.value.shots): StudioShot {
    let number = existing.length + 1;
    while (existing.some(shot => shot.autoNumber === number || label(shot) === defaultName(number))) number++;
    return blankShot(defaultName(number), makeId(), number);
  }

  function addBlank(): boolean {
    if (editingLocked.value || shots.value.length >= MAX_STUDIO_SHOTS) return false;
    const next = newBlankShot();
    setProject({ ...project.value, shots: [...project.value.shots, next], selectedId: next.id }, true);
    io.onSelection();
    return true;
  }

  function edit(draft: ShotDraft): boolean {
    if (editingLocked.value) return false;
    try {
      const updated = shotDraft(draft);
      const previous = project.value.shots.find(shot => shot.id === selectedId.value);
      if (previous) {
        if (previous.duration === updated.duration && sameKeyframes(previous.keyframes, updated.keyframes)) return false;
        setProject({ ...project.value, shots: project.value.shots.map(shot => shot.id === previous.id ? { ...shot, ...updated } : shot) }, true);
      } else {
        const next = { ...newBlankShot(), ...updated };
        setProject({ ...project.value, shots: [next], selectedId: next.id }, true);
      }
      return true;
    } catch {
      io.notify("sequence.invalidDraft");
      return false;
    }
  }

  function rename(id: string, value: string): boolean {
    if (editingLocked.value) return false;
    const shot = shots.value.find(shot => shot.id === id);
    const name = shotName(value);
    if (!shot || !name || shot.name === name) return false;
    setProject({
      ...project.value,
      shots: project.value.shots.map(shot => shot.id === id ? { ...shot, name, autoNumber: undefined } : shot),
    }, true);
    return true;
  }

  function moveTo(id: string, target: number): boolean {
    if (editingLocked.value || !Number.isInteger(target)) return false;
    const index = shots.value.findIndex(shot => shot.id === id);
    if (index < 0 || target === index || target < 0 || target >= shots.value.length) return false;
    setProject({ ...project.value, shots: moveItem(project.value.shots, index, target - index) }, true);
    io.notify("sequence.moved", { position: target + 1 });
    return true;
  }

  function move(id: string, direction: -1 | 1): void {
    const index = shots.value.findIndex(shot => shot.id === id);
    if (index >= 0) moveTo(id, index + direction);
  }

  function copy(id: string): boolean {
    if (editingLocked.value) return false;
    const shot = project.value.shots.find(shot => shot.id === id);
    if (!shot) return false;
    copiedShot.value = { name: shot.name, autoNumber: shot.autoNumber, ...shotDraft(shot) };
    io.notify("sequence.copied");
    return true;
  }

  function paste(afterId?: string): string | null {
    const snapshot = copiedShot.value;
    if (!snapshot || editingLocked.value || shots.value.length >= MAX_STUDIO_SHOTS) return null;
    const index = shots.value.findIndex(shot => shot.id === afterId);
    const insertion = index >= 0 ? index + 1 : shots.value.length;
    const base = snapshot.autoNumber === undefined
      ? blankShot(snapshot.name, makeId()) : newBlankShot();
    const shot = { ...base, ...shotDraft(snapshot) };
    const next = [...project.value.shots];
    next.splice(insertion, 0, shot);
    setProject({ ...project.value, shots: next, selectedId: shot.id }, true);
    io.onSelection();
    io.notify("sequence.pasted");
    return shot.id;
  }

  function remove(id: string): void {
    if (editingLocked.value) return;
    const index = shots.value.findIndex(shot => shot.id === id);
    if (index < 0) return;
    const next = project.value.shots.filter(shot => shot.id !== id);
    const nextSelection = id === selectedId.value ? next[Math.min(index, next.length - 1)]?.id ?? null : selectedId.value;
    const selectionChanged = nextSelection !== selectedId.value;
    setProject({ ...project.value, shots: next, selectedId: nextSelection }, true);
    if (selectionChanged) io.onSelection();
  }

  function undo(): void {
    const previous = history.value.at(-1);
    if (editingLocked.value || !previous) return;
    const before = selected.value;
    history.value = history.value.slice(0, -1);
    setProject(previous, false);
    if (selected.value !== before) io.onSelection();
  }

  function importBackups(files: readonly { name: string; text: string }[]): boolean {
    if (!files.length || editingLocked.value) return false;
    try {
      const restored: readonly ShotSource[] = files.flatMap(({ name, text }) => parseShotBackup(name, text));
      if (!restored.length) throw new Error("No imported shots");
      if (shots.value.length + restored.length > MAX_STUDIO_SHOTS) {
        io.notify("sequence.max", { count: MAX_STUDIO_SHOTS });
        return false;
      }
      const fresh: StudioShot[] = [];
      for (const { name, duration, keyframes, autoNumber } of restored) {
        if (!name || autoNumber !== undefined) {
          fresh.push({ ...newBlankShot([...project.value.shots, ...fresh]), duration, keyframes });
        } else {
          fresh.push({ name, duration, keyframes, id: makeId() });
        }
      }
      const nextSelection = selectedId.value ?? fresh[0]!.id;
      const selectionChanged = nextSelection !== selectedId.value;
      setProject({ ...project.value, shots: [...project.value.shots, ...fresh], selectedId: nextSelection }, true);
      if (selectionChanged) io.onSelection();
      return true;
    } catch {
      io.notify("sequence.invalidProject");
      return false;
    }
  }

  function download(): void {
    downloadBlob(new Blob([formatProject(project.value)], { type: "application/json" }), STUDIO_PROJECT_FILE);
  }

  function startIndex(id?: string): number {
    return id === undefined ? 0 : shots.value.findIndex(shot => shot.id === id);
  }

  function canStartAt(id?: string): boolean {
    const index = startIndex(id);
    return index >= 0 && index < shots.value.length && playable.value.slice(index).every(shot => shot !== null);
  }

  async function preflight(): Promise<SequenceIssue | null> {
    if (editingLocked.value) return "busy";
    try {
      const player = io.player();
      const status = await io.transport.status();
      const inspected = inspectSequenceStatus(status, player);
      if (status) io.transport.onStatus(status);
      return editingLocked.value ? "busy" : "issue" in inspected ? inspected.issue : null;
    } catch { return "failed"; }
  }

  async function play(options: SequencePlayOptions = {}): Promise<SequencePlayResult> {
    if (editingLocked.value) return { status: "failed", issue: "busy" };
    const index = startIndex(options.startAt);
    if (!canStartAt(options.startAt)) {
      const draftIndex = index >= 0 ? playable.value.findIndex((shot, shotIndex) => shotIndex >= index && shot === null) : -1;
      const invalid = draftIndex < 0 ? undefined : shots.value[draftIndex];
      if (invalid) select(invalid.id);
      io.notify("sequence.invalidDraft");
      return { status: "failed", issue: "invalidDraft", shotId: invalid?.id };
    }
    const plan = playable.value.slice(index) as SequencePlaybackShot[];
    const run = new AbortController();
    let shotId: string | undefined = plan[0]?.id;
    running.value = true;
    controller = run;
    let outcome: SequencePlayResult;
    try {
      const issue = await playShots(plan, {
        ...io.transport,
        playerOverride: io.player(),
        signal: run.signal,
        settleMs: options.settleMs,
        onShot(pathIndex) {
          const shot = plan[pathIndex]!;
          active.value = shot;
          shotId = shot.id;
          io.notify("sequence.playing", translate => ({ shot: label(shot, translate) }));
          options.onShot?.(shot);
        },
        beforeShot(pathIndex, _shot, signal) { return options.beforeShot?.(plan[pathIndex]!, signal); },
        afterShot(pathIndex) { return options.afterShot?.(plan[pathIndex]!); },
      });
      outcome = issue ? { status: "failed", issue, shotId } :
        run.signal.aborted ? { status: "stopped", shotId } : { status: "finished" };
    } catch {
      outcome = { status: "failed", issue: "failed", shotId };
    } finally {
      controller = undefined;
      active.value = undefined;
      stopping.value = false;
      running.value = false;
    }
    if (!disposed) {
      if (outcome.status !== "finished" && outcome.shotId) select(outcome.shotId);
      io.notify(outcome.status === "failed" ? `sequence.${outcome.issue}` : `sequence.${outcome.status}`);
    }
    return outcome;
  }

  function stop(): void {
    if (!controller || stopping.value) return;
    stopping.value = true;
    controller.abort();
  }

  // Persist the ID even for an empty project (recordings are keyed by it).
  persist();
  onScopeDispose(() => { disposed = true; stop(); });
  return {
    projectId, shots, selectedId, selected, label, running, stopping, current: active, editingLocked,
    canUndo, storageIssue, canPlay: computed(() => canStartAt()), canStartAt, preflight,
    addBlank, edit, rename, select, undo, importBackups, move, moveTo, remove, download, play, stop,
    copy, paste, canPaste: computed(() => Boolean(copiedShot.value) && !editingLocked.value && shots.value.length < MAX_STUDIO_SHOTS),
    keyframes: computed(() => selected.value?.keyframes ?? []),
    duration: computed(() => selected.value?.duration ?? DEFAULT_SHOT_DURATION_MS),
  };
}
