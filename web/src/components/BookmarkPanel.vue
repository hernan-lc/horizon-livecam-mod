<script setup lang="ts">
import { useCockpitContext } from "../composables/useCockpit";
import { formatPose } from "../lib/panelLogic";
import PanelSection from "./PanelSection.vue";
const cockpit = useCockpitContext();
const { bookmarkName, bookmarks } = cockpit;
const btnClass =
  "m-1 cursor-pointer rounded border border-zinc-600 bg-zinc-700 px-2 py-1 text-sm hover:bg-zinc-600";
</script>

<template>
  <PanelSection title="Location bookmarks (stored only in this browser)">
    <div class="flex flex-wrap items-center">
      <label
        >Bookmark name
        <input
          id="bookmark-name"
          v-model="bookmarkName"
          type="text"
          placeholder="e.g. village dawn wide"
          class="m-1 w-64 max-w-[90vw] rounded border border-zinc-600 bg-zinc-800 px-2 py-1.5 placeholder:text-zinc-500"
      /></label>
      <button id="bookmark-save" type="button" :class="btnClass" @click="cockpit.saveCurrentPoseAsBookmark">
        Save current pose
      </button>
    </div>
    <p class="text-sm text-zinc-400">
      Bookmarks are non-secret poses kept in browser localStorage on this machine. Saving with an
      existing name overwrites that bookmark — that is how “Edit” works: click Edit on a bookmark,
      adjust the pose/name fields, then save. The token is never stored.
    </p>
    <ul id="bookmarks-list" class="list-disc pl-5">
      <li v-if="bookmarks.length === 0">
        No bookmarks yet. Frame a pose, name it, and choose “Save current pose” (or Bookmark a
        player row).
      </li>
      <li v-for="bookmark in bookmarks" :key="bookmark.name" class="my-1.5">
        <span>{{ bookmark.name }} — {{ formatPose(bookmark) }}</span>
        <button type="button" :class="btnClass" @click="cockpit.useBookmark(bookmark)">Use</button>
        <button type="button" :class="btnClass" @click="cockpit.editBookmark(bookmark)">Edit</button>
        <button type="button" :class="btnClass" @click="cockpit.addBookmarkToPath(bookmark)">+ Path</button>
        <button type="button" :class="btnClass" @click="cockpit.deleteBookmark(bookmark)">Delete</button>
      </li>
    </ul>
  </PanelSection>
</template>
