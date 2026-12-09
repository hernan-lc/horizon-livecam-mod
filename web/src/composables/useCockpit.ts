/**
 * Central cockpit state + actions (composition API). One instance is
 * created in App.vue and provided to panels via inject, so pose,
 * bookmarks, keyframes, token, and feedback are shared across
 * components without prop drilling. All server traffic goes through
 * the typed LivecamApi client; the token lives only in `token`
 * (a plain ref) and in Authorization headers.
 */
import { computed, onUnmounted, reactive, ref, watch, type InjectionKey, inject } from "vue";
import { LivecamApi, type ApiResult, type PlayerJson, type StatusJson } from "../lib/api";
import * as L from "../lib/panelLogic";
import type { Bookmark, Keyframe, ValidatedPose } from "../lib/panelLogic";
import * as EL from "../lib/editorLayout";
import type { EditorLayout, PaneId } from "../lib/editorLayout";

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
  const pathDuration = ref("8000");
  const tickRate = ref("20");

  const bookmarks = ref<Bookmark[]>(L.loadBookmarks(storage));
  const keyframes = ref<Keyframe[]>(L.loadKeyframes(storage));
  const bookmarkName = ref("");

  const viewerUrlInput = ref("");
  const viewerUrl = ref(L.loadViewerUrl(storage));
  // Preview-first: a saved viewer URL is shown immediately on load;
  // the hide/show control still works from there.
  const viewerVisible = ref(Boolean(viewerUrl.value));
  const selectedKeyframeIndex = ref(-1);
  // Short one-liners only: detail lives in chip/button tooltips.
  const viewerStatus = ref("No viewer URL saved.");

  // Help Center drawer (hidden until requested from the header Help
  // button). Its state lives here so the header and the drawer share it.
  const helpOpen = ref(false);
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
  const players = ref<PlayerJson[]>([]);
  const autoRefresh = ref(false);
  const autoInterval = ref("2");

  const outText = ref("Ready.");
  const exportText = ref("");
  const importText = ref("");

  const api = new LivecamApi(() => token.value);
  let autoTimer: ReturnType<typeof setInterval> | null = null;

  const stickySummary = computed(() => L.feedbackSummary(outText.value));
  const statusSummary = computed(() => L.formatStatusSummary(statusData.value));
  const canPlayPath = computed(() => L.canPlayPath(keyframes.value));
  const effectiveSelectedKeyframeIndex = computed(() =>
    L.clampKeyframeSelection(keyframes.value.length, selectedKeyframeIndex.value),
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

  function setOut(text: string): void {
    outText.value = text;
  }
  function reportError(e: unknown): void {
    setOut("error: " + (e instanceof Error ? e.message : String(e)));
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
    if (showOut) setOut(result.status + " " + result.text);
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
  function persistKeyframes(): void {
    L.saveKeyframes(storage, L.KEYFRAMES_KEY, keyframes.value);
  }

  function savePlayerBookmark(playerInfo: PlayerJson, playerPose: ValidatedPose & { yaw: number; pitch: number }): void {
    const name = bookmarkName.value.trim() || String(playerInfo.name ?? "") + " pose";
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
    setOut(`Saved bookmark "${name}" (bookmarks are stored locally in this browser only; no token is stored).`);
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
      setOut("error: path exceeds maximum of " + L.MAX_PATH_POINTS + " points");
      return false;
    }
    keyframes.value = [...keyframes.value, validated];
    selectedKeyframeIndex.value = keyframes.value.length - 1;
    persistKeyframes();
    return true;
  }

  // Keep the raw selection in range after import/clear/delete paths
  // that replace the keyframe list wholesale.
  watch(
    () => keyframes.value.length,
    (length) => {
      selectedKeyframeIndex.value = L.clampKeyframeSelection(length, selectedKeyframeIndex.value);
    },
  );

  async function refreshLive(showOut: boolean): Promise<void> {
    const result = await call(() => api.getStatus(), showOut);
    if (result?.json) {
      statusData.value = result.json;
      if (Array.isArray(result.json.players)) players.value = result.json.players;
    }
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
  });

  function usePlayerPose(playerInfo: PlayerJson, playerPoseValue: ValidatedPose): void {
    setPoseInputs(playerPoseValue);
    player.value = String(playerInfo.name ?? "");
    setOut(
      "Loaded pose for " + (playerInfo.name || "player") +
        ". Edit the pose fields, or teleport/bookmark/add it as a keyframe.",
    );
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
      setOut("Added " + (playerInfo.name || "player") + " pose as a path keyframe.");
    }
  }

  /* ----- direct camera controls ----- */

  function teleport(): void {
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

  function stopCamera(): void {
    void call(() => api.stopCamera(playerField()));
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
      setOut("error: enter a bookmark name first");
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
    setOut(`Saved bookmark "${name}" (stored locally in this browser only; no token is stored).`);
  }

  function useBookmark(bookmark: Bookmark): void {
    setPoseInputs(bookmark);
    setOut(`Loaded bookmark "${bookmark.name}" into the pose fields.`);
  }

  function editBookmark(bookmark: Bookmark): void {
    setPoseInputs(bookmark);
    bookmarkName.value = bookmark.name;
    setOut(
      `Editing "${bookmark.name}": adjust the pose fields, then “Save current pose” overwrites this bookmark (same name).`,
    );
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
      setOut(`Added bookmark "${bookmark.name}" as a path keyframe.`);
    }
  }

  function deleteBookmarkByName(bookmark: Bookmark): void {
    bookmarks.value = L.deleteBookmark(bookmarks.value, bookmark.name);
    persistBookmarks();
    setOut(`Deleted bookmark "${bookmark.name}".`);
  }

  /* ----- path builder ----- */

  function useKeyframe(keyframe: Keyframe): void {
    const at = keyframes.value.indexOf(keyframe);
    if (at >= 0) selectedKeyframeIndex.value = at;
    setPoseInputs(keyframe);
  }

  /** Timeline click: select a card and load it into the inspector pose. */
  function selectKeyframe(index: number): void {
    const clamped = L.clampKeyframeSelection(keyframes.value.length, index);
    if (clamped < 0) return;
    selectedKeyframeIndex.value = clamped;
    const keyframe = keyframes.value[clamped];
    if (keyframe) {
      setPoseInputs(keyframe);
      setOut(
        `Loaded keyframe #${clamped + 1} “${L.keyframeLabel(keyframe, clamped)}” into the inspector. ` +
          "Edit the pose, teleport, or keep it on the timeline.",
      );
    }
  }

  function moveKeyframe(index: number, delta: number): void {
    const target = index + delta;
    keyframes.value = L.moveItem<Keyframe>(keyframes.value, index, delta);
    if (target >= 0 && target < keyframes.value.length) {
      if (selectedKeyframeIndex.value === index) selectedKeyframeIndex.value = target;
      else if (selectedKeyframeIndex.value === target) selectedKeyframeIndex.value = index;
    }
    persistKeyframes();
  }

  function deleteKeyframe(index: number): void {
    keyframes.value = L.removeItemAt<Keyframe>(keyframes.value, index);
    if (selectedKeyframeIndex.value > index) selectedKeyframeIndex.value -= 1;
    selectedKeyframeIndex.value = L.clampKeyframeSelection(
      keyframes.value.length,
      selectedKeyframeIndex.value,
    );
    persistKeyframes();
  }

  function addCurrentPoseAsKeyframe(): void {
    try {
      const p = poseFromInputs();
      const point = L.poseToPathPoint(p);
      const name = bookmarkName.value.trim();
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
        setOut("Added current pose as keyframe #" + keyframes.value.length + ".");
      }
    } catch (e) {
      reportError(e);
    }
  }

  function sendPath(): void {
    send(
      () => L.buildPathBody(keyframes.value, pathDuration.value, playerValue()),
      (body) => api.sendPath(body),
    );
  }

  function clearKeyframes(): void {
    keyframes.value = [];
    selectedKeyframeIndex.value = -1;
    persistKeyframes();
    setOut("Cleared all path keyframes (this does not stop a running camera path; use Stop camera for that).");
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
      setOut("Generated scout export below (bookmarks + keyframes/path points; no token included).");
    } catch (e) {
      reportError(e);
    }
  }

  async function copyExport(): Promise<void> {
    try {
      if (!exportText.value) generateExport();
      if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(exportText.value);
        setOut("Copied scout export to the clipboard.");
      } else {
        setOut("Clipboard API unavailable here — the export is shown above; press Ctrl/Cmd+C to copy.");
      }
    } catch (e) {
      reportError(e);
    }
  }

  function downloadExport(): void {
    try {
      if (!exportText.value) generateExport();
      const blob = new Blob([exportText.value], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "livecam-scouting.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setOut("Downloaded livecam-scouting.json.");
    } catch (e) {
      reportError(e);
    }
  }

  function importExport(): void {
    try {
      const parsed = L.parseScoutExportImport(importText.value);
      bookmarks.value = parsed.bookmarks;
      keyframes.value = parsed.keyframes;
      if (parsed.durationMs !== undefined) pathDuration.value = parsed.durationMs;
      if (parsed.player !== undefined) player.value = parsed.player;
      if (parsed.viewerUrl !== undefined) {
        viewerUrl.value = L.saveViewerUrl(storage, L.VIEWER_URL_KEY, parsed.viewerUrl);
        viewerUrlInput.value = viewerUrl.value;
        viewerVisible.value = Boolean(viewerUrl.value);
      }
      selectedKeyframeIndex.value = keyframes.value.length > 0 ? 0 : -1;
      persistBookmarks();
      persistKeyframes();
      setOut(
        `Imported scout JSON (${bookmarks.value.length} bookmarks, ${keyframes.value.length} keyframes; no token is imported).`,
      );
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

  function saveViewer(): void {
    try {
      persistViewerUrl();
      if (viewerUrl.value) viewerVisible.value = true;
      viewerStatus.value = viewerUrl.value ? "Viewer saved (external rendering)." : "Viewer URL cleared.";
    } catch (e) {
      viewerStatus.value = "error: " + (e instanceof Error ? e.message : String(e));
    }
  }

  function persistViewerUrlFromInput(): void {
    try {
      persistViewerUrl();
      if (viewerUrl.value) viewerVisible.value = true;
    } catch (e) {
      viewerStatus.value = "error: " + (e instanceof Error ? e.message : String(e));
    }
  }

  function openViewer(): void {
    try {
      const url = persistViewerUrl();
      if (!url) {
        viewerStatus.value = "Enter a viewer URL first.";
        return;
      }
      viewerStatus.value = L.openViewerInNewTab(url).message;
    } catch (e) {
      viewerStatus.value = "error: " + (e instanceof Error ? e.message : String(e));
    }
  }

  function toggleViewer(): void {
    try {
      if (viewerVisible.value) {
        viewerVisible.value = false;
        viewerStatus.value = "Viewer iframe hidden.";
        return;
      }
      const url = persistViewerUrl();
      if (!url) {
        viewerStatus.value = "Enter a viewer URL first.";
        return;
      }
      viewerVisible.value = true;
      viewerStatus.value = "Showing viewer (external rendering).";
    } catch (e) {
      viewerStatus.value = "error: " + (e instanceof Error ? e.message : String(e));
    }
  }

  // Restore viewer field from storage (same as the vanilla panel init).
  if (viewerUrl.value) {
    viewerUrlInput.value = viewerUrl.value;
    viewerStatus.value = "Viewer URL restored.";
  }

  return {
    token,
    player,
    pose,
    chunkRadius,
    pathDuration,
    tickRate,
    bookmarks,
    keyframes,
    bookmarkName,
    viewerUrlInput,
    viewerUrl,
    viewerVisible,
    viewerStatus,
    helpOpen,
    openHelp,
    closeHelp,
    viewerFrameLoaded,
    viewerFrameKey,
    statusData,
    players,
    autoRefresh,
    autoInterval,
    outText,
    exportText,
    importText,
    stickySummary,
    statusSummary,
    canPlayPath,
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
    setOut,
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
    useKeyframe,
    selectKeyframe,
    moveKeyframe,
    deleteKeyframe,
    addCurrentPoseAsKeyframe,
    sendPath,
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
