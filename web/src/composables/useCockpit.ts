import { downloadBlob } from "../lib/downloadBlob";
import { worldBase } from "../lib/worldView";
/**
 * Central cockpit state + actions (composition API). One instance is
 * created in App.vue and provided to panels via inject, so pose,
 * bookmarks, keyframes, token, and feedback are shared across
 * components without prop drilling. All server traffic goes through
 * the typed LivecamApi client; the token lives only in `token`
 * (a plain ref) and in Authorization headers.
 */
import { computed, onUnmounted, reactive, ref, watch, type InjectionKey, inject } from "vue";
import type { MinecraftAction } from "../lib/minecraftPresets";
import { type CameraPoseState, parseCameraPose } from "../lib/cameraPilot";
import { PilotError } from "./useCameraPilot";
import { useShotSequence } from "./useShotSequence";
import { t, type MessageKey } from "../i18n";
import { renderLocalized, StudioInputError, type LocalizedMessage, type MessageParams } from "../i18n/error";
import { selectionAfterMove } from "../lib/timelineEditing";
import { displayedProgress, pathMetrics, PROGRESS_POLL_WINDOW_MS, NOMINAL_TPS } from "../lib/pathTimeline";
import { LivecamApi, type ApiResult, type PlayerJson, type StatusJson } from "../lib/api";
import * as L from "../lib/panelLogic";
import type { Bookmark, Keyframe, ValidatedPose } from "../lib/panelLogic";
import * as EL from "../lib/editorLayout";
import type { EditorLayout, PaneId } from "../lib/editorLayout";

const PROJECT_FILE_NAME = "livecam-scouting.json";
const PATH_POLL_INITIAL_MS = 150;
const PATH_POLL_INTERVAL_MS = PROGRESS_POLL_WINDOW_MS;
const PATH_POLL_MISS_LIMIT = 3;
// Give read polls a short timeout; mutating routes can wait up to ten
// seconds for a server tick. A timeout is unconfirmed, never "cancelled".
const SEQUENCE_STATUS_TIMEOUT_MS = 2500;
const SEQUENCE_MUTATION_TIMEOUT_MS = 10_500;

export interface PoseForm {
  x: string;
  y: string;
  z: string;
  yaw: string;
  pitch: string;
}

