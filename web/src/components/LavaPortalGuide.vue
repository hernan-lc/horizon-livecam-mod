<script setup lang="ts">
import { computed, onScopeDispose, ref } from "vue";
import { t } from "../i18n";
import { LAVA_GUIDE_DELAY_MS, LAVA_GUIDE_FRAME, LAVA_GUIDE_STEPS, lavaGuideStep } from "../lib/lavaGuide";
import IconButton from "./IconButton.vue";

const step = ref(0);
const playing = ref(false);
const active = computed(() => lavaGuideStep(step.value));
const last = LAVA_GUIDE_STEPS.length - 1;
const lakeBlocks = Array.from({ length: 15 }, (_, i) => ({ col: i % 5, row: Math.floor(i / 5) }));
let timer: ReturnType<typeof setTimeout> | undefined;
function pause(): void {
  playing.value = false;
  clearTimeout(timer);
  timer = undefined;
}
function go(index: number): void {
  pause();
  step.value = Math.min(last, Math.max(0, index));
}
function schedule(): void {
  timer = setTimeout(() => {
    if (step.value >= last) { pause(); return; }
    step.value++;
    if (step.value >= last) pause(); else schedule();
  }, LAVA_GUIDE_DELAY_MS);
}
function play(): void {
  if (playing.value) { pause(); return; }
  if (step.value >= last) step.value = 0;
  playing.value = true;
  schedule();
}
onScopeDispose(pause);
</script>

<template>
  <div id="lava-guide" class="lava-guide">
    <p class="text-xs text-zinc-400">{{ t('lava.simulation') }}</p>
    <div class="lava-step-tabs" aria-labelledby="lava-current-title">
      <button v-for="(entry, i) in LAVA_GUIDE_STEPS" :key="entry.scene" type="button" class="workspace-button"
        :data-lava-step="i" :aria-current="step === i ? 'step' : undefined" :aria-label="t(entry.title)" :title="t(entry.title)" @click="go(i)">
        <span class="lava-step-number">{{ i + 1 }}</span><span class="lava-step-name">{{ t(entry.title) }}</span>
      </button>
    </div>
    <div class="lava-guide-preview">
      <svg :key="active.scene" class="lava-guide-scene" viewBox="0 0 380 205" aria-hidden="true" focusable="false">
        <rect x="6" y="6" width="368" height="193" rx="9" fill="#1a2028" stroke="#424c5b" />
        <g v-if="step < 3">
          <path d="M29 146H350M29 168H350M29 190H350" stroke="#3f4856" stroke-width="1" />
          <g v-for="block in lakeBlocks" :key="`${block.col},${block.row}`"
            :transform="`translate(${94 + block.col * 52 - block.row * 21} ${109 + block.row * 25})`">
            <rect width="56" height="27" rx="4" fill="#303946" />
            <rect x="3" y="3" width="46" height="20" rx="2"
              :fill="step > 0 && block.col < 3 ? '#413558' : '#ea713e'" />
            <rect x="11" y="8" width="12" height="3" rx="1" :fill="step > 0 && block.col < 3 ? '#71608e' : '#ffc471'" />
          </g>
          <g v-if="step < 2" class="lava-guide-tool">
            <path d="M112 42V31Q112 13 134 16Q153 17 153 34V42" fill="none" stroke="#a5aebb" stroke-width="5" />
            <path d="M104 38H159L153 75H111Z" fill="#aeb9c7" stroke="#dce7f4" stroke-width="3" />
            <path d="M108 44H155L152 55H110Z" fill="#57b4f0" />
          </g>
          <path v-if="step === 1" class="lava-guide-water" d="M152 55Q174 71 177 100H101Q112 80 141 66Z" fill="#62bef7" fill-opacity=".9" />
          <g v-if="step === 2" class="lava-guide-tool">
            <path d="M178 89L220 41" stroke="#cda573" stroke-width="8" stroke-linecap="square"/>
            <path d="M207 36L236 50L246 67M208 36L190 35" fill="none" stroke="#72d7cb" stroke-width="9" />
            <path d="M109 85v12m-6-8 12 4m137-1 7 11m-10-1 12-7" stroke="#dcc6f4" stroke-width="2" />
          </g>
        </g>
        <g v-else>
          <rect x="83" y="183" width="214" height="7" rx="2" fill="#384150" />
          <rect class="lava-guide-fill" x="155" y="54" width="70" height="105" rx="2" :fill="step === 4 ? '#a171e9' : '#263143'" />
          <g v-if="step === 4" fill="none" stroke="#e5bcff" stroke-opacity=".68" stroke-width="2.5">
            <path d="M164 81l34-21m-31 69 49-39m-46 53 43-33m-34 44 30-20" />
          </g>
          <g v-for="([x, y], i) in LAVA_GUIDE_FRAME" :key="i" :transform="`translate(${120 + x * 35} ${19 + y * 34})`">
            <rect width="34" height="33" rx="2" fill="#4a3b67" stroke="#8c77aa" />
            <path d="M6 11l8-5m6 21 8-8" stroke="#6d588a" stroke-width="2" />
          </g>
          <g v-if="step === 3" stroke="#8191a3" stroke-dasharray="3 4" fill="none">
            <rect x="120" y="19" width="34" height="33" /><rect x="225" y="19" width="34" height="33" />
            <rect x="120" y="155" width="34" height="33" /><rect x="225" y="155" width="34" height="33" />
          </g>
        </g>
      </svg>
      <div class="lava-guide-copy" :aria-live="playing ? 'off' : 'polite'">
        <h3 id="lava-current-title" class="font-semibold">{{ t(active.title) }}</h3>
        <p class="text-xs text-zinc-300">{{ t(active.detail) }}</p>
        <dl class="lava-trace text-xs">
          <div><dt>{{ t('lava.action') }}</dt><dd>{{ t(active.action) }}</dd></div>
          <div><dt>{{ t('lava.result') }}</dt><dd>{{ t(active.result) }}</dd></div>
        </dl>
      </div>
    </div>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <IconButton id="lava-previous" icon="chevronLeft" size="sm" variant="ghost" :label="t('lava.previous')" :disabled="step === 0" @click="go(step - 1)" />
      <IconButton id="lava-play" :icon="playing ? 'stop' : 'play'" size="sm" :label="t(playing ? 'lava.pause' : 'lava.play')" @click="play" />
      <IconButton id="lava-next" icon="chevronRight" size="sm" variant="ghost" :label="t('lava.next')" :disabled="step === last" @click="go(step + 1)" />
    </div>
  </div>
