/**
 * Sync tests for the generated control-panel Rust module (Bun test).
 *
 * Horizon's native-build staging copies Rust (`.rs`) sources but not
 * adjacent `.html`/`.js` assets, so `src/http.rs` compiles the panel from
 * constants in the generated `src/control_panel_inlined.rs`, produced by
 * `tools/generate_control_panel_inlined.ts` from the editable sources
 * `src/control_panel.html` and `src/control_panel_logic.js`. These tests
 * compare the committed generated file against a fresh in-process render
 * of the sources (no build script is spawned): a stale generated file
 * fails here. `cargo test` does not depend on Bun; the matching Rust test
 * in `src/http.rs` covers the same invariant when the sources are present.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  controlPanelInlinedPaths,
  main,
  normalizeNewlines,
  RAW_STRING_HASH_COUNT,
  rawStringClosingDelimiter,
  renderControlPanelInlinedRs,
} from "./generate_control_panel_inlined.ts";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PATHS = controlPanelInlinedPaths(REPO_ROOT);
const SYNC_COMMAND = "bun run tools/generate_control_panel_inlined.ts";

async function readSources(): Promise<{ html: string; logic: string; generated: string }> {
  const [html, logic, generated] = await Promise.all([
    readFile(PATHS.htmlPath, "utf8"),
    readFile(PATHS.logicPath, "utf8"),
    readFile(PATHS.generatedPath, "utf8"),
  ]);
  return { html, logic, generated };
}

function firstDifferenceIndex(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return limit;
}

describe("generated control-panel module stays in sync", () => {
  test("committed generated file exactly matches a fresh render of the sources", async () => {
    const { html, logic, generated } = await readSources();
    const expected = renderControlPanelInlinedRs(html, logic);
    if (generated !== expected) {
      const at = firstDifferenceIndex(generated, expected);
      throw new Error(
        `src/control_panel_inlined.rs is stale: it first differs from the editable ` +
          `sources (src/control_panel.html + src/control_panel_logic.js, LF-normalized) ` +
          `at character ${at}. Regenerate it with: ${SYNC_COMMAND}`,
      );
    }
    expect(generated).toBe(expected);
  });

  test("the generator's --check mode agrees the generated file is in sync", async () => {
    expect(await main(["--check"])).toBe(0);
  });

  test("generated constants embed the LF-normalized sources verbatim", async () => {
    const { html, logic, generated } = await readSources();
    expect(generated).toContain(normalizeNewlines(html));
    expect(generated).toContain(normalizeNewlines(logic));
  });
});

describe("generator normalization and raw-string safety", () => {
  test("newlines normalize CRLF and lone CR to LF", () => {
    expect(normalizeNewlines("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
    const lf = renderControlPanelInlinedRs("<p>x</p>\n", "let a = 1;\n");
    const crlf = renderControlPanelInlinedRs("<p>x</p>\r\n", "let a = 1;\r");
    expect(crlf).toBe(lf);
  });

  test("generation fails when a source contains the closing delimiter", () => {
    const closing = rawStringClosingDelimiter();
    expect(closing).toBe(`"${"#".repeat(RAW_STRING_HASH_COUNT)}`);
    expect(() => renderControlPanelInlinedRs(`before ${closing} after`, "ok")).toThrow(
      /closing delimiter/,
    );
    expect(() => renderControlPanelInlinedRs("ok", `before ${closing} after`)).toThrow(
      /closing delimiter/,
    );
  });

  test("safe sources render with the robust raw-string delimiter", () => {
    const rendered = renderControlPanelInlinedRs("<p>x</p>\n", "let a = 1;\n");
    const open = `r${"#".repeat(RAW_STRING_HASH_COUNT)}"`;
    expect(rendered).toContain(`pub const CONTROL_PANEL: &str = ${open}<p>x</p>\n`);
    expect(rendered).toContain(`pub const CONTROL_PANEL_LOGIC: &str = ${open}let a = 1;\n`);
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
    expect(httpRs).toContain("crate::control_panel_inlined");
  });

  test("lib.rs declares the generated module so staging includes it", async () => {
    const libRs = await readFile(path.join(REPO_ROOT, "src", "lib.rs"), "utf8");
    expect(libRs).toContain("mod control_panel_inlined;");
  });
});
