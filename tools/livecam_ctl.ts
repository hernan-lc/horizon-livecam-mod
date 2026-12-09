#!/usr/bin/env bun
/**
 * Operator CLI for the livecam Horizon server mod (Bun/TypeScript).
 *
 * Examples:
 *     LIVECAM_TOKEN=... bun run tools/livecam_ctl.ts status
 *     bun run tools/livecam_ctl.ts teleport --x 100 --y 80 --z -40 --yaw 90
 *     bun run tools/livecam_ctl.ts tick-rate --rate 200
 *     bun run tools/livecam_ctl.ts timelapse-start --x 0 --y 80 --z 0 --tick-rate 200
 *     bun run tools/livecam_ctl.ts timelapse-stop --player CameraBot
 */

import { isMainModule, optFloat, optInt, optString, parseArgv, UsageError, type ParsedArgv } from "./args.ts";

export const USAGE = `usage: bun run tools/livecam_ctl.ts [--base-url URL] [--token TOKEN] <command> [options]
commands:
  status                                        GET /v1/status
  teleport --x N --y N --z N [--player NAME] [--yaw N] [--pitch N]
  tick-rate --rate N
  timelapse-start --tick-rate N [--player NAME] [--x N --y N --z N] [--yaw N] [--pitch N]
                  [--duration-ms N] [--points "x,y,z,yaw,pitch;..."]
  timelapse-stop [--player NAME]`;

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`HTTP ${status}: ${detail}`);
    this.name = "HttpStatusError";
  }
}

export class RequestFailedError extends Error {
  constructor(readonly reason: string) {
    super(`request failed: ${reason}`);
    this.name = "RequestFailedError";
  }
}

export function parsePoints(text: string): number[][] {
  const points: number[][] = [];
  for (const rawChunk of text.split(";")) {
    const chunk = rawChunk.trim();
    if (!chunk) continue;
    const parts = chunk.split(",").map((part) => part.trim());
    if (parts.length !== 5) {
      throw new UsageError(`each point must be x,y,z,yaw,pitch (got '${chunk}')`);
    }
    const values: number[] = [];
    for (const part of parts) {
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(part)) {
        throw new UsageError(`argument --points: invalid float value: '${part}'`);
      }
      values.push(Number(part));
    }
    points.push(values);
  }
  if (points.length === 0) {
    throw new UsageError("at least one point is required");
  }
  return points;
}

export type RequestBody = Record<string, unknown>;

export function withPlayer(body: RequestBody, player?: string | null): RequestBody {
  if (player) body["player"] = player;
  return body;
}

