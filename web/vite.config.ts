import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

// The Rust mod serves this app from embedded constants at stable routes:
// `/` (index.html), `/assets/app.js`, and `/assets/app.css`. Output names
// are therefore fixed (no content hashes, one JS chunk, one CSS file) so
// `tools/generate_control_panel_inlined.ts` stays deterministic.
export default defineConfig(({ command }) => {
  if (command === "build") {
    // Vite derives production-ness from `process.env.NODE_ENV`, not
    // `--mode`. Pin it for builds so an inherited non-production value
    // (e.g. `bun test` sets NODE_ENV=test) cannot change Vite/plugin
    // behavior; `serve` (dev:web) is left untouched. The `build:web`
    // script and the sync tests also pin NODE_ENV=production at spawn
    // time, which the Vue compiler's require-time prod/dev selection
    // needs.
    process.env.NODE_ENV = "production";
  }
  return {
    root: fileURLToPath(new URL(".", import.meta.url)),
    base: "/",
    plugins: [vue(), tailwindcss()],
    build: {
      outDir: fileURLToPath(new URL("dist", import.meta.url)),
      emptyOutDir: true,
      sourcemap: false,
      assetsInlineLimit: 0,
      rollupOptions: {
        output: {
          entryFileNames: "assets/app.js",
          chunkFileNames: "assets/app.js",
          assetFileNames: (assetInfo) =>
            assetInfo.name?.endsWith(".css") ? "assets/app.css" : "assets/[name][extname]",
          inlineDynamicImports: true,
        },
      },
    },
  };
});
