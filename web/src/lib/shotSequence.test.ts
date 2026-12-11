import { expect, test } from "bun:test";
import type { StatusJson } from "./api";
import { formatSequence, fromPath, fromScoutJson, parseShotSequence, playShots } from "./shotSequence";
import { buildScoutExport, parseScoutExportImport, saveViewerUrl, loadViewerUrl, VIEWER_URL_KEY } from "./panelLogic";
import { displayedProgress } from "./pathTimeline";

const shot = fromPath("Lookout", { player: "Ignored", duration_ms: 5000, points: [[0, 80, 0, 0, 0], [5, 80, 0, 0, 0]] });
const second = fromPath("Village", { duration_ms: 5000, points: [[0, 90, 0, 0, 0], [10, 90, 0, 0, 0]] });
const status = (x = 0, y = 80, extra: Partial<StatusJson> = {}): StatusJson => ({
  camera_player: "Camera", server_active: true, players: [{ name: "Camera", position: [x, y, 0] }], ...extra,
});
const path = { player: "Camera", started_tick: 123, elapsed_ticks: 21, duration_ticks: 100 };

function harness(snapshots: Array<StatusJson | null>) {
  let clock = 0;
  const starts: number[] = [];
  const played: string[] = [];
  const cancelled: string[] = [];
  const controller = new AbortController();
  const io: Parameters<typeof playShots>[1] = {
    signal: controller.signal,
    playerOverride: "",
    async status() { return snapshots.length ? snapshots.shift()! : status(); },
    async send(body) { starts.push(body.points.at(-1)![0]); return { accepted: true, startedTick: 123 }; },
    async cancel(player) { cancelled.push(player); },
    onShot(_idx, shot) { played.push(shot.name); },
    onStatus() {},
    now: () => clock,
    sleep: async ms => { clock += ms; },
  };
  return { io, starts, played, cancelled, controller };
}

test("shot list round trips without credentials, viewers or per-project players", () => {
  const payload = JSON.stringify({ kind: "livecam-scouting-data", token: "DROP", player: "Other", viewer_url: "https://example.com/",
    duration_ms: 5000, keyframes: [{ x: 0, y: 80, z: 0, yaw: 0, pitch: 0 }, { x: 5, y: 80, z: 0, yaw: 0, pitch: 0 }] });
  const list = [fromScoutJson(shot.name, payload), second];
  const encoded = formatSequence(list);
  expect(encoded).not.toMatch(/DROP|Other|example|token|viewer_url|player/);
  expect(parseShotSequence(encoded)).toEqual(list);
  expect(() => parseShotSequence(encoded.replace("5000", "0"))).toThrow();
  expect(() => parseShotSequence(formatSequence(Array.from({length: 13}, () => shot)))).toThrow();
});

test("plays verified shots in order; endpoint, not wall clock, enables the cut", async () => {
  const h = harness([status(), status(1, 80, { active_path: path }), status(5), status(2, 90, { active_path: path }), status(10, 90)]);
  expect(await playShots([shot, second], h.io)).toBeNull();
  expect(h.starts).toEqual([5, 10]);
  expect(h.played).toEqual(["Lookout", "Village"]);
  expect(h.cancelled).toEqual([]);
});

test("does not advance after early stop, failed teleport, missing player or replacement", async () => {
  for (const failed of [
    status(3),
    status(5, 80, { last_error: "teleport refused" }),
    status(5, 80, { players: [] }),
    status(5, 80, { active_path: { ...path, started_tick: 888 } }),
    status(5, 80, { active_path: { ...path, player: "Other" } }),
  ]) {
    const h = harness([status(), status(1, 80, { active_path: path }), failed]);
    expect(await playShots([shot, second], h.io)).toBe("interrupted");
    expect(h.starts).toEqual([5]);
  }
});

test("stalled path is stopped and no later shot is posted", async () => {
  const h = harness([status(), ...Array.from({length: 60}, () => status(1, 80, { active_path: path }))]);
  expect(await playShots([shot, second], h.io)).toBe("stalled");
  expect(h.starts).toEqual([5]);
  expect(h.cancelled).toEqual(["Camera"]);
});

test("a stop during path submission cleans up an accepted path and skips later shots", async () => {
  const h = harness([status()]);
  h.io.send = async () => { h.controller.abort(); return { accepted: true }; };
  expect(await playShots([shot, second], h.io)).toBeNull();
  expect(h.cancelled).toEqual(["Camera"]);
  expect(h.played).toEqual(["Lookout"]);
});

test("visual progress smooths a poll interval but never pretends the shot is finished", () => {
  expect(displayedProgress(0.5, 250, 100, 20)).toBeCloseTo(0.55);
  expect(displayedProgress(0.5, 10000, 100, 20)).toBeCloseTo(0.59);
  expect(displayedProgress(0.98, 500, 100, 20)).toBeCloseTo(0.99);
  expect(displayedProgress(1, 500, 100, 20)).toBe(1);
});


test("the private native preview URL stays in memory and out of project JSON", () => {
  const url = "http://127.0.0.1:49123/native-preview/" + "cd".repeat(24) + "/";
  const data = new Map<string, string>();
  const store = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); } };
  expect(saveViewerUrl(store, VIEWER_URL_KEY, url)).toBe(url);
  expect(loadViewerUrl(store)).toBe("");
  expect(JSON.stringify(buildScoutExport({ viewerUrl: url }))).not.toContain("/native-preview/");
  expect(parseScoutExportImport(JSON.stringify({ viewer_url: url })).viewerUrl).toBeUndefined();
});

test("stages each shot while capture is paused and rechecks player and exact start position", async () => {
  const h = harness([status(), status(), status(5), status(0, 90), status(10, 90)]);
  const events: string[] = [];
  h.io.settleMs = 300;
  const sleep = h.io.sleep!;
  h.io.sleep = async ms => { if (ms === 300) events.push("warmup"); await sleep(ms); };
  h.io.stage = async (point, player) => { events.push(`stage:${point[1]}:${player}`); return true; };
  h.io.beforeShot = i => { events.push(`recording:${i}`); };
  h.io.afterShot = i => { events.push(`paused:${i}`); };
  expect(await playShots([shot, second], h.io)).toBeNull();
  expect(events).toEqual(["stage:80:Camera", "warmup", "recording:0", "paused:0", "stage:90:Camera", "warmup", "recording:1", "paused:1"]);
});

test("a wrong start pose, disconnected camera or busy server during warmup never resumes capture", async () => {
  for (const ready of [status(1), status(0, 80, { players: [] }), status(0, 80, { active_path: path })]) {
    const h = harness([status(), ready]);
    h.io.settleMs = 300;
    h.io.stage = async () => true;
    h.io.beforeShot = () => { throw new Error("Do not resume a take while not ready"); };
    expect(await playShots([shot, second], h.io)).not.toBeNull();
    expect(h.starts).toEqual([]);
  }
});

test("stopping while staging never starts the path", async () => {
  const h = harness([status()]);
  h.io.settleMs = 300;
  h.io.stage = async () => { h.controller.abort(); return true; };
  expect(await playShots([shot, second], h.io)).toBeNull();
  expect(h.starts).toEqual([]);
  expect(h.cancelled).toEqual([]);
});
