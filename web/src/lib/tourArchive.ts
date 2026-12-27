import JSZip from "jszip";
import type { TourPack } from "./tourPack";
import { mountTour } from "./tourViewer";

/** Only the isolated renderer and rendered pixels belong in the public site.
 * User text goes into JSON, never into executable HTML. */
export async function tourArchive(pack: TourPack, publisher: string, contact: string) {
  const script = "(" + mountTour.toString() + ")(document.getElementById('tour'));";
  if (/<\/script/i.test(script)) throw new Error("Invalid viewer script");
  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="data:,"><title>360°</title>
<style>body{margin:0;background:#121519;color:white}</style></head>
<body><main id="tour"></main><script>${script}</script></body></html>`;
  const zip = new JSZip();
  zip.file("index.html", html);
  zip.file("manifest.json", JSON.stringify({ ...pack.manifest, publisher, contact }));
  for (const [path, file] of Object.entries(pack.files)) {
    if (path.endsWith(".webp")) zip.file(path, await file.arrayBuffer(), { createFolders: false });
  }
  return zip.generateAsync({ type: "blob", compression: "STORE" });
}
