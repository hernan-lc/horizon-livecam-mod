<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import PanelSection from "./PanelSection.vue";
const cockpit = useCockpitContext();
const { exportText, importText } = cockpit;
const btnClass =
  "m-1 cursor-pointer rounded border border-zinc-600 bg-zinc-700 px-3 py-1.5 text-sm hover:bg-zinc-600 disabled:cursor-not-allowed disabled:opacity-50";
const areaClass =
  "my-2 w-full box-border rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 font-mono text-sm text-zinc-100 placeholder:text-zinc-500";
</script>

<template>
  <PanelSection title="Shot export helper (scouting data)">
    <p class="text-sm text-zinc-400">
      Generates JSON with the current bookmarks, keyframes, path points and duration for planning
      cinematic shots. This is labelled scouting data — it is not a full shot-config file — and it
      never includes the token. Paste it into your shot notes or planning files. Import replaces the
      current bookmarks/keyframes with the imported non-secret ones (a token field is never
      imported).
    </p>
    <div class="flex flex-wrap">
      <button id="export-generate" type="button" :class="btnClass" @click="cockpit.generateExport">
        Generate export
      </button>
      <button id="export-copy" type="button" :class="btnClass" @click="cockpit.copyExport">Copy export</button>
      <button id="export-download" type="button" :class="btnClass" @click="cockpit.downloadExport">
        Download JSON
      </button>
    </div>
    <textarea
      id="export-out"
      v-model="exportText"
      :class="areaClass"
      rows="10"
      readonly
      placeholder="Scout export JSON will appear here."
    ></textarea>
    <label class="text-sm text-zinc-300" for="import-in">Import scout JSON</label>
    <textarea
      id="import-in"
      v-model="importText"
      :class="areaClass"
      rows="6"
      placeholder="Paste a livecam-scouting-data JSON payload here to restore its bookmarks/keyframes."
    ></textarea>
    <button id="import-apply" type="button" :class="btnClass" @click="cockpit.importExport">
      Import scout JSON
    </button>
  </PanelSection>
</template>
