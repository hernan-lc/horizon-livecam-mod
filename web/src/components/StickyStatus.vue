<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";

const { stickySummary } = useCockpitContext();
</script>

<template>
  <div id="sticky-status" class="workspace-feedback">
    <span class="workspace-feedback-dot" aria-hidden="true"></span>
    <span id="sticky-status-text" role="status" aria-live="polite" class="truncate" :title="stickySummary">{{ stickySummary }}</span>
  </div>
</template>
