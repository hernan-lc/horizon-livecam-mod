import { MAX_PATH_POINTS, MAX_PROJECT_BYTES, buildPathBody, loadKeyframes, parseScoutExportImport, validateKeyframe, type Keyframe, type StorageLike } from "./panelLogic";
import { MAX_SHOT_NAME, SHOTS_KEY, SHOT_LIST_KIND, parseShotSequence, type Shot } from "./shotSequence";

export const STUDIO_PROJECT_KEY = "livecam.studio-project.v1";
export const STUDIO_PROJECT_KIND = "livecam-studio-project";
export const STUDIO_PROJECT_FILE = "livecam-sequence.json";
export const STUDIO_PROJECT_VERSION = 1;
export const DEFAULT_SHOT_DURATION_MS = "8000";
export const MAX_STUDIO_SHOTS = 16; // 12 legacy shots plus the independent legacy timeline
export const MAX_PROJECT_UNDO = 40;
const MAX_ID_LENGTH = 64;
const MAX_DURATION_TEXT = 12;
const MAX_AUTO_SHOT_NUMBER = 9999;

export type ShotDraft = Readonly<{ keyframes: readonly Keyframe[]; duration: string }>;
export type StudioShot = ShotDraft & Readonly<{ id: string; name: string; autoNumber?: number }>;
export type StudioProject = Readonly<{ id: string; selectedId: string | null; shots: readonly StudioShot[] }>;
export type ShotSource = Omit<StudioShot, "id">;

export function projectId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
}

export function shotName(name: string): string {
  return name.trim().slice(0, MAX_SHOT_NAME);
}

export function shotDraft({ keyframes, duration }: ShotDraft): ShotDraft {
  if (!Array.isArray(keyframes) || keyframes.length > MAX_PATH_POINTS) throw new Error("Too many keyframes");
  if (typeof duration !== "string" || duration.length > MAX_DURATION_TEXT || !/^\d*$/.test(duration)) throw new Error("Invalid draft duration");
  return {
    duration,
    keyframes: keyframes.map(validateKeyframe),
  };
}

export function blankShot(name: string, id: string, autoNumber?: number): StudioShot {
  return { id, name: shotName(name), duration: DEFAULT_SHOT_DURATION_MS, keyframes: [], ...(autoNumber === undefined ? {} : { autoNumber }) };
}

export function displayShotName(
  shot: Pick<StudioShot, "name" | "autoNumber">,
  defaultName: (number: number) => string,
): string {
  return shot.autoNumber === undefined ? shot.name : defaultName(shot.autoNumber);
}

export function sameKeyframes(left: readonly Keyframe[], right: readonly Keyframe[]): boolean {
  return left.length === right.length && left.every((frame, index) => {
    const next = right[index]!;
    return frame.x === next.x && frame.y === next.y && frame.z === next.z && frame.yaw === next.yaw && frame.pitch === next.pitch && frame.name === next.name;
  });
}

export function playbackShot(shot: StudioShot): Shot | null {
  try {
    const path = buildPathBody(shot.keyframes, shot.duration);
    return { name: shot.name, durationMs: path.duration_ms, points: path.points };
  } catch { return null; }
}

function readId(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > MAX_ID_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error("Invalid project ID");
  return raw;
}

export function parseProject(text: string): StudioProject {
  if (new TextEncoder().encode(text).length > MAX_PROJECT_BYTES) throw new Error("Project is too large");
  const data = JSON.parse(text);
  if (data?.kind !== STUDIO_PROJECT_KIND || data.version !== STUDIO_PROJECT_VERSION || !Array.isArray(data.shots) || data.shots.length > MAX_STUDIO_SHOTS) {
    throw new Error("Invalid Studio project");
  }
  const id = readId(data.id);
  const ids = new Set<string>();
  const shots = data.shots.map((row: StudioShot): StudioShot => {
    const id = readId(row?.id);
    if (ids.has(id)) throw new Error("Duplicate shot ID");
    ids.add(id);
    const name = typeof row.name === "string" && shotName(row.name);
    if (!name) throw new Error("Invalid shot name");
    const n = row.autoNumber;
    const autoNumber = typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= MAX_AUTO_SHOT_NUMBER ? n : undefined;
    return { id, name, ...shotDraft(row), ...(autoNumber === undefined ? {} : { autoNumber }) };
  });
  const selectedId = data.selectedId;
  if (selectedId !== null && !ids.has(selectedId)) throw new Error("Invalid selected shot");
  return { id, selectedId: selectedId ?? shots[0]?.id ?? null, shots };
}