export function useCockpit() {
  const storage = L.safeStorage();

  // Token: in-memory only. Never persisted, never exported.
  const token = ref("");
  const player = ref("");

  const pose = reactive<PoseForm>({ x: "0", y: "80", z: "0", yaw: "0", pitch: "0" });
  const chunkRadius = ref("4");
  const tickRate = ref("20");

  const bookmarks = ref<Bookmark[]>(L.loadBookmarks(storage));
  const bookmarkName = ref("");
  const keyframeName = ref("");

  // Both the header and the preview stage open this same local scene.
  const meta = typeof document !== "undefined" ? document.querySelector<HTMLMetaElement>('meta[name="livecam-world"]') : null;
  const base = worldBase(meta?.content);
  const world = { base, open: ref(!!base), hasLocal: meta?.dataset.local === "1", hasDemo: meta?.dataset.path === "1",
    empty: meta?.dataset.empty === "1", fresh: meta?.dataset.fresh === "1" };
  const viewerUrlInput = ref("");
  const viewerUrl = ref(L.loadViewerUrl(storage));
  // Preview-first: a saved viewer URL is shown immediately on load;
  // the hide/show control still works from there.
  const viewerVisible = ref(Boolean(viewerUrl.value));
  const selectedKeyframeIndex = ref(-1);
  // Short one-liners only: detail lives in chip/button tooltips.
  const viewerMessage = ref<MessageKey>("preview.empty");
  const viewerError = ref<LocalizedMessage>();
  const viewerStatus = computed(() => viewerError.value ? renderLocalized(t, viewerError.value) : t(viewerMessage.value));

  // Help Center drawer (hidden until requested from the header Help
  // button). Its state lives here so the header and the drawer share it.
  const helpOpen = ref(false);
  const connectionOpen = ref(false);
  const exportOpen = ref(false);
  function openHelp(): void {
    helpOpen.value = true;
  }
  function closeHelp(): void {
    helpOpen.value = false;
  }

  // Viewer iframe `load` state, shared by the preview stage and the
  // Help Center render checklist. `load` only proves the frame loaded —
  // cross-origin pixels stay uninspectable (see lib/helpCenter.ts).
  const viewerFrameLoaded = ref(false);
  const viewerFrameKey = ref(0);

  // Non-secret UI layout (pane sizes, rail/section collapse). Persisted
  // field-by-field by editorLayout.saveLayout; the token is never part
  // of it. Width setters do not persist (drag handlers persist on
  // release); collapse toggles persist immediately.
  const layout = ref<EditorLayout>(EL.loadLayout(storage));

  // Responsive shell mode. This is reactive rather than a pure CSS media
  // query because the intermediate mode depends on both width and aspect
  // ratio: square/1:1 windows should not use the wide three-rail editor.
  const viewportMode = ref<EL.ViewportMode>(
    typeof window === "undefined"
      ? "compact"
      : EL.viewportModeForSize(window.innerWidth, window.innerHeight),
  );
  function updateViewportMode(): void {
    if (typeof window === "undefined") return;
    viewportMode.value = EL.viewportModeForSize(window.innerWidth, window.innerHeight);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("resize", updateViewportMode, { passive: true });
    onUnmounted(() => window.removeEventListener("resize", updateViewportMode));
  }

  function persistLayout(): void {
    EL.saveLayout(storage, layout.value);
  }
  function setPaneSize(pane: PaneId, value: number): void {
    const size = EL.clampPaneSize(pane, value);
    layout.value =
      pane === "left"
        ? { ...layout.value, leftWidth: size }
        : pane === "right"
          ? { ...layout.value, rightWidth: size }
          : { ...layout.value, timelineHeight: size };
  }
  function setRailCollapsed(side: "left" | "right", collapsed: boolean): void {
    layout.value =
      side === "left"
        ? { ...layout.value, leftCollapsed: collapsed }
        : { ...layout.value, rightCollapsed: collapsed };
    persistLayout();
  }
  function setSectionCollapsed(sectionId: string, collapsed: boolean): void {
    layout.value = EL.withSectionCollapsed(layout.value, sectionId, collapsed);
    persistLayout();
  }

  const statusData = ref<StatusJson | null>(null);
  const statusConnection = ref<"idle" | "online" | "error">("idle");
  let statusRequestId = 0;
  let pathWatch: ReturnType<typeof setTimeout> | null = null;
  let pathWatchGeneration = 0;
  const players = ref<PlayerJson[]>([]);
  const autoRefresh = ref(false);
  const autoInterval = ref("2");

  const feedback = ref<LocalizedMessage & { raw?: string }>({ key: "common.ready" });
  const outText = computed(() => {
    const translated = renderLocalized(t, feedback.value);
    return feedback.value.raw ? `${translated}\n\n${feedback.value.raw}` : translated;
  });
  const exportText = ref("");
  const importText = ref("");

  const api = new LivecamApi(() => token.value);
  const playingRequest = ref(false);
  const sequence = useShotSequence({
    storage, notify,
    isPersistent: L.isPersistentStorage(storage),
    mutatingPath: () => playingRequest.value,
    player: playerValue,
    onSelection: () => loadKeyframeAt(0),
    transport: {
      status: async () => {
        const result = await api.getStatus(AbortSignal.timeout(SEQUENCE_STATUS_TIMEOUT_MS));
        return isOkResult(result) ? result.json : null;
      },
      stage: async ([x, y, z, yaw, pitch], name) => {
        const body = L.buildTeleportBody({ x, y, z, yaw, pitch }, name);
        const result = await api.teleport(body, AbortSignal.timeout(SEQUENCE_MUTATION_TIMEOUT_MS));
        return isOkResult(result);
      },
      send: async (body) => {
        cancelPathWatch();
        const result = await call(() => api.sendPath(body, AbortSignal.timeout(SEQUENCE_MUTATION_TIMEOUT_MS)));
        return { accepted: isOkResult(result), startedTick: result?.json?.started_tick };
      },
      cancel: async (name) => {
        const result = await call(() => api.stopCamera({ player: name }, AbortSignal.timeout(SEQUENCE_MUTATION_TIMEOUT_MS)));
        if (!isOkResult(result)) throw new Error("Camera did not confirm stop");
        const status = await api.getStatus(AbortSignal.timeout(SEQUENCE_STATUS_TIMEOUT_MS));
        if (isOkResult(status) && status.json) {
          statusRequestId++;
          statusData.value = status.json;
        }
      },
      onStatus(status) {
        statusRequestId++;
        statusData.value = status;
      },
    },
  });
  const { keyframes, duration: pathDuration } = sequence;
  const editingDuration = ref<string>();
  const effectiveDuration = computed(() => editingDuration.value ?? pathDuration.value);
  function setEditingDuration(duration: string | undefined): void { editingDuration.value = duration; }
  function setPathDuration(duration: string): void {
    sequence.edit({ keyframes: keyframes.value, duration });
  }
  let autoTimer: ReturnType<typeof setInterval> | null = null;

  const stickySummary = computed(() => renderLocalized(t, feedback.value));
  const metrics = computed(() => pathMetrics(effectiveDuration.value, statusData.value));
  const paintedProgress = ref<number | null>(null);
  let paintFrame: number | undefined;
  const stopPainting = () => {
    if (paintFrame !== undefined) cancelAnimationFrame(paintFrame);
    paintFrame = undefined;
  };
  watch(statusData, status => {
    stopPainting();
    const current = metrics.value.progress;
    paintedProgress.value = current;
    const ticks = status?.active_path?.duration_ticks;
    if (current === null || !ticks || typeof requestAnimationFrame === "undefined" ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const receivedAt = performance.now();
    const rate = status?.current_tick_rate ?? NOMINAL_TPS;
    const draw = (now: number) => {
      paintedProgress.value = displayedProgress(current, now - receivedAt, ticks, rate);
      if (now - receivedAt < PROGRESS_POLL_WINDOW_MS) paintFrame = requestAnimationFrame(draw);
      else paintFrame = undefined;
    };
    paintFrame = requestAnimationFrame(draw);
  }, { flush: "sync" });
  onUnmounted(stopPainting);
  const pathStatus = {
    duration: computed(() => metrics.value.duration),
    progress: computed(() => metrics.value.progress),
    progressOnDraft: computed(() => metrics.value.progressOnDraft),
    paintedProgress,
    paintedOnDraft: computed(() => metrics.value.progressOnDraft !== null ? paintedProgress.value : null),
    displayDuration: computed(() => metrics.value.displayDuration),
    wallTime: computed(() => metrics.value.wallTime),
  };
  const statusSummary = computed(() => statusData.value
    ? t("library.status", { tick: statusData.value.tick ?? "—", camera: statusData.value.camera_player ?? t("preview.serverCamera") })
    : t("library.statusPending"));
  const canPlayPath = computed(() => L.canPlayPath(keyframes.value));
  const effectiveSelectedKeyframeIndex = computed(() =>
    selectedKeyframeIndex.value < 0 ? -1 : L.clampKeyframeSelection(keyframes.value.length, selectedKeyframeIndex.value),
  );
  const selectedKeyframe = computed(
    () => keyframes.value[effectiveSelectedKeyframeIndex.value] ?? null,
  );
  const playerRows = computed(() =>
    players.value.map((playerInfo) => ({
      player: playerInfo,
      pose: L.playerPose(playerInfo),
    })),
  );

  function notify(key: MessageKey, values?: MessageParams): void {
    feedback.value = { key, ...(values ? { values } : {}) };
  }
  function reportError(e: unknown): void {
    feedback.value = e instanceof StudioInputError ? e.detail : { key: "feedback.failed", raw: e instanceof Error ? e.message : String(e) };
  }
  function reportResult(result: ApiResult): void {
    feedback.value = {
      key: isOkResult(result) ? "feedback.requestOk" : "feedback.requestFailed",
      values: { status: result.status || "—" },
      // Raw server diagnostics are deliberately not rewritten or translated.
      raw: result.text,
    };
  }
  function playerValue(): string {
    return player.value.trim();
  }
  function playerField(): { player?: string } {
    const p = playerValue();
    return p ? { player: p } : {};
  }
  function poseFromInputs(): ValidatedPose {
    return L.validatePose({ x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch });
  }
  function setPoseInputs(next: {
    x: number;
    y: number;
    z: number;
    yaw?: number;
    pitch?: number;
  }): void {
    pose.x = String(next.x);
    pose.y = String(next.y);
    pose.z = String(next.z);
    pose.yaw = String(next.yaw === undefined ? 0 : next.yaw);
    pose.pitch = String(next.pitch === undefined ? 0 : next.pitch);
  }

  async function call<T = unknown>(
    run: () => Promise<ApiResult<T>>,
    showOut = true,
  ): Promise<ApiResult<T> | null> {
    let result: ApiResult<T>;
    try {
      result = await run();
    } catch (e) {
      reportError(e);
      return null;
    }
    if (showOut) reportResult(result);
    return result;
  }

  function send<T>(build: () => T, run: (body: T) => Promise<ApiResult>): void {
    let body: T;
    try {
      body = build();
    } catch (e) {
      reportError(e);
      return;
    }
    void call(() => run(body));
  }

  /* ----- players / status ----- */

  function persistBookmarks(): void {
    L.saveBookmarks(storage, L.BOOKMARKS_KEY, bookmarks.value);
  }

  function savePlayerBookmark(playerInfo: PlayerJson, playerPose: ValidatedPose & { yaw: number; pitch: number }): void {
    const name = bookmarkName.value.trim() || t("library.playerPose", { name: playerInfo.name ?? t("library.player") });
    try {
      bookmarks.value = L.upsertBookmark(bookmarks.value, {
        name,
        x: playerPose.x,
        y: playerPose.y,
        z: playerPose.z,
        yaw: playerPose.yaw,
        pitch: playerPose.pitch,
      });
    } catch (e) {
      reportError(e);
      return;
    }
    persistBookmarks();
    notify("library.saved", { name });
  }

  function addKeyframe(keyframe: unknown): boolean {
    let validated: Keyframe;
    try {
      validated = L.validateKeyframe(keyframe);
    } catch (e) {
      reportError(e);
      return false;
    }
    if (keyframes.value.length >= L.MAX_PATH_POINTS) {
      notify("timeline.max", { count: L.MAX_PATH_POINTS });
      return false;
    }
    if (!sequence.edit({ keyframes: [...keyframes.value, validated], duration: pathDuration.value })) return false;
    loadKeyframeAt(keyframes.value.length - 1);
    return true;
  }

  async function refreshLive(showOut: boolean): Promise<StatusJson | null> {
    const request = ++statusRequestId;
    const result = await call(() => api.getStatus(), false);
    if (request !== statusRequestId) return null;
    if (showOut && result) reportResult(result);
    const data = isOkResult(result) ? result?.json ?? null : null;
    statusConnection.value = data ? "online" : "error";
    statusData.value = data;
    players.value = Array.isArray(data?.players) ? data.players : [];
    return data;
  }

  function cancelPathWatch(): void {
    ++pathWatchGeneration;
    if (pathWatch !== null) clearTimeout(pathWatch);
    pathWatch = null;
  }

  function watchRunningPath(): void {
    cancelPathWatch();
    const generation = pathWatchGeneration;
    let misses = 0;
    let sawProgress = false;
    const tick = async () => {
      if (generation !== pathWatchGeneration) return;
      // A manually requested refresh which overlaps this request is also
      // authoritative; do not overwrite its newer state.
      const previousRequest = statusRequestId;
      const status = await refreshLive(false);
      if (generation !== pathWatchGeneration) return;
      if (status?.active_path) { sawProgress = true; misses = 0; }
      else if (statusRequestId === previousRequest + 1) {
        if (sawProgress && status) return;
        if (++misses >= PATH_POLL_MISS_LIMIT) return;
      }
      pathWatch = setTimeout(() => void tick(), PATH_POLL_INTERVAL_MS);
    };
    pathWatch = setTimeout(() => void tick(), PATH_POLL_INITIAL_MS);
  }

  function isOkResult(result: ApiResult | null): boolean {
    return result !== null && result.status >= 200 && result.status < 300;
  }

  /**
   * Targeted tick-rate sync (NOT part of periodic auto-refresh, so an
   * unsent tick-rate edit is never clobbered): quietly re-read
   * `/v1/status` and set the tick-rate input from the server's actual
   * `current_tick_rate`. Used after a successful explicit set-rate and
   * after a successful timelapse stop (the server restores its own rate
   * on stop, e.g. 40 -> 20, which previously left the input stale at
   * the timelapse rate until reload). Failures are swallowed quietly:
   * the input and the output log are left untouched.
   */
  async function syncTickRateFromStatus(): Promise<void> {
    try {
      const result = await api.getStatus();
      if (!result.json || !isOkResult(result)) return;
      statusData.value = result.json;
      if (Array.isArray(result.json.players)) players.value = result.json.players;
      const serverTickRate = L.tickRateInputFromStatus(result.json);
      if (serverTickRate !== null) tickRate.value = serverTickRate;
    } catch {
      /* quiet sync: leave input/output untouched on failure */
    }
  }

  async function refreshPlayers(): Promise<void> {
    const result = await call(() => api.getPlayers());
    if (result?.json && Array.isArray(result.json.players)) players.value = result.json.players;
  }

  function restartAutoRefresh(): void {
    if (autoTimer !== null) {
      clearInterval(autoTimer);
      autoTimer = null;
    }
    if (!autoRefresh.value) return;
    let seconds: number;
    try {
      seconds = L.parseRefreshIntervalSeconds(autoInterval.value);
    } catch (e) {
      reportError(e);
      return;
    }
    autoTimer = setInterval(() => {
      void refreshLive(false);
    }, seconds * 1000);
  }

  watch([autoRefresh, autoInterval], restartAutoRefresh);
  onUnmounted(() => {
    if (autoTimer !== null) clearInterval(autoTimer);
    cancelPathWatch();
  });

  function usePlayerPose(playerInfo: PlayerJson, playerPoseValue: ValidatedPose): void {
    selectedKeyframeIndex.value = -1;
    keyframeName.value = typeof playerInfo.name === "string" ? playerInfo.name : "";
    setPoseInputs(playerPoseValue);
    notify("library.loaded", translate => ({ name: playerInfo.name || translate("library.player") }));
  }

  function addPlayerToPath(playerInfo: PlayerJson, playerPoseValue: ValidatedPose & { yaw: number; pitch: number }): void {
    if (
      addKeyframe({
        name: typeof playerInfo.name === "string" ? playerInfo.name : undefined,
        x: playerPoseValue.x,
        y: playerPoseValue.y,
        z: playerPoseValue.z,
        yaw: playerPoseValue.yaw,
        pitch: playerPoseValue.pitch,
      })
    ) {
      notify("library.added", translate => ({ name: playerInfo.name || translate("library.player") }));
    }
  }

  /* ----- direct camera controls ----- */

  function teleport(): void {
    if (sequence.running.value) return;
    send(
      () => L.buildTeleportBody(poseFromInputs(), playerValue()),
      (body) => api.teleport(body),
    );
  }

  function viewCenter(): void {
    send(
      () => {
        const p = poseFromInputs();
        return { ...playerField(), x: p.x, z: p.z };
      },
      (body) => api.viewCenter(body),
    );
  }

  function clearViewCenter(): void {
    void call(() => api.viewCenter({ ...playerField(), off: true }));
  }

  async function stopCamera(): Promise<void> {
    if (sequence.running.value) { sequence.stop(); return; }
    const result = await call(() => api.stopCamera(playerField()));
    if (isOkResult(result)) {
      cancelPathWatch();
      await refreshLive(false);
    }
  }

  function setChunkArea(): void {
    send(
      () => {
        const p = poseFromInputs();
        return {
          ...playerField(),
          x: p.x,
          z: p.z,
          radius: L.parseChunkRadius(chunkRadius.value),
          ticking: false,
        };
      },
      (body) => api.chunkArea(body),
    );
  }

  function clearChunkArea(): void {
    void call(() => api.chunkArea({ ...playerField(), off: true }));
  }

  async function setTickRate(): Promise<void> {
    if (sequence.running.value) return;
    let rate: number;
    try {
      rate = L.parseTickRate(tickRate.value);
    } catch (e) {
      reportError(e);
      return;
    }
    const result = await call(() => api.setTickRate(rate));
    if (isOkResult(result)) await syncTickRateFromStatus();
  }

  function timelapseStart(): void {
    if (sequence.running.value) return;
    send(
      () => L.buildTimelapseStartBody(poseFromInputs(), tickRate.value, playerValue()),
      (body) => api.timelapseStart(body),
    );
  }

  async function timelapseStop(): Promise<void> {
    const result = await call(() => api.timelapseStop(playerField()));
    // The server restores its own tick rate on stop; sync the input from
    // /v1/status so it reflects actual server state, not the stale
    // timelapse rate the user had typed before starting.
    if (isOkResult(result)) await syncTickRateFromStatus();
  }

  /* ----- bookmarks ----- */

  function saveCurrentPoseAsBookmark(): void {
    const name = bookmarkName.value.trim();
    if (!name) {
      notify("library.nameRequired");
      return;
    }
    try {
      const p = poseFromInputs();
      bookmarks.value = L.upsertBookmark(bookmarks.value, {
        name,
        x: p.x,
        y: p.y,
        z: p.z,
        yaw: p.yaw,
        pitch: p.pitch,
      });
    } catch (e) {
      reportError(e);
      return;
    }
    persistBookmarks();
    notify("library.saved", { name });
  }

  function useBookmark(bookmark: Bookmark): void {
    selectedKeyframeIndex.value = -1;
    keyframeName.value = bookmark.name;
    setPoseInputs(bookmark);
    notify("library.loaded", { name: bookmark.name });
  }

  function editBookmark(bookmark: Bookmark): void {
    selectedKeyframeIndex.value = -1;
    keyframeName.value = bookmark.name;
    setPoseInputs(bookmark);
    bookmarkName.value = bookmark.name;
    notify("library.editing", { name: bookmark.name });
  }

  function addBookmarkToPath(bookmark: Bookmark): void {
    if (
      addKeyframe({
        name: bookmark.name,
        x: bookmark.x,
        y: bookmark.y,
        z: bookmark.z,
        yaw: bookmark.yaw,
        pitch: bookmark.pitch,
      })
    ) {
      notify("library.added", { name: bookmark.name });
    }
  }

  function deleteBookmarkByName(bookmark: Bookmark): void {
    bookmarks.value = L.deleteBookmark(bookmarks.value, bookmark.name);
    persistBookmarks();
    notify("library.deleted", { name: bookmark.name });
  }

  /* ----- path builder ----- */

  function loadKeyframeAt(index: number): Keyframe | null {
    selectedKeyframeIndex.value = L.clampKeyframeSelection(keyframes.value.length, index);
    const keyframe = keyframes.value[selectedKeyframeIndex.value];
    keyframeName.value = keyframe?.name ?? "";
    if (keyframe) setPoseInputs(keyframe);
    return keyframe ?? null;
  }

  /** Timeline click: select a key and load it into the inspector pose. */
  function selectKeyframe(index: number): void {
    const keyframe = loadKeyframeAt(index);
    const selected = selectedKeyframeIndex.value;
    if (keyframe) notify("timeline.selected", translate => ({
      number: selected + 1,
      name: keyframe.name?.trim() || translate("timeline.key", { number: selected + 1 }),
    }));
  }

  const copiedKey = ref<Keyframe>();
  const canPasteKey = computed(() => Boolean(copiedKey.value) && !sequence.editingLocked.value &&
    keyframes.value.length < L.MAX_PATH_POINTS);

  function copyKeyframe(index: number): boolean {
    const keyframe = keyframes.value[index];
    if (!keyframe || sequence.editingLocked.value) return false;
    copiedKey.value = { ...keyframe };
    notify("timeline.copied");
    return true;
  }

  function pasteKeyframe(afterIndex?: number): number | null {
    if (!canPasteKey.value || !copiedKey.value) return null;
    const insertion = afterIndex !== undefined && afterIndex >= 0 && afterIndex < keyframes.value.length
      ? afterIndex + 1 : keyframes.value.length;
    const next = [...keyframes.value];
    next.splice(insertion, 0, { ...copiedKey.value });
    if (!sequence.edit({ keyframes: next, duration: pathDuration.value })) return null;
    loadKeyframeAt(insertion);
    notify("timeline.pasted", { position: insertion + 1 });
    return insertion;
  }

  function duplicateSelectedKeyframe(): void {
    const index = effectiveSelectedKeyframeIndex.value;
    const keyframe = keyframes.value[index];
    if (!keyframe || keyframes.value.length >= L.MAX_PATH_POINTS) return;
    const next = [
      ...keyframes.value.slice(0, index + 1),
      { ...keyframe },
      ...keyframes.value.slice(index + 1),
    ];
    if (!sequence.edit({ keyframes: next, duration: pathDuration.value })) return;
    loadKeyframeAt(index + 1);
    notify("timeline.added", { number: index + 2 });
  }

  function moveKeyframe(index: number, delta: number): boolean {
    const target = index + delta;
    if (!Number.isInteger(target) || !Number.isInteger(index) || target === index || index < 0 ||
      index >= keyframes.value.length || target < 0 || target >= keyframes.value.length) return false;
    const next = L.moveItem<Keyframe>(keyframes.value, index, delta);
    if (!sequence.edit({ keyframes: next, duration: pathDuration.value })) return false;
    selectedKeyframeIndex.value = selectionAfterMove(selectedKeyframeIndex.value, index, target);
    notify("timeline.moved", { position: target + 1 });
    return true;
  }

  function deleteKeyframe(index: number): void {
    const selected = selectedKeyframeIndex.value;
    const next = L.removeItemAt<Keyframe>(keyframes.value, index);
    if (!sequence.edit({ keyframes: next, duration: pathDuration.value })) return;
    if (selected === index) loadKeyframeAt(index);
    else if (selected > index) selectedKeyframeIndex.value = selected - 1;
  }

  function addCurrentPoseAsKeyframe(): void {
    try {
      const p = poseFromInputs();
      const point = L.poseToPathPoint(p);
      const name = keyframeName.value.trim();
      if (
        addKeyframe({
          name: name || undefined,
          x: point[0],
          y: point[1],
          z: point[2],
          yaw: point[3],
          pitch: point[4],
        })
      ) {
        notify("timeline.added", { number: keyframes.value.length });
      }
    } catch (e) {
      reportError(e);
    }
  }

  function updateSelectedKeyframe(): void {
    const index = effectiveSelectedKeyframeIndex.value;
    if (index < 0 || !keyframes.value[index]) return;
    try {
      const point = L.poseToPathPoint(poseFromInputs());
      const next = L.validateKeyframe({
        name: keyframeName.value.trim() || undefined,
        x: point[0], y: point[1], z: point[2], yaw: point[3], pitch: point[4],
      });
      const edited = keyframes.value.map((frame, i) => i === index ? next : frame);
      if (sequence.edit({ keyframes: edited, duration: pathDuration.value })) notify("timeline.updated", { number: index + 1 });
    } catch (e) { reportError(e); }
  }

  async function sendPath(): Promise<void> {
    if (playingRequest.value || sequence.running.value) return;
    playingRequest.value = true;
    try {
      const body = L.buildPathBody(keyframes.value, effectiveDuration.value, playerValue());
      const result = await call(() => api.sendPath(body));
      if (isOkResult(result)) watchRunningPath();
    } catch (e) { reportError(e); }
    finally { playingRequest.value = false; }
  }

  async function pilotResult(request: () => Promise<ApiResult<CameraPoseState>>): Promise<CameraPoseState> {
    const response = await request();
    if (!isOkResult(response)) {
      const error = response.json as { error?: string; code?: string } | null;
      if (error?.code === "camera_rate_limited" || response.status === 429) throw new PilotError("rate");
      if (error?.code === "camera_not_spectator" || error?.code === "camera_offline") throw new PilotError("camera");
      if (error?.code === "camera_busy") throw new PilotError("busy");
      if (error?.code === "camera_input_expired") throw new PilotError("offline");
      if (response.status === 404 && !error?.error?.match(/camera|player/i)) throw new PilotError("unsupported");
      if (response.status === 404 || response.status === 422) throw new PilotError("camera");
      if (response.status === 0 || response.status >= 500) throw new PilotError("offline");
      throw new PilotError("failed");
    }
    const playerName = response.json?.player;
    const pose = parseCameraPose(response.json?.pose);
    if (!playerName || !pose) throw new PilotError("camera");
    return { player: playerName, pose, blocked: response.json?.blocked };
  }

  const cameraPilot = {
    read: () => pilotResult(() => api.getPilotPose()),
    move: (pose: CameraPoseState["pose"]) => pilotResult(() => api.movePilotPose(pose)),
    aim: (target: [number, number, number]) => pilotResult(() => api.aimPilotAt(target)),
    addKey: (state: CameraPoseState) => addKeyframe(state.pose),
  };

  function clearKeyframes(): void {
    if (!sequence.edit({ keyframes: [], duration: pathDuration.value })) return;
    loadKeyframeAt(-1);
    notify("timeline.cleared");
  }

  /* ----- scout export / import ----- */

  function generateExport(): L.ScoutExport {
    const data = L.buildScoutExport({
      bookmarks: bookmarks.value,
      keyframes: keyframes.value,
      durationMs: pathDuration.value,
      player: playerValue() || undefined,
      viewerUrl: viewerUrl.value || undefined,
    });
    exportText.value = JSON.stringify(data, null, 2);
    return data;
  }

  function generateExportFromUi(): void {
    try {
      generateExport();
      notify("project.generated");
    } catch (e) {
      reportError(e);
    }
  }

  async function copyExport(): Promise<void> {
    try {
      generateExport();
      if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(exportText.value);
        notify("project.copied");
      } else {
        notify("project.clipboard");
      }
    } catch (e) {
      reportError(e);
    }
  }

  function downloadExport(): void {
    try {
      generateExport();
      downloadBlob(new Blob([exportText.value], { type: "application/json" }), PROJECT_FILE_NAME);
      notify("project.downloaded", { file: PROJECT_FILE_NAME });
    } catch (e) {
      reportError(e);
    }
  }

  function importExport(): void {
    if (sequence.editingLocked.value) return;
    try {
      const parsed = L.parseScoutExportImport(importText.value);
      if (parsed.keyframes.length > L.MAX_PATH_POINTS) {
        notify("timeline.max", { count: L.MAX_PATH_POINTS });
        return;
      }
      sequence.edit({ keyframes: parsed.keyframes, duration: parsed.durationMs ?? pathDuration.value });
      bookmarks.value = parsed.bookmarks;
      if (parsed.player !== undefined) player.value = parsed.player;
      if (parsed.viewerUrl !== undefined) {
        viewerUrl.value = L.saveViewerUrl(storage, L.VIEWER_URL_KEY, parsed.viewerUrl);
        viewerUrlInput.value = viewerUrl.value;
        viewerVisible.value = Boolean(viewerUrl.value);
      }
      loadKeyframeAt(0);
      persistBookmarks();
      notify("project.imported", { keys: keyframes.value.length, bookmarks: bookmarks.value.length });
    } catch (e) {
      reportError(e);
    }
  }

  /* ----- external viewer ----- */

  function persistViewerUrl(): string {
    viewerUrl.value = L.saveViewerUrl(storage, L.VIEWER_URL_KEY, viewerUrlInput.value);
    if (viewerUrl.value) viewerUrlInput.value = viewerUrl.value;
    return viewerUrl.value;
  }

  function updateViewer(run: () => void): void {
    viewerError.value = undefined;
    try { run(); } catch (e) {
      viewerError.value = e instanceof StudioInputError ? e.detail : { key: "preview.unavailable" };
      reportError(e);
    }
  }

  function saveViewer(): void {
    updateViewer(() => {
      viewerVisible.value = Boolean(persistViewerUrl());
      viewerMessage.value = viewerVisible.value ? "preview.saved" : "preview.cleared";
      notify(viewerMessage.value);
    });
  }

  function persistViewerUrlFromInput(): void {
    updateViewer(() => { if (persistViewerUrl()) viewerVisible.value = true; });
  }

  function openViewer(): void {
    updateViewer(() => {
      const url = persistViewerUrl();
      if (!url) { notify("preview.missing"); return; }
      const result = L.openViewerInNewTab(url);
      if (result.status === "error") throw new StudioInputError(result.message, { key: "preview.unavailable" });
      notify("preview.opened");
    });
  }

  function toggleViewer(): void {
    updateViewer(() => {
      if (!viewerUrl.value) { notify("preview.missing"); return; }
      viewerVisible.value = !viewerVisible.value;
      notify(viewerVisible.value ? "preview.shown" : "preview.hidden");
    });
  }

  if (keyframes.value.length) loadKeyframeAt(0);
  if (viewerUrl.value) {
    viewerUrlInput.value = viewerUrl.value;
    viewerMessage.value = "preview.restored";
  }

  return {
    token,
    player,
    pose,
    chunkRadius,
    pathDuration,
    setPathDuration,
    setEditingDuration,
    tickRate,
    bookmarks,
    keyframes,
    bookmarkName,
    keyframeName,
    world,
    viewerUrlInput,
    viewerUrl,
    viewerVisible,
    viewerStatus,
    viewerError,
    connectionOpen,
    exportOpen,
    helpOpen,
    openHelp,
    closeHelp,
    viewerFrameLoaded,
    viewerFrameKey,
    statusData,
    statusConnection,
    players,
    autoRefresh,
    autoInterval,
    outText,
    exportText,
    importText,
    stickySummary,
    statusSummary,
    canPlayPath,
    pathStatus,
    selectedKeyframeIndex,
    effectiveSelectedKeyframeIndex,
    selectedKeyframe,
    playerRows,
    layout,
    viewportMode,
    persistLayout,
    setPaneSize,
    setRailCollapsed,
    setSectionCollapsed,
    refreshLive: () => void refreshLive(true),
    refreshPlayers,
    teleport,
    viewCenter,
    clearViewCenter,
    stopCamera,
    setChunkArea,
    clearChunkArea,
    setTickRate,
    timelapseStart,
    timelapseStop,
    usePlayerPose,
    savePlayerBookmark,
    addPlayerToPath,
    saveCurrentPoseAsBookmark,
    useBookmark,
    editBookmark,
    addBookmarkToPath,
    deleteBookmark: deleteBookmarkByName,
    selectKeyframe,
    moveKeyframe,
    duplicateSelectedKeyframe,
    copyKeyframe,
    pasteKeyframe,
    canPasteKey,
    deleteKeyframe,
    addCurrentPoseAsKeyframe,
    sendPath,
    playingRequest,
    sequence,
    cameraPilot,
    minecraftOperator: {
      grants: () => api.getMinecraftGrants(),
      run: (preset: MinecraftAction) => api.runMinecraftPreset(preset),
    },
    updateSelectedKeyframe,
    clearKeyframes,
    generateExport: generateExportFromUi,
    copyExport,
    downloadExport,
    importExport,
    saveViewer,
    persistViewerUrlFromInput,
    openViewer,
    toggleViewer,
  };
}

export type Cockpit = ReturnType<typeof useCockpit>;
export const CockpitKey: InjectionKey<Cockpit> = Symbol("livecam-cockpit");

export function useCockpitContext(): Cockpit {
  const cockpit = inject(CockpitKey);
  if (!cockpit) throw new Error("livecam cockpit context is missing (App.vue must provide it)");
  return cockpit;
}
