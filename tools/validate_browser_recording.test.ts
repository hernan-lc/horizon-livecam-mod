/**
 * Pure-helper tests for tools/validate_browser_recording.ts (Bun test):
 * secret scrubbing, tolerant status/recording parsing, OPFS path
 * normalization, `.mcpr` structural validation, chrome-path resolution,
 * the TypeScript static server, and modRequest against a loopback server.
 */

import { describe, expect, test } from "bun:test";
import { createServer, get as httpGet, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { brotliCompressSync } from "node:zlib";
import JSZip from "jszip";
import {
  HarnessError,
  OPFS_READ_JS,
  answerIsError,
  chromiumLaunchOptions,
  deepGet,
  extractPacketCount,
  extractRecordingPath,
  modRequest,
  normalizeOpfsRecordingPath,
  opfsReadScript,
  type Page,
  positionFrom,
  readOpfsFile,
  readOpfsFileOnce,
  recordingIsActive,
  rememberSecret,
  resolveChromePath,
  retryOpfsRead,
  rotationFrom,
  scrub,
  startServe,
  statusIsReady,
  validateMcpr,
} from "./validate_browser_recording.ts";

const SECRET = "vbr-test-secret-9f8e7d6c";

/** Raw HTTP request (no automatic `Accept-Encoding`/decompression, unlike fetch). */
async function rawRequest(
  baseUrl: string,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const url = new URL(requestPath, baseUrl);
  return await new Promise((resolve, reject) => {
    const req = httpGet(
      { hostname: url.hostname, port: url.port, path: url.pathname, method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
  });
}

function expectIsolationHeaders(headers: {
  get(name: string): string | null;
}): void {
  expect(headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(headers.get("cross-origin-embedder-policy")).toBe("require-corp");
}

describe("secret scrubbing", () => {
  test("scrub removes remembered secrets", () => {
    rememberSecret(SECRET);
    expect(scrub(`token is ${SECRET} ok`)).not.toContain(SECRET);
    expect(scrub(`token is ${SECRET} ok`)).toContain("***");
    expect(scrub(new Error(`boom ${SECRET}`))).toBe("boom ***");
  });
});

describe("deepGet and status parsing", () => {
  test("deepGet resolves dotted and nested keys", () => {
    const obj = { server: { loaded: true }, player: { name: "CameraBot" } };
    expect(deepGet(obj, "server.loaded", "loaded")).toBe(true);
    expect(deepGet(obj, "missing")).toBeNull();
    expect(deepGet({ a: [{ loaded: 1 }] }, "loaded")).toBe(1);
  });

  test("statusIsReady requires player, loaded, and no pending work", () => {
    const ready = {
      player: { name: "CameraBot" },
      server: { loaded: true },
      terrain_loading: false,
      pending_chunks: 0,
    };
    expect(statusIsReady(ready, "CameraBot")).toBe(true);
    expect(statusIsReady({ ...ready, pending_chunks: 3 }, "CameraBot")).toBe(false);
    expect(statusIsReady({ ...ready, player: { name: "Other" } }, "CameraBot")).toBe(false);
    expect(statusIsReady(JSON.stringify(ready), "CameraBot")).toBe(true);
    expect(statusIsReady("not json", "CameraBot")).toBe(false);
  });

  test("positionFrom and rotationFrom tolerate shapes", () => {
    const payload = {
      players: [{ name: "Other", position: [9, 9, 9] }],
      player: { name: "CameraBot", position: { x: 1, y: 2, z: 3 }, rotation: [90, 10] },
    };
    expect(positionFrom(payload, "CameraBot")).toEqual([1, 2, 3]);
    expect(rotationFrom(payload, "CameraBot")).toEqual([90, 10]);
    expect(positionFrom({ players: [] }, "CameraBot")).toBeNull();
    expect(rotationFrom({}, "CameraBot")).toEqual([0, 0]);
  });
});

describe("studio record answer parsing", () => {
  test("extractPacketCount", () => {
    expect(extractPacketCount({ packet_count: 120 })).toBe(120);
    expect(extractPacketCount({ packet_count: 120.9 })).toBe(120);
    expect(extractPacketCount("packets: 42")).toBe(42);
    expect(extractPacketCount({})).toBeNull();
  });

  test("recordingIsActive", () => {
    expect(recordingIsActive({ active: true })).toBe(true);
    expect(recordingIsActive({ status: "recording" })).toBe(true);
    expect(recordingIsActive("not recording")).toBe(false);
    expect(recordingIsActive({})).toBeNull();
  });

  test("extractRecordingPath", () => {
    expect(extractRecordingPath({ path: "recordings/a.mcpr" })).toBe("recordings/a.mcpr");
    expect(extractRecordingPath({ nested: ["x", "dir/b.mcpr"] })).toBe("dir/b.mcpr");
    expect(extractRecordingPath("saved to out.mcpr done")).toBe("out.mcpr");
    expect(extractRecordingPath({ path: "nope.txt" })).toBeNull();
  });

  test("answerIsError", () => {
    expect(answerIsError({ ok: false })).toBe(true);
    expect(answerIsError({ error: "boom" })).toBe(true);
    expect(answerIsError({ ok: true })).toBe(false);
    expect(answerIsError("error: nope")).toBe(true);
    // Real `studio record status` success carries `error: null`; key
    // presence alone must not be treated as failure (that misclassified
    // every segment as a local_clock fallback and skewed its timing).
    expect(answerIsError({ active: true, elapsed_ms: 1415, error: null, ok: true })).toBe(false);
    expect(answerIsError({ error: null })).toBe(false);
    expect(answerIsError({ error: "" })).toBe(false);
    expect(answerIsError({})).toBe(false);
    // Actual failures still fail, including `ok:false` with a null error.
    expect(answerIsError({ ok: false, error: null })).toBe(true);
    expect(answerIsError({ active: true, elapsed_ms: 1415, error: "boom", ok: true })).toBe(true);
  });
});

describe("normalizeOpfsRecordingPath", () => {
  test("absolute paths strip the leading slash", () => {
    expect(normalizeOpfsRecordingPath("/recordings/a.mcpr")).toBe("recordings/a.mcpr");
  });

  test("relative paths are prefixed with home/horizon", () => {
    expect(normalizeOpfsRecordingPath("recordings/a.mcpr")).toBe("home/horizon/recordings/a.mcpr");
    expect(normalizeOpfsRecordingPath("home/horizon/recordings/a.mcpr")).toBe(
      "home/horizon/recordings/a.mcpr",
    );
  });
});

describe("validateMcpr", () => {
  async function makeMcpr(entries: Record<string, string>): Promise<Uint8Array> {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(entries)) zip.file(name, content);
    return await zip.generateAsync({ type: "uint8array" });
  }

  test("accepts a structurally valid archive", async () => {
    const data = await makeMcpr({ "metaData.json": "{}", "recording.tmcpr": "packets" });
    await expect(validateMcpr(data)).resolves.toBeUndefined();
  });

  test("rejects non-zip bytes", async () => {
    await expect(validateMcpr(new TextEncoder().encode("not a zip"))).rejects.toBeInstanceOf(HarnessError);
    await expect(validateMcpr(new TextEncoder().encode("not a zip"))).rejects.toThrow(/not a zip/);
  });

  test("rejects missing entries and empty recording", async () => {
    const missing = await makeMcpr({ "metaData.json": "{}" });
    await expect(validateMcpr(missing)).rejects.toThrow(/missing recording\.tmcpr/);
    const empty = await makeMcpr({ "metaData.json": "{}", "recording.tmcpr": "" });
    await expect(validateMcpr(empty)).rejects.toThrow(/empty/);
  });
});

describe("readOpfsFile polling (OPFS flush race)", () => {
  const OPFS_PATH = "home/horizon/recordings/livecamweb_x.mcpr";
  const noPage = {} as unknown as Page;

  async function makeMcprBytes(entries: Record<string, string>): Promise<Buffer> {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(entries)) zip.file(name, content);
    return Buffer.from(await zip.generateAsync({ type: "uint8array" }));
  }

  function fakeClock() {
    let now = 0;
    const sleeps: number[] = [];
    return {
      sleeps,
      nowFn: () => now,
      sleepFn: async (ms: number): Promise<void> => {
        sleeps.push(ms);
        now += ms;
      },
    };
  }

  // Regression: passing the bare source string "async (path) => {...}" to
  // Playwright's page.evaluate evaluates the arrow function as an
  // expression and returns undefined WITHOUT invoking it, so the OPFS file
  // was never read. These tests emulate Playwright's evaluate semantics
  // (function -> invoked with arg; string -> evaluated as an expression,
  // function-valued results serialize to undefined) against stubbed
  // navigator.storage/btoa globals, proving the harness invokes the reader.
  describe("OPFS evaluate invocation semantics", () => {
    const PAYLOAD = new Uint8Array([0, 1, 2, 250, 251, 252, 65, 66, 67]);
    let flushed = false;

    function stubOpfsGlobals(): () => void {
      const g = globalThis as unknown as Record<string, unknown>;
      const savedNavigator = g["navigator"];
      const savedFlush = g["horizonFlush"];
      const savedBtoa = g["btoa"];
      const fileHandle = {
        getFile: async () => ({ arrayBuffer: async () => PAYLOAD.buffer.slice(0) }),
      };
      const makeDir = (leaf: boolean): unknown => ({
        getDirectoryHandle: async () => makeDir(leaf),
        getFileHandle: async () => fileHandle,
      });
      g["navigator"] = {
        storage: { getDirectory: async () => makeDir(false) },
      };
      g["horizonFlush"] = async () => {
        flushed = true;
      };
      g["btoa"] = (data: string) => Buffer.from(data, "binary").toString("base64");
      return () => {
        g["navigator"] = savedNavigator;
        g["horizonFlush"] = savedFlush;
        g["btoa"] = savedBtoa;
      };
    }

    /** Fake Playwright page: functions are invoked with the arg; strings are
     * evaluated as expressions (a bare function value yields undefined). */
    function fakePlaywrightPage(): Page {
      return {
        evaluate: async (scriptOrFn: unknown, arg?: unknown) => {
          if (typeof scriptOrFn === "function") {
            return await (scriptOrFn as (a: unknown) => Promise<unknown>)(arg);
          }
          const value = (0, eval)(String(scriptOrFn)) as unknown;
          if (typeof value === "function") return undefined;
          return await value;
        },
      } as unknown as Page;
    }

    test("readOpfsFileOnce invokes the reader function and decodes the file", async () => {
      const restore = stubOpfsGlobals();
      flushed = false;
      try {
        const page = fakePlaywrightPage();
        const data = await readOpfsFileOnce(page, OPFS_PATH);
        expect(Buffer.from(data).equals(Buffer.from(PAYLOAD))).toBe(true);
        expect(flushed).toBe(true);
      } finally {
        restore();
      }
    });

    test("the bare reader source string does NOT invoke (documents the bug)", async () => {
      const restore = stubOpfsGlobals();
      try {
        const page = fakePlaywrightPage();
        const result = await (page.evaluate as unknown as (s: string, a: string) => Promise<unknown>)(
          OPFS_READ_JS,
          OPFS_PATH,
        );
        expect(result).toBeUndefined();
      } finally {
        restore();
      }
    });

    test("opfsReadScript is an invoked expression yielding the file contents", async () => {
      const restore = stubOpfsGlobals();
      flushed = false;
      try {
        const script = opfsReadScript(OPFS_PATH);
        const value = await (0, eval)(script);
        expect(Buffer.from(String(value), "base64").equals(Buffer.from(PAYLOAD))).toBe(true);
        expect(flushed).toBe(true);
      } finally {
        restore();
      }
    });
  });

  test("retries transient empty reads until nonempty valid data", async () => {
    const valid = await makeMcprBytes({ "metaData.json": "{}", "recording.tmcpr": "packets" });
    const clock = fakeClock();
    let calls = 0;
    const data = await readOpfsFile(noPage, OPFS_PATH, {
      timeoutMs: 1000,
      intervalMs: 10,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      readOnceFn: async () => {
        calls += 1;
        return calls < 3 ? Buffer.alloc(0) : valid;
      },
    });
    expect(data.equals(valid)).toBe(true);
    expect(calls).toBe(3);
    expect(clock.sleeps).toEqual([10, 10]);
  });

  test("retries transient errors and structurally invalid archives until valid", async () => {
    const valid = await makeMcprBytes({ "metaData.json": "{}", "recording.tmcpr": "packets" });
    const emptyRecording = await makeMcprBytes({ "metaData.json": "{}", "recording.tmcpr": "" });
    const truncated = Buffer.from("not a zip yet");
    const clock = fakeClock();
    let calls = 0;
    const data = await readOpfsFile(noPage, OPFS_PATH, {
      timeoutMs: 1000,
      intervalMs: 10,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
      readOnceFn: async () => {
        calls += 1;
        if (calls === 1) {
          throw new HarnessError(`browser OPFS read of '${OPFS_PATH}' returned no data`);
        }
        if (calls === 2) return truncated;
        if (calls === 3) return emptyRecording;
        return valid;
      },
    });
    expect(data.equals(valid)).toBe(true);
    expect(calls).toBe(4);
  });

  test("timeout preserves the exact last error and never succeeds on empty reads", async () => {
    const clock = fakeClock();
    const sentinel = new HarnessError(`browser OPFS read of '${OPFS_PATH}' returned no data`);
    let calls = 0;
    let caught: unknown = null;
    try {
      await readOpfsFile(noPage, OPFS_PATH, {
        timeoutMs: 25,
        intervalMs: 10,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        readOnceFn: async () => {
          calls += 1;
          throw sentinel;
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(sentinel);
    expect(calls).toBeGreaterThan(1);

    const clock2 = fakeClock();
    caught = null;
    await expect(
      readOpfsFile(noPage, OPFS_PATH, {
        timeoutMs: 25,
        intervalMs: 10,
        sleepFn: clock2.sleepFn,
        nowFn: clock2.nowFn,
        readOnceFn: async () => Buffer.alloc(0),
      }),
    ).rejects.toThrow(`browser OPFS read of '${OPFS_PATH}' returned no data`);
  });

  test("timeoutMs 0 is a single attempt preserving the exact error", async () => {
    const clock = fakeClock();
    const sentinel = new HarnessError("boom");
    let calls = 0;
    let caught: unknown = null;
    try {
      await readOpfsFile(noPage, OPFS_PATH, {
        timeoutMs: 0,
        intervalMs: 10,
        sleepFn: clock.sleepFn,
        nowFn: clock.nowFn,
        readOnceFn: async () => {
          calls += 1;
          throw sentinel;
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(sentinel);
    expect(calls).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  test("fake page: empty payloads are retried until a valid payload succeeds", async () => {
    const valid = await makeMcprBytes({ "metaData.json": "{}", "recording.tmcpr": "packets" });
    const validB64 = valid.toString("base64");
    let evals = 0;
    const page = {
      evaluate: async () => {
        evals += 1;
        return evals < 3 ? "" : validB64;
      },
    } as unknown as Page;
    const clock = fakeClock();
    const data = await readOpfsFile(page, OPFS_PATH, {
      timeoutMs: 1000,
      intervalMs: 10,
      sleepFn: clock.sleepFn,
      nowFn: clock.nowFn,
    });
    expect(data.equals(valid)).toBe(true);
    expect(evals).toBe(3);
  });

  test("single-attempt read rejects an empty payload as no data", async () => {
    const page = { evaluate: async () => "" } as unknown as Page;
    await expect(readOpfsFileOnce(page, OPFS_PATH)).rejects.toThrow(
      `browser OPFS read of '${OPFS_PATH}' returned no data`,
    );
  });

  test("validateFn null disables structural validation for non-recording reads", async () => {
    const clock = fakeClock();
    let calls = 0;
    const data = await retryOpfsRead(
      async () => {
        calls += 1;
        return calls < 2 ? Buffer.alloc(0) : Buffer.from("hello");
      },
      "some/file.txt",
      { timeoutMs: 1000, intervalMs: 10, sleepFn: clock.sleepFn, nowFn: clock.nowFn, validateFn: null },
    );
    expect(data.toString("utf-8")).toBe("hello");
    expect(calls).toBe(2);
  });
});

describe("chrome path resolution", () => {
  test("--chrome-path wins over CHROME_PATH", () => {
    expect(resolveChromePath("/flag/chrome", { CHROME_PATH: "/env/chrome" })).toBe("/flag/chrome");
    expect(resolveChromePath(undefined, { CHROME_PATH: "/env/chrome" })).toBe("/env/chrome");
    expect(resolveChromePath(undefined, {})).toBeUndefined();
    expect(resolveChromePath("", { CHROME_PATH: "/env/chrome" })).toBe("/env/chrome");
  });

  test("launch options use executablePath instead of channel when set", () => {
    const withPath = chromiumLaunchOptions({ chromePath: "/x/chrome", headless: true, env: {} });
    expect(withPath.executablePath).toBe("/x/chrome");
    expect(withPath.channel).toBeUndefined();
    const without = chromiumLaunchOptions({ headless: false, env: {} });
    expect(without.channel).toBe("chromium");
    expect(without.executablePath).toBeUndefined();
    expect(without.headless).toBe(false);
  });
});

describe("modRequest", () => {
  test("returns status and parsed body, sends bearer token, surfaces HTTP errors as values", async () => {
    let seenAuth: string | undefined;
    let seenPath: string | undefined;
    const server: Server = createServer((req, res) => {
      seenAuth = req.headers["authorization"];
      seenPath = req.url;
      if (req.url === "/v1/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const base = `http://127.0.0.1:${port}`;
      const [code, payload] = await modRequest(base, "tok123", "GET", "/v1/status");
      expect(code).toBe(200);
      expect(payload).toEqual({ ok: true });
      expect(seenAuth).toBe("Bearer tok123");
      expect(seenPath).toBe("/v1/status");

      const [code2, payload2] = await modRequest(base, "tok123", "GET", "/nope");
      expect(code2).toBe(401);
      expect(payload2).toEqual({ error: "unauthorized" });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });
});

describe("static web server (serve.py replacement)", () => {
  test("serves dist, SPA fallback, and a resources file; blocks traversal", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "livecam-serve-"));
    const webRoot = path.join(tmp, "webroot");
    const dist = path.join(webRoot, "web", "dist");
    mkdirSync(path.join(dist, "assets"), { recursive: true });
    writeFileSync(path.join(dist, "index.html"), "<h1>horizon</h1>");
    writeFileSync(path.join(dist, "assets", "app.js"), "console.log(1);");
    writeFileSync(path.join(tmp, "secret.txt"), "TOPSECRET");
    const resourcesFile = path.join(tmp, "horizon-web-resources.zip");
    writeFileSync(resourcesFile, "RESBYTES");

    const serve = await startServe(webRoot, resourcesFile);
    try {
      const index = await fetch(`${serve.baseUrl}/`);
      expect(index.status).toBe(200);
      expectIsolationHeaders(index.headers);
      expect(index.headers.get("cache-control")).toBe("no-cache");
      expect(await index.text()).toContain("horizon");

      const js = await fetch(`${serve.baseUrl}/assets/app.js`);
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toContain("javascript");
      expectIsolationHeaders(js.headers);
      expect(await js.text()).toContain("console.log");

      const resZip = await fetch(`${serve.baseUrl}/resources.zip`);
      expect(resZip.status).toBe(200);
      expect(await resZip.text()).toBe("RESBYTES");

      const localResources = await fetch(`${serve.baseUrl}/local-resources.zip`);
      expect(localResources.status).toBe(200);
      expect(localResources.headers.get("content-type")).toContain("application/zip");
      expectIsolationHeaders(localResources.headers);
      expect(localResources.headers.get("cache-control")).toBe("no-cache");
      expect(await localResources.text()).toBe("RESBYTES");

      const bareResources = await fetch(`${serve.baseUrl}/resources`);
      expect(bareResources.status).toBe(200);
      expect(await bareResources.text()).toBe("RESBYTES");

      const byBasename = await fetch(`${serve.baseUrl}/horizon-web-resources.zip`);
      expect(byBasename.status).toBe(200);
      expect(await byBasename.text()).toBe("RESBYTES");

      const spa = await fetch(`${serve.baseUrl}/some/route`);
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain("horizon");

      const missing = await fetch(`${serve.baseUrl}/nope.png`);
      expect(missing.status).toBe(404);

      const traversal = await fetch(`${serve.baseUrl}/%2e%2e/secret.txt`);
      expect(traversal.status).not.toBe(200);
      expect(await traversal.text()).not.toContain("TOPSECRET");

      const post = await fetch(`${serve.baseUrl}/`, { method: "POST" });
      expect(post.status).toBe(405);

      const head = await fetch(`${serve.baseUrl}/assets/app.js`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("15");
      expect(await head.text()).toBe("");
    } finally {
      await serve.terminate();
    }
  });

  test("serves precompressed .br siblings only when br is accepted", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "livecam-serve-"));
    const webRoot = path.join(tmp, "webroot");
    const dist = path.join(webRoot, "web", "dist");
    mkdirSync(path.join(dist, "assets"), { recursive: true });

    const indexBody = "<h1>horizon</h1>";
    const jsBody = "console.log(1);";
    const wasmBody = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 1, 2, 3]);
    const plainBody = "console.log(2);";
    const indexBr = brotliCompressSync(indexBody);
    const jsBr = brotliCompressSync(jsBody);
    const wasmBr = brotliCompressSync(wasmBody);

    writeFileSync(path.join(dist, "index.html"), indexBody);
    writeFileSync(path.join(dist, "index.html.br"), indexBr);
    writeFileSync(path.join(dist, "assets", "app.js"), jsBody);
    writeFileSync(path.join(dist, "assets", "app.js.br"), jsBr);
    writeFileSync(path.join(dist, "assets", "game.wasm"), wasmBody);
    writeFileSync(path.join(dist, "assets", "game.wasm.br"), wasmBr);
    writeFileSync(path.join(dist, "assets", "plain.js"), plainBody);
    writeFileSync(path.join(tmp, "horizon-web-resources.zip"), "RESBYTES");

    const serve = await startServe(webRoot, path.join(tmp, "horizon-web-resources.zip"));
    try {
      // br accepted: the .br sibling is served with the target MIME type.
      const js = await rawRequest(serve.baseUrl, "/assets/app.js", {
        headers: { "Accept-Encoding": "gzip, br" },
      });
      expect(js.status).toBe(200);
      expect(js.headers["content-encoding"]).toBe("br");
      expect(js.headers["vary"]).toContain("Accept-Encoding");
      expect(js.headers["content-type"]).toContain("text/javascript");
      expect(js.headers["content-length"]).toBe(String(jsBr.length));
      expect(js.headers["cache-control"]).toBe("no-cache");
      expect(js.headers["cross-origin-opener-policy"]).toBe("same-origin");
      expect(js.headers["cross-origin-embedder-policy"]).toBe("require-corp");
      expect(js.body.equals(jsBr)).toBe(true);

      const wasm = await rawRequest(serve.baseUrl, "/assets/game.wasm", {
        headers: { "Accept-Encoding": "br" },
      });
      expect(wasm.status).toBe(200);
      expect(wasm.headers["content-encoding"]).toBe("br");
      expect(wasm.headers["vary"]).toContain("Accept-Encoding");
      expect(wasm.headers["content-type"]).toBe("application/wasm");
      expect(wasm.headers["content-length"]).toBe(String(wasmBr.length));
      expect(wasm.body.equals(wasmBr)).toBe(true);

      const index = await rawRequest(serve.baseUrl, "/", {
        headers: { "Accept-Encoding": "br" },
      });
      expect(index.status).toBe(200);
      expect(index.headers["content-encoding"]).toBe("br");
      expect(index.headers["content-type"]).toContain("text/html");
      expect(index.body.equals(indexBr)).toBe(true);

      // HEAD with br: brotli headers/length, no body.
      const headBr = await rawRequest(serve.baseUrl, "/assets/app.js", {
        method: "HEAD",
        headers: { "Accept-Encoding": "br" },
      });
      expect(headBr.status).toBe(200);
      expect(headBr.headers["content-encoding"]).toBe("br");
      expect(headBr.headers["content-length"]).toBe(String(jsBr.length));
      expect(headBr.headers["content-type"]).toContain("text/javascript");
      expect(headBr.body.length).toBe(0);

      // br not accepted: the original file is served unencoded.
      const plain = await rawRequest(serve.baseUrl, "/assets/app.js", {
        headers: { "Accept-Encoding": "gzip" },
      });
      expect(plain.status).toBe(200);
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.headers["content-length"]).toBe(String(Buffer.byteLength(jsBody)));
      expect(plain.body.toString("utf-8")).toBe(jsBody);

      const refused = await rawRequest(serve.baseUrl, "/assets/app.js", {
        headers: { "Accept-Encoding": "gzip, br;q=0" },
      });
      expect(refused.status).toBe(200);
      expect(refused.headers["content-encoding"]).toBeUndefined();
      expect(refused.body.toString("utf-8")).toBe(jsBody);

      // br accepted but no .br sibling exists: fall back to the original.
      const noSibling = await rawRequest(serve.baseUrl, "/assets/plain.js", {
        headers: { "Accept-Encoding": "br" },
      });
      expect(noSibling.status).toBe(200);
      expect(noSibling.headers["content-encoding"]).toBeUndefined();
      expect(noSibling.body.toString("utf-8")).toBe(plainBody);
    } finally {
      await serve.terminate();
    }
  });

  test("serves a resources directory under /resources/ and as root fallback", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "livecam-serve-"));
    const webRoot = path.join(tmp, "webroot");
    const dist = path.join(webRoot, "web", "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(dist, "index.html"), "index");
    const resourcesDir = path.join(tmp, "resources");
    mkdirSync(resourcesDir, { recursive: true });
    writeFileSync(path.join(resourcesDir, "pack.txt"), "PACK");

    const serve = await startServe(webRoot, resourcesDir);
    try {
      const mounted = await fetch(`${serve.baseUrl}/resources/pack.txt`);
      expect(mounted.status).toBe(200);
      expect(await mounted.text()).toBe("PACK");

      const fallback = await fetch(`${serve.baseUrl}/pack.txt`);
      expect(fallback.status).toBe(200);
      expect(await fallback.text()).toBe("PACK");
    } finally {
      await serve.terminate();
    }
  });
});
