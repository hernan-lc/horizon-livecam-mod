import { expect, test } from "bun:test";
import { effectScope } from "vue";
import { locale, setLocale } from "../i18n";
import { useShotSequence } from "../composables/useShotSequence";
import type { StatusJson } from "./api";
import { KEYFRAMES_KEY, MAX_PROJECT_BYTES, memoryStorage, saveKeyframes, type Keyframe } from "./panelLogic";
import { formatSequence, fromPath, SHOTS_KEY } from "./shotSequence";
import {
  blankShot, formatProject, loadStudioProject, MAX_STUDIO_SHOTS, parseProject, parseShotBackup, STUDIO_PROJECT_KEY,
  type StudioProject,
} from "./studioProject";

const keys = [0, 10].map((x): Keyframe => ({ x, y: 80, z: 0, yaw: 90, pitch: 0, name: `Key ${x}` }));
const secondKeys = [12, 25].map(x => ({ x, y: 80, z: 0, yaw: 90, pitch: 0 }));
const backup = (keyframes = keys) => JSON.stringify({ kind: "livecam-scouting-data", duration_ms: 9000, keyframes, token: "exclude" });
const status = (x = 0): StatusJson => ({ server_active: true, camera_player: "Camera", players: [{ name: "Camera", position: [x, 80, 0] }] });
function fixture(storage = memoryStorage(), snapshots: StatusJson[] = [status(), status(10)]) {
  const scope = effectScope();
  const sent: number[] = [];
  const feedback: string[] = [];
  const sequence = scope.run(() => useShotSequence({
    storage,
    player: () => "",
    mutatingPath: () => false,
    notify: key => feedback.push(key),
    onSelection() {},
    transport: {
      async status() { return snapshots.shift() ?? status(); },
      async send(body) { sent.push(body.points.at(-1)![0]); return { accepted: true }; },
      async cancel() {},
      onStatus() {},
      async sleep() {},
    },
  }))!;
  return { scope, sequence, sent, feedback, storage };
}

test("keeps the legacy draft and sequence side by side without modifying legacy storage", () => {
  const storage = memoryStorage();
  const data = formatSequence([fromPath("Old shot", { duration_ms: 2500, points: [[12, 80, 0, 90, 0], [25, 80, 0, 90, 0]] })]);
  storage.setItem(SHOTS_KEY, data);
  saveKeyframes(storage, KEYFRAMES_KEY, keys);
  const f = fixture(storage);
  expect(f.sequence.shots.value.map(shot => shot.name)).toEqual(["Old shot", "Shot 2"]);
  expect(f.sequence.keyframes.value).toEqual(keys);
  expect(storage.getItem(SHOTS_KEY)).toBe(data);
  expect(storage.getItem(KEYFRAMES_KEY)).toBe(JSON.stringify(keys));
  f.scope.stop();
});

test("merges a matching old scratch draft into a shot without losing key labels", () => {
  const storage = memoryStorage();
  storage.setItem(SHOTS_KEY, formatSequence([fromPath("Old shot", { duration_ms: 2500, points: [[0, 80, 0, 90, 0], [10, 80, 0, 90, 0]] })]));
  saveKeyframes(storage, KEYFRAMES_KEY, keys);
  const { project } = loadStudioProject(storage, n => String(n));
  expect(project.shots).toHaveLength(1);
  expect(project.shots[0]?.keyframes).toEqual(keys);
  expect(project.shots[0]?.duration).toBe("2500");
});

