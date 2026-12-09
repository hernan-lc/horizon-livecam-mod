/**
 * Optional guided tour, powered by the bundled driver.js package.
 *
 * CSP decision: the panel serves `script-src 'self'` /
 * `style-src 'self'` with no `'unsafe-inline'` (see
 * `src/http.rs`). driver.js is safe under it without weakening the
 * policy: its JS is bundled into the same-origin app.js, its
 * stylesheet is bundled into app.css (imported in main.ts), and at
 * runtime it positions elements only through CSSOM style properties
 * — the same mechanism Vue uses for the resizable layout — never
 * through parser-inserted <style> elements or style attributes.
 * Verified against the real panel CSP in Chromium. The tour is
 * hidden until the header Guide button starts it.
 */
import { driver, type DriveStep } from "driver.js";
import { guideStepsPresent } from "./editorLayout";

export function startEditorGuide(): boolean {
  if (typeof document === "undefined") return false;
  const steps: DriveStep[] = guideStepsPresent((selector) => document.querySelector(selector) !== null).map(
    (step) => ({
      element: step.element,
      popover: {
        title: step.title,
        description: step.description,
        side: step.side ?? "bottom",
        align: step.align ?? "start",
      },
    }),
  );
  if (steps.length === 0) return false;
  driver({
    animate: true,
    showProgress: true,
    allowClose: true,
    skipMissingElement: true,
    nextBtnText: "Next",
    prevBtnText: "Back",
    doneBtnText: "Done",
    closeBtnLabel: "Close tour",
    steps,
  }).drive();
  return true;
}
