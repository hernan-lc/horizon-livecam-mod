#!/usr/bin/env bun
/**
 * Dev-only end-to-end validation harness for browser `.mcpr` recording.
 *
 * This is NOT part of the runtime mod: the Rust server mod cannot render or
 * record. This harness instead starts a Horizon web server + web relay,
 * autoplays a browser client as the camera player, drives a short timelapse
 * through the livecam mod's HTTP API, runs the browser client's own
 * `studio record start|status|stop` controls, then pulls the resulting
 * `.mcpr` out of the browser's OPFS and structurally validates it.
 *
 * The static web server is implemented in TypeScript (see
 * {@link StaticWebServer}); this harness never invokes Horizon Web's
 * `web/serve.py`. It serves `web/dist` plus the `--resources` file/directory.
 *
 * The mod token is read from `--mod-token` / `$LIVECAM_TOKEN` and is never
 * printed. Example:
 *
 *     LIVECAM_TOKEN=... bun run tools/validate_browser_recording.ts \
 *         --server HOST:PORT --web-root /path/to/horizon \
 *         --resources /path/to/resources --out /tmp/livecamweb.mcpr
 *
 * Browser executable: `--chrome-path` wins, then `$CHROME_PATH`, then the
 * Playwright-downloaded Chromium (`channel: "chromium"`). Headed mode is
 * used whenever `$DISPLAY` is set (Xvfb-compatible), exactly as before.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer as createNetServer, connect as netConnect } from "node:net";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import * as path from "node:path";
import JSZip from "jszip";
import type { Browser, Page } from "playwright";
import { isMainModule, optFloat, optString, parseArgv, requiredString, UsageError } from "./args.ts";

// Same WebGPU/SwiftShader flags used by Horizon Web, plus autoplay allowed.
export const CHROMIUM_ARGS: string[] = [
  "--enable-unsafe-webgpu",
  "--use-webgpu-adapter=swiftshader",
  "--ignore-gpu-blocklist",
  "--enable-unsafe-swiftshader",
  "--disable-features=Vulkan",
  "--autoplay-policy=no-user-gesture-required",
];

/** Analog of Python's `KeyboardInterrupt`: cleanup runs, then it propagates. */
export class InterruptError extends Error {
  constructor(message = "interrupted") {
    super(message);
    this.name = "InterruptError";
  }
}

const SECRETS: string[] = [];

export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessError";
  }
}

export function scrub(text: unknown): string {
  let out = text instanceof Error ? text.message : String(text);
  for (const secret of SECRETS) {
    if (secret) out = out.split(secret).join("***");
  }
  return out;
}

export function rememberSecret(value: unknown): void {
  if (value === null || value === undefined) return;
  const text = String(value);
  if (text && !SECRETS.includes(text)) SECRETS.push(text);
}

