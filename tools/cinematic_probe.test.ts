/**
 * Focused pure-helper tests for tools/cinematic_probe.ts (Bun test).
 *
 * These tests launch no browser and no server; they cover namespace
 * normalization, entity matching/filtering by kind+distance, movement
 * counting (including scene-filtered movement), the strict timelapse
 * pass criteria, the conservative browser-ready wait, screenshot
 * classification, and the seed-1234 fixture shape.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import * as cp from "./cinematic_probe.ts";
import { HarnessError, InterruptError, type ControlClientLike, type ModRequestFn } from "./validate_browser_recording.ts";

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CENTER = [0, 70, 0];

describe("normalizeKind", () => {
  test("strips minecraft namespace", () => {
    expect(cp.normalizeKind("minecraft:cow")).toBe("cow");
    expect(cp.normalizeKind("minecraft:iron_golem")).toBe("iron_golem");
  });

  test("lowercases and strips whitespace", () => {
    expect(cp.normalizeKind("  Minecraft:COW  ")).toBe("cow");
    expect(cp.normalizeKind("Sheep")).toBe("sheep");
  });

  test("other namespaces and empty", () => {
    expect(cp.normalizeKind("custom:pig")).toBe("pig");
    expect(cp.normalizeKind("")).toBe("");
    expect(cp.normalizeKind(null)).toBe("");
    expect(cp.normalizeKind(undefined)).toBe("");
  });
});

function mobPayload(): Record<string, unknown> {
  return {
    count: 5,
    near: [
      { id: 1, kind: "minecraft:cow", pos: [3, 70, 4] },
      { id: 2, kind: "cow", pos: [100, 70, 0] },
      { id: 3, kind: "minecraft:sheep", pos: [-24, 70, 0] },
      { id: 4, kind: "minecraft:zombie", pos: [1, 70, 1] },
      { id: 5, kind: "minecraft:pig" },
    ],
    projectiles: [],
  };
}

describe("entity matching", () => {
  test("filters by kind and distance, radius boundary inclusive", () => {
    const matched = cp.filterEntitiesByKindAndDistance(
      mobPayload()["near"],
      ["cow", "sheep", "pig"],
      CENTER,
      24,
    );
    const ids = matched.map((entry) => entry["id"]);
    // Far cow (100 away), zombie (wrong kind) and pos-less pig excluded;
    // sheep exactly at radius 24 is included.
    expect(ids).toEqual([1, 3]);
  });

  test("evaluate reports present/missing and pass", () => {
    const result = cp.evaluateEntityVisibility(mobPayload(), ["cow", "sheep", "pig"], CENTER);
    expect(result.present_kinds).toEqual(["cow", "sheep"]);
    expect(result.missing_kinds).toEqual(["pig"]);
    expect(result.passed).toBe(false);
    expect(result.count_by_kind).toEqual({ cow: 1, sheep: 1 });
    expect(result.total_tracked).toBe(5);

    const passing = cp.evaluateEntityVisibility(mobPayload(), ["minecraft:cow", "sheep"], CENTER);
    expect(passing.passed).toBe(true);
    expect(passing.missing_kinds).toEqual([]);
  });

  test("dict positions and list payload", () => {
    const entries = [{ id: "a", kind: "minecraft:bee", pos: { x: 1, y: 72, z: 2 } }];
    const result = cp.matchEntities(entries, ["bee"], CENTER, 24);
    expect(result.passed).toBe(true);
    expect(result.matched[0]?.["pos"]).toEqual([1, 72, 2]);
  });

  test("horizontal distance ignores Y", () => {
    expect(cp.horizontalDistance([6, 999, 8], [0, 70, 0])).toBe(10);
    const bigY = [{ id: 1, kind: "goat", pos: [1, 999, 1] }];
    const matched = cp.filterEntitiesByKindAndDistance(bigY, ["goat"], CENTER, 24);
    expect(matched).toHaveLength(1);
  });
});

describe("movement counting", () => {
  test("counts only entities moved beyond threshold", () => {
    const before = [
      { id: 1, kind: "minecraft:cow", pos: [0, 70, 0] },
      { id: 2, kind: "minecraft:sheep", pos: [10, 70, 10] },
      { id: 3, kind: "minecraft:pig", pos: [20, 70, 20] },
    ];
    const after = [
      { id: 1, kind: "cow", pos: [0.3, 70, 0] },
      { id: 2, kind: "sheep", pos: [10.05, 70, 10] },
      { id: 4, kind: "chicken", pos: [0, 70, 5] },
    ];
    const result = cp.countMovedEntities(before, after, 0.15);
    expect(result.moved_count).toBe(1);
    expect(result.matched_count).toBe(2);
    expect(result.moved[0]?.id).toBe("1");
    expect(cp.countMovedMobs(before, after, 0.15)).toBe(1);
  });

  test("exact threshold is not moved, payloads accepted", () => {
    const before = { near: [{ id: 7, kind: "pig", pos: [0, 70, 0] }] };
    const after = { near: [{ id: 7, kind: "pig", pos: [0.15, 70, 0] }] };
    expect(cp.countMovedEntities(before, after, 0.15).moved_count).toBe(0);
  });

  test("no stable id match by kind does not count", () => {
    const before = [{ kind: "minecraft:rabbit", pos: [0, 70, 0] }];
    const after = [{ kind: "rabbit", pos: [1, 70, 1] }];
    const result = cp.countMovedEntities(before, after);
    expect(result.moved_count).toBe(0);
    expect(result.matched_count).toBe(0);
  });

  test("mismatched ids do not count as movement", () => {
    const before = [{ id: 1, kind: "minecraft:cow", pos: [0, 70, 0] }];
    const after = [{ id: 2, kind: "cow", pos: [10, 70, 0] }];
    const result = cp.countMovedEntities(before, after);
    expect(result.moved_count).toBe(0);
    expect(result.matched_count).toBe(0);
  });

  test("empty id is not a stable id", () => {
    const before = [{ id: "", kind: "cow", pos: [0, 70, 0] }];
    const after = [{ id: "", kind: "cow", pos: [5, 70, 0] }];
    const result = cp.countMovedEntities(before, after);
    expect(result.moved_count).toBe(0);
    expect(result.matched_count).toBe(0);
  });
});

describe("movementForScene", () => {
  test("counts only filtered scene entities", () => {
    const before = {
      near: [
        { id: 1, kind: "minecraft:cow", pos: [1, 70, 1] },
        { id: 2, kind: "cow", pos: [100, 70, 0] },
        { id: 3, kind: "minecraft:zombie", pos: [1, 70, 1] },
        { id: 4, kind: "sheep", pos: [5, 70, 5] },
      ],
    };
    const after = {
      near: [
        { id: 1, kind: "cow", pos: [2, 70, 1] },
        { id: 2, kind: "cow", pos: [105, 70, 0] },
        { id: 3, kind: "zombie", pos: [4, 70, 1] },
        { id: 4, kind: "sheep", pos: [5.05, 70, 5] },
      ],
    };
    const result = cp.movementForScene(before, after, ["cow", "sheep"], CENTER);
    expect(result.moved_count).toBe(1);
    expect(result.moved[0]?.id).toBe("1");
    expect(result.before_filtered_count).toBe(2);
    expect(result.after_filtered_count).toBe(2);
    expect(result.expected_kinds).toEqual(["cow", "sheep"]);
    expect(result.radius).toBe(cp.ENTITY_MATCH_RADIUS);
  });

  test("distant or wrong-kind movement alone does not count", () => {
    const before = [
      { id: 1, kind: "cow", pos: [1, 70, 1] },
      { id: 2, kind: "cow", pos: [100, 70, 0] },
      { id: 3, kind: "zombie", pos: [1, 70, 1] },
    ];
    const after = [
      { id: 1, kind: "cow", pos: [1.05, 70, 1] },
      { id: 2, kind: "cow", pos: [110, 70, 0] },
      { id: 3, kind: "zombie", pos: [9, 70, 1] },
    ];
    const result = cp.movementForScene(before, after, ["minecraft:cow"], CENTER);
    expect(result.moved_count).toBe(0);
    expect(result.before_filtered_count).toBe(1);
  });

  test("radius and threshold are respected", () => {
    const before = [{ id: 1, kind: "pig", pos: [10, 70, 0] }];
    const after = [{ id: 1, kind: "pig", pos: [11, 70, 0] }];
    expect(cp.movementForScene(before, after, ["pig"], CENTER, 5).moved_count).toBe(0);
    expect(cp.movementForScene(before, after, ["pig"], CENTER, 24, 2.0).moved_count).toBe(0);
    expect(cp.movementForScene(before, after, ["pig"], CENTER).moved_count).toBe(1);
  });
});

describe("timelapse criteria", () => {
  function passing(overrides: Record<string, unknown> = {}): cp.TimelapseCriteriaResult {
    const before = [{ id: 1, kind: "cow", pos: [1, 70, 1] }];
    const after = [{ id: 1, kind: "cow", pos: [2, 70, 1] }];
    return cp.evaluateTimelapseCriteria({
      recordingActive: true,
      packetCount: 120,
      statusAvailable: true,
      statusError: null,
      afterEvaluation: cp.evaluateEntityVisibility(after, ["cow"], CENTER),
      movement: cp.movementForScene(before, after, ["cow"], CENTER),
      mcprValid: true,
      mcprError: null,
      ...overrides,
    });
  }

  test("all criteria pass", () => {
    const result = passing();
    expect(result.passed).toBe(true);
    expect(result.status).toBe("PASS");
    expect(result.failure_reasons).toEqual([]);
    expect(Object.values(result.criteria).every(Boolean)).toBe(true);
  });

  test("valid mcpr alone is not enough without recording status", () => {
    let result = passing({ statusAvailable: false, statusError: "control timed out" });
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("recording status unavailable"))).toBe(true);

    result = passing({ recordingActive: null, packetCount: null });
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("recording status unavailable"))).toBe(true);
  });

  test("inactive recording with zero packets fails", () => {
    const result = passing({ recordingActive: false, packetCount: 0 });
    expect(result.passed).toBe(false);
    expect(result.criteria["recording_status_active_or_packets_gt0"]).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("not active"))).toBe(true);
  });

  test("packet count alone can satisfy the recording criterion", () => {
    const result = passing({ recordingActive: null, packetCount: 7 });
    expect(result.criteria["recording_status_active_or_packets_gt0"]).toBe(true);
    expect(result.passed).toBe(true);
  });

  test("missing kind after timelapse fails", () => {
    const after = [{ id: 1, kind: "cow", pos: [1, 70, 1] }];
    const result = passing({
      afterEvaluation: cp.evaluateEntityVisibility(after, ["cow", "pig"], CENTER),
    });
    expect(result.passed).toBe(false);
    expect(result.criteria["expected_kinds_present_after"]).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("pig"))).toBe(true);
  });

  test("unavailable after-evaluation fails", () => {
    const result = passing({ afterEvaluation: null });
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("after-timelapse"))).toBe(true);
  });

  test("no filtered movement fails", () => {
    const still = [{ id: 1, kind: "cow", pos: [1, 70, 1] }];
    let result = passing({ movement: cp.movementForScene(still, still, ["cow"], CENTER) });
    expect(result.passed).toBe(false);
    expect(result.criteria["filtered_entity_moved"]).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("no filtered/staged entity moved"))).toBe(true);

    result = passing({ movement: null });
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("movement unavailable"))).toBe(true);
  });

  test("invalid or unrecovered mcpr fails", () => {
    let result = passing({ mcprValid: false, mcprError: "not a zip archive" });
    expect(result.passed).toBe(false);
    expect(result.criteria["mcpr_valid"]).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes(".mcpr") && r.includes("not a zip"))).toBe(true);

    result = passing({ mcprValid: null, mcprError: null });
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes(".mcpr validity unavailable"))).toBe(true);
  });
});

/** Returns queued status answers, repeating the last one forever. */
class FakeControlClient implements ControlClientLike {
  calls = 0;
  constructor(private answers: unknown[]) {}
  async control(_line: string, _timeout?: number): Promise<unknown> {
    this.calls += 1;
    if (this.answers.length > 1) return this.answers.shift();
    return this.answers[0];
  }
  close(): void {}
}

