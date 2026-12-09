/**
 * Sync tests for the generated control-panel Rust module (Bun test).
 *
 * Horizon's native-build staging copies Rust (`.rs`) sources but not
 * adjacent assets, so `src/http.rs` compiles the Vue panel from
 * constants in the generated `src/control_panel_inlined.rs`, produced
 * by `tools/generate_control_panel_inlined.ts` from the Vite build
 * output in `web/dist/`. These tests rebuild the web app first (so
 * `bun test` works standalone, before or after `bun run build:web`),
 * then compare the committed generated file against a fresh render of
 * that build output (no generator subprocess for the comparison): a
 * stale generated file fails here. `cargo test` does not depend on
 * Bun; the matching Rust test in `src/http.rs` covers the same
 * invariant when `web/dist/` is present.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTROL_PANEL_CSS_ROUTE,
  CONTROL_PANEL_JS_ROUTE,
  controlPanelInlinedPaths,
  main,
  normalizeNewlines,
  RAW_STRING_HASH_COUNT,
  rawStringClosingDelimiter,
  renderControlPanelInlinedRs,
} from "./generate_control_panel_inlined.ts";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PATHS = controlPanelInlinedPaths(REPO_ROOT);
const SYNC_COMMAND = "bun run build:web && bun run tools/generate_control_panel_inlined.ts";

/** Rebuild `web/dist/` from the current Vue sources (deterministic). */
function rebuildWebApp(): void {
  // Pin NODE_ENV=production for the rebuild: `bun test` sets
  // NODE_ENV=test, and Vite/Vue derive production-ness from it (the Vue
  // compiler even selects its dev build by NODE_ENV at require time), so
  // an inherited test/development value would produce a dev bundle that
  // can never match the committed production constants. `build:web`
  // pins it too; this keeps the test rebuild identical regardless.
  const proc = Bun.spawnSync(["bun", "run", "build:web"], {
    cwd: REPO_ROOT,
    env: { ...process.env, NODE_ENV: "production" },
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      "`bun run build:web` failed:\n" +
        new TextDecoder().decode(proc.stdout) +
        new TextDecoder().decode(proc.stderr),
    );
  }
}

async function readOutputs(): Promise<{ html: string; js: string; css: string; generated: string }> {
  const [html, js, css, generated] = await Promise.all([
    readFile(PATHS.htmlPath, "utf8"),
    readFile(PATHS.jsPath, "utf8"),
    readFile(PATHS.cssPath, "utf8"),
    readFile(PATHS.generatedPath, "utf8"),
  ]);
  return { html, js, css, generated };
}

function firstDifferenceIndex(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return limit;
}

const VALID_HTML = `<!doctype html><script src="${CONTROL_PANEL_JS_ROUTE}"></script><link href="${CONTROL_PANEL_CSS_ROUTE}">`;

describe("generated control-panel module stays in sync", () => {
  test("committed generated file exactly matches a fresh Vite build render", async () => {
    rebuildWebApp();
    const { html, js, css, generated } = await readOutputs();
    const expected = renderControlPanelInlinedRs(html, js, css);
    if (generated !== expected) {
      const at = firstDifferenceIndex(generated, expected);
      throw new Error(
        `src/control_panel_inlined.rs is stale: it first differs from the Vite build ` +
          `output in web/dist (LF-normalized) at character ${at}. Regenerate it with: ${SYNC_COMMAND}`,
      );
    }
    expect(generated).toBe(expected);
  }, 120_000);

  test("the generator's --check mode agrees the generated file is in sync", async () => {
    rebuildWebApp();
    expect(await main(["--check"])).toBe(0);
  }, 120_000);

  test("generated constants embed the LF-normalized build outputs verbatim, at stable routes", async () => {
    rebuildWebApp();
    const { html, js, css, generated } = await readOutputs();
    expect(generated).toContain(normalizeNewlines(html));
    expect(generated).toContain(normalizeNewlines(js));
    expect(generated).toContain(normalizeNewlines(css));
    expect(html).toContain(CONTROL_PANEL_JS_ROUTE);
    expect(html).toContain(CONTROL_PANEL_CSS_ROUTE);
    expect(html).toContain('id="app"');
    // Deterministic single-file output: exactly the three expected files.
    const distEntries = await readDistAssetNames();
    expect(distEntries).toEqual(["assets/app.css", "assets/app.js", "index.html"]);
  }, 120_000);
});