test("authors two shots in one workspace; switch, rename, reorder, restore and undo in place", () => {
  const a = fixture();
  const projectId = a.sequence.projectId;
  expect(a.sequence.shots.value).toHaveLength(0);
  expect(a.sequence.canPlay.value).toBeFalse();
  expect(a.sequence.addBlank()).toBeTrue();
  const first = a.sequence.selectedId.value!;
  expect(a.sequence.rename(first, "Lookout")).toBeTrue();
  expect(a.sequence.edit({ duration: "5000", keyframes: keys })).toBeTrue();
  expect(a.sequence.addBlank()).toBeTrue();
  const second = a.sequence.selectedId.value!;
  expect(second).not.toBe(first);
  expect(a.sequence.keyframes.value).toEqual([]);
  expect(a.sequence.canPlay.value).toBeFalse();
  a.sequence.edit({ duration: "", keyframes: secondKeys.slice(0, 1) });
  a.sequence.select(first);
  expect(a.sequence.keyframes.value).toEqual(keys);
  expect(a.sequence.duration.value).toBe("5000");
  a.sequence.select(second);
  expect(a.sequence.keyframes.value).toEqual(secondKeys.slice(0, 1));
  expect(a.sequence.duration.value).toBe("");
  a.sequence.edit({ duration: "4100", keyframes: secondKeys });
  expect(a.sequence.canPlay.value).toBeTrue();
  a.sequence.move(second, -1);
  expect(a.sequence.shots.value.map(s => s.id)).toEqual([second, first]);
  a.sequence.remove(second);
  expect(a.sequence.selectedId.value).toBe(first);
  a.sequence.undo();
  expect(a.sequence.selectedId.value).toBe(second);
  expect(a.sequence.keyframes.value).toEqual(secondKeys);
  a.scope.stop();

  const b = fixture(a.storage);
  expect(b.sequence.projectId).toBe(projectId);
  expect(b.sequence.shots.value.map(s => s.id)).toEqual([second, first]);
  expect(b.sequence.duration.value).toBe("4100");
  expect(b.sequence.keyframes.value).toEqual(secondKeys);
  b.sequence.select(first);
  expect(b.sequence.keyframes.value).toEqual(keys);
  b.scope.stop();
});

test("backup roundtrips incomplete shots, rejects invalid metadata and never imports credential fields", () => {
  const one = blankShot("Draft", "draft-one");
  const project: StudioProject = { id: "id-project", selectedId: one.id, shots: [one] };
  const first = formatProject(project);
  expect(parseProject(first)).toEqual(project);
  expect(playbackJSON(first)).not.toMatch(/token|viewer_url|player/);
  expect(parseShotBackup("Scout", backup())[0]?.keyframes).toEqual(keys);
  expect(() => parseProject(formatProject({ ...project, shots: [one, one] }))).toThrow(/Duplicate/);
  expect(() => parseProject(formatProject({ ...project, selectedId: "different" }))).toThrow(/Invalid selected/);
  expect(() => parseProject(" ".repeat(MAX_PROJECT_BYTES + 1))).toThrow(/too large/);
  function playbackJSON(text: string): string {
    return formatProject(parseProject(JSON.stringify({ ...JSON.parse(text), token: "secret", viewer_url: "secret", player: "secret" })));
  }
});

test("failed batch imports are atomic and importing backup copies gets distinct shot IDs", () => {
  const a = fixture();
  const { sequence } = a;
  expect(sequence.importBackups([{ name: "Good", text: backup() }, { name: "Bad", text: "{" }])).toBeFalse();
  expect(sequence.shots.value).toHaveLength(0);
  expect(sequence.importBackups([{ name: "Good", text: backup() }])).toBeTrue();
  const text = a.storage.getItem(STUDIO_PROJECT_KEY)!;
  expect(sequence.importBackups([{ name: "Copy", text }])).toBeTrue();
  expect(new Set(sequence.shots.value.map(s => s.id)).size).toBe(2);
  for (let i = 2; i < MAX_STUDIO_SHOTS; i++) expect(sequence.addBlank()).toBeTrue();
  expect(sequence.addBlank()).toBeFalse();
  expect(sequence.importBackups([{ name: "Overflow", text }])).toBeFalse();
  expect(sequence.shots.value).toHaveLength(MAX_STUDIO_SHOTS);
  a.scope.stop();
});

test("warns rather than overwrite a damaged autosave or a different tab's newer edits", () => {
  const damaged = memoryStorage();
  damaged.setItem(STUDIO_PROJECT_KEY, "old-invalid");
  const a = fixture(damaged);
  a.sequence.addBlank();
  expect(a.sequence.storageIssue.value).toBeTrue();
  expect(damaged.getItem(STUDIO_PROJECT_KEY)).toBe("old-invalid");
  a.scope.stop();

  const newest = fixture();
  const behind = fixture(newest.storage);
  newest.sequence.addBlank();
  newest.sequence.rename(newest.sequence.selectedId.value!, "Newest");
  behind.sequence.addBlank();
  expect(behind.sequence.storageIssue.value).toBeTrue();
  expect(parseProject(newest.storage.getItem(STUDIO_PROJECT_KEY)!).shots[0]?.name).toBe("Newest");
  newest.scope.stop();
  behind.scope.stop();
});

