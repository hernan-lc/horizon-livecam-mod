import { computed, onScopeDispose, ref, shallowRef } from "vue";
import * as api from "../lib/spherical";

type Renderer = Pick<typeof api, "startSpherical" | "getSpherical" | "cancelSpherical">;

/** The helper owns the render. Closing the dialog or reloading only interrupts monitoring. */
export function useSphericalRender(renderer: Renderer = api, latest = api.sphericalAvailable ? api.latestSpherical : undefined) {
  const job = shallowRef<api.SphericalJob>();
  const error = ref("");
  const pending = ref<"starting" | "cancelling" | "restoring">();
  const running = computed(() => !!pending.value || job.value?.state === "running");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let id: string | undefined;

  function reset(): void {
    generation++;
    clearTimeout(timer);
    job.value = pending.value = id = undefined;
    error.value = "";
  }

  async function update(request: () => Promise<api.SphericalJob | null>, action?: typeof pending.value): Promise<void> {
    // A late poll must not overwrite a cancellation or schedule another poll.
    const token = ++generation;
    clearTimeout(timer);
    pending.value = action;
    error.value = "";
    try {
      const next = await request();
      if (token !== generation || !next) return;
      job.value = next;
      id = next.id;
      if (next.state === "running") timer = setTimeout(refresh, 1000);
    } catch (e) {
      if (token === generation) error.value = String(e instanceof Error ? e.message : e);
    } finally {
      if (token === generation) pending.value = undefined;
    }
  }

  function start(...settings: Parameters<Renderer["startSpherical"]>) {
    if (running.value) return;
    reset();
    return update(() => renderer.startSpherical(...settings), "starting");
  }

  function cancel() {
    const current = id;
    if (current && job.value?.state === "running" && !pending.value)
      return update(() => renderer.cancelSpherical(current), "cancelling");
  }

  function refresh() {
    const current = id;
    if (current && !pending.value)
      return update(() => renderer.getSpherical(current), job.value ? undefined : "restoring");
  }

  onScopeDispose(() => { generation++; clearTimeout(timer); });
  if (latest) void update(latest, "restoring");
  return { job, error, pending, running, start, cancel, refresh, reset };
}
