<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import { formatNumber, playerModeLabel } from "../lib/panelLogic";
import PanelSection from "./PanelSection.vue";
const cockpit = useCockpitContext();
const { autoRefresh, autoInterval, statusSummary, playerRows, refreshLive, refreshPlayers } = cockpit;
const btnClass =
  "m-1 cursor-pointer rounded border border-zinc-600 bg-zinc-700 px-3 py-1.5 text-sm hover:bg-zinc-600 disabled:cursor-not-allowed disabled:opacity-50";
const cellClass = "border border-zinc-700 px-2 py-1 text-left";
</script>

<template>
  <PanelSection title="Live status & players">
    <div class="flex flex-wrap items-center gap-1">
      <button id="status" type="button" :class="btnClass" @click="refreshLive">Refresh status</button>
      <button id="players" type="button" :class="btnClass" @click="refreshPlayers">Refresh players</button>
      <label class="mx-1 inline-flex items-center gap-1">
        <input id="auto-refresh" v-model="autoRefresh" type="checkbox" /> Auto-refresh</label
      >
      <label class="mx-1 inline-flex items-center gap-1"
        >every
        <input
          id="auto-interval"
          v-model="autoInterval"
          type="number"
          min="1"
          max="60"
          step="1"
          class="w-20 rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5"
        />
        s</label
      >
    </div>
    <p id="status-summary" class="wrap-anywhere text-sm text-zinc-200">{{ statusSummary }}</p>
    <div class="overflow-x-auto">
      <table class="my-2 border-collapse text-sm">
        <thead>
          <tr>
            <th :class="cellClass">Player</th>
            <th :class="cellClass">X</th>
            <th :class="cellClass">Y</th>
            <th :class="cellClass">Z</th>
            <th :class="cellClass">Yaw</th>
            <th :class="cellClass">Pitch</th>
            <th :class="cellClass">Mode</th>
            <th :class="cellClass">Actions</th>
          </tr>
        </thead>
        <tbody id="players-body">
          <tr v-if="playerRows.length === 0">
            <td :class="cellClass" colspan="8">
              No players reported yet. Refresh status/players (the camera body must be online).
            </td>
          </tr>
          <tr v-for="(row, index) in playerRows" :key="index">
            <td :class="cellClass">{{ row.player.name || "-" }}</td>
            <td :class="cellClass">{{ formatNumber(row.player.position?.[0]) }}</td>
            <td :class="cellClass">{{ formatNumber(row.player.position?.[1]) }}</td>
            <td :class="cellClass">{{ formatNumber(row.player.position?.[2]) }}</td>
            <td :class="cellClass">{{ formatNumber(row.player.rotation?.[0]) }}</td>
            <td :class="cellClass">{{ formatNumber(row.player.rotation?.[1]) }}</td>
            <td :class="cellClass">{{ playerModeLabel(row.player) }}</td>
            <td :class="cellClass">
              <span class="flex flex-wrap">
                <button
                  type="button"
                  :class="btnClass"
                  :disabled="!row.pose"
                  @click="row.pose && cockpit.usePlayerPose(row.player, row.pose)"
                >
                  Use pose
                </button>
                <button
                  type="button"
                  :class="btnClass"
                  :disabled="!row.pose"
                  @click="row.pose && cockpit.savePlayerBookmark(row.player, row.pose)"
                >
                  Bookmark
                </button>
                <button
                  type="button"
                  :class="btnClass"
                  :disabled="!row.pose"
                  @click="row.pose && cockpit.addPlayerToPath(row.player, row.pose)"
                >
                  + Path
                </button>
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="text-sm text-zinc-400">
      “Use pose” copies a player’s position/rotation (and name) into the pose fields below.
      “Bookmark” saves that pose under the bookmark name below (or “&lt;player&gt; pose”). “+
      Path” adds it as a camera-path keyframe.
    </p>
  </PanelSection>
</template>