</template>

<style scoped>
.lava-step-tabs {display:flex;flex-wrap:wrap;gap:.3rem;margin:.55rem 0}
.lava-step-tabs button {display:flex;gap:.35rem;align-items:center;min-width:0;padding-inline:.45rem}
.lava-step-tabs [aria-current] {background:#2a3a61;border-color:#88a4fa;color:#fff}
.lava-step-number {font-variant-numeric:tabular-nums;font-weight:700}
.lava-step-name {font-size:.69rem}
.lava-guide-preview {display:grid;gap:.5rem;min-width:0}
.lava-guide-scene {display:block;max-width:100%;width:100%;height:auto;max-height:205px;animation:scene-arrives 160ms ease-out}
.lava-guide-water,.lava-guide-fill {animation:scene-arrives 290ms ease-out}
.lava-guide-copy {display:grid;gap:.3rem}
.lava-trace {display:grid;gap:.25rem;color:#d4dbea}
.lava-trace div {display:grid;grid-template-columns:minmax(4.7rem,auto) 1fr;gap:.5rem}
.lava-trace dt {font-weight:650;color:#9fb5ef}
.lava-trace dd {margin:0;overflow-wrap:anywhere}
@keyframes scene-arrives {from {opacity:.6} to {opacity:1}}
@media (max-width:480px) {.lava-step-name {display:none}.lava-step-tabs button {min-width:2rem;justify-content:center}}
@media (prefers-reduced-motion:reduce) {.lava-guide-scene,.lava-guide-water,.lava-guide-fill {animation:none}}
</style>
