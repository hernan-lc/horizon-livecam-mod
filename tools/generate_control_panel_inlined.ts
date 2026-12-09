#!/usr/bin/env bun
/**
 * Generates `src/control_panel_inlined.rs` from the Vite production build
 * in `web/dist/` (`index.html`, `assets/app.js`, `assets/app.css`).
 *
 * Horizon's native-build staging copies Rust (`.rs`) sources but not
 * arbitrary adjacent assets, so `src/http.rs` must not load the panel via
 * an adjacent-file inclusion macro: in a staged server-export build those
 * build outputs are absent and compilation fails. Embedding the built
 * HTML/JS/CSS as raw-string constants in a committed `.rs` file keeps the
 * mod self-contained while leaving `web/` (Vue 3 + TypeScript + Tailwind)
 * as the editable source of truth.
 *
 * Usage:
 *     bun run build:web                                          # vite build -> web/dist
 *     bun run tools/generate_control_panel_inlined.ts           # rewrite the generated .rs
 *     bun run tools/generate_control_panel_inlined.ts --check   # fail if the .rs is stale
 *
 * Normalization contract: build outputs are UTF-8 text with newlines
 * normalized to LF (`\r\n` and `\r` become `\n`) before embedding, so the
 * generated constants match the build outputs byte-for-byte after that
 * normalization. Generation fails if an output contains the raw-string
 * closing delimiter, or if the built HTML does not reference the stable
 * `/assets/app.js` and `/assets/app.css` routes.
 */

import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { hasOpt, isMainModule, parseArgv, UsageError } from "./args.ts";

export const USAGE = `usage: bun run tools/generate_control_panel_inlined.ts [--check]
Regenerates src/control_panel_inlined.rs from the Vite build output in
web/dist (index.html + assets/app.js + assets/app.css). Run
` + "`bun run build:web`" + ` first. With --check, exits nonzero instead of
writing when the generated file does not match the build output.`;

/** Number of `#` characters in the raw-string delimiter (see below). */
export const RAW_STRING_HASH_COUNT = 16;

/** Repo-relative paths of the Vite build outputs and the generated file. */
export const CONTROL_PANEL_HTML_SOURCE = "web/dist/index.html";
export const CONTROL_PANEL_JS_SOURCE = "web/dist/assets/app.js";
export const CONTROL_PANEL_CSS_SOURCE = "web/dist/assets/app.css";
export const CONTROL_PANEL_INLINED_RS = "src/control_panel_inlined.rs";

/** Stable routes the Rust server serves the built assets at. */
export const CONTROL_PANEL_JS_ROUTE = "/assets/app.js";
export const CONTROL_PANEL_CSS_ROUTE = "/assets/app.css";

/** Normalize CRLF and lone CR line endings to LF. */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** The sequence that would prematurely close a generated raw string. */
export function rawStringClosingDelimiter(): string {
  return `"${"#".repeat(RAW_STRING_HASH_COUNT)}`;
}

/**
 * Fail generation when `content` contains the raw-string closing delimiter
 * (a double quote followed by `RAW_STRING_HASH_COUNT` `#` characters): the
 * Rust compiler would read it as the end of the constant and the remainder
 * would not compile as intended.
 */
export function assertRawStringSafe(content: string, label: string): void {
  const closing = rawStringClosingDelimiter();
  if (content.includes(closing)) {
    throw new Error(
      `${label} contains the raw-string closing delimiter (${JSON.stringify(closing)}); ` +
        `generation would produce Rust that does not round-trip the source`,
    );
  }
}

/**
 * Fail generation unless the built HTML references both stable asset
 * routes. This catches a Vite config regression (hashed names, split
 * chunks) at generation time instead of at serve time.
 */
export function assertHtmlReferencesStableAssets(html: string): void {
  for (const route of [CONTROL_PANEL_JS_ROUTE, CONTROL_PANEL_CSS_ROUTE]) {
    if (!html.includes(route)) {
      throw new Error(
        `${CONTROL_PANEL_HTML_SOURCE} does not reference ${route}; ` +
          `check web/vite.config.ts deterministic output names and rerun ` +
          `\`bun run build:web\``,
      );
    }
  }
}

/**
 * Render the complete `src/control_panel_inlined.rs` contents from the
 * three Vite build outputs. Pure and deterministic (no timestamps), so the
 * Bun test can compare it byte-for-byte against the committed generated
 * file. Outputs are newline-normalized to LF before embedding.
 */
