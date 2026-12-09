<script setup lang="ts">
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import { formatCompactPose, formatDurationLabel, keyCountLabel, keyframeLabel, pathPlayBlockerLabel } from "../lib/panelLogic";
import { ICON_PATHS } from "../lib/icons";
import IconButton from "./IconButton.vue";

const cockpit = useCockpitContext();
const { keyframes, pathDuration, canPlayPath, effectiveSelectedKeyframeIndex } = cockpit;

const playTitle = computed(() => {
  if (canPlayPath.value) {
    return `Send this path to the camera: ${keyCountLabel(keyframes.value.length)} over ${formatDurationLabel(pathDuration.value)}`;
  }
  // pathPlayBlockerLabel also covers the over-max case ("remove N excess
  // keys"), where keysNeededToPlay alone would wrongly say "add 0 more".
  const blocker = pathPlayBlockerLabel(keyframes.value.length) ?? "adjust the key count";
  return `A path needs at least 2 keyframes — ${blocker} first`;
});

function yawPitch(keyframe: (typeof keyframes.value)[number]): string {
  return `yaw ${keyframe.yaw} · pitch ${keyframe.pitch}`;
}
</script>

<template>
  <section
    aria-label="Camera timeline"
    class="shrink-0 border-t border-zinc-800 bg-zinc-900"
  >
    <div class="flex flex-wrap items-center gap-2 px-3 pt-2.5">
      <h2 class="flex items-center gap-1.5 text-[11px] font-semibold tracking-widest text-zinc-400 uppercase">
        <svg
          class="h-3.5 w-3.5 text-sky-400"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path v-for="(d, i) in ICON_PATHS.layers" :key="i" :d="d" />
        </svg>
        Timeline
        <span class="rounded-full bg-zinc-800 px-1.5 py-px font-mono text-[10px] text-zinc-300 normal-case">
          {{ keyCountLabel(keyframes.length) }}
        </span>
      </h2>

      <div class="ml-auto flex flex-wrap items-center gap-1.5">
        <label class="flex items-center gap-1.5 text-xs text-zinc-400">
          Duration
          <input
            id="path-duration"
            v-model="pathDuration"
            type="number"
            min="1"
            max="86400000"
            step="1"
            title="Total path duration in milliseconds. The server converts at a nominal 20 ticks/sec, so a higher tick rate finishes sooner in wall-clock time."
            aria-label="Path duration in milliseconds"
            class="w-24 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          />
          <span class="font-mono text-zinc-500">{{ formatDurationLabel(pathDuration) }}</span>
        </label>
        <IconButton
          id="path-add-current"
          icon="diamond"
          label="Add camera key"
          title="Add the current inspector pose as a new keyframe at the end of the timeline (uses the key/bookmark name field)"
          @click="cockpit.addCurrentPoseAsKeyframe"
        />
        <IconButton
          id="path-send"
          icon="play"
          label="Play path"
          variant="primary"
          :disabled="!canPlayPath"
          :title="playTitle"
          @click="cockpit.sendPath"
        />
        <IconButton
          id="path-stop"
          icon="stop"
          label="Stop"
          variant="danger"
          title="Stop the camera / running path"
          @click="cockpit.stopCamera"
        />
        <IconButton
          id="path-clear"
          icon="trash"
          label="Clear"
          variant="danger"
          title="Remove all keyframes from the timeline (does not stop a path already running — use Stop for that)"
          @click="cockpit.clearKeyframes"
        />
      </div>
    </div>

    <div class="overflow-x-auto px-3 pt-2.5 pb-2">
      <ol id="keyframes-list" class="flex min-w-max items-stretch gap-2" aria-label="Camera keyframes in playback order">
        <li v-if="keyframes.length === 0" class="w-full">
          <p class="rounded-lg border border-dashed border-zinc-700 bg-zinc-950/60 px-4 py-3 text-center text-xs text-zinc-400">
            No camera keys yet — frame a pose in the inspector, then choose
            <strong class="text-zinc-200">Add camera key</strong>, or add a bookmark/player pose from the scene library.
            Two or more keys make a playable path.
          </p>
        </li>
        <template v-for="(keyframe, index) in keyframes" :key="index">
          <li
            class="w-44 shrink-0 rounded-lg border bg-zinc-950 transition-colors"
            :class="
              index === effectiveSelectedKeyframeIndex
                ? 'border-sky-500 ring-1 ring-sky-500/60'
                : 'border-zinc-700 hover:border-zinc-500'
            "
          >
            <button
              type="button"
              class="block w-full rounded-t-lg px-2.5 pt-2 pb-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-inset"
              :title="`Load keyframe #${index + 1} “${keyframeLabel(keyframe, index)}” into the inspector pose`"
              :aria-label="`Load keyframe ${index + 1}, ${keyframeLabel(keyframe, index)}, into the inspector`"
              :aria-current="index === effectiveSelectedKeyframeIndex ? 'true' : undefined"
              @click="cockpit.selectKeyframe(index)"
            >
              <span class="flex items-baseline gap-1.5">
                <span
                  class="font-mono text-[10px] font-bold"
                  :class="index === effectiveSelectedKeyframeIndex ? 'text-sky-300' : 'text-zinc-500'"
                  >#{{ index + 1 }}</span
                >
                <span class="truncate text-xs font-semibold text-zinc-100">{{
                  keyframeLabel(keyframe, index)
                }}</span>
              </span>
              <span class="mt-0.5 block truncate font-mono text-[11px] text-zinc-400">{{
                formatCompactPose(keyframe)
              }}</span>
              <span class="block truncate font-mono text-[10px] text-zinc-600">{{ yawPitch(keyframe) }}</span>
            </button>
            <div class="flex items-center gap-1 px-2 pb-2">
              <IconButton
                icon="eye"
                size="sm"
                :title="`Load key #${index + 1} into the inspector`"
                :aria-label="`Load keyframe ${index + 1} into the inspector`"
                @click="cockpit.selectKeyframe(index)"
              />
              <IconButton
                icon="chevronLeft"
                size="sm"
                title="Move this key earlier in the path"
                :aria-label="`Move keyframe ${index + 1} earlier`"
                :disabled="index === 0"
                @click="cockpit.moveKeyframe(index, -1)"
              />
              <IconButton
                icon="chevronRight"
                size="sm"
                title="Move this key later in the path"
                :aria-label="`Move keyframe ${index + 1} later`"
                :disabled="index === keyframes.length - 1"
                @click="cockpit.moveKeyframe(index, 1)"
              />
              <span class="flex-1"></span>
              <IconButton
                icon="trash"
                size="sm"
                variant="danger"
                :title="`Delete keyframe #${index + 1} “${keyframeLabel(keyframe, index)}”`"
                :aria-label="`Delete keyframe ${index + 1}`"
                @click="cockpit.deleteKeyframe(index)"
              />
            </div>
          </li>
          <li v-if="index < keyframes.length - 1" class="flex shrink-0 items-center text-zinc-600" aria-hidden="true">
            <svg
              class="h-4 w-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              focusable="false"
            >
              <path v-for="(d, i) in ICON_PATHS.chevronRight" :key="i" :d="d" />
            </svg>
          </li>
        </template>
      </ol>
    </div>
  </section>
</template>
