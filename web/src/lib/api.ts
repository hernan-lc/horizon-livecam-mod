/**
 * Typed client for the livecam `/v1/*` API. The bearer token is read
 * from the in-memory getter on every request and sent only as the
 * `Authorization: Bearer …` header — it is never persisted here.
 */
import type { MinecraftAction, MinecraftGrants } from "./minecraftPresets";
import type { CameraPose, CameraPoseState } from "./cameraPilot";
import type { PathBody, TeleportBody } from "./panelLogic";

export interface ApiResult<T = unknown> {
  status: number;
  text: string;
  json: T | null;
}

export interface PlayerJson {
  name?: string;
  uuid?: string;
  position?: [number, number, number];
  rotation?: [number, number];
  spectator?: boolean;
  game_mode?: string;
  [key: string]: unknown;
}

export interface StatusJson {
  ok?: boolean;
  server_active?: boolean;
  tick?: number;
  players?: PlayerJson[];
  active_path?: {
    player?: string;
    elapsed_ticks?: number;
    started_tick?: number;
    duration_ticks?: number;
    progress?: number;
  } | null;
  last_error?: string | null;
  listener?: { bind?: string; enabled?: boolean };
  camera_player?: string;
  timelapse_player?: string | null;
  current_tick_rate?: number;
  [key: string]: unknown;
}

export interface PlayersJson {
  ok?: boolean;
  tick?: number;
  players?: PlayerJson[];
  [key: string]: unknown;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export class LivecamApi {
  constructor(
    private readonly getToken: () => string,
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
  ) {}

  private async request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<ApiResult<T>> {
    const headers: Record<string, string> = {
      Authorization: "Bearer " + this.getToken().trim(),
    };
    const init: RequestInit = { headers, ...(signal ? { signal } : {}) };
    if (body !== undefined) {
      init.method = "POST";
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const result: ApiResult<T> = { status: 0, text: "", json: null };
    try {
      const res = await this.fetchFn(path, init);
      result.status = res.status;
      result.text = await res.text();
      try {
        result.json = JSON.parse(result.text) as T;
      } catch {
        result.json = null;
      }
    } catch (e) {
      result.text = "error: " + String(e);
    }
    return result;
  }

  getStatus(signal?: AbortSignal): Promise<ApiResult<StatusJson>> {
    return this.request<StatusJson>("/v1/status", undefined, signal);
  }

  getPilotPose(): Promise<ApiResult<CameraPoseState>> {
    return this.request<CameraPoseState>("/v1/agent/camera/pose");
  }

  movePilotPose(pose: CameraPose): Promise<ApiResult<CameraPoseState>> {
    return this.request<CameraPoseState>("/v1/agent/camera/pose", { op: "set", ...pose });
  }

  aimPilotAt(target: [number, number, number]): Promise<ApiResult<CameraPoseState>> {
    return this.request<CameraPoseState>("/v1/agent/camera/pose", { op: "aim", target });
  }

  getMinecraftGrants(): Promise<ApiResult<MinecraftGrants>> {
    return this.request<MinecraftGrants>("/v1/operator/minecraft");
  }

  runMinecraftPreset(action: MinecraftAction): Promise<ApiResult<{ ok: boolean }>> {
    return this.request<{ ok: boolean }>("/v1/operator/minecraft", action);
  }

  getPlayers(): Promise<ApiResult<PlayersJson>> {
    return this.request<PlayersJson>("/v1/players");
  }

  teleport(body: TeleportBody, signal?: AbortSignal): Promise<ApiResult> {
    return this.request("/v1/camera/teleport", body, signal);
  }

  viewCenter(body: Record<string, unknown>): Promise<ApiResult> {
    return this.request("/v1/camera/view-center", body);
  }

  chunkArea(body: Record<string, unknown>): Promise<ApiResult> {
    return this.request("/v1/camera/chunk-area", body);
  }

  stopCamera(body: Record<string, unknown>, signal?: AbortSignal): Promise<ApiResult> {
    return this.request("/v1/camera/stop", body, signal);
  }

  sendPath(body: PathBody, signal?: AbortSignal): Promise<ApiResult<{ started_tick?: number }>> {
    return this.request("/v1/camera/path", body, signal);
  }

  setTickRate(rate: number): Promise<ApiResult> {
    return this.request("/v1/tick-rate", { rate });
  }

  timelapseStart(body: TeleportBody & { tick_rate: number }): Promise<ApiResult> {
    return this.request("/v1/timelapse/start", body);
  }

  timelapseStop(body: Record<string, unknown>): Promise<ApiResult> {
    return this.request("/v1/timelapse/stop", body);
  }
}