export function formatProject(project: StudioProject): string {
  return JSON.stringify({
    kind: STUDIO_PROJECT_KIND,
    version: STUDIO_PROJECT_VERSION,
    id: project.id,
    selectedId: project.selectedId,
    shots: project.shots.map(({ id, name, duration, keyframes, autoNumber }) => ({
      id, name, duration, autoNumber, keyframes: keyframes.map(({ x, y, z, yaw, pitch, name }) => ({ x, y, z, yaw, pitch, name })),
    })),
  });
}

function fromLegacyShot(shot: Shot): ShotSource {
  return {
    name: shot.name,
    duration: String(shot.durationMs),
    keyframes: shot.points.map(([x, y, z, yaw, pitch]) => ({ x, y, z, yaw, pitch })),
  };
}

export function parseShotBackup(name: string, text: string): readonly ShotSource[] {
  if (new TextEncoder().encode(text).length > MAX_PROJECT_BYTES) throw new Error("Project is too large");
  const kind = JSON.parse(text)?.kind;
  if (kind === STUDIO_PROJECT_KIND) return parseProject(text).shots;
  if (kind === SHOT_LIST_KIND) return parseShotSequence(text).map(fromLegacyShot);
  const scout = parseScoutExportImport(text);
  return [{ name: shotName(name), ...shotDraft({ keyframes: scout.keyframes, duration: scout.durationMs ?? DEFAULT_SHOT_DURATION_MS }) }];
}

export function loadStudioProject(
  storage: StorageLike,
  defaultName: (number: number) => string,
  makeId: () => string = projectId,
): { project: StudioProject; stored: string | null; recovery: boolean } {
  let stored: string | null = null;
  let recovery = false;
  try {
    stored = storage.getItem(STUDIO_PROJECT_KEY);
    if (stored !== null) return { project: parseProject(stored), stored, recovery: false };
  } catch {
    // Do not overwrite a project we failed to load. The UI can still create
    // and back up an in-memory recovery project.
    recovery = true;
  }
  let legacy: ShotSource[] = [];
  try {
    legacy = parseShotSequence(storage.getItem(SHOTS_KEY) ?? "").map(fromLegacyShot);
  } catch { /* older sequence is optional */ }

  const shots = legacy.map(shot => ({ ...shot, id: makeId() }));
  const draft = loadKeyframes(storage).slice(0, MAX_PATH_POINTS);
  let selectedId = shots[0]?.id ?? null;
  if (draft.length) {
    // Older versions copied a loaded shot into the independent timeline.
    // Retain key labels without making an identical duplicate in that case.
    const points = draft.map(({ name: _name, ...point }) => point);
    const match = shots.findIndex(shot => sameKeyframes(points, shot.keyframes));
    if (match >= 0) {
      const shot = shots[match]!;
      shots[match] = { ...shot, ...shotDraft({ keyframes: draft, duration: shot.duration }) };
      selectedId = shot.id;
    } else {
      const number = shots.length + 1;
      const shot = blankShot(defaultName(number), makeId(), number);
      shots.push({ ...shot, ...shotDraft({ keyframes: draft, duration: shot.duration }) });
      selectedId = shot.id;
    }
  }
  return { project: { id: makeId(), selectedId, shots }, stored, recovery };
}
