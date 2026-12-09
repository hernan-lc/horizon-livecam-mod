/**
 * Tests for tools/livecam_ctl.ts (Bun test): points parsing, request-body
 * building, and end-to-end CLI runs against a loopback HTTP server.
 */

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildTeleportBody,
  buildTimelapseStartBody,
  parsePoints,
} from "./livecam_ctl.ts";

const CTL_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "livecam_ctl.ts");

/** Run the CLI as a subprocess without blocking this process's event loop
 * (the loopback test server lives in this process). */
function runCtl(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["run", CTL_PATH, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

describe("parsePoints", () => {
  test("parses semicolon-separated points", () => {
    expect(parsePoints("0,80,0,0,0;50,80,50,90,0")).toEqual([
      [0, 80, 0, 0, 0],
      [50, 80, 50, 90, 0],
    ]);
    expect(parsePoints(" 1.5 , 2 , 3 , 4 , 5 ")).toEqual([[1.5, 2, 3, 4, 5]]);
  });

  test("rejects wrong component counts and empty input", () => {
    expect(() => parsePoints("1,2,3")).toThrow(/x,y,z,yaw,pitch/);
    expect(() => parsePoints("")).toThrow(/at least one point/);
    expect(() => parsePoints("1,2,three,4,5")).toThrow(/invalid float/);
  });
});

describe("body building", () => {
  test("teleport body includes player and optional rotation only when set", () => {
    expect(buildTeleportBody({ player: "CameraBot", x: 1, y: 2, z: 3 })).toEqual({
      x: 1,
      y: 2,
      z: 3,
      player: "CameraBot",
    });
    expect(buildTeleportBody({ x: 1, y: 2, z: 3, yaw: 90, pitch: 0 })).toEqual({
      x: 1,
      y: 2,
      z: 3,
      yaw: 90,
      pitch: 0,
    });
  });

  test("timelapse-start fixed form requires x/y/z", () => {
    expect(buildTimelapseStartBody({ tickRate: 200, x: 0, y: 80, z: 0 })).toEqual({
      tick_rate: 200,
      x: 0,
      y: 80,
      z: 0,
    });
    expect(buildTimelapseStartBody({ tickRate: 200 })).toBeNull();
    expect(buildTimelapseStartBody({ tickRate: 200, x: 0, y: 80 })).toBeNull();
  });

  test("timelapse-start points form carries points and duration", () => {
    const points = parsePoints("0,80,0,0,0;50,80,50,90,0");
    expect(buildTimelapseStartBody({ tickRate: 200, durationMs: 60000, points })).toEqual({
      tick_rate: 200,
      points,
      duration_ms: 60000,
    });
  });
});

describe("CLI end-to-end", () => {
  test("status sends the bearer token and prints the response", async () => {
    const seen: Array<Record<string, string | undefined>> = [];
    const server: Server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, auth: req.headers["authorization"] });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tick: 7 }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const result = await runCtl(
        ["--base-url", `http://127.0.0.1:${port}`, "status"],
        { ...process.env, LIVECAM_TOKEN: "ctl-test-token" },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('"ok":true');
      expect(seen).toEqual([{ method: "GET", url: "/v1/status", auth: "Bearer ctl-test-token" }]);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });

  test("missing token exits 2 without printing any token", async () => {
    const env = { ...process.env };
    delete env["LIVECAM_TOKEN"];
    const result = await runCtl(["status"], env);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no token");
  });
});