export function renderControlPanelInlinedRs(htmlSource: string, jsSource: string, cssSource: string): string {
  const html = normalizeNewlines(htmlSource);
  const js = normalizeNewlines(jsSource);
  const css = normalizeNewlines(cssSource);
  assertRawStringSafe(html, CONTROL_PANEL_HTML_SOURCE);
  assertRawStringSafe(js, CONTROL_PANEL_JS_SOURCE);
  assertRawStringSafe(css, CONTROL_PANEL_CSS_SOURCE);
  assertHtmlReferencesStableAssets(html);

  const hashes = "#".repeat(RAW_STRING_HASH_COUNT);
  const open = `r${hashes}"`;
  const close = `"${hashes}`;

  const header = [
    "//! GENERATED FILE — DO NOT EDIT BY HAND.",
    "//!",
    "//! Generated by `tools/generate_control_panel_inlined.ts` from the Vite",
    "//! production build in `web/dist/` (`index.html`, `assets/app.js`,",
    "//! `assets/app.css`). To regenerate after changing `web/`, run:",
    "//!",
    "//! ```text",
    "//! bun run build:web",
    "//! bun run tools/generate_control_panel_inlined.ts",
    "//! ```",
    "//!",
    "//! Horizon's native-build staging copies Rust (`.rs`) sources but not",
    "//! arbitrary adjacent assets, so the control panel app is compiled from",
    "//! the raw-string constants below rather than from `web/dist/` files.",
    "//! The generated output is committed alongside the sources so a native",
    "//! build works without running Bun/Vite first.",
    "//!",
    "//! Encoding/normalization contract: build outputs are UTF-8 text with",
    "//! newlines normalized to LF (`\\r\\n` and `\\r` become `\\n`) before",
    "//! embedding, so the constants match the build outputs byte-for-byte",
    "//! after that normalization. `tools/control_panel_inlined.test.ts`",
    "//! (and a Rust test in `src/http.rs` when `web/dist/` is present) fail",
    "//! if this file is stale. Generation fails if an output contains the",
    "//! raw-string closing delimiter (a double quote followed by 16 `#`).",
    "",
    "/// HTML shell for the unauthenticated control panel served at `/`.",
    "/// It loads the stable same-origin assets `/assets/app.js` and",
    "/// `/assets/app.css` and mounts the Vue app at `#app`. The shell never",
    "/// contains the bearer token (it is pasted into the page per session).",
  ].join("\n");

  const constants = [
    `pub const CONTROL_PANEL: &str = ${open}${html}${close};`,
    "",
    "/// Built Vue application JavaScript served at `/assets/app.js`.",
    "/// Pure panel helpers live in `web/src/lib/panelLogic.ts` (exercised",
    "/// by `web/src/lib/panelLogic.test.ts` under Bun).",
    `pub const CONTROL_PANEL_JS: &str = ${open}${js}${close};`,
    "",
    "/// Built Tailwind stylesheet served at `/assets/app.css`.",
    `pub const CONTROL_PANEL_CSS: &str = ${open}${css}${close};`,
    "",
  ].join("\n");

  return `${header}\n${constants}`;
}

/** Absolute paths of the build outputs and generated output, rooted at the repo. */
export function controlPanelInlinedPaths(repoRoot?: string): {
  htmlPath: string;
  jsPath: string;
  cssPath: string;
  generatedPath: string;
} {
  const root =
    repoRoot ?? path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  return {
    htmlPath: path.join(root, CONTROL_PANEL_HTML_SOURCE),
    jsPath: path.join(root, CONTROL_PANEL_JS_SOURCE),
    cssPath: path.join(root, CONTROL_PANEL_CSS_SOURCE),
    generatedPath: path.join(root, CONTROL_PANEL_INLINED_RS),
  };
}

async function readBuildOutput(filePath: string, label: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    throw new Error(
      `${label} is missing; build the web app first with:\n  bun run build:web`,
    );
  }
}

/** Render the generated `.rs` contents by reading the Vite build output. */
export async function buildGeneratedContent(repoRoot?: string): Promise<string> {
  const { htmlPath, jsPath, cssPath } = controlPanelInlinedPaths(repoRoot);
  const [htmlSource, jsSource, cssSource] = await Promise.all([
    readBuildOutput(htmlPath, CONTROL_PANEL_HTML_SOURCE),
    readBuildOutput(jsPath, CONTROL_PANEL_JS_SOURCE),
    readBuildOutput(cssPath, CONTROL_PANEL_CSS_SOURCE),
  ]);
  return renderControlPanelInlinedRs(htmlSource, jsSource, cssSource);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  try {
    const parsed = parseArgv(argv, ["check"]);
    if (parsed.help) {
      console.log(USAGE);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new UsageError(`unexpected argument: ${parsed.positionals[0]}`);
    }
    const checkOnly = hasOpt(parsed, "check");
    const { generatedPath } = controlPanelInlinedPaths();
    const expected = await buildGeneratedContent();

    if (checkOnly) {
      let actual: string;
      try {
        actual = await readFile(generatedPath, "utf8");
      } catch {
        console.error(
          `${CONTROL_PANEL_INLINED_RS} is missing; regenerate it with:\n` +
            `  bun run build:web && bun run tools/generate_control_panel_inlined.ts`,
        );
        return 1;
      }
      if (actual !== expected) {
        console.error(
          `${CONTROL_PANEL_INLINED_RS} is stale (does not match the Vite build output in web/dist); regenerate it with:\n` +
            `  bun run build:web && bun run tools/generate_control_panel_inlined.ts`,
        );
        return 1;
      }
      console.log(`${CONTROL_PANEL_INLINED_RS} is in sync with the Vite build output.`);
      return 0;
    }

    await writeFile(generatedPath, expected, "utf8");
    console.log(`wrote ${CONTROL_PANEL_INLINED_RS}`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}\n${USAGE}`);
      return 2;
    }
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main();
}
