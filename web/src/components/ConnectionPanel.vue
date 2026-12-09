<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import PanelSection from "./PanelSection.vue";
const { token, player } = useCockpitContext();
const fieldClass =
  "m-1 rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 text-zinc-100 placeholder:text-zinc-500";
</script>

<template>
  <PanelSection title="Connection">
    <p class="text-sm text-zinc-400">
      The bearer token stays only in this field (and request headers) for this session — it is
      never stored by this page.
    </p>
    <div class="flex flex-wrap items-center gap-2">
      <label
        >Token
        <input
          id="token"
          v-model="token"
          type="password"
          autocomplete="off"
          placeholder="bearer token"
          :class="fieldClass + ' w-64 max-w-[90vw]'"
      /></label>
      <label
        >Player
        <input
          id="player"
          v-model="player"
          placeholder="server default"
          title="Leave blank to use the server-configured camera_player"
          :class="fieldClass + ' w-48 max-w-[90vw]'"
        />
        (blank = server-configured default)</label
      >
    </div>
  </PanelSection>
</template>