function readyStatus(pending: unknown = 0, loaded = true): Record<string, unknown> {
  return {
    player: { name: "CameraBot" },
    server: { loaded },
    terrain_loading: false,
    pending_chunks: pending,
  };
}

describe("waitBrowserReady", () => {
  test("requires two consecutive ready answers and min elapsed", async () => {
    const fake = new FakeControlClient([readyStatus()]);
    const [ready, observation] = await cp.waitBrowserReady(fake, "CameraBot", 5, {
      minConsecutiveReady: 2,
      minElapsedS: 0.25,
      pollIntervalS: 0.05,
    });
    expect(ready).toBe(true);
    expect(fake.calls).toBeGreaterThanOrEqual(2);
    expect(observation["elapsed_s"] as number).toBeGreaterThanOrEqual(0.25);
    expect(observation["consecutive_ready"] as number).toBeGreaterThanOrEqual(2);
    expect(observation["required_consecutive_ready"]).toBe(2);
    expect(observation["pending_chunks_seen_nonzero"]).toBe(false);
    expect((observation["observations"] as unknown[]).length).toBe(observation["polls"]);
  });

  test("first ready answer alone does not pass", async () => {
    const fake = new FakeControlClient([readyStatus()]);
    const [ready, observation] = await cp.waitBrowserReady(fake, "CameraBot", 0.3, {
      pollIntervalS: 0.05,
    });
    expect(ready).toBe(false);
    expect(observation["min_elapsed_s"]).toBe(cp.READY_MIN_ELAPSED_S);
    expect(observation["polls"] as number).toBeGreaterThanOrEqual(1);
  });

  test("non-ready poll resets consecutive ready", async () => {
    const fake = new FakeControlClient([
      readyStatus(),
      readyStatus(3, false),
      readyStatus(),
      readyStatus(),
    ]);
    const [ready, observation] = await cp.waitBrowserReady(fake, "CameraBot", 5, {
      minConsecutiveReady: 2,
      minElapsedS: 0,
      pollIntervalS: 0.01,
    });
    expect(ready).toBe(true);
    expect(fake.calls).toBe(4);
    const observations = observation["observations"] as Array<Record<string, unknown>>;
    expect(observations[1]?.["consecutive_ready"]).toBe(0);
    expect(observations[1]?.["ready"]).toBe(false);
  });

  test("pending nonzero is recorded but not required", async () => {
    const fake = new FakeControlClient([readyStatus(5, false), readyStatus(), readyStatus()]);
    const [ready, observation] = await cp.waitBrowserReady(fake, "CameraBot", 5, {
      minConsecutiveReady: 2,
      minElapsedS: 0,
      pollIntervalS: 0.01,
    });
    expect(ready).toBe(true);
    expect(observation["pending_chunks_seen_nonzero"]).toBe(true);
    expect(observation["pending_chunks_ever_nonzero"]).toBe(true);

    const neverPending = new FakeControlClient([readyStatus(), readyStatus()]);
    const [ready2, observation2] = await cp.waitBrowserReady(neverPending, "CameraBot", 5, {
      minConsecutiveReady: 2,
      minElapsedS: 0,
      pollIntervalS: 0.01,
    });
    expect(ready2).toBe(true);
    expect(observation2["pending_chunks_seen_nonzero"]).toBe(false);
  });

  test("pendingChunksIsNonzero helper", () => {
    expect(cp.pendingChunksIsNonzero(3)).toBe(true);
    expect(cp.pendingChunksIsNonzero([1, 2])).toBe(true);
    expect(cp.pendingChunksIsNonzero(0)).toBe(false);
    expect(cp.pendingChunksIsNonzero(null)).toBe(false);
    expect(cp.pendingChunksIsNonzero(false)).toBe(false);
    expect(cp.pendingChunksIsNonzero([])).toBe(false);
  });
});

