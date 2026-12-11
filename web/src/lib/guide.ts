import { t } from "../i18n";
/**
 * Optional guided tours, powered by the bundled driver.js package.
 *
 * CSP decision: the panel serves `script-src 'self'` /
 * `style-src 'self'` with no `'unsafe-inline'` (see
 * `src/http.rs`). driver.js is safe under it without weakening the
 * policy: its JS is bundled into the same-origin app.js, its
 * stylesheet is bundled into app.css (imported in main.ts), and at
 * runtime it positions elements only through CSSOM style properties
 * — the same mechanism Vue uses for the resizable layout — never
 * through parser-inserted <style> elements or style attributes.
 * Verified against the real panel CSP in Chromium. Tours are
 * hidden until the header Guide button (general tour) or a Help
 * Center launch button (`startGuide`) requests one.
 */
import { driver, type DriveStep } from "driver.js";
import { guideStepsForTour, type GuideTourId } from "./editorLayout";

/** True only for elements that exist and are actually laid out (not display:none). */
function elementPresentAndVisible(selector: string): boolean {
  if (typeof document === "undefined") return false;
  const el = document.querySelector(selector);
  if (!el) return false;
  if (el.closest("dialog:not([open])")) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** Start one named tour; steps with missing/hidden targets are skipped safely. */
export function startGuide(tourId: GuideTourId = "general"): boolean {
  if (typeof document === "undefined") return false;
  const steps: DriveStep[] = guideStepsForTour(tourId, elementPresentAndVisible).map((step) => ({
    element: step.element,
    popover: {
      title: t(step.title),
      description: t(step.description),
      side: step.side ?? "bottom",
      align: step.align ?? "start",
    },
  }));
  if (steps.length === 0) return false;
  driver({
    animate: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    showProgress: true,
    // Driver.js replaces double-braced tokens with the active step and total.
    progressText: t("guide.progress", { current: "{{current}}", total: "{{total}}" }),
    allowClose: true,
    skipMissingElement: true,
    nextBtnText: t("guide.next"),
    prevBtnText: t("guide.back"),
    doneBtnText: t("guide.done"),
    closeBtnLabel: t("guide.close"),
    steps,
  }).drive();
  return true;
}

/** Header Guide button: the general tour (`GUIDE_STEPS`). */
export function startEditorGuide(): boolean {
  return startGuide("general");
}
