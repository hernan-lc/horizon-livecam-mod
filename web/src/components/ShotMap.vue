<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { t } from "../i18n";

// A plan view of authored keys, not a simulation of interpolation or the world.
const { keyframes, effectiveSelectedKeyframeIndex: selected } = useCockpitContext();
const points = computed(() => {
  const keys = keyframes.value;
  const x = keys.map(k => k.x);
  const z = keys.map(k => k.z);
  const cx = (Math.max(...x) + Math.min(...x)) / 2;
  const cz = (Math.max(...z) + Math.min(...z)) / 2;
  const scale = Math.min(400 / Math.max(1, Math.max(...x) - Math.min(...x)),
                         160 / Math.max(1, Math.max(...z) - Math.min(...z)));
  return keys.map(k => ({ x: (k.x - cx) * scale, y: (k.z - cz) * scale, yaw: k.yaw }));
});
const current = computed(() => points.value[selected.value]);
</script>

<template>
  <svg class="shot-map" viewBox="-250 -105 500 210" role="img" :aria-label="t('preview.plan')">
    <path d="M-229 -68v-20l-5 8m5-8 5 8" stroke="#acb9ce" stroke-width="2" fill="none" />
    <text x="-229" y="-48" text-anchor="middle" fill="#acb9ce">−Z</text>
    <polyline fill="none" :points="points.map(p => p.x + ',' + p.y).join(' ')" stroke="#7dacf8" stroke-width="3" />
    <circle v-for="(p, i) in points" :key="i" :cx="p.x" :cy="p.y" r="5" stroke="#b8d9ff" stroke-width="2" fill="#192635" />
    <g v-if="current" :transform="`translate(${current.x} ${current.y}) rotate(${current.yaw})`">
      <circle r="12" fill="#10253b" stroke="#b8d9ff" stroke-width="2" />
      <path d="M0 9L-6 -6L0 -3L6 -6Z" fill="#a3d4ff" />
    </g>
  </svg>
</template>