// --- tiny PNG builder for screenshot-decoder tests -------------------------
const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  out.set(data, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)])), 8 + data.length);
  return out;
}

function makePng(
  width: number,
  height: number,
  colorType: number,
  encodedRows: Uint8Array[],
  palette?: Uint8Array,
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const raw = Buffer.concat(encodedRows);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    ...(palette ? [pngChunk("PLTE", palette)] : []),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

describe("screenshot classification", () => {
  test("near-black and low variance", () => {
    const classification = cp.classifyScreenshotMetrics(1.0, 0.2, 10000);
    expect(classification).toContain("near_black");
    expect(classification).toContain("low_variance");
    expect(cp.isSuspiciousScreenshot({ classification })).toBe(true);
  });

  test("near-black alone and low variance alone", () => {
    expect(cp.classifyScreenshotMetrics(5.0, 30.0)).toBe("near_black");
    expect(cp.classifyScreenshotMetrics(120.0, 0.5)).toBe("low_variance");
  });

  test("healthy screenshot is ok", () => {
    expect(cp.classifyScreenshotMetrics(120.0, 40.0, 50000)).toBe("ok");
    expect(
      cp.isSuspiciousScreenshot({
        mean_brightness: 120.0,
        stddev: 40.0,
        bytes: 50000,
        classification: "ok",
      }),
    ).toBe(false);
  });

  test("size-only heuristic without pixel metrics", () => {
    expect(cp.classifyScreenshotMetrics(undefined, undefined, 100)).toBe("suspicious_small_file");
    expect(cp.classifyScreenshotMetrics(undefined, undefined, 50000)).toBe("unknown");
  });

  test("analyze missing and garbage files does not throw", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "livecam-shot-"));
    const missing = cp.analyzeScreenshot(path.join(tmp, "nope.png"));
    expect(missing.bytes).toBe(0);
    expect(missing.suspicious).toBe(true);

    const garbage = path.join(tmp, "garbage.png");
    writeFileSync(garbage, Buffer.from("not a png"));
    const result = cp.analyzeScreenshot(garbage);
    expect(result.bytes).toBe(9);
    expect(result.image_analysis).toBe("unavailable");
    expect(result.suspicious).toBe(true);
  });

  test("decodes a real dark PNG", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "livecam-shot-"));
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(8, 0)]);
    const png = makePng(8, 8, 0, Array.from({ length: 8 }, () => new Uint8Array(row)));
    const target = path.join(tmp, "dark.png");
    writeFileSync(target, png);
    const result = cp.analyzeScreenshot(target);
    expect(result.mean_brightness as number).toBeLessThan(cp.NEAR_BLACK_MEAN);
    expect(result.classification).toContain("near_black");
    expect(result.suspicious).toBe(true);
  });

  test("decodes black/white PNG as ok and applies the Sub filter", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "livecam-shot-"));
    // 2x1 grayscale black+white: mean 127.5, stddev 127.5.
    const bw = makePng(2, 1, 0, [new Uint8Array([0, 0, 255])]);
    const bwTarget = path.join(tmp, "bw.png");
    writeFileSync(bwTarget, bw);
    const bwResult = cp.analyzeScreenshot(bwTarget);
    expect(bwResult.mean_brightness).toBeCloseTo(127.5, 3);
    expect(bwResult.classification).toBe("ok");

    // 2x1 RGB with filter type 1 (Sub): pixels (10,20,30) and (15,25,35)
    // encode as first pixel verbatim, second as differences (5,5,5).
    const sub = makePng(2, 1, 2, [new Uint8Array([1, 10, 20, 30, 5, 5, 5])]);
    const decoded = cp.decodePngMeanStddev(sub);
    expect(decoded).not.toBeNull();
    // Luma: px1 18.15, px2 23.15 -> mean 20.65.
    expect(decoded?.mean).toBeCloseTo(20.65, 3);
  });
});

