<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import { formatCompactPose, playerModeLabel } from "../lib/panelLogic";
import IconButton from "./IconButton.vue";
import PanelSection from "./PanelSection.vue";
import ActionGroup from "./ui/ActionGroup.vue";
import EmptyState from "./ui/EmptyState.vue";
import FormField from "./ui/FormField.vue";

const cockpit = useCockpitContext();
const { bookmarkName, bookmarks, autoRefresh, autoInterval, statusSummary, playerRows } = cockpit;
</script>

<template>
  <div class="bg-zinc-950">
    <PanelSection
      title="Players · Live scene"
      icon="user"
      section-id="players"
      hint="Live players from /v1/status. Load, bookmark, or add a pose to the timeline."
    >
      <ActionGroup compact label="Live scene refresh controls">
        <IconButton
          id="players"
          icon="refresh"
          label="Refresh players"
          size="sm"
          title="Refresh the live player list from the server"
          @click="cockpit.refreshPlayers"
        />
        <label class="inline-flex cursor-pointer items-center gap-1.5 text-xs text-zinc-300">
          <input
            id="auto-refresh"
            v-model="autoRefresh"
            type="checkbox"
            title="Automatically refresh status and players on an interval"
            class="h-3.5 w-3.5 accent-sky-500"
          />
          Auto-refresh
        </label>
        <label class="inline-flex items-center gap-1 text-xs text-zinc-400">
          every
          <input
            id="auto-interval"
            v-model="autoInterval"
            type="number"
            min="1"
            max="60"
            step="1"
            title="Auto-refresh interval in seconds (1–60)"
            aria-label="Auto-refresh interval in seconds"
            class="w-14 rounded-md border border-zinc-700 bg-zinc-900 px-1.5 py-1 font-mono text-xs text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          />
          s
        </label>
      </ActionGroup>
      <p id="status-summary" class="mt-2 wrap-anywhere font-mono text-[11px] leading-relaxed text-zinc-400" :title="statusSummary">
        {{ statusSummary }}
      </p>

      <ul id="players-body" class="mt-2 space-y-1.5" aria-label="Players in the scene">
        <li v-if="playerRows.length === 0">
          <EmptyState
            compact
            icon="user"
            title="No players yet"
            description="Refresh after the camera body joins the server."
          />
        </li>
        <li
          v-for="(row, index) in playerRows"
          :key="index"
          class="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2"
        >
          <div class="flex items-center gap-2">
            <span class="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100">{{ row.player.name || "Player" }}</span>
            <span class="shrink-0 rounded-full bg-zinc-800 px-1.5 py-px text-[10px] text-zinc-400">{{ playerModeLabel(row.player) }}</span>
          </div>
          <p v-if="row.pose" class="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{{ formatCompactPose(row.pose) }}</p>
          <p v-else class="mt-0.5 text-[11px] text-zinc-600">No usable position reported</p>
          <div class="mt-1.5 flex flex-wrap gap-1">
            <IconButton
              icon="teleport"
              size="sm"
              :disabled="!row.pose"
              :title="row.pose ? `Load ${row.player.name || 'player'} pose into the inspector` : 'No pose reported for this player yet'"
              :aria-label="`Load ${row.player.name || 'player'} pose into the inspector`"
              @click="row.pose && cockpit.usePlayerPose(row.player, row.pose)"
            />
            <IconButton
              icon="bookmark"
              size="sm"
              :disabled="!row.pose"
              :title="row.pose ? `Bookmark ${row.player.name || 'player'} pose (uses the bookmark name below, or “<player> pose”)` : 'No pose reported for this player yet'"
              :aria-label="`Bookmark ${row.player.name || 'player'} pose`"
              @click="row.pose && cockpit.savePlayerBookmark(row.player, row.pose)"
            />
            <IconButton
              icon="diamond"
              size="sm"
              :disabled="!row.pose"
              :title="row.pose ? `Add ${row.player.name || 'player'} pose as a timeline keyframe` : 'No pose reported for this player yet'"
              :aria-label="`Add ${row.player.name || 'player'} pose to the timeline`"
              @click="row.pose && cockpit.addPlayerToPath(row.player, row.pose)"
            />
          </div>
        </li>
      </ul>
    </PanelSection>

    <PanelSection
      title="Bookmarks · Saved poses"
      icon="bookmark"
      section-id="bookmarks"
      hint="Non-secret poses kept only in this browser. Saving with an existing name overwrites it (that is Edit)."
    >
      <FormField
        label="Bookmark name"
        for-id="bookmark-name"
        class="mb-2"
        hint="Name for the bookmark you are about to save (same field as the key name in the inspector)"
      >
        <input
          id="bookmark-name"
          v-model="bookmarkName"
          type="text"
          placeholder="e.g. village dawn wide"
          title="Name for the bookmark you are about to save (same field as the key name in the inspector)"
          aria-label="Bookmark name"
          class="w-full rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:py-1.5"
        />
      </FormField>
      <IconButton
        id="bookmark-save"
        icon="save"
        label="Save current pose"
        variant="primary"
        title="Save the current inspector pose as a bookmark with the name above (stored only in this browser)"
        @click="cockpit.saveCurrentPoseAsBookmark"
      />

      <ul id="bookmarks-list" class="mt-2.5 space-y-1.5" aria-label="Saved bookmarks">
        <li v-if="bookmarks.length === 0">
          <EmptyState compact icon="bookmark" title="No bookmarks yet" description="Save a camera pose to reuse it in scenes." />
        </li>
        <li
          v-for="bookmark in bookmarks"
          :key="bookmark.name"
          class="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2"
        >
          <div class="flex items-baseline gap-2">
            <span class="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100">{{ bookmark.name }}</span>
          </div>
          <p class="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{{ formatCompactPose(bookmark) }}</p>
          <div class="mt-1.5 flex flex-wrap gap-1">
            <IconButton
              icon="teleport"
              size="sm"
              title="Load this bookmark pose into the inspector"
              :aria-label="`Load bookmark ${bookmark.name} into the inspector`"
              @click="cockpit.useBookmark(bookmark)"
            />
            <IconButton
              icon="edit"
              size="sm"
              title="Edit: load this bookmark and its name, adjust the pose, then “Save current pose” overwrites it"
              :aria-label="`Edit bookmark ${bookmark.name}`"
              @click="cockpit.editBookmark(bookmark)"
            />
            <IconButton
              icon="diamond"
              size="sm"
              title="Add this bookmark pose as a timeline keyframe"
              :aria-label="`Add bookmark ${bookmark.name} to the timeline`"
              @click="cockpit.addBookmarkToPath(bookmark)"
            />
            <IconButton
              icon="trash"
              size="sm"
              variant="danger"
              title="Delete this bookmark (local only)"
              :aria-label="`Delete bookmark ${bookmark.name}`"
              @click="cockpit.deleteBookmark(bookmark)"
            />
          </div>
        </li>
      </ul>
    </PanelSection>
  </div>
</template>