test("retry uses shot IDs; incomplete drafts do not issue camera commands", async () => {
  const a = fixture(memoryStorage(), [status(), status(25)]);
  const { sequence } = a;
  sequence.addBlank();
  const draft = sequence.selectedId.value!;
  sequence.addBlank();
  const ready = sequence.selectedId.value!;
  sequence.edit({ keyframes: secondKeys, duration: "3000" });
  expect(await sequence.play()).toEqual({ status: "failed", issue: "invalidDraft", shotId: draft });
  expect(sequence.selectedId.value).toBe(draft);
  expect(a.sent).toEqual([]);
  const events: Array<[string, string, number]> = [];
  expect(await sequence.play({ startAt: ready, onShot: s => events.push(["shot", s.id, s.index]),
    beforeShot(s) { events.push(["before", s.id, s.index]); }, afterShot(s) { events.push(["after", s.id, s.index]); },
  })).toEqual({ status: "finished" });
  expect(events).toEqual([["shot", ready, 1], ["before", ready, 1], ["after", ready, 1]]);
  expect(a.sent).toEqual([25]);
  a.scope.stop();
});

test("auto shot labels retranslate across locale changes and reopen without renaming custom shots", () => {
  const initialLocale = locale.value;
  const a = fixture();
  try {
    setLocale("en");
    a.sequence.addBlank();
    const id = a.sequence.selectedId.value;
    expect(a.sequence.selected.value?.name).toBe("Shot 1");
    a.sequence.addBlank();
    a.sequence.rename(a.sequence.selectedId.value!, "Toma del pueblo");
    const persisted = a.storage.getItem(STUDIO_PROJECT_KEY);
    setLocale("es");
    expect(a.sequence.shots.value.map(shot => shot.name)).toEqual(["Toma 1", "Toma del pueblo"]);
    expect(a.storage.getItem(STUDIO_PROJECT_KEY)).toBe(persisted);
    const restored = fixture(a.storage);
    try {
      expect(restored.sequence.shots.value[0]?.id).toBe(id!);
      expect(restored.sequence.shots.value.map(shot => shot.name)).toEqual(["Toma 1", "Toma del pueblo"]);
      setLocale("en");
      expect(restored.sequence.shots.value.map(shot => shot.name)).toEqual(["Shot 1", "Toma del pueblo"]);
    } finally { restored.scope.stop(); }
  } finally {
    setLocale(initialLocale);
    a.scope.stop();
  }
});

test("copy a shot by value, paste with a new ID, and undo the entire edit in one step", () => {
  const a = fixture();
  const sequence = a.sequence;
  try {
    sequence.addBlank();
    const source = sequence.selectedId.value!;
    sequence.rename(source, "Original");
    sequence.edit({ keyframes: keys, duration: "5500" });
    expect(sequence.copy(source)).toBeTrue();
    sequence.rename(source, "Changed later");
    sequence.edit({ keyframes: secondKeys, duration: "1000" });
    const result = sequence.paste(source);
    expect(result).toBeString();
    expect(result).not.toBe(source);
    expect(sequence.selectedId.value).toBe(result);
    expect(sequence.selected.value?.name).toBe("Original");
    expect(sequence.keyframes.value).toEqual(keys);
    expect(sequence.duration.value).toBe("5500");
    sequence.undo();
    expect(sequence.shots.value).toHaveLength(1);
    expect(sequence.selected.value?.name).toBe("Changed later");
    expect(sequence.keyframes.value).toEqual(secondKeys);
  } finally { a.scope.stop(); }
});

test("drag-style direct moves replace one project snapshot and keep the selected shot", () => {
  const a = fixture();
  const sequence = a.sequence;
  try {
    for (let i = 0; i < 4; i++) sequence.addBlank();
    const ids = sequence.shots.value.map(shot => shot.id);
    sequence.select(ids[1]!);
    expect(sequence.moveTo(ids[0]!, 3)).toBeTrue();
    expect(sequence.shots.value.map(shot => shot.id)).toEqual([...ids.slice(1), ids[0]]);
    expect(sequence.selectedId.value).toBe(ids[1]!);
    expect(sequence.moveTo(ids[0]!, 3)).toBeFalse();
    expect(sequence.moveTo(ids[0]!, -1)).toBeFalse();
    sequence.undo();
    expect(sequence.shots.value.map(shot => shot.id)).toEqual(ids);
  } finally { a.scope.stop(); }
});