describe("command building", () => {
  test("summon motion_blocking and direct fallback carry the probe tag", () => {
    const spec = { kind: "minecraft:cow", offset: [3, 1, -2] };
    const execute = cp.buildSummonCommands([spec], [100, 70, 200])[0];
    expect(execute).toBe(
      'execute positioned 103 0 198 positioned over motion_blocking run summon minecraft:cow ~ ~ ~ {PersistenceRequired:1b,Tags:["livecam_probe"]}',
    );
    const direct = cp.buildSummonCommands([spec], [100, 70, 200], true)[0];
    expect(direct).toBe(
      'summon minecraft:cow 103 71 198 {PersistenceRequired:1b,Tags:["livecam_probe"]}',
    );
  });

  test("kill commands are tag-only without positional restriction", () => {
    const lines = cp.buildKillCommands(["minecraft:cow", "cow", "sheep"], [100, 70, 200], 24);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("kill @e[type=minecraft:cow,tag=livecam_probe]");
    expect(lines[1]).toBe("kill @e[type=minecraft:sheep,tag=livecam_probe]");
    for (const line of lines) {
      expect(line).toContain(`tag=${cp.PROBE_TAG}`);
      expect(line).not.toContain("distance=");
      expect(line).not.toContain("x=");
      expect(line).not.toContain("z=");
    }
    expect(cp.PROBE_TAG).toBe("livecam_probe");
    expect(cp.buildTagKillCommand()).toBe("kill @e[tag=livecam_probe]");
    expect(cp.buildKillCommands([])).toEqual(["kill @e[tag=livecam_probe]"]);
  });

  test("serverApiBase forms", () => {
    expect(cp.serverApiBase("127.0.0.1:8766")).toBe("http://127.0.0.1:8766");
    expect(cp.serverApiBase("http://127.0.0.1:8766/")).toBe("http://127.0.0.1:8766");
    expect(cp.serverApiBase(8766)).toBe("http://127.0.0.1:8766");
  });

  test("admin failure markers", () => {
    expect(cp.adminOutputIndicatesFailure("That position is not loaded")).toBe(true);
    expect(cp.adminOutputIndicatesFailure("No entity was found")).toBe(true);
    expect(cp.adminOutputIndicatesFailure("Summoned new Cow")).toBe(false);
  });
});