/** Python `repr`-ish formatting for `%r` slots in preserved messages. */
export function reprValue(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") {
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (typeof value === "number") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python truthiness (empty list/dict/str/0/None/False are falsy). */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new InterruptError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new InterruptError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Absolute, symlink-resolved form of a CLI path (`~` expanded). Child
 * processes (relay) run with cwd inside the web root, so relative
 * `--web-root`/`--resources` must be canonicalized first. Nonexistent
 * paths are resolved against the cwd without requiring existence.
 */
export function canonicalPath(input: string): string {
  let expanded = input;
  if (expanded === "~") expanded = homedir();
  else if (expanded.startsWith("~/")) expanded = path.join(homedir(), expanded.slice(2));
  try {
    return realpathSync(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export interface ManagedHandle {
  readonly label: string;
  poll(): number | null;
  tail(limit?: number): string;
  terminate(): Promise<void>;
}

export class ManagedProcess implements ManagedHandle {
  readonly label: string;
  readonly cmd: string[];
  readonly proc: ChildProcess;
  private logText = "";
  private exited = false;
  private exitCode: number | null = null;
  private exitWaiters: Array<() => void> = [];

  constructor(cmd: string[], cwd: string, label: string) {
    this.label = label;
    this.cmd = cmd;
    try {
      this.proc = spawn(cmd[0] as string, cmd.slice(1), {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      throw new HarnessError(`failed to start ${label}: ${scrub(error)}`);
    }
    const append = (chunk: Buffer) => {
      this.logText += chunk.toString("utf-8");
      if (this.logText.length > 65536) this.logText = this.logText.slice(-65536);
    };
    this.proc.stdout?.on("data", append);
    this.proc.stderr?.on("data", append);
    this.proc.once("error", (error) => {
      this.logText += `${scrub(error)}\n`;
      this.finish(null);
    });
    this.proc.once("exit", (code) => this.finish(code));
  }

  private finish(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    const waiters = this.exitWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  poll(): number | null {
    if (!this.exited) return null;
    return this.exitCode ?? -1;
  }

  tail(limit = 2000): string {
    return scrub(this.logText.slice(-limit));
  }

  private waitExit(timeoutMs: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== onExit);
        resolve();
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve();
      };
      this.exitWaiters.push(onExit);
    });
  }

  async terminate(): Promise<void> {
    try {
      if (this.exited) return;
      this.proc.kill("SIGTERM");
      await this.waitExit(5000);
      if (!this.exited) {
        this.proc.kill("SIGKILL");
        await this.waitExit(5000);
      }
      this.proc.stdout?.destroy();
      this.proc.stderr?.destroy();
    } catch {
      // Best-effort process cleanup, mirroring the Python harness.
    }
  }
}

export function startManaged(cmd: string[], cwd: string, label: string): ManagedProcess {
  const proc = new ManagedProcess(cmd, cwd, label);
  console.error(`started ${label} (pid ${proc.pid})`);
  return proc;
}

export async function waitForHttp(
  managed: ManagedHandle,
  url: string,
  timeout = 30,
): Promise<void> {
  const deadline = Date.now() + timeout * 1000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    const code = managed.poll();
    if (code !== null) {
      throw new HarnessError(`${managed.label} exited with code ${code}:\n${managed.tail()}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      // Drain the body so loopback sockets close promptly.
      await response.arrayBuffer().catch(() => undefined);
      if (response.status < 500) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (managed.poll() !== null) {
        throw new HarnessError(
          `${managed.label} exited with code ${managed.poll()}:\n${managed.tail()}`,
        );
      }
    }
    await sleep(250);
  }
  throw new HarnessError(
    `timed out waiting for ${managed.label} at ${url} (${scrub(lastError)}); output:\n${managed.tail()}`,
  );
}

export async function waitForTcp(
  managed: ManagedHandle,
  host: string,
  port: number,
  timeout = 30,
): Promise<void> {
  const deadline = Date.now() + timeout * 1000;
  while (Date.now() < deadline) {
    const code = managed.poll();
    if (code !== null) {
      throw new HarnessError(`${managed.label} exited with code ${code}:\n${managed.tail()}`);
    }
    const ok = await new Promise<boolean>((resolve) => {
      const socket = netConnect({ host, port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
      socket.setTimeout(2000, () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await sleep(250);
  }
  throw new HarnessError(
    `timed out waiting for ${managed.label} on ${host}:${port}; output:\n${managed.tail()}`,
  );
}

// ---------------------------------------------------------------------------
// livecam mod HTTP API (Bearer token; token never printed)
// ---------------------------------------------------------------------------

export function tryJson(text: unknown, fallback: unknown = null): unknown {
  if (typeof text !== "string") return fallback;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fallback;
  }
}

export type ModRequestFn = (
  modBase: string,
  token: string,
  method: string,
  reqPath: string,
  body?: unknown,
  timeout?: number,
) => Promise<[number, unknown]>;

export const modRequest: ModRequestFn = async (modBase, token, method, reqPath, body, timeout = 20) => {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let data: string | undefined;
  if (body !== undefined && body !== null) {
    data = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  let response: Response;
  try {
    response = await fetch(modBase.replace(/\/$/, "") + reqPath, {
      method,
      headers,
      body: data,
      signal: AbortSignal.timeout(timeout * 1000),
    });
  } catch (error) {
    const reason =
      (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message ?? error;
    throw new HarnessError(`livecam mod request ${method} ${reqPath} failed: ${scrub(reason)}`);
  }
  const text = await response.text();
  return [response.status, tryJson(text, text)];
};

// ---------------------------------------------------------------------------
// Browser-control websocket (operator side)
// ---------------------------------------------------------------------------

function answerPayload(parsed: unknown): unknown {
  /** Unwrap a JSON answer envelope if one is present. */
  if (isPlainObject(parsed)) {
    for (const key of ["reply", "result", "output", "response", "value"]) {
      if (key in parsed) {
        const inner = parsed[key];
        return typeof inner === "string" ? tryJson(inner, inner) : inner;
      }
    }
  }
  return parsed;
}

function matchesLine(parsed: unknown, line: string): boolean {
  /** True when an answer's envelope names the sent command line exactly. */
  return isPlainObject(parsed) && parsed["line"] === line;
}

interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

type WebSocketCtor = new (url: string) => WebSocketLike;

function webSocketCtor(): WebSocketCtor {
  const ctor = (globalThis as unknown as { WebSocket?: WebSocketCtor }).WebSocket;
  if (!ctor) {
    throw new HarnessError(
      "global WebSocket is unavailable; run under Bun or Node >= 22",
    );
  }
  return ctor;
}

const MESSAGE_TIMEOUT = Symbol("message-timeout");

async function messageToText(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (data && typeof data === "object" && "text" in data && typeof (data as { text: unknown }).text === "function") {
    return await (data as { text(): Promise<string> }).text();
  }
  return String(data);
}

/** Minimal control-client surface used by the harnesses (and test fakes). */
export interface ControlClientLike {
  control(line: string, timeout?: number, signal?: AbortSignal): Promise<unknown>;
  close(): void;
}

/**
 * Operator websocket to the relay's camera-control endpoint.
 *
 * `control(line)` sends one bare command line and matches the answer back
 * to it by the JSON envelope's `line` field exactly (the relay replies with
 * envelopes like `{"line":"status","reply":{...}}` or
 * `{"line":"...","error":"..."}`), unwrapping the `reply` payload.
 */
export class ControlClient implements ControlClientLike {
  private queue: unknown[] = [];
  private waiters: Array<{
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
  }> = [];
  private closeError: HarnessError | null = null;

  private constructor(private readonly ws: WebSocketLike) {
    ws.addEventListener("message", (event: { data?: unknown }) => {
      void messageToText(event.data).then((text) => this.deliver(text));
    });
    ws.addEventListener("close", () => {
      const error = new HarnessError("control websocket closed");
      this.closeError = this.closeError ?? error;
      const waiters = this.waiters.splice(0);
      for (const waiter of waiters) waiter.reject(this.closeError);
    });
    ws.addEventListener("error", (event: { data?: unknown }) => {
      const error = new HarnessError(`control websocket error: ${scrub(event.data ?? "unknown")}`);
      this.closeError = this.closeError ?? error;
      const waiters = this.waiters.splice(0);
      for (const waiter of waiters) waiter.reject(this.closeError);
    });
  }

  static async connect(url: string): Promise<ControlClient> {
    try {
      const token = new URL(url).searchParams.get("token");
      if (token) rememberSecret(token);
    } catch {
      // Unparseable URL: the WebSocket constructor below reports it.
    }
    const ws = new (webSocketCtor())(url);
    const client = new ControlClient(ws);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new HarnessError("timed out connecting control websocket"));
      }, 15000);
      const onOpen = () => {
        clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        resolve();
      };
      const onError = (event: { data?: unknown }) => {
        clearTimeout(timer);
        reject(new HarnessError(`control websocket connect failed: ${scrub(event.data ?? "error")}`));
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
    });
    return client;
  }

  private deliver(message: unknown): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(message);
    else this.queue.push(message);
  }

  private async nextMessage(timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.queue.length > 0) return this.queue.shift();
    if (this.closeError) throw this.closeError;
    if (signal?.aborted) throw new InterruptError();
    return await new Promise<unknown>((resolve, reject) => {
      const waiter = {
        resolve: (value: unknown) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error: unknown) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        signal?.removeEventListener("abort", onAbort);
        resolve(MESSAGE_TIMEOUT);
      }, Math.max(0, timeoutMs));
      const onAbort = () => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        clearTimeout(timer);
        reject(new InterruptError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }

  async control(line: string, timeout = 30, signal?: AbortSignal): Promise<unknown> {
    // Drain any stale unsolicited pushes so the answer matched below
    // belongs to this line, not to an earlier broadcast.
    this.queue.length = 0;
    try {
      this.ws.send(`${line}\n`);
    } catch (error) {
      throw new HarnessError(`control websocket failed sending ${reprValue(line)}: ${scrub(error)}`);
    }
    const deadline = Date.now() + timeout * 1000;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      let message: unknown;
      try {
        message = await this.nextMessage(Math.min(500, remaining), signal);
      } catch (error) {
        if (error instanceof InterruptError) throw error;
        throw new HarnessError(`control websocket failed waiting for ${reprValue(line)}: ${scrub(error)}`);
      }
      if (message === MESSAGE_TIMEOUT) continue;
      const text = String(message);
      const parsed = tryJson(text);
      if (matchesLine(parsed, line)) {
        return answerPayload(parsed);
      }
    }
    throw new HarnessError(`timed out waiting for control answer to ${reprValue(line)}`);
  }
}

export function connectControlClient(url: string): Promise<ControlClient> {
  return ControlClient.connect(url);
}

// ---------------------------------------------------------------------------
// Tolerant parsing of browser `status` / `studio record ...` answers
// ---------------------------------------------------------------------------

export function deepGet(obj: unknown, ...keys: string[]): unknown {
  /** Look up keys through nested dicts and dotted keys ('server.loaded'). */
  const search = (value: unknown, wanted: string[]): unknown => {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = search(item, wanted);
        if (found !== null && found !== undefined) return found;
      }
      return null;
    }
    if (isPlainObject(value)) {
      for (const key of wanted) {
        if (key in value) return value[key];
      }
      for (const key of wanted) {
        const dot = key.indexOf(".");
        if (dot > 0) {
          const head = key.slice(0, dot);
          const rest = key.slice(dot + 1);
          if (head in value) {
            const found = search(value[head], [rest]);
            if (found !== null && found !== undefined) return found;
          }
        }
      }
      for (const inner of Object.values(value)) {
        const found = search(inner, wanted);
        if (found !== null && found !== undefined) return found;
      }
    }
    return null;
  };
  return search(obj, keys);
}

export function statusIsReady(status: unknown, name: string): boolean {
  let parsed: unknown = status;
  if (typeof parsed === "string") parsed = tryJson(parsed, null);
  if (!isPlainObject(parsed)) return false;
  const player = deepGet(parsed, "player");
  let playerOk = false;
  if (isPlainObject(player)) {
    const playerName = "name" in player ? player["name"] : name;
    playerOk = playerName === name;
  } else if (typeof player === "string") {
    playerOk = player === name;
  }
  const loaded = deepGet(parsed, "server.loaded", "loaded");
  const terrainLoading = deepGet(parsed, "terrain_loading", "terrainLoading");
  const pending = deepGet(parsed, "pending_chunks", "pendingChunks");
  const pendingOk =
    pending === null ||
    pending === undefined ||
    pending === 0 ||
    pending === false ||
    (Array.isArray(pending) && pending.length === 0) ||
    (isPlainObject(pending) && Object.keys(pending).length === 0);
  return Boolean(playerOk && loaded === true && !pyTruthy(terrainLoading) && pendingOk);
}

function strictNumber(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) {
    return Number(value);
  }
  return null;
}

export function positionFrom(obj: unknown, name: string): number[] | null {
  /** Best-effort [x, y, z] for `name` from a status/players payload. */
  let root: unknown = obj;
  if (typeof root === "string") root = tryJson(root, null);
  const candidates: unknown[] = [];
  if (isPlainObject(root)) {
    const players = root["players"];
    if (Array.isArray(players)) candidates.push(...players);
    const player = root["player"];
    if (isPlainObject(player) || Array.isArray(player)) candidates.push(player);
    candidates.push(root);
  }
  for (const candidate of candidates) {
    if (isPlainObject(candidate)) {
      const candidateName = candidate["name"];
      if (candidateName !== null && candidateName !== undefined && candidateName !== name) continue;
      const pos = candidate["position"];
      if (Array.isArray(pos) && pos.length >= 3) {
        const values = [strictNumber(pos[0]), strictNumber(pos[1]), strictNumber(pos[2])];
        if (values.every((v) => v !== null)) return values as number[];
      }
      if (isPlainObject(pos)) {
        const values = [strictNumber(pos["x"]), strictNumber(pos["y"]), strictNumber(pos["z"])];
        if (values.every((v) => v !== null)) return values as number[];
      }
    }
  }
  return null;
}

export function rotationFrom(obj: unknown, name: string): [number, number] {
  let root: unknown = obj;
  if (typeof root === "string") root = tryJson(root, null);
  if (isPlainObject(root)) {
    const pools: unknown[] = [root["player"]];
    if (Array.isArray(root["players"])) pools.push(...(root["players"] as unknown[]));
    for (const pool of pools) {
      if (isPlainObject(pool)) {
        const poolName = pool["name"];
        if (poolName === null || poolName === undefined || poolName === name) {
          const rot = pool["rotation"];
          if (Array.isArray(rot) && rot.length >= 2) {
            return [Number(rot[0]), Number(rot[1])];
          }
        }
      }
    }
  }
  return [0.0, 0.0];
}

export function extractPacketCount(answer: unknown): number | null {
  const value = deepGet(answer, "packet_count", "packetCount", "packets");
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Math.trunc(value);
  if (typeof answer === "string") {
    let match = answer.match(/packet[_ ]?count\D*(\d+)/i);
    if (!match) match = answer.match(/\bpackets?\D*(\d+)/i);
    if (match) return Number.parseInt(match[1] as string, 10);
  }
  return null;
}

export function recordingIsActive(answer: unknown): boolean | null {
  if (isPlainObject(answer)) {
    for (const key of ["active", "recording"]) {
      if (typeof answer[key] === "boolean") return answer[key] as boolean;
    }
    const state = answer["status"] || answer["state"];
    if (typeof state === "string") {
      return ["active", "recording", "started"].includes(state.trim().toLowerCase());
    }
    return null;
  }
  if (typeof answer === "string") {
    const text = answer.toLowerCase();
    if (text.includes("inactive") || text.includes("not recording")) return false;
    if (/\bactive\b/.test(text) || text.trim() === "recording") return true;
  }
  return null;
}

export function extractRecordingPath(answer: unknown): string | null {
  /** Find the `.mcpr` path in a `studio record stop` answer. */
  if (isPlainObject(answer)) {
    for (const key of ["path", "file", "mcpr", "recording"]) {
      const value = answer[key];
      if (typeof value === "string" && value.includes(".mcpr")) return value;
    }
    for (const value of Object.values(answer)) {
      const found = extractRecordingPath(value);
      if (found) return found;
    }
  } else if (Array.isArray(answer)) {
    for (const value of answer) {
      const found = extractRecordingPath(value);
      if (found) return found;
    }
  } else if (typeof answer === "string") {
    const match = answer.match(/[^\s"']+\.mcpr/);
    if (match) return match[0];
  }
  return null;
}

export function answerIsError(answer: unknown): boolean {
  if (isPlainObject(answer)) {
    if (answer["ok"] === false) return true;
    if (!("error" in answer)) return false;
    const error = answer["error"];
    // Real `studio record status` replies carry `"error": null` on success
    // (e.g. `{active:true, elapsed_ms:1415, error:null, ok:true}`), so mere
    // presence of the key is not a failure; only a non-null/non-empty
    // error value is.
    if (typeof error === "string") return error.trim().length > 0;
    return pyTruthy(error);
  }
  if (typeof answer === "string") {
    const text = answer.trim().toLowerCase();
    return text.startsWith("error") || text.replace(/ /g, "").includes('"ok":false');
  }
  return false;
}

// ---------------------------------------------------------------------------
// OPFS extraction
// ---------------------------------------------------------------------------

export function normalizeOpfsRecordingPath(pathIn: string): string {
  /**
   * Normalize a returned recording path for walking browser OPFS.
   *
   * Absolute paths keep the historical behavior (strip the leading slash).
   * Relative paths returned by `studio record stop` (e.g.
   * `recordings/livecamweb_....mcpr`) are relative to the game home, which
   * OPFS stores under `home/horizon/`, so prefix them unless already there.
   */
  if (pathIn.startsWith("/")) return pathIn.slice(1);
  if (pathIn.startsWith("home/horizon/")) return pathIn;
  return `home/horizon/${pathIn}`;
}

/**
 * Browser-side OPFS reader, serialized by Playwright `page.evaluate`.
 *
 * This MUST be passed to `page.evaluate` as a real function (see
 * {@link readOpfsFileOnce}). Passing its source as a string such as
 * `"async (path) => {...}"` makes Playwright evaluate the arrow function
 * as an expression and return `undefined` without ever invoking it, so
 * the file is never read. The function is self-contained (no module
 * closures/imports) because Playwright serializes it via `toString()`;
 * every browser global is reached through `globalThis`.
 */
export async function opfsReadInPage(inPath: string): Promise<string> {
  const g = globalThis as unknown as {
    horizonFlush?: () => Promise<void> | void;
    navigator: {
      storage: {
        getDirectory(): Promise<{
          getDirectoryHandle(part: string): Promise<unknown>;
          getFileHandle(part: string): Promise<{
            getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
          }>;
        }>;
      };
    };
    btoa(data: string): string;
  };
  try {
    await g.horizonFlush?.();
  } catch {
    /* best effort flush */
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const parts = String(inPath).split("/").filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error("empty OPFS path");
  let dir = await g.navigator.storage.getDirectory();
  for (const part of parts.slice(0, -1)) {
    dir = (await (dir as { getDirectoryHandle(p: string): Promise<unknown> }).getDirectoryHandle(part)) as typeof dir;
  }
  const handle = await dir.getFileHandle(parts[parts.length - 1] as string);
  const file = await handle.getFile();
  const buf = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < buf.length; i += chunkSize) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunkSize));
  }
  return g.btoa(binary);
}

/**
 * Serialized, already-invoked OPFS read script for callers that must pass
 * a string to `page.evaluate`: `(${fn})(${JSON path})` evaluates to the
 * read itself, never to the bare function. Prefer passing
 * {@link opfsReadInPage} directly (see {@link readOpfsFileOnce}).
 */
export function opfsReadScript(pathIn: string): string {
  return `(${opfsReadInPage.toString()})(${JSON.stringify(pathIn)})`;
}

/**
 * Back-compat name for the serialized reader function source. Evaluate it
 * only via {@link opfsReadScript} (invoked form) or pass
 * {@link opfsReadInPage} itself; handing this bare string to
 * `page.evaluate` would evaluate the function value and never call it.
 */
export const OPFS_READ_JS = opfsReadInPage.toString();

/** Single OPFS read attempt (no retry); see {@link readOpfsFile} for the polling wrapper. */
export async function readOpfsFileOnce(page: Page, opfsPath: string): Promise<Buffer> {
  let encoded: unknown;
  try {
    // Pass the actual function so Playwright invokes it with `opfsPath`.
    // (Passing the source string would not invoke the arrow function.)
    encoded = await (page.evaluate as unknown as (fn: unknown, arg: string) => Promise<unknown>)(
      opfsReadInPage,
      opfsPath,
    );
  } catch (error) {
    throw new HarnessError(`failed to read ${reprValue(opfsPath)} from browser OPFS: ${scrub(error)}`);
  }
  // An empty string is ambiguous: it is both "no data" and the base64 of a
  // zero-byte file. Either way it is not a successful read.
  if (!encoded || typeof encoded !== "string") {
    throw new HarnessError(`browser OPFS read of ${reprValue(opfsPath)} returned no data`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    throw new HarnessError(`OPFS payload for ${reprValue(opfsPath)} is not valid base64: invalid characters`);
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(encoded, "base64");
  } catch (error) {
    throw new HarnessError(`OPFS payload for ${reprValue(opfsPath)} is not valid base64: ${scrub(error)}`);
  }
  if (decoded.length === 0) {
    throw new HarnessError(`browser OPFS read of ${reprValue(opfsPath)} returned no data`);
  }
  return decoded;
}

export async function validateMcpr(data: Uint8Array): Promise<void> {
  let archive: JSZip;
  try {
    archive = await JSZip.loadAsync(data);
  } catch {
    throw new HarnessError("--out is not a zip archive (.mcpr expected)");
  }
  const names = new Map<string, string>();
  for (const name of Object.keys(archive.files)) {
    names.set(name.replace(/^[./]+/, ""), name);
  }
  for (const required of ["metaData.json", "recording.tmcpr"]) {
    if (!names.has(required)) {
      throw new HarnessError(
        `.mcpr is missing ${required} (contents: ${[...names.values()].sort().join(", ") || "<empty>"})`,
      );
    }
  }
  const recording = archive.files[names.get("recording.tmcpr") as string];
  const bytes = recording ? await recording.async("uint8array") : new Uint8Array(0);
  if (bytes.length <= 0) {
    throw new HarnessError(".mcpr recording.tmcpr is empty");
  }
}

/** Default bounded poll for a just-stopped recording still flushing to OPFS. */
export const OPFS_RECORDING_READ_TIMEOUT_MS = 30_000;
export const OPFS_RECORDING_READ_INTERVAL_MS = 500;

export interface ReadOpfsFileOptions {
  /** Total poll budget; `0` means a single attempt. Defaults to 30s. */
  timeoutMs?: number;
  /** Delay between attempts. Defaults to 500ms. */
  intervalMs?: number;
  /** Injectable sleep (tests use a fake clock; must advance `nowFn` if faked). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable clock, in milliseconds. Defaults to `Date.now`. */
  nowFn?: () => number;
  /** Injectable single-attempt read (tests); defaults to {@link readOpfsFileOnce}. */
  readOnceFn?: (page: Page, opfsPath: string) => Promise<Buffer>;
  /**
   * Structural validator applied to each non-empty read. `null` disables it.
   * When omitted, `readOpfsFile` validates `.mcpr` paths with
   * {@link validateMcpr} and skips validation for other paths.
   */
  validateFn?: ((data: Uint8Array) => Promise<void>) | null;
}

/**
 * Poll `readOnce` until it yields non-empty bytes passing `validateFn`
 * (structurally valid `.mcpr` by default), or the timeout budget expires.
 *
 * A just-stopped browser recording may still be flushing to OPFS, so the
 * first reads can observe a missing/zero-byte/truncated file. Those are
 * transient: retry instead of failing immediately. A zero-length read is
 * never success (empty base64 is ambiguous with no data). On timeout the
 * last error is rethrown unchanged, preserving its exact message.
 */
export async function retryOpfsRead(
  readOnce: () => Promise<Buffer>,
  opfsPath: string,
  options: Omit<ReadOpfsFileOptions, "readOnceFn"> = {},
): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? OPFS_RECORDING_READ_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? OPFS_RECORDING_READ_INTERVAL_MS;
  const sleepFn = options.sleepFn ?? ((ms: number) => sleep(ms));
  const nowFn = options.nowFn ?? Date.now;
  const validateFn: ((data: Uint8Array) => Promise<void>) | null =
    options.validateFn !== undefined ? options.validateFn : (data) => validateMcpr(data);
  const deadline = nowFn() + Math.max(0, timeoutMs);
  let lastError: unknown = null;
  for (;;) {
    try {
      const data = await readOnce();
      if (!data || data.length === 0) {
        throw new HarnessError(`browser OPFS read of ${reprValue(opfsPath)} returned no data`);
      }
      if (validateFn) await validateFn(data);
      return data;
    } catch (error) {
      if (error instanceof InterruptError) throw error;
      lastError = error;
      const remaining = deadline - nowFn();
      if (remaining <= 0) break;
      await sleepFn(Math.min(intervalMs, remaining));
    }
  }
  throw lastError;
}

/**
 * Read an OPFS file, polling briefly for a still-flushing recording.
 *
 * For `.mcpr` paths (the `studio record stop` case) each non-empty read is
 * structurally validated, so a truncated/invalid archive is retried too;
 * the last error is preserved verbatim if the budget expires. Pass
 * `timeoutMs: 0` for a single attempt, or `validateFn: null` to read a
 * non-recording file without `.mcpr` validation.
 */
export async function readOpfsFile(
  page: Page,
  opfsPath: string,
  options: ReadOpfsFileOptions = {},
): Promise<Buffer> {
  const readOnceFn = options.readOnceFn ?? readOpfsFileOnce;
  const validateFn =
    options.validateFn !== undefined
      ? options.validateFn
      : /\.mcpr$/i.test(opfsPath)
        ? (data: Uint8Array) => validateMcpr(data)
        : null;
  return retryOpfsRead(() => readOnceFn(page, opfsPath), opfsPath, { ...options, validateFn });
}

// ---------------------------------------------------------------------------
// Static web server (TypeScript replacement for Horizon Web's serve.py)
// ---------------------------------------------------------------------------

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".txt": "text/plain; charset=utf-8",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".zip": "application/zip",
};

// Cross-origin isolation headers required by the threaded WebAssembly build,
// matching Horizon Web's `web/serve.py`.
const CROSS_ORIGIN_ISOLATION_HEADERS: Record<string, string> = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

/** Whether an `Accept-Encoding` header permits a `br` response. */
function acceptsBrotli(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) return false;
  let wildcardAllows: boolean | null = null;
  for (const part of value.split(",")) {
    const [encodingRaw, ...params] = part.split(";");
    const encoding = encodingRaw?.trim().toLowerCase();
    if (!encoding) continue;
    let quality = 1;
    for (const param of params) {
      const [name, rawValue] = param.split("=").map((piece) => piece.trim().toLowerCase());
      if (name === "q") {
        const parsed = Number.parseFloat(rawValue ?? "");
        if (!Number.isNaN(parsed)) quality = parsed;
      }
    }
    if (encoding === "br") return quality > 0;
    if (encoding === "*") wildcardAllows = quality > 0;
  }
  return wildcardAllows ?? false;
}

function safeJoin(root: string, relative: string): string | null {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, `.${path.sep}${relative.replace(/^\/+/, "")}`);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) return null;
  return target;
}

function statOrNull(filePath: string): { isFile: boolean; isDirectory: boolean; size: number } | null {
  try {
    const stat = statSync(filePath);
    return { isFile: stat.isFile(), isDirectory: stat.isDirectory(), size: stat.size };
  } catch {
    return null;
  }
}

/**
 * Loopback-only static server for the harness browser page.
 *
 * Serves `web/dist` at `/` (with an `index.html` SPA fallback for
 * extensionless routes), plus the resources payload the web client expects:
 * a resources *file* is served at `/local-resources.zip`, `/resources.zip`,
 * `/resources`, and `/<basename>`; a resources *directory* is served under
 * `/resources/<path>` and as a root fallback for files missing from `dist`.
 * Responses carry the cross-origin isolation headers the threaded
 * WebAssembly build requires, and a precompressed `<target>.br` sibling is
 * served (with the target's MIME type) when the request accepts `br`.
 * Path traversal is rejected. This replaces Horizon Web's `web/serve.py`
 * for harness use so the tooling path needs no Python.
 */
export class StaticWebServer implements ManagedHandle {
  readonly label = "static web server";
  private server: Server | null = null;
  private logText = "";
  port = 0;

  constructor(
    private readonly dist: string,
    private readonly resources: string,
  ) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  poll(): number | null {
    return this.server?.listening ? null : -1;
  }

  tail(limit = 2000): string {
    return scrub(this.logText.slice(-limit));
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createHttpServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        this.log(`${req.method ?? "?"} ${req.url ?? "?"} error: ${scrub(error)}`);
        if (!res.headersSent) {
          res.writeHead(500, {
            "Content-Type": "text/plain; charset=utf-8",
            ...CROSS_ORIGIN_ISOLATION_HEADERS,
          });
        }
        res.end("internal error");
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        this.port = typeof address === "object" && address !== null ? address.port : 0;
        resolve();
      });
    });
  }

  async terminate(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      // Do not hang teardown on a lingering keep-alive socket.
      setTimeout(resolve, 2000).unref?.();
    });
    this.port = 0;
  }

  private log(line: string): void {
    this.logText += `${line}\n`;
    if (this.logText.length > 65536) this.logText = this.logText.slice(-65536);
  }

  private sendText(res: ServerResponse, status: number, text: string, method?: string): void {
    const body = Buffer.from(text, "utf-8");
    res.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
      ...CROSS_ORIGIN_ISOLATION_HEADERS,
    });
    if (method === "HEAD") res.end();
    else res.end(body);
  }

  private sendFile(
    res: ServerResponse,
    filePath: string,
    method?: string,
    acceptsBr = false,
    logicalPath: string = filePath,
  ): void {
    // Serve a precompressed `<target>.br` sibling when the client accepts
    // `br`, keeping the original target's MIME type (derived from
    // `logicalPath`, which may be an alias such as `/local-resources.zip`).
    const brotliPath = acceptsBr ? `${filePath}.br` : null;
    const brotliStat = brotliPath ? statOrNull(brotliPath) : null;
    const isBrotli = brotliStat?.isFile ?? false;
    const servePath = isBrotli && brotliPath ? brotliPath : filePath;
    const stat = statSync(servePath);
    const ext = path.extname(logicalPath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-cache",
      ...CROSS_ORIGIN_ISOLATION_HEADERS,
      ...(isBrotli
        ? { "Content-Encoding": "br", Vary: "Accept-Encoding" }
        : {}),
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(servePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    } catch {
      this.sendText(res, 400, "bad request\n", method);
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      this.log(`${method} ${pathname} 405`);
      this.sendText(res, 405, "method not allowed\n", method);
      return;
    }

    const acceptsBr = acceptsBrotli(req.headers["accept-encoding"]);
    const resourcesStat = statOrNull(this.resources);
    const resourcesFile = resourcesStat?.isFile ? this.resources : null;
    const resourcesDir = resourcesStat?.isDirectory ? this.resources : null;

    // Resources file aliases (served before dist for these exact routes).
    // `/local-resources.zip` is the exact name Horizon Web requests.
    if (resourcesFile) {
      const aliases = new Set([
        "/local-resources.zip",
        "/resources.zip",
        "/resources",
        `/${path.basename(resourcesFile)}`,
      ]);
      if (aliases.has(pathname)) {
        this.log(`${method} ${pathname} 200`);
        this.sendFile(
          res,
          resourcesFile,
          method,
          acceptsBr,
          path.extname(pathname) ? pathname : resourcesFile,
        );
        return;
      }
    }

    // Resources directory mounted under /resources/.
    if (resourcesDir && pathname.startsWith("/resources/")) {
      const relative = pathname.slice("/resources/".length);
      const target = safeJoin(resourcesDir, relative);
      if (target === null) {
        this.sendText(res, 403, "forbidden\n", method);
        return;
      }
      const stat = statOrNull(target);
      if (stat?.isFile) {
        this.log(`${method} ${pathname} 200`);
        this.sendFile(res, target, method, acceptsBr);
        return;
      }
      this.sendText(res, 404, "not found\n", method);
      return;
    }

    // Dist files.
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = relative ? safeJoin(this.dist, relative) : null;
    if (target === null) {
      this.sendText(res, 403, "forbidden\n", method);
      return;
    }
    let stat = statOrNull(target);
    if (stat?.isDirectory) {
      const indexTarget = path.join(target, "index.html");
      if (statOrNull(indexTarget)?.isFile) {
        this.log(`${method} ${pathname} 200`);
        this.sendFile(res, indexTarget, method, acceptsBr);
        return;
      }
    } else if (stat?.isFile) {
      this.log(`${method} ${pathname} 200`);
      this.sendFile(res, target, method, acceptsBr);
      return;
    }

    // Resources directory as a root fallback for assets outside dist.
    if (resourcesDir) {
      const fallback = safeJoin(resourcesDir, relative);
      if (fallback && statOrNull(fallback)?.isFile) {
        this.log(`${method} ${pathname} 200`);
        this.sendFile(res, fallback, method, acceptsBr);
        return;
      }
    }

    // SPA fallback for extensionless routes.
    if (!path.extname(relative)) {
      const indexTarget = path.join(this.dist, "index.html");
      if (statOrNull(indexTarget)?.isFile) {
        this.log(`${method} ${pathname} 200 (index fallback)`);
        this.sendFile(res, indexTarget, method, acceptsBr);
        return;
      }
    }

    this.log(`${method} ${pathname} 404`);
    this.sendText(res, 404, "not found\n", method);
  }
}

export async function startServe(webRoot: string, resources: string): Promise<StaticWebServer> {
  const root = canonicalPath(webRoot);
  const server = new StaticWebServer(path.join(root, "web", "dist"), canonicalPath(resources));
  await server.start();
  console.error(`started ${server.label} (port ${server.port})`);
  return server;
}

// ---------------------------------------------------------------------------
// Process launch (static web server + horizon-web-relay)
// ---------------------------------------------------------------------------

export async function startRelay(
  webRoot: string,
  server: string,
  cameraToken: string,
): Promise<[ManagedProcess, number]> {
  const relayBin = path.join(canonicalPath(webRoot), "target", "debug", "horizon-web-relay");
  const port = await freePort();
  const cmd = [
    relayBin,
    "--listen",
    `127.0.0.1:${port}`,
    "--target",
    server,
    "--no-accounts",
    "--no-rooms",
    "--no-downloads",
    "--camera-control",
    cameraToken,
  ];
  const managed = startManaged(cmd, canonicalPath(webRoot), "horizon-web-relay");
  return [managed, port];
}

// ---------------------------------------------------------------------------
// Browser launch (Playwright, resolved lazily so pure helpers stay testable)
// ---------------------------------------------------------------------------

export interface ChromiumLaunchInput {
  chromePath?: string | null;
  headless?: boolean;
  env?: Record<string, string | undefined>;
}

export interface ResolvedChromiumLaunch {
  args: string[];
  headless: boolean;
  executablePath?: string;
  channel?: string;
}

/** `--chrome-path` wins, then `$CHROME_PATH`, then Playwright's Chromium. */
export function resolveChromePath(
  explicit?: string | null,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (explicit) return explicit;
  const fromEnv = env["CHROME_PATH"];
  return fromEnv ? fromEnv : undefined;
}

export function chromiumLaunchOptions(input: ChromiumLaunchInput = {}): ResolvedChromiumLaunch {
  const env = input.env ?? process.env;
  const chromePath = resolveChromePath(input.chromePath, env);
  const headless = input.headless ?? !env["DISPLAY"];
  if (chromePath) {
    return { args: [...CHROMIUM_ARGS], headless, executablePath: chromePath };
  }
  return { args: [...CHROMIUM_ARGS], headless, channel: "chromium" };
}

export async function launchChromium(input: ChromiumLaunchInput = {}): Promise<Browser> {
  let chromium: typeof import("playwright").chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch (error) {
    throw new HarnessError(
      `missing optional dependency: this harness requires the 'playwright' npm package ` +
        `(run \`bun install\`, then \`bunx playwright install chromium\`, or pass --chrome-path / CHROME_PATH): ${scrub(error)}`,
    );
  }
  const options = chromiumLaunchOptions(input);
  return await chromium.launch({
    headless: options.headless,
    args: options.args,
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    ...(options.channel ? { channel: options.channel } : {}),
  });
}

// ---------------------------------------------------------------------------
// Main harness flow
// ---------------------------------------------------------------------------

export interface ValidateRecordingArgs {
  server: string;
  webRoot: string;
  resources: string;
  modBase: string;
  modToken: string;
  name: string;
  out: string;
  joinTimeout: number;
  chromePath?: string;
}

export function parseValidateArgs(argv: string[]): ValidateRecordingArgs {
  const parsed = parseArgv(argv);
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unrecognized arguments: ${parsed.positionals.join(" ")}`);
  }
  return {
    server: requiredString(parsed, "server"),
    webRoot: requiredString(parsed, "web-root"),
    resources: requiredString(parsed, "resources"),
    modBase: optString(parsed, "mod-base") ?? "http://127.0.0.1:8765",
    modToken: optString(parsed, "mod-token") ?? process.env["LIVECAM_TOKEN"] ?? "",
    name: optString(parsed, "name") ?? "CameraBot",
    out: requiredString(parsed, "out"),
    joinTimeout: optFloat(parsed, "join-timeout", { defaultValue: 240 }) as number,
    chromePath: resolveChromePath(optString(parsed, "chrome-path")),
  };
}

export const VALIDATE_USAGE = `usage: bun run tools/validate_browser_recording.ts --server HOST:PORT --web-root DIR --resources PATH --out FILE.mcpr [--mod-base URL] [--mod-token TOKEN] [--name NAME] [--join-timeout SECONDS] [--chrome-path PATH]`;

function withPngSuffix(outPath: string): string {
  return /\.mcpr$/i.test(outPath) ? outPath.replace(/\.mcpr$/i, ".png") : `${outPath}.png`;
}

export async function run(args: ValidateRecordingArgs): Promise<Record<string, unknown> | null> {
  // WebSocket is built into Bun/Node >= 22; Playwright is loaded lazily by
  // launchChromium, which reports a missing package with install hints.
  webSocketCtor();
  if (!args.server.includes(":")) {
    throw new HarnessError(`--server must be HOST:PORT, got ${reprValue(args.server)}`);
  }
  rememberSecret(args.modToken);
  if (!args.modToken) {
    throw new HarnessError("no mod token: pass --mod-token or set LIVECAM_TOKEN");
  }

  const webRoot = canonicalPath(args.webRoot);
  const resources = canonicalPath(args.resources);
  const outPath = path.resolve(args.out);
  for (const [label, candidate] of [
    ["web-root/target/debug/horizon-web-relay", path.join(webRoot, "target", "debug", "horizon-web-relay")],
    ["web-root/web/dist", path.join(webRoot, "web", "dist")],
    ["resources", resources],
  ] as Array<[string, string]>) {
    if (!existsSync(candidate)) {
      throw new HarnessError(`required path does not exist: ${label} (${candidate})`);
    }
  }
  const cameraToken = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  rememberSecret(cameraToken);
  await mkdir(path.dirname(outPath), { recursive: true });
  const screenshotPath = withPngSuffix(outPath);

  let serve: StaticWebServer | null = null;
  let relay: ManagedProcess | null = null;
  let browser: Browser | null = null;
  let controlClient: ControlClient | null = null;
  let result: Record<string, unknown> | null = null;
  try {
    serve = await startServe(webRoot, resources);
    const serveBase = serve.baseUrl;
    await waitForHttp(serve, `${serveBase}/`, 30);

    const [relayHandle, relayPort] = await startRelay(webRoot, args.server, cameraToken);
    relay = relayHandle;
    await waitForTcp(relay, "127.0.0.1", relayPort, 30);

    const relayWs = `ws://127.0.0.1:${relayPort}/`;
    const quotedToken = encodeURIComponent(cameraToken);
    const browserControlWs = `ws://127.0.0.1:${relayPort}/?camera=main&token=${quotedToken}`;
    const operatorWs = `ws://127.0.0.1:${relayPort}/?operator=main&token=${quotedToken}`;
    const gameArgs = `--server ${args.server} --name ${args.name} --render-distance 4 --width 640 --height 360`;
    const pageQuery = new URLSearchParams({
      autoplay: "1",
      camera: "1",
      relay: relayWs,
      args: gameArgs,
      control: browserControlWs,
    });
    const pageUrl = `${serveBase}/?${pageQuery.toString()}`;

    const pageMessages: string[] = [];
    browser = await launchChromium({ chromePath: args.chromePath, headless: !process.env["DISPLAY"] });
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    page.on("console", (msg) => pageMessages.push(`console: ${msg.text()}`));
    page.on("pageerror", (err) => pageMessages.push(`pageerror: ${String(err)}`));
    try {
      await page.goto(pageUrl, { waitUntil: "load", timeout: 120000 });

      // Operator websocket (retried briefly: the relay may need a moment
      // to accept control connections).
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          controlClient = await connectControlClient(operatorWs);
          break;
        } catch (error) {
          lastError = error;
          await sleep(1000);
        }
      }
      if (controlClient === null) {
        throw new HarnessError(`could not connect operator websocket: ${scrub(lastError)}`);
      }

      // Wait until the browser player joined and terrain loaded.
      const deadline = Date.now() + args.joinTimeout * 1000;
      let status: unknown = null;
      let joined = false;
      while (Date.now() < deadline) {
        try {
          status = await controlClient.control("status", Math.min(15, Math.max(1, (deadline - Date.now()) / 1000)));
        } catch (error) {
          if (error instanceof HarnessError) {
            await sleep(1000);
            continue;
          }
          throw error;
        }
        if (statusIsReady(status, args.name)) {
          joined = true;
          break;
        }
        await sleep(1000);
      }
      if (!joined) {
        let hint = "";
        if (pageMessages.length > 0) {
          hint = `\nlast browser messages:\n${pageMessages.slice(-20).map((m) => scrub(m)).join("\n")}`;
        }
        throw new HarnessError(
          `browser player ${reprValue(args.name)} did not reach ready state within ${args.joinTimeout}s ` +
            `(need player + server.loaded and no terrain_loading/pending_chunks)${hint}`,
        );
      }

      let packets: number | null = null;
      let timelapseStarted = false;
      let recordingPath: string | null = null;
      try {
        // Current camera position from the mod (preferred), falling back to
        // the browser status answer.
        const [, modStatus] = await modRequest(args.modBase, args.modToken, "GET", "/v1/status");
        let position = positionFrom(modStatus, args.name);
        if (position === null) position = positionFrom(status, args.name);
        if (position === null) {
          throw new HarnessError(
            `could not determine current position of ${reprValue(args.name)} from mod status or browser status`,
          );
        }
        const [yaw, pitch] = rotationFrom(modStatus, args.name);
        const points = [
          [position[0], position[1], position[2], yaw, pitch],
          [(position[0] as number) + 6, (position[1] as number) + 2, (position[2] as number) + 4, yaw, pitch],
        ];
        const [code, body] = await modRequest(args.modBase, args.modToken, "POST", "/v1/timelapse/start", {
          player: args.name,
          tick_rate: 40,
          duration_ms: 3000,
          points,
        });
        if (code !== 200) {
          throw new HarnessError(
            `POST /v1/timelapse/start returned HTTP ${code}: ${scrub(String(body).slice(0, 500))}`,
          );
        }
        if (!(isPlainObject(body) && body["recording_note"])) {
          throw new HarnessError(
            `POST /v1/timelapse/start response has no recording_note: ${scrub(String(body).slice(0, 500))}`,
          );
        }
        timelapseStarted = true;

        const startAnswer = await controlClient.control("studio record start livecamweb", 30);
        if (answerIsError(startAnswer)) {
          throw new HarnessError(`studio record start failed: ${scrub(String(startAnswer).slice(0, 500))}`);
        }

        await sleep(4000);

        // The 3000 ms path should have finished by now. Prove the
        // browser-connected player's body actually followed the
        // server-side path (not just an independent bot) by checking its
        // mod-reported position against the end point before stopping the
        // recording.
        const expectedPosition = [Number(points[1]?.[0]), Number(points[1]?.[1]), Number(points[1]?.[2])];
        const [endCode, endStatus] = await modRequest(args.modBase, args.modToken, "GET", "/v1/status");
        if (endCode !== 200) {
          throw new HarnessError(
            `GET /v1/status after timelapse returned HTTP ${endCode} (expected position ${reprValue(expectedPosition)}): ${scrub(String(endStatus).slice(0, 500))}`,
          );
        }
        const actualPosition = positionFrom(endStatus, args.name);
        if (actualPosition === null) {
          throw new HarnessError(
            `could not determine position of ${reprValue(args.name)} from mod status after timelapse (actual=None, expected ${reprValue(expectedPosition)})`,
          );
        }
        const distance = Math.sqrt(
          expectedPosition.reduce((sum, value, i) => sum + ((actualPosition[i] as number) - value) ** 2, 0),
        );
        if (distance > 0.25) {
          throw new HarnessError(
            `browser player ${reprValue(args.name)} position ${reprValue(actualPosition)} is not within 0.25 blocks ` +
              `of expected timelapse end point ${reprValue(expectedPosition)} (actual ${reprValue(actualPosition)}, expected ${reprValue(expectedPosition)}, distance ${distance.toFixed(3)})`,
          );
        }

        const recordStatus = await controlClient.control("studio record status", 30);
        packets = extractPacketCount(recordStatus);
        if (recordingIsActive(recordStatus) !== true || !packets) {
          throw new HarnessError(
            `studio recording is not active with packets (active=${reprValue(recordingIsActive(recordStatus))}, packet_count=${reprValue(packets)}): ${scrub(String(recordStatus).slice(0, 500))}`,
          );
        }

        const stopAnswer = await controlClient.control("studio record stop", 60);
        if (answerIsError(stopAnswer)) {
          throw new HarnessError(`studio record stop failed: ${scrub(String(stopAnswer).slice(0, 500))}`);
        }
        recordingPath = extractRecordingPath(stopAnswer);
        if (!recordingPath) {
          throw new HarnessError(
            `studio record stop returned no .mcpr path: ${scrub(String(stopAnswer).slice(0, 500))}`,
          );
        }
      } finally {
        if (timelapseStarted) {
          try {
            const [code] = await modRequest(args.modBase, args.modToken, "POST", "/v1/timelapse/stop", {
              player: args.name,
            });
            if (code !== 200) {
              console.error(`warning: POST /v1/timelapse/stop returned HTTP ${code}`);
            }
          } catch (error) {
            console.error(`warning: POST /v1/timelapse/stop failed: ${scrub(error)}`);
          }
        }
      }

      // Returned paths may carry a leading slash; relative paths are
      // game-home-relative, i.e. under home/horizon/ in OPFS.
      const opfsPath = normalizeOpfsRecordingPath(recordingPath as string);
      const data = await readOpfsFile(page, opfsPath);
      await writeFile(outPath, data);
      await validateMcpr(data);

      await page.screenshot({ path: screenshotPath });
      result = { path: outPath, bytes: data.length };
      if (packets !== null) result["packets"] = packets;
      result["screenshot"] = screenshotPath;
    } catch (error) {
      // Best-effort screenshot for debugging failed runs.
      try {
        await page.screenshot({ path: screenshotPath });
      } catch {
        // ignore
      }
      throw error;
    }
  } finally {
    if (controlClient !== null) controlClient.close();
    if (browser !== null) {
      try {
        await browser.close();
      } catch {
        // ignore
      }
    }
    if (relay !== null) await relay.terminate();
    if (serve !== null) await serve.terminate();
  }
  return result;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: ValidateRecordingArgs;
  try {
    const parsed = parseArgv(argv);
    if (parsed.help) {
      console.log(VALIDATE_USAGE);
      return 0;
    }
    args = parseValidateArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${scrub(error)}\n${VALIDATE_USAGE}`);
      return 2;
    }
    throw error;
  }
  rememberSecret(args.modToken);
  let result: Record<string, unknown> | null;
  try {
    result = await run(args);
  } catch (error) {
    if (error instanceof InterruptError) {
      console.error("error: interrupted");
      return 1;
    }
    if (error instanceof HarnessError) {
      console.error(`error: ${scrub(error)}`);
      return 1;
    }
    console.error(`error: ${(error as Error).name}: ${scrub(error)}`);
    return 1;
  }
  if (result === null) {
    console.error("error: harness finished without a result");
    return 1;
  }
  console.log(JSON.stringify(result));
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main();
}

// Referenced indirectly so bundlers keep the entry-point type shape obvious.
export type { Browser, Page };
