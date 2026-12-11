#!/usr/bin/env bun
/** Machine-readable, loopback-only client for the separately authorized camera. */
import { isMainModule, optFloat, optString, parseArgv, UsageError, type ParsedArgv } from "./args.ts";

export const PILOT_PATH = "/v1/agent/camera/pose";
const DEFAULT_ORIGIN = "http://127.0.0.1:8765";
const REQUEST_TIMEOUT_MS = 15_000;
const SCOPED_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const OP_FIELDS = {
  pose: [],
  set: ["x", "y", "z", "yaw", "pitch"],
  nudge: ["dx", "dy", "dz", "dyaw", "dpitch"],
  aim: ["x", "y", "z"],
} as const;

export const USAGE = `usage: LIVECAM_CAMERA_AGENT_TOKEN=… bun run tools/livecam_agent.ts [--base-url URL] <command>
commands:
  pose
  set --x N --y N --z N [--yaw N] [--pitch N]
  nudge [--dx N] [--dy N] [--dz N] [--dyaw N] [--dpitch N]
  aim --x N --y N --z N
Only an explicit numeric loopback HTTP origin is supported. Output is one JSON object.`;

interface AgentRequest {
  origin: string;
  token: string;
  method: "GET" | "POST";
  body?: Record<string, unknown>;
}

function checkedOrigin(input: string): string {
  const match = /^http:\/\/(?:127(?:\.(?:0|[1-9]\d{0,2})){3}|\[::1\])(?::[0-9]{1,5})?\/?$/.test(input);
  if (match) {
    try {
      return new URL(input).origin;
    } catch {
      // Reject malformed ports and IPv4 octets without leaking the input.
    }
  }
  throw new UsageError("base URL must be a numeric loopback HTTP origin, such as http://127.0.0.1:8765");
}

function parseRequest(parsed: ParsedArgv, env: Record<string, string | undefined>): AgentRequest {
  const [op, extra] = parsed.positionals;
  if (!op || extra || !Object.hasOwn(OP_FIELDS, op)) {
    throw new UsageError("choose exactly one command: pose, set, nudge, or aim");
  }
  const fields: readonly string[] = OP_FIELDS[op as keyof typeof OP_FIELDS];
  for (const field of parsed.options.keys()) {
    if (field !== "base-url" && !fields.includes(field)) {
      throw new UsageError("unexpected option for the selected command");
    }
  }
  const origin = checkedOrigin(optString(parsed, "base-url") ?? env.LIVECAM_BASE_URL ?? DEFAULT_ORIGIN);
  const token = env.LIVECAM_CAMERA_AGENT_TOKEN?.trim() ?? "";
  if (!SCOPED_TOKEN.test(token)) {
    throw new UsageError("set LIVECAM_CAMERA_AGENT_TOKEN to a valid 32–128 character scoped token");
  }
  if (op === "pose") return { origin, token, method: "GET" };
  if (op === "aim") {
    return { origin, token, method: "POST", body: {
      op, target: fields.map(field => optFloat(parsed, field, { required: true })),
    } };
  }
  const body: Record<string, unknown> = { op };
  for (const field of fields) {
    const value = optFloat(parsed, field, { required: op === "set" && ["x", "y", "z"].includes(field) });
    if (value !== undefined) body[field] = value;
  }
  if (op === "nudge" && Object.keys(body).length === 1) throw new UsageError("nudge requires at least one delta");
  return { origin, token, method: "POST", body };
}

export async function run(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  fetchFn: typeof fetch = fetch,
  emit: (line: string) => void = console.log,
): Promise<number> {
  try {
    const parsed = parseArgv(argv);
    if (parsed.help) { emit(USAGE); return 0; }
    const req = parseRequest(parsed, env);
    let response: Response;
    try {
      response = await fetchFn(req.origin + PILOT_PATH, {
        method: req.method,
        headers: {
          Accept: "application/json",
          Authorization: "Bearer " + req.token,
          ...(req.body ? {"Content-Type": "application/json"} : {}),
        },
        body: req.body ? JSON.stringify(req.body) : undefined,
        // Do not follow a response to another endpoint with credentials.
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      emit(JSON.stringify({ ok: false, code: "request_failed", error: "camera request failed or expired" }));
      return 1;
    }
    const value: unknown = await response.json().catch(() => null);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      emit(JSON.stringify({ ok: false, code: "invalid_camera_response", status: response.status, error: "camera returned a non-object JSON response" }));
      return 1;
    }
    if (!response.ok) {
      const row = value as Record<string, unknown>;
      emit(JSON.stringify({ ok: false, status: response.status, code: row.code ?? "camera_error", error: row.error ?? "camera returned an error" }));
      return 1;
    }
    emit(JSON.stringify(value));
    return 0;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    emit(JSON.stringify({ ok: false, code: "usage", error: error.message }));
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await run(process.argv.slice(2));