describe("canonicalPath", () => {
  test("relative paths resolve to absolute without .. segments", () => {
    const resolved = cp.canonicalPath("tools/../some-probe-dir");
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(resolved.split(path.sep)).not.toContain("..");
    expect(path.basename(resolved)).toBe("some-probe-dir");
  });

  test("expands ~", () => {
    const expanded = cp.canonicalPath("~/some-probe-dir");
    expect(path.isAbsolute(expanded)).toBe(true);
    expect(expanded.split(path.sep)).not.toContain("~");
    expect(path.basename(expanded)).toBe("some-probe-dir");
  });
});

describe("VM-00 health", () => {
  function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      parseable: true,
      ok: true,
      tick: 100,
      server_active: true,
      current_tick_rate: 20,
      listener_enabled: true,
      ...overrides,
    };
  }

  test("passes when all requirements met", () => {
    const result = cp.evaluateVm00Health(snapshot({ tick: 10 }), snapshot({ tick: 50 }));
    expect(result.passed).toBe(true);
    expect(result.tick_advanced).toBe(true);
    expect(Object.keys(result).sort()).toEqual(
      ["criteria", "failure_reasons", "passed", "tick_advanced"].sort(),
    );
    expect(Object.values(result.criteria).every(Boolean)).toBe(true);
    expect(result.failure_reasons).toEqual([]);
  });

  test("accelerated tick rate fails even when tick advances", () => {
    const result = cp.evaluateVm00Health(
      snapshot({ tick: 10, current_tick_rate: 80 }),
      snapshot({ tick: 500, current_tick_rate: 80 }),
    );
    expect(result.passed).toBe(false);
    expect(result.tick_advanced).toBe(true);
    expect(result.criteria["current_tick_rate_is_20"]).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("current_tick_rate is not 20"))).toBe(true);
  });

  test("listener disabled, inactive server, frozen tick fail", () => {
    let result = cp.evaluateVm00Health(
      snapshot({ tick: 10 }),
      snapshot({ tick: 50, listener_enabled: false }),
    );
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("listener_enabled"))).toBe(true);

    result = cp.evaluateVm00Health(
      snapshot({ tick: 10 }),
      snapshot({ tick: 50, server_active: false }),
    );
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("server_active"))).toBe(true);

    result = cp.evaluateVm00Health(
      snapshot({ tick: 10 }),
      snapshot({ tick: 10 }),
    );
    expect(result.passed).toBe(false);
    expect(result.failure_reasons.some((r) => r.includes("tick did not advance"))).toBe(true);
  });

  test("probeVm00Health accelerated server fails (injected requests)", async () => {
    const first = {
      ok: true,
      tick: 10,
      server_active: true,
      current_tick_rate: 80,
      listener: { enabled: true },
    };
    const second = { ...first, tick: 400 };
    const responses: Array<[number, unknown]> = [
      [200, first],
      [200, second],
    ];
    let index = 0;
    const fakeRequest: ModRequestFn = async () => responses[index++] as [number, unknown];
    const result = await cp.probeVm00Health("http://127.0.0.1:8765", "token", "CameraBot", {
      modRequest: fakeRequest,
      sleep: async () => {},
    });
    expect(result.passed).toBe(false);
    expect(result.second?.["current_tick_rate"]).toBe(80);
    expect(result.second?.["listener_enabled"]).toBe(true);
  });
});