export async function request(
  baseUrl: string,
  token: string,
  method: string,
  reqPath: string,
  body?: RequestBody,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let data: string | undefined;
  if (body !== undefined) {
    data = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  let response: Response;
  try {
    response = await fetchFn(baseUrl.replace(/\/$/, "") + reqPath, {
      method,
      headers,
      body: data,
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    const reason =
      (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message ?? String(error);
    throw new RequestFailedError(reason);
  }
  const text = await response.text();
  if (response.status >= 400) {
    throw new HttpStatusError(response.status, text);
  }
  return text;
}

export interface TeleportArgs {
  player?: string;
  x: number;
  y: number;
  z: number;
  yaw?: number;
  pitch?: number;
}

export function buildTeleportBody(args: TeleportArgs): RequestBody {
  const body: RequestBody = withPlayer({ x: args.x, y: args.y, z: args.z }, args.player);
  if (args.yaw !== undefined) body["yaw"] = args.yaw;
  if (args.pitch !== undefined) body["pitch"] = args.pitch;
  return body;
}

export interface TimelapseStartArgs {
  player?: string;
  x?: number;
  y?: number;
  z?: number;
  yaw?: number;
  pitch?: number;
  tickRate: number;
  durationMs?: number;
  points?: number[][];
}

/** Returns null when points are absent and x/y/z are incomplete. */
export function buildTimelapseStartBody(args: TimelapseStartArgs): RequestBody | null {
  const body: RequestBody = withPlayer({ tick_rate: args.tickRate }, args.player);
  if (args.points && args.points.length > 0) {
    body["points"] = args.points;
    if (args.durationMs !== undefined) body["duration_ms"] = args.durationMs;
  } else {
    if (args.x === undefined || args.y === undefined || args.z === undefined) return null;
    body["x"] = args.x;
    body["y"] = args.y;
    body["z"] = args.z;
  }
  if (args.yaw !== undefined) body["yaw"] = args.yaw;
  if (args.pitch !== undefined) body["pitch"] = args.pitch;
  return body;
}

const GLOBAL_OPTIONS = ["base-url", "token"];
const COMMAND_OPTIONS: Record<string, string[]> = {
  status: [],
  teleport: ["player", "x", "y", "z", "yaw", "pitch"],
  "tick-rate": ["rate"],
  "timelapse-start": ["player", "x", "y", "z", "yaw", "pitch", "tick-rate", "duration-ms", "points"],
  "timelapse-stop": ["player"],
};

interface ParsedCommand {
  baseUrl: string;
  token: string;
  command: string;
  teleport?: TeleportArgs;
  tickRate?: number;
  timelapseStart?: TimelapseStartArgs;
  player?: string;
}

function parseCommand(parsed: ParsedArgv): ParsedCommand {
  const command = parsed.positionals[0];
  if (command === undefined) {
    throw new UsageError("the following arguments are required: command");
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`unrecognized arguments: ${parsed.positionals.slice(1).join(" ")}`);
  }
  const allowed = COMMAND_OPTIONS[command];
  if (allowed === undefined) {
    throw new UsageError(`invalid choice: '${command}' (choose from status, teleport, tick-rate, timelapse-start, timelapse-stop)`);
  }
  const allowedSet = new Set([...GLOBAL_OPTIONS, ...allowed]);
  for (const name of parsed.options.keys()) {
    if (!allowedSet.has(name)) throw new UsageError(`unrecognized arguments: --${name}`);
  }
  const out: ParsedCommand = {
    baseUrl: optString(parsed, "base-url") ?? process.env["LIVECAM_BASE_URL"] ?? "http://127.0.0.1:8765",
    token: optString(parsed, "token") ?? process.env["LIVECAM_TOKEN"] ?? "",
    command,
  };
  switch (command) {
    case "teleport":
      out.teleport = {
        player: optString(parsed, "player"),
        x: optFloat(parsed, "x", { required: true }) as number,
        y: optFloat(parsed, "y", { required: true }) as number,
        z: optFloat(parsed, "z", { required: true }) as number,
        yaw: optFloat(parsed, "yaw"),
        pitch: optFloat(parsed, "pitch"),
      };
      break;
    case "tick-rate":
      out.tickRate = optInt(parsed, "rate", { required: true }) as number;
      break;
    case "timelapse-start": {
      const pointsText = optString(parsed, "points");
      out.timelapseStart = {
        player: optString(parsed, "player"),
        x: optFloat(parsed, "x"),
        y: optFloat(parsed, "y"),
        z: optFloat(parsed, "z"),
        yaw: optFloat(parsed, "yaw"),
        pitch: optFloat(parsed, "pitch"),
        tickRate: optInt(parsed, "tick-rate", { required: true }) as number,
        durationMs: optInt(parsed, "duration-ms"),
        points: pointsText !== undefined ? parsePoints(pointsText) : undefined,
      };
      break;
    }
    case "timelapse-stop":
      out.player = optString(parsed, "player");
      break;
    default:
      break;
  }
  return out;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsedArgs: ParsedCommand;
  try {
    const parsed = parseArgv(argv);
    if (parsed.help) {
      console.log(USAGE);
      return 0;
    }
    parsedArgs = parseCommand(parsed);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}\n${USAGE}`);
      return 2;
    }
    throw error;
  }

  if (!parsedArgs.token) {
    console.error(
      "no token: pass --token or set LIVECAM_TOKEN (the livecam listener requires a server token)",
    );
    return 2;
  }

  try {
    switch (parsedArgs.command) {
      case "status":
        console.log(await request(parsedArgs.baseUrl, parsedArgs.token, "GET", "/v1/status"));
        return 0;
      case "teleport":
        console.log(
          await request(
            parsedArgs.baseUrl,
            parsedArgs.token,
            "POST",
            "/v1/camera/teleport",
            buildTeleportBody(parsedArgs.teleport as TeleportArgs),
          ),
        );
        return 0;
      case "tick-rate":
        console.log(
          await request(parsedArgs.baseUrl, parsedArgs.token, "POST", "/v1/tick-rate", {
            rate: parsedArgs.tickRate as number,
          }),
        );
        return 0;
      case "timelapse-start": {
        const body = buildTimelapseStartBody(parsedArgs.timelapseStart as TimelapseStartArgs);
        if (body === null) {
          console.error("timelapse-start without --points requires --x, --y and --z");
          return 2;
        }
        console.log(await request(parsedArgs.baseUrl, parsedArgs.token, "POST", "/v1/timelapse/start", body));
        return 0;
      }
      case "timelapse-stop":
        console.log(
          await request(
            parsedArgs.baseUrl,
            parsedArgs.token,
            "POST",
            "/v1/timelapse/stop",
            withPlayer({}, parsedArgs.player),
          ),
        );
        return 0;
      default:
        return 2;
    }
  } catch (error) {
    if (error instanceof HttpStatusError) {
      console.error(`HTTP ${error.status}: ${error.detail}`);
      return 1;
    }
    if (error instanceof RequestFailedError) {
      console.error(`request failed: ${error.reason}`);
      return 1;
    }
    throw error;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main();
}
