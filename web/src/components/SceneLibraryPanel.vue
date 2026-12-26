<script setup lang="ts">
import { locale, t, type MessageKey } from "../i18n";
import { computed } from "vue";
import { useCockpitContext } from "../composables/useCockpit";
import type { PlayerJson } from "../lib/api";
import { formatCompactPose, type Bookmark, type ValidatedPose } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";
import PanelSection from "./PanelSection.vue";
import SceneItem, { type SceneAction } from "./SceneItem.vue";
import ActionGroup from "./ui/ActionGroup.vue";
import EmptyState from "./ui/EmptyState.vue";
import FormField from "./ui/FormField.vue";
import FormSwitch from "./ui/FormSwitch.vue";
import { MAX_REFRESH_INTERVAL, MIN_REFRESH_INTERVAL } from "../lib/panelLogic";

const cockpit = useCockpitContext();
const { bookmarkName, bookmarks, autoRefresh, autoInterval, statusSummary, playerRows } = cockpit;
const modes: Record<string, MessageKey> = {
  survival: "library.modeSurvival",
  creative: "library.modeCreative",
  adventure: "library.modeAdventure",
  spectator: "library.modeSpectator",
};
const coordinates = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 2, useGrouping: false }).format);
const playerName = (player: PlayerJson) => player.name || t("library.player");
function modeLabel(player: PlayerJson): string {
  const mode = player.spectator ? "spectator" : typeof player.game_mode === "string" ? player.game_mode.toLowerCase() : "";
  return t(Object.hasOwn(modes, mode) ? modes[mode]! : "library.modeUnknown");
}
function playerActions(player: PlayerJson, pose: (ValidatedPose & { yaw: number; pitch: number }) | null): SceneAction[] {
  const name = playerName(player);
  const actions: SceneAction[] = [
    { icon: "teleport", label: t("library.loadPlayer", { name }), run: () => { if (pose) cockpit.usePlayerPose(player, pose); } },
    { icon: "bookmark", label: t("library.bookmarkPlayer", { name }), run: () => { if (pose) cockpit.savePlayerBookmark(player, pose); } },
    { icon: "diamond", label: t("library.addPlayer", { name }), run: () => { if (pose) cockpit.addPlayerToPath(player, pose); } },
  ];
  return actions.map(action => ({ ...action, disabled: !pose }));
}
function bookmarkActions(bookmark: Bookmark): SceneAction[] {
  const { name } = bookmark;
  return [
    { icon: "teleport", label: t("library.loadBookmark", { name }), run: () => cockpit.useBookmark(bookmark) },
    { icon: "edit", label: t("library.editBookmark", { name }), run: () => cockpit.editBookmark(bookmark) },
    { icon: "diamond", label: t("library.addBookmark", { name }), run: () => cockpit.addBookmarkToPath(bookmark) },
    { icon: "trash", label: t("library.deleteBookmark", { name }), run: () => cockpit.deleteBookmark(bookmark), danger: true },
  ];
}
</script>

<template>
  <PanelSection :title="t('library.players')" icon="user" section-id="players">
    <template #actions>
      <IconButton id="players" icon="refresh" size="sm" variant="ghost" :aria-label="t('library.refresh')" @click="cockpit.refreshPlayers" />
    </template>
    <ActionGroup compact :label="t('library.refreshControls')">
      <FormSwitch id="auto-refresh" v-model="autoRefresh" :label="t('library.autoRefresh')" />
      <label v-if="autoRefresh" class="inline-flex items-center gap-1 text-xs text-zinc-400">
        {{ t('library.every') }}
        <input id="auto-interval" v-model="autoInterval" type="number" :min="MIN_REFRESH_INTERVAL" :max="MAX_REFRESH_INTERVAL"
          step="1" :aria-label="t('library.refreshInterval')" class="workspace-input w-14 font-mono" />
        {{ t('common.seconds') }}
      </label>
    </ActionGroup>
    <p id="status-summary" class="sr-only">{{ statusSummary }}</p>
    <ul id="players-body" class="mt-2 space-y-1.5" :aria-label="t('library.scenePlayers')">
      <li v-if="playerRows.length === 0">
        <EmptyState compact icon="user" :title="t('library.noPlayers')" :description="t('library.noPlayersHint')" />
      </li>
      <SceneItem v-for="(row, index) in playerRows" :key="row.player.uuid || row.player.name || index"
        :name="playerName(row.player)" :badge="modeLabel(row.player)"
        :coordinates="row.pose ? formatCompactPose(row.pose, coordinates) : t('library.noPose')" :actions="playerActions(row.player, row.pose)" />
    </ul>
  </PanelSection>
  <PanelSection :title="t('library.bookmarks')" icon="bookmark" section-id="bookmarks">
    <FormField :label="t('library.bookmarkName')" for-id="bookmark-name" class="mb-2">
      <input id="bookmark-name" v-model="bookmarkName" type="text" :placeholder="t('library.bookmarkExample')" class="workspace-input w-full" />
    </FormField>
    <IconButton id="bookmark-save" class="w-full" icon="save" size="sm" :label="t('library.savePose')" @click="cockpit.saveCurrentPoseAsBookmark" />
    <ul id="bookmarks-list" class="mt-2.5 space-y-1.5" :aria-label="t('library.savedList')">
      <li v-if="!bookmarks.length">
        <EmptyState compact icon="bookmark" :title="t('library.noBookmarks')" :description="t('library.noBookmarksHint')" />
      </li>
      <SceneItem v-for="bookmark in bookmarks" :key="bookmark.name" :name="bookmark.name"
        :coordinates="formatCompactPose(bookmark, coordinates)" :actions="bookmarkActions(bookmark)" />
    </ul>
  </PanelSection>
</template>