describe("VM-54 comparison", () => {
  const EXPECTED = ["cow", "villager"];

  function evaluation(entries: unknown[]): cp.EntityVisibility {
    return cp.evaluateEntityVisibility(entries, EXPECTED, CENTER);
  }

  function nearPassing(): cp.EntityVisibility {
    return evaluation([
      { id: 1, kind: "cow", pos: [1, 70, 1] },
      { id: 2, kind: "villager", pos: [2, 70, 2] },
    ]);
  }

  test("partial absence when only some kinds tracked far", () => {
    const far = evaluation([{ id: 1, kind: "cow", pos: [1, 70, 1] }]);
    expect(far.missing_kinds).toEqual(["villager"]);
    const result = cp.evaluateVm54(far, { nearEvaluation: nearPassing(), farReady: true });
    expect(result.status).toBe("DONE");
    expect(result.comparison).toBe("entities_partially_absent_when_body_far_present_when_body_near");
  });

  test("total absence only when nothing matched far", () => {
    const far = evaluation([{ id: 9, kind: "zombie", pos: [1, 70, 1] }]);
    expect(far.matched_count).toBe(0);
    const result = cp.evaluateVm54(far, { nearEvaluation: nearPassing(), farReady: true });
    expect(result.comparison).toBe("entities_absent_when_body_far_present_when_body_near");
  });

  test("present when body far", () => {
    const result = cp.evaluateVm54(nearPassing(), { nearEvaluation: nearPassing(), farReady: true });
    expect(result.comparison).toBe("entities_present_when_body_far");
  });

  test("incomplete when near does not pass", () => {
    const far = evaluation([{ id: 1, kind: "cow", pos: [1, 70, 1] }]);
    const near = evaluation([{ id: 1, kind: "cow", pos: [1, 70, 1] }]);
    const result = cp.evaluateVm54(far, { nearEvaluation: near, farReady: true });
    expect(result.comparison).toBe("entities_incomplete_when_body_near");
  });

  test("far readiness timeout is blocked, not done", () => {
    const result = cp.evaluateVm54(evaluation([]), { nearEvaluation: nearPassing(), farReady: false });
    expect(result.status).toBe("BLOCKED");
    expect(result.comparison).toContain("inconclusive");
  });
});

