<script setup lang="ts">
import { LANGUAGE_NAMES, locale, setLocale, t, type Locale } from "../i18n";

function changeLocale(event: Event): void {
  setLocale((event.target as HTMLSelectElement).value as Locale);
}
</script>

<template>
  <select
    id="studio-language"
    class="workspace-locale"
    :aria-label="t('workspace.language')"
    :title="t('workspace.language')"
    :value="locale"
    @change="changeLocale"
  >
    <option v-for="(name, code) in LANGUAGE_NAMES" :key="code" :lang="code" :value="code">{{ name }}</option>
  </select>
</template>
