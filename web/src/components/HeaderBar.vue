<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { startEditorGuide } from "../lib/guide";
import { ICON_PATHS } from "../lib/icons";
import IconButton from "./IconButton.vue";
import StickyStatus from "./StickyStatus.vue";

const cockpit = useCockpitContext();
const { token, player, statusData } = cockpit;

const serverPill = computed(() => {
  const data = statusData.value;
  if (!data) return { text: "No status yet", title: "No status received yet — choose Refresh in the transport bar", ok: false };
  const path = data.active_path;
  if (path) {
    const pct = typeof path.progress === "number" ? Math.round(path.progress * 100) + "%" : "?";
    return {
      text: `Path ${pct}`,
      title: `A camera path is running for ${path.player ?? "?"} at ${pct} (${path.elapsed_ticks ?? 0}/${path.duration_ticks ?? 0} ticks)`,
      ok: true,
    };
  }
  return {
    text: data.server_active ? `Tick ${data.tick ?? "?"}` : "Server idle",
    title: `Server active: ${!!data.server_active} · tick ${data.tick ?? "?"} · tick rate ${data.current_tick_rate ?? "?"} · camera player ${data.camera_player || "—"}`,
    ok: !!data.server_active,
  };
});
</script>

<template>
  <header class="sticky top-0 z-30 shrink-0 border-b border-zinc-800 bg-zinc-950">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
      <div class="flex min-w-0 items-center gap-2.5">
        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-600 text-white">
          <svg
            class="h-5 w-5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path v-for="(d, i) in ICON_PATHS.camera" :key="i" :d="d" />
          </svg>
        </span>
        <div class="min-w-0">
          <h1
            class="truncate text-sm font-bold tracking-tight text-zinc-50"
            title="This page controls the camera on the server; the external Horizon Web/native viewer renders video"
          >
            Livecam Editor
          </h1>
        </div>
      </div>

      <span
        class="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium"
        :class="
          serverPill.ok
            ? 'border-emerald-800 bg-emerald-950 text-emerald-300'
            : 'border-zinc-700 bg-zinc-900 text-zinc-400'
        "
        :title="serverPill.title"
        role="status"
      >
        <span class="h-1.5 w-1.5 rounded-full" :class="serverPill.ok ? 'bg-emerald-400' : 'bg-zinc-500'"></span>
        {{ serverPill.text }}
      </span>

      <div class="flex flex-wrap items-center gap-2">
        <label class="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
          Token
          <input
            id="token"
            v-model="token"
            type="password"
            autocomplete="off"
            placeholder="per-session bearer token"
            title="Bearer token for this session only. It lives in this field and request headers — never stored, never exported."
            aria-label="Bearer token (session only, never stored)"
            class="w-44 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:w-52"
          />
        </label>
        <label class="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
          Player
          <input
            id="player"
            v-model="player"
            placeholder="server default"
            title="Camera player name. Leave blank to use the server-configured camera_player."
            aria-label="Camera player name (blank uses the server default)"
            class="w-32 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:w-36"
          />
        </label>
        <IconButton
          icon="refresh"
          label="Refresh"
          size="sm"
          title="Refresh server status and the player list"
          @click="cockpit.refreshLive"
        />
        <IconButton
          id="help-open"
          icon="book"
          label="Help"
          size="sm"
          variant="ghost"
          title="Help center: Minecraft render checklist, preview autoplay URL builder, viewer compatibility, troubleshooting, and guided tours"
          @click="cockpit.openHelp"
        />
        <IconButton
          icon="help"
          label="Guide"
          size="sm"
          variant="ghost"
          title="Guide: short general tour of the editor (hidden until requested)"
          @click="startEditorGuide"
        />
      </div>
    </div>
    <StickyStatus />
  </header>
</template>