describe("sceneFailureReasons", () => {
  test("failed staging fails scene even if natural entities match", () => {
    const result = {
      loaded: { passed: true },
      staging_all_succeeded: false,
      entity_visibility_passed: true,
      entity_match: { present_kinds: ["pig"], missing_kinds: [] },
      timelapse: { passed: true },
      path: { passed: true },
    };
    const reasons = cp.sceneFailureReasons(result, {
      expectedKinds: ["pig"],
      designatedTimelapse: true,
    });
    expect(reasons.some((r) => r.includes("staging_all_succeeded"))).toBe(true);
  });

  test("successful staging can pass", () => {
    const result = {
      loaded: { passed: true },
      staging_all_succeeded: true,
      entity_visibility_passed: true,
      entity_match: { present_kinds: ["pig"], missing_kinds: [] },
      timelapse: { passed: true },
      path: { passed: true },
    };
    expect(cp.sceneFailureReasons(result, { designatedTimelapse: true })).toEqual([]);
    expect(cp.sceneFailureReasons(result, { designatedTimelapse: false })).toEqual([]);
  });
});

describe("runWithCleanup", () => {
  test("interrupt still cleans up and propagates", async () => {
    const calls: string[] = [];
    await expect(
      cp.runWithCleanup(
        async () => {
          throw new InterruptError();
        },
        () => {
          calls.push("cleaned");
        },
      ),
    ).rejects.toBeInstanceOf(InterruptError);
    expect(calls).toEqual(["cleaned"]);
  });

  test("ordinary errors are recorded and cleanup still runs", async () => {
    const errors: unknown[] = [];
    const cleanupErrors: unknown[] = [];
    const calls: string[] = [];
    await cp.runWithCleanup(
      async () => {
        throw new Error("boom");
      },
      () => {
        calls.push("cleaned");
        throw new Error("cleanup boom");
      },
      {
        onError: (e) => errors.push(e),
        onCleanupError: (e) => cleanupErrors.push(e),
      },
    );
    expect(calls).toEqual(["cleaned"]);
    expect(errors).toHaveLength(1);
    expect(cleanupErrors).toHaveLength(1);
  });

  test("successful body still cleans up", async () => {
    const calls: string[] = [];
    await cp.runWithCleanup(
      () => {
        calls.push("body");
      },
      () => {
        calls.push("cleaned");
      },
    );
    expect(calls).toEqual(["body", "cleaned"]);
  });
});

