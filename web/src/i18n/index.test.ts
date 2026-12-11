import { describe, expect, test } from "bun:test";
import { createLocalePreference, LOCALE_STORAGE_KEY, messages, resolveLocale, translator, type MessageKey } from "./index";
import { normalizeViewerUrl, validatePose, type StorageLike } from "../lib/panelLogic";
import { buildAutoplayViewerUrl } from "../lib/helpCenter";
import { renderLocalized, StudioInputError } from "./error";

const variables = (message: string) => [...message.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();

describe("editor localization", () => {
  test("all catalogs have non-empty copy and the same interpolation parameters", () => {
    const keys = Object.keys(messages.en) as MessageKey[];
    for (const catalog of Object.values(messages)) {
      expect(Object.keys(catalog).sort()).toEqual([...keys].sort());
      for (const key of keys) {
        expect(catalog[key].trim().length).toBeGreaterThan(0);
        expect(variables(catalog[key])).toEqual(variables(messages.en[key]));
      }
    }
  });

  test("matches regional locales, ignores unknown entries and falls back to English", () => {
    expect(resolveLocale(["fr-FR", "ES_pe", "en-US"])).toBe("es");
    expect(resolveLocale(["zh-CH", "constructor", undefined])).toBe("en");
    expect(translator("es")("timeline.select", { number: 2, name: '<test>' })).toBe("Seleccionar clave 2: <test>");
  });

  test("locale updates immediately, survives reload and does not persist credentials", () => {
    const data = new Map<string, string>();
    const storage: StorageLike = {
      getItem: key => data.get(key) ?? null,
      setItem: (key, value) => { data.set(key, value); },
      removeItem: key => { data.delete(key); },
    };
    const settings = createLocalePreference(storage, ["es-PE"]);
    expect(settings.t("timeline.heading")).toBe("Línea de tiempo");
    settings.setLocale("en");
    expect(settings.t("timeline.heading")).toBe("Timeline");
    expect(createLocalePreference(storage, ["es-PE"]).locale.value).toBe("en");
    expect([...data]).toEqual([[LOCALE_STORAGE_KEY, "en"]]);
  });

  test("existing validation feedback re-renders in the selected language and keeps values", () => {
    function validation(run: () => unknown): StudioInputError {
      try { run(); } catch (error) {
        if (error instanceof StudioInputError) return error;
        throw error;
      }
      throw new Error("Expected a UI validation error");
    }
    const en = translator("en");
    const es = translator("es");
    const pose = validation(() => validatePose({ x: 0, y: 80, z: 0, pitch: 91 }));
    expect(renderLocalized(en, pose.detail)).toBe("Pitch: enter a number from -90 to 90.");
    expect(renderLocalized(es, pose.detail)).toBe("Inclinación: introduce un número entre -90 y 90.");
    const apiOnly = validation(() => normalizeViewerUrl("ftp://example.invalid/"));
    expect(renderLocalized(es, apiOnly.detail)).toMatch(/URL HTTP o HTTPS válida/);
    const relay = validation(() => buildAutoplayViewerUrl({ relayUrl: "https://example.invalid/" }));
    expect(renderLocalized(es, relay.detail)).toMatch(/empiece por ws:\/\/ o wss:\/\//);
  });

  test("language switching works even when browser storage is disabled", () => {
    const blocked = () => { throw new Error("storage disabled"); };
    const settings = createLocalePreference({ getItem: blocked, setItem: blocked, removeItem: blocked });
    settings.setLocale("es");
    expect(settings.locale.value).toBe("es");
  });
});
