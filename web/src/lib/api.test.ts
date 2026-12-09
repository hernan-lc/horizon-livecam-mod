/**
 * Tests for the typed `/v1/*` client. A fake fetch captures the exact
 * request shape: method, Authorization header (token only there), and
 * JSON body. The token must never be persisted by the client.
 */

import { describe, expect, test } from "bun:test";
import { LivecamApi } from "./api.ts";

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(responseText: string, status = 200) {
  const calls: CapturedCall[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return {
      status,
      text: async () => responseText,
    } as Response;
  };
  return { calls, fetchFn };
}

describe("LivecamApi", () => {
  test("GET status sends only the bearer header and parses JSON", async () => {
    const { calls, fetchFn } = fakeFetch('{"ok":true,"tick":7}');
    const api = new LivecamApi(() => "  test-token-123456  ", fetchFn);
    const result = await api.getStatus();
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ ok: true, tick: 7 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/v1/status");
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(calls[0]?.init?.body).toBeUndefined();
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-token-123456");
  });

  test("POST teleport sends JSON body with content type", async () => {
    const { calls, fetchFn } = fakeFetch('{"ok":true}');
    const api = new LivecamApi(() => "tok", fetchFn);
    const result = await api.teleport({ player: "Cam", x: 1, y: 80, z: 2, yaw: 90 });
    expect(result.status).toBe(200);
    expect(calls[0]?.url).toBe("/v1/camera/teleport");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      player: "Cam",
      x: 1,
      y: 80,
      z: 2,
      yaw: 90,
    });
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers.Authorization).toBe("Bearer tok");
  });

  test("non-JSON responses keep raw text with a null json field", async () => {
    const api = new LivecamApi(
      () => "tok",
      async () => ({ status: 503, text: async () => "down" }) as Response,
    );
    const result = await api.getPlayers();
    expect(result).toEqual({ status: 503, text: "down", json: null });
  });

  test("network failure is reported as status 0 with error text, not a throw", async () => {
    const api = new LivecamApi(
      () => "tok",
      async () => {
        throw new Error("connection refused");
      },
    );
    const result = await api.getStatus();
    expect(result.status).toBe(0);
    expect(result.text).toMatch(/connection refused/);
    expect(result.json).toBeNull();
  });

  test("path and timelapse helpers hit their documented routes", async () => {
    const { calls, fetchFn } = fakeFetch('{"ok":true}');
    const api = new LivecamApi(() => "tok", fetchFn);
    await api.sendPath({ duration_ms: 1000, points: [[0, 80, 0, 0, 0], [1, 80, 0, 0, 0]] });
    await api.timelapseStart({ x: 0, y: 80, z: 0, tick_rate: 200 });
    await api.setTickRate(200);
    expect(calls.map((c) => c.url)).toEqual([
      "/v1/camera/path",
      "/v1/timelapse/start",
      "/v1/tick-rate",
    ]);
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ rate: 200 });
  });
});