describe("scene config", () => {
  test("seed-1234 fixture shape", () => {
    const fixturePath = path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json");
    const data = JSON.parse(readFileSync(fixturePath, "utf-8")) as Record<string, unknown>;
    const config = cp.validateSceneConfig(data);
    expect(config.seed).toBe(1234);
    const ids = config.scenes.map((scene) => scene.id);
    expect(ids).toEqual([
      "village_plains",
      "forest_river",
      "ice_spikes",
      "cherry_meadow",
      "mountain",
      "desert_longjump",
    ]);
    const village = config.scenes[0] as cp.Scene;
    expect(village.probe_timelapse).toBe(true);
    for (const kind of ["villager", "iron_golem", "cow", "sheep", "pig", "chicken", "cat"]) {
      expect(village.expected_kinds).toContain(kind);
    }
    for (const scene of config.scenes) {
      expect(scene.vantage).toHaveLength(5);
      expect(scene.path.length).toBeGreaterThanOrEqual(2);
    }
    // Cherry terrain regression: the stale y=69 center sat below the
    // actual surface at the old x/z (grass at y=113 there), so the old
    // camera path was inside terrain/canopy. The scouted surface at
    // the new center is grass at y=124.
    const cherry = config.scenes.find((scene) => scene.id === "cherry_meadow");
    expect(cherry?.center).toEqual([-406, 124, 750]);
    // Vantage/path are body positions teleported directly
    // (placeBodyAt / camera path): the scouted orbit-start eye
    // [-409.34, 145, 726.23] minus the 1.62 player eye height, with
    // yaw/pitch recomputed from that body position to the raw center
    // per the fixture convention. Path[0] is the vantage and path[1]
    // is the usual +8/+8 probe drift keeping vantage yaw/pitch.
    expect(cherry?.vantage).toEqual([-409.34, 143.38, 726.23, -8.0, 38.9]);
    expect((cherry?.vantage[1] ?? Number.NaN) + 1.62).toBeCloseTo(145, 6);
    expect(cp.yawPitchTowards(cherry?.vantage ?? [], cherry?.center ?? [])).toEqual([-8.0, 38.9]);
    expect(cherry?.path).toEqual([
      [-409.34, 143.38, 726.23, -8.0, 38.9],
      [-401.34, 143.38, 734.23, -8.0, 38.9],
    ]);
  });

  test("validateSceneConfig rejects invalid fixtures", () => {
    const base = JSON.parse(
      readFileSync(path.join(TOOLS_DIR, "cinematic_scenes_seed1234.json"), "utf-8"),
    ) as { scenes: Array<Record<string, unknown>> };
    const badPitch = structuredClone(base);
    (badPitch.scenes[0] as Record<string, unknown>)["vantage"] = [0, 80, 0, 0, 999];
    expect(() => cp.validateSceneConfig(badPitch)).toThrow(/pitch/);

    const duplicate = structuredClone(base);
    (duplicate.scenes[1] as Record<string, unknown>)["id"] = "village_plains";
    expect(() => cp.validateSceneConfig(duplicate)).toThrow(/duplicate scene id/);

    const emptySummons = structuredClone(base);
    (emptySummons.scenes[0] as Record<string, unknown>)["summons"] = [];
    expect(() => cp.validateSceneConfig(emptySummons)).toThrow(/summons/);
  });

  test("loadSceneConfig missing file raises HarnessError", async () => {
    await expect(cp.loadSceneConfig(path.join(TOOLS_DIR, "does-not-exist.json"))).rejects.toBeInstanceOf(
      HarnessError,
    );
  });
});
