/** One map pixel per X/Z column. Coordinates match the relative camera path.
 * Returns an empty URL when the preview cannot be drawn, so the editor can
 * still show its grid and keyframes without a map. */
export function flightMapImage(quads: Uint16Array, palette: Uint8Array, size: [number, number, number]): string {
  const [w, h, d] = size;
  const layers = palette.length / 1024;
  if (!size.every(n => Number.isInteger(n) && n > 0 && n < 4096) || w*d > 1024*1024 ||
      !quads.length || quads.length % 10 || !Number.isInteger(layers) || !layers || layers > 256) return "";

  // Weight by opacity so the background of cutout sprites cannot tint leaves.
  const colors = Array.from({ length: layers }, (_, layer) => {
    let r = 0, g = 0, b = 0, a = 0;
    for (let p = layer * 1024; p < (layer+1) * 1024; p += 4) {
      const weight = palette[p+3];
      r += palette[p] * weight;
      g += palette[p+1] * weight;
      b += palette[p+2] * weight;
      a += weight;
    }
    // Sparse decals (e.g. leaf litter) leave the underlying surface visible.
    return a >= 256*96 ? [r/a, g/a, b/a] : undefined;
  });

  const elevation = new Uint16Array(w*d);
  const material = new Uint8Array(w*d);
  const light = new Float32Array(w*d);
  // Include a block if its center lies within a top face, even for partial
  // shapes. The highest visible face wins regardless of meshing order.
  const center = (v: number) => Math.ceil((v-8)/16);
  let covered = 0;
  for (let i = 0; i < quads.length; i += 10) {
    if (quads[i+6] !== 2) continue;
    const layer = quads[i+7], y = quads[i+1];
    if (!colors[layer] || !y || y > h*16 || quads[i+4] !== y) continue;
    const x0 = center(quads[i]), x1 = Math.min(w,center(quads[i+3]));
    const z0 = center(quads[i+2]), z1 = Math.min(d,center(quads[i+5]));
    const ao = quads[i+8] >>> 8;
    const occlusion = (ao&3) + ((ao>>2)&3) + ((ao>>4)&3) + (ao>>6);
    const brightness = .51 + .39 * Math.min(quads[i+9],255)/255 - occlusion * .009;
    for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
      const k = x + z*w;
      if (y <= elevation[k]) continue;
      if (!elevation[k]) covered++;
      elevation[k] = y;
      material[k] = layer;
      light[k] = brightness;
    }
  }
  if (!covered || typeof document === "undefined") return "";

  try {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = d;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    const image = ctx.createImageData(w,d);
    const rgba = image.data;
    // A northwest light distinguishes terraces, treetops and the balloon
    // crowns. Limit the slope so a tall object never clips a whole hillside.
    const slope = (delta: number) => Math.max(-1, Math.min(1, delta/16));
    for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const k = x + z*w;
      const y = elevation[k];
      if (!y) continue;
      const west = x ? elevation[k-1] || y : y;
      const east = x+1 < w ? elevation[k+1] || y : y;
      const north = elevation[k-w] || y, south = elevation[k+w] || y;
      const relief = .068 * slope(east-west) + .115 * slope(south-north);
      const [r,g,b] = colors[material[k]]!;
      const shade = light[k] + relief;
      rgba[k*4] = r * shade + 3;
      rgba[k*4+1] = g * shade + 6;
      rgba[k*4+2] = b * shade + 11;
      rgba[k*4+3] = 255;
    }
    ctx.putImageData(image,0,0);
    const png = canvas.toDataURL("image/png");
    return png.startsWith("data:image/png;base64,") ? png : "";
  } catch {
    return "";
  }
}
