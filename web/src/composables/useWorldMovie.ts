import { computed, onScopeDispose, ref, shallowRef } from "vue";
import { moviePcm, type MovieTrack } from "../lib/worldAudio";
import { worldBase, worldPathId } from "../lib/worldView";

interface MovieStatus {
  state: "running" | "ready" | "cancelled" | "error";
  current: number;
  total: number;
  error?: string;
}

type MovieJob = MovieStatus & {
  id: string; path?: string; spherical: boolean;
  track?: Pick<MovieTrack, "name" | "volume">;
};

class MovieProblem extends Error {
  constructor(readonly status: number, detail = "") { super(detail); }
}

function requestProblem(error: unknown) {
  return error instanceof MovieProblem ? error : new MovieProblem(0);
}

function statusOf(body: unknown): MovieStatus {
  const { state, current, total, error } = (body ?? {}) as MovieStatus;
  if (!["running", "ready", "cancelled", "error"].includes(state)
      || !Number.isSafeInteger(current) || !Number.isSafeInteger(total) || current < 0 || total < current) {
    throw new Error();
  }
  return { state, current, total, error: typeof error === "string" ? error : undefined };
}

/** Jobs belong to the local helper. Closing the panel does not interrupt monitoring.
 * Retain the original projection and path ID so later edits cannot relabel a download. */
export function useWorldMovie(base: string, send: typeof window.fetch = fetch, origin = globalThis.location?.origin ?? "") {
  const endpoint = worldBase(base) + "movie";
  // Match the Studio helper's bind address. A published page must never receive a local file.
  const audioAllowed = !!worldBase(base) && /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);
  const job = shallowRef<MovieJob>();
  const pending = ref<"starting" | "cancelling">();
  const running = computed(() => !!pending.value || job.value?.state === "running");
  const problem = shallowRef<MovieProblem>();
  const download = computed(() => job.value?.state === "ready" ? endpoint + "/" + job.value.id + "/video.mp4" : undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  async function request(suffix: string, data?: object, track?: MovieTrack) {
    if (!worldBase(base)) throw new Error();
    if (track && (!audioAllowed || suffix || !data)) throw new MovieProblem(403);
    const init: RequestInit = {
      mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(track ? 120_000 : 15_000),
    };
    if (data) {
      init.method = "POST";
      init.headers = track
        ? { "Content-Type": "application/octet-stream", "X-Livecam-Movie": JSON.stringify(data) }
        : { "Content-Type": "application/json" };
      init.body = track ? moviePcm(track) : JSON.stringify(data);
    }
    const response = await send(endpoint + suffix, init);
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new MovieProblem(response.status, typeof body?.error === "string" ? body.error : "");
    return body;
  }

  function invalidate() {
    clearTimeout(timer);
    generation++;
  }
  function reset() {
    invalidate();
    job.value = undefined;
    pending.value = undefined;
    problem.value = undefined;
  }

  async function start(path: string | undefined, spherical: boolean, track?: MovieTrack) {
    if (running.value || (path !== undefined && !worldPathId(path))) return;
    reset();
    const token = generation;
    pending.value = "starting";
    try {
      const id = worldPathId((await request("", { path, spherical }, track))?.id);
      if (token !== generation) return;
      if (!id) throw new Error();
      job.value = {
        id, path, spherical, state: "running", current: 0, total: 0,
        track: track && { name: track.name, volume: track.volume },
      };
      pending.value = undefined;
      await refresh();
    } catch (error) {
      if (token === generation) {
        problem.value = requestProblem(error);
        pending.value = undefined;
      }
    }
  }

  async function update(cancel: boolean) {
    const current = job.value;
    if (!current || pending.value || current.state !== "running") return;
    // A late poll cannot undo a cancellation or restart the timer.
    invalidate();
    const token = generation;
    problem.value = undefined;
    if (cancel) pending.value = "cancelling";
    try {
      if (cancel) {
        await request("/" + current.id + "/cancel", {});
        if (token !== generation) return;
      }
      const status = statusOf(await request("/" + current.id));
      if (token !== generation) return;
      job.value = { ...current, ...status };
      if (status.state === "running") timer = setTimeout(refresh, 1200);
    } catch (error) {
      if (token === generation) problem.value = requestProblem(error);
    } finally {
      if (token === generation) pending.value = undefined;
    }
  }
  function refresh() { return update(false); }
  function cancel() { return update(true); }

  onScopeDispose(invalidate);
  return { job, pending, running, problem, download, start, refresh, cancel, reset, audioAllowed };
}
