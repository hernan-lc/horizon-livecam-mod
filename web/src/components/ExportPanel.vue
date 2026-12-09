<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import IconButton from "./IconButton.vue";
import PanelSection from "./PanelSection.vue";
import ActionGroup from "./ui/ActionGroup.vue";

const cockpit = useCockpitContext();
const { exportText, importText } = cockpit;
const areaClass =
  "mt-1.5 w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400";
</script>

<template>
  <PanelSection
    title="Share · Export / import"
    icon="download"
    section-id="share-export"
    default-collapsed
    hint="Scouting JSON (bookmarks, keys, path points). Never includes a token; import never imports one."
  >
    <ActionGroup compact label="Export actions">
      <IconButton
        id="export-generate"
        icon="layers"
        label="Generate"
        size="sm"
        title="Generate the scout export JSON from the current bookmarks and timeline keys"
        @click="cockpit.generateExport"
      />
      <IconButton
        id="export-copy"
        icon="copy"
        label="Copy"
        size="sm"
        title="Copy the scout export JSON to the clipboard"
        @click="cockpit.copyExport"
      />
      <IconButton
        id="export-download"
        icon="download"
        label="Download JSON"
        size="sm"
        title="Download the scout export as livecam-scouting.json"
        @click="cockpit.downloadExport"
      />
    </ActionGroup>
    <textarea
      id="export-out"
      v-model="exportText"
      :class="areaClass"
      rows="5"
      readonly
      placeholder="Scout export JSON will appear here."
      aria-label="Scout export JSON output"
      title="Generated scout export (read-only). No token is ever included."
    ></textarea>
    <label class="mt-2.5 block text-[10px] font-semibold tracking-widest text-zinc-500 uppercase" for="import-in">
      Import scout JSON
    </label>
    <textarea
      id="import-in"
      v-model="importText"
      :class="areaClass"
      rows="4"
      placeholder="Paste a livecam-scouting-data JSON payload here to restore its bookmarks/keys."
      title="Paste a previously exported scout JSON here, then choose Import scout JSON below"
    ></textarea>
    <div class="mt-1.5">
      <IconButton
        id="import-apply"
        icon="upload"
        label="Import scout JSON"
        size="sm"
        title="Replace bookmarks and timeline keys with the non-secret scouting data pasted above"
        @click="cockpit.importExport"
      />
    </div>
  </PanelSection>
</template>
