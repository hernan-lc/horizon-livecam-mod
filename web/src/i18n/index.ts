import { readonly, ref, watch } from "vue";
import { safeStorage, type StorageLike } from "../lib/panelLogic";
import { en } from "./en";
import { es } from "./es";

export const messages = { en, es };
export type Locale = keyof typeof messages;
export type MessageKey = keyof typeof en;
export type Values = Readonly<Record<string, string | number>>;
export type Translate = (key: MessageKey, values?: Values) => string;

export const LANGUAGE_NAMES: Record<Locale, string> = { en: "English", es: "Español" };
export const DEFAULT_LOCALE: Locale = "en";
export const LOCALE_STORAGE_KEY = "livecam.locale.v1";

export function resolveLocale(languages: Iterable<string | null | undefined>): Locale {
  for (const language of languages) {
    const base = language?.trim().toLowerCase().split(/[-_]/)[0];
    if (base && Object.hasOwn(messages, base)) return base as Locale;
  }
  return DEFAULT_LOCALE;
}

function formatMessage(locale: Locale, key: MessageKey, values?: Values): string {
  const catalog: Partial<Record<MessageKey, string>> = messages[locale] ?? messages[DEFAULT_LOCALE];
  const message = catalog[key] ?? messages[DEFAULT_LOCALE][key];
  return message.replace(/\{([\w]+)\}/g, (placeholder, name: string) =>
    values && Object.hasOwn(values, name) ? String(values[name]) : placeholder,
  );
}

export function translator(locale: Locale): Translate {
  return (key, values) => formatMessage(locale, key, values);
}

export function createLocalePreference(storage: StorageLike, preferred: readonly string[] = []) {
  let saved: string | null = null;
  try { saved = storage.getItem(LOCALE_STORAGE_KEY); } catch { /* storage can be disabled */ }
  const active = ref(resolveLocale([saved, ...preferred]));
  function setLocale(locale: Locale): void {
    if (!Object.hasOwn(messages, locale)) return;
    active.value = locale;
    try { storage.setItem(LOCALE_STORAGE_KEY, locale); } catch { /* still active for this session */ }
  }
  const t: Translate = (key, values) => formatMessage(active.value, key, values);
  return { locale: readonly(active), setLocale, t };
}

const preference = createLocalePreference(safeStorage(), typeof navigator === "undefined" ? [] :
  [...(navigator.languages ?? []), navigator.language]);
export const { locale, setLocale, t } = preference;
if (typeof document !== "undefined") {
  watch(locale, value => {
    document.documentElement.lang = value;
    document.title = `${t("workspace.brand")} · ${t("workspace.subtitle")}`;
  }, { immediate: true });
}