async function readDistAssetNames(): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const distDir = path.join(REPO_ROOT, "web", "dist");
  const names: string[] = [];
  for (const entry of await readdir(distDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const inner of await readdir(path.join(distDir, entry.name))) {
        names.push(`${entry.name}/${inner}`);
      }
    } else {
      names.push(entry.name);
    }
  }
  return names.sort();
}

describe("generator normalization and raw-string safety", () => {
  test("newlines normalize CRLF and lone CR to LF", () => {
    expect(normalizeNewlines("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
    const lf = renderControlPanelInlinedRs(`${VALID_HTML}\n`, "let a = 1;\n", ".x{}\n");
    const crlf = renderControlPanelInlinedRs(`${VALID_HTML}\r\n`, "let a = 1;\r", ".x{}\r");
    expect(crlf).toBe(lf);
  });

  test("generation fails when an output contains the closing delimiter", () => {
    const closing = rawStringClosingDelimiter();
    expect(closing).toBe(`"${"#".repeat(RAW_STRING_HASH_COUNT)}`);
    expect(() => renderControlPanelInlinedRs(`before ${closing} after ${VALID_HTML}`, "ok", ".x{}")).toThrow(
      /closing delimiter/,
    );
    expect(() => renderControlPanelInlinedRs(VALID_HTML, `before ${closing} after`, ".x{}")).toThrow(
      /closing delimiter/,
    );
    expect(() => renderControlPanelInlinedRs(VALID_HTML, "ok", `before ${closing} after`)).toThrow(
      /closing delimiter/,
    );
  });

  test("generation fails when the HTML does not reference the stable asset routes", () => {
    expect(() => renderControlPanelInlinedRs("<p>x</p>", "ok", ".x{}")).toThrow(/does not reference/);
    expect(() =>
      renderControlPanelInlinedRs(`<script src="${CONTROL_PANEL_JS_ROUTE}"></script>`, "ok", ".x{}"),
    ).toThrow(/does not reference/);
  });

  test("safe outputs render with the robust raw-string delimiter and all three constants", () => {
    const rendered = renderControlPanelInlinedRs(VALID_HTML, "let a = 1;\n", ".x{}\n");
    const open = `r${"#".repeat(RAW_STRING_HASH_COUNT)}"`;
    expect(rendered).toContain(`pub const CONTROL_PANEL: &str = ${open}${VALID_HTML}`);
    expect(rendered).toContain(`pub const CONTROL_PANEL_JS: &str = ${open}let a = 1;\n`);
    expect(rendered).toContain(`pub const CONTROL_PANEL_CSS: &str = ${open}.x{}\n`);
    expect(rendered.endsWith("\n")).toBe(true);
  });
});

describe("native-build staging regression guard", () => {
  test("http.rs compiles the panel from the generated .rs module, not adjacent assets", async () => {
    const httpRs = await readFile(path.join(REPO_ROOT, "src", "http.rs"), "utf8");
    // Adjacent-asset inclusion compiles locally but fails in Horizon's
    // staged native build, which copies only `.rs` sources.
    expect(httpRs).not.toContain('include_str!("control_panel.html")');
    expect(httpRs).not.toContain('include_str!("control_panel_logic.js")');
    expect(httpRs).not.toContain('include_str!("web/dist/index.html")');
    expect(httpRs).toContain("crate::control_panel_inlined");
    expect(httpRs).toContain("/assets/app.js");
    expect(httpRs).toContain("/assets/app.css");
  });

  test("lib.rs declares the generated module so staging includes it", async () => {
    const libRs = await readFile(path.join(REPO_ROOT, "src", "lib.rs"), "utf8");
    expect(libRs).toContain("mod control_panel_inlined;");
  });
});
