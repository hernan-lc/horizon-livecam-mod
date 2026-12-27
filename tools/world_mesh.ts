/** Bake a static exterior surface. No world coordinates or complete block array leave this module. */
type Volume = { blocks: Uint16Array; palette: string[] };
type Size = { sx: number; sy: number; sz: number };
enum Kind { Outside, Solid, Air, Leaf, Glass, Water, Plant, Fence, Lantern, Decal, Pane, Cover, Wall }
const submerged = /^(kelp|kelp_plant|seagrass|tall_seagrass)$/;
const paired = /^(tall_grass|tall_seagrass|large_fern|peony|rose_bush|sunflower|lilac)$/;
const plants = /^(grass|short_grass|fern|bush|firefly_bush|dead_bush|sugar_cane|poppy|dandelion|cornflower|allium|blue_orchid|azure_bluet|oxeye_daisy|lily_of_the_valley|wither_rose|torchflower|red_mushroom|brown_mushroom)$|_(tulip|sapling)$/;

function kind(name: string) {
  if (/^(air|cave_air|void_air|barrier|light|structure_void)$/.test(name)) return Kind.Air;
  if (name === "water" || name === "bubble_column" || submerged.test(name)) return Kind.Water;
  if (name.endsWith("_leaves")) return Kind.Leaf;
  if (name === "glass" || name.endsWith("_stained_glass") || name === "tinted_glass") return Kind.Glass;
  if (name === "glass_pane" || name.endsWith("_stained_glass_pane") || name === "iron_bars") return Kind.Pane;
  if (name === "snow" || name.endsWith("_carpet")) return Kind.Cover;
  if (name.endsWith("_wall")) return Kind.Wall;
  if (name.endsWith("_fence")) return Kind.Fence;
  if (name === "lantern" || name === "soul_lantern") return Kind.Lantern;
  if (/^(leaf_litter|vine|glow_lichen|lily_pad)$/.test(name)) return Kind.Decal;
  if (plants.test(name) || paired.test(name)) return Kind.Plant;
  return Kind.Solid;
}

function faceTexture(name: string, axis: number) {
  const up = axis === 2, down = axis === 3;
  // Region imports only retain block names. Reuse the underlying material
  // for shaped blocks even when facing and half are not available.
  if (/_(stairs|slab|wall|fence)$/.test(name)) {
    name = name.replace(/_(stairs|slab|wall|fence)$/, "");
    if (/^(oak|dark_oak|pale_oak|birch|spruce|jungle|cherry|acacia|bamboo|mangrove|crimson|warped)$/.test(name))
      return name + "_planks";
    if (/(^|_)(brick|tile)$/.test(name)) name += "s";
    if (name === "quartz") name = "quartz_block";
  }
  if (name === "grass_block" || name === "podzol" || name === "mycelium" || name === "dirt_path")
    return down ? "dirt" : name + (up ? "_top" : "_side");
  if (/_log$|^(stripped_)?(crimson|warped)_stem$/.test(name) && (up || down)) return name + "_top";
  if (name.endsWith("_wood")) return name.replace(/_wood$/, "_log");
  if (name === "bookshelf" && (up || down)) return "oak_planks";
  if (name === "snow_block") return "snow";
  if (name === "hay_block") return up || down ? "hay_block_top" : "hay_block_side";
  if (name === "cactus" || name === "quartz_block")
    return name + (up ? "_top" : down ? "_bottom" : "_side");
  if ((name === "sandstone" || name === "red_sandstone") && (up || down))
    return name + (up ? "_top" : "_bottom");
  if (name === "bee_nest") return name + (up ? "_top" : down ? "_bottom" : axis === 4 ? "_front" : "_side");
  if (name === "magma_block") return "magma";
  if (name === "lava") return "lava_still";
  return name;
}

// Corners follow (minU,minV), (maxU,minV), (minU,maxV), (maxU,maxV).
// Each stores two bits of occlusion from the surrounding three neighbours.
function corner(a: number, b: number, diagonal: number) {
  return a && b ? 3 : a + b + diagonal;
}
function occlusion(shade: Uint8Array, p: number, u: number, v: number) {
  const l = shade[p-u], r = shade[p+u], b = shade[p-v], t = shade[p+v];
  return corner(l, b, shade[p-u-v]) | (corner(r, b, shade[p+u-v]) << 2) |
    (corner(l, t, shade[p-u+v]) << 4) | (corner(r, t, shade[p+u+v]) << 6);
}

// Consume a surface slice, merging rectangles only if material, lighting and AO agree.
function merge(mask: Float64Array, w: number, h: number,
  emit: (key: number, x: number, y: number, width: number, height: number) => void) {
  for (let y = 0; y < h; y++) for (let x = 0; x < w;) {
    const start = x + w * y, key = mask[start];
    if (!key) { x++; continue; }
    let width = 1, height = 1;
    while (x + width < w && mask[start+width] === key) width++;
    rows: while (y + height < h) {
      for (let i = 0; i < width; i++) if (mask[start + height*w + i] !== key) break rows;
      height++;
    }
    for (let i = 1; i < height; i++) mask.fill(0, start + i*w, start + i*w + width);
    emit(key, x, y, width, height);
    x += width;
  }
}

const normals = [174, 224, 255, 139, 211, 187]; // +X, -X, +Y, -Y, +Z, -Z
function lit(face: number, light: number) {
  // Coarse, gentle ambient skylight keeps surfaces mergeable. The moving
  // sun and its directional shadows are evaluated by the renderer.
  return Math.round(normals[face] * (.8 + .025 * Math.round(light / 32)));
}

/** Each quad is minXYZ/maxXYZ in 16ths, axis, texture, packed flags and daylight (0..255).
 * Flags low byte: opaque, cutout, water or crossed vegetation. High byte: four AO values.
 * Axes 6 and 7 cross the box from minX to maxX with increasing/decreasing Z, respectively. */
export function meshVolume({ blocks, palette }: Volume, { sx, sy, sz }: Size) {
  const dimensions = [sx, sy, sz];
  if (!dimensions.every(n => Number.isInteger(n) && n > 0 && n <= 4095) ||
      blocks.length !== sx * sy * sz || palette[0] !== "air") throw Error("Invalid world volume");

  // Closed one-cell border prevents wraparound, underground cuts and a false bottom.
  const Z = sx + 2, Y = Z * (sz + 2), start = 1 + Z + Y;
  const step = [1, Y, Z], offsets = [1, -1, Y, -Y, Z, -Z];
  const types = palette.map(kind);
  const cells = new Uint8Array(Y * (sy+2)), ids = new Uint16Array(cells.length);
  const visible = new Uint8Array(cells.length), occluder = new Uint8Array(cells.length);
  const sky = new Uint8Array(cells.length), depth = new Uint8Array(sx*sz);
  for (let y = sy - 1; y >= 0; y--) {
    for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
      const p = start + x + y*Y + z*Z;
      const id = blocks[x + sx*(z + sz*y)];
      const type = types[id];
      if (type === undefined) throw Error("Invalid block index");
      // Fade deep water to a dark opaque bed. Keep real shoreline and shallow
      // plants, but don't flood into entire flooded caves beneath the ocean.
      const column = x + sx*z;
      depth[column] = type === Kind.Water ? Math.min(depth[column] + 1, 5) : 0;
      cells[p] = depth[column] === 5 ? Kind.Solid : type;
      ids[p] = id;
      occluder[p] = +(type === Kind.Solid || type === Kind.Leaf);
      const light = y === sy - 1 ? 255 : sky[p+Y];
      // A local contact shadow must not follow a flying object all the way
      // to the ground. Restore open skylight within nine clear blocks.
      sky[p] = type === Kind.Solid ? 0 : type === Kind.Leaf ? light * .68 :
        type === Kind.Water ? light * .87 : Math.min(255, light + 29);
    }
  }
  // Flood from the sky. A sealed void must not contribute geometry or texture names.
  const queue = new Uint32Array(blocks.length);
  let end = 0;
  function visit(p: number) {
    if (cells[p] > Kind.Solid && !visible[p]) {
      visible[p] = 1;
      queue[end++] = p;
    }
  }
  for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
    const top = start + x + (sy-1)*Y + z*Z;
    visible[top+Y] = 1;
    sky[top+Y] = 255;
    visit(top);
  }
  for (let i = 0; i < end; i++) {
    const p = queue[i];
    for (const offset of offsets) visit(p + offset);
  }

  const textures: string[] = [], lookup = new Map<string, number>();
  function texture(name: string) {
    const index = lookup.get(name);
    if (index !== undefined) return index;
    if (textures.length >= 65536) throw Error("Texture limit exceeded");
    lookup.set(name, textures.length);
    return textures.push(name) - 1;
  }
  const quads: number[] = [];
  const area = Math.max(sx*sy, sy*sz, sx*sz), mask = new Float64Array(area);
  for (let axis = 0; axis < 6; axis++) {
    const d = axis >> 1, u = d === 0 ? 2 : 0, v = d === 1 ? 2 : 1;
    const w = dimensions[u], h = dimensions[v], du = step[u], dv = step[v];
    const byId: number[] = [];
    for (let plane = 0; plane < dimensions[d]; plane++) {
      const origin = start + plane*step[d];
      mask.fill(0, 0, w*h);
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const p = origin + i*du + j*dv;
        const type = cells[p], q = p + offsets[axis];
        if (!visible[q] || (type !== Kind.Solid && type !== Kind.Leaf && type !== Kind.Glass && type !== Kind.Water)) continue;
        if (type !== Kind.Solid && (type === cells[q] || cells[q] === Kind.Leaf ||
            (type === Kind.Water && cells[q] === Kind.Glass))) continue;
        const id = ids[p], water = types[id] === Kind.Water;
        const tex = byId[id] ??= texture(water ? "water_still" : faceTexture(palette[id], axis));
        if (water && type === Kind.Solid) {
          mask[j*w+i] = 104 + tex * 2**24;
          continue;
        }
        const wet = type === Kind.Water;
        const flags = wet ? 2 : (type === Kind.Leaf || type === Kind.Glass ? 1 : 0) | (occlusion(occluder, q, du, dv) << 8);
        const lowered = wet && cells[p+Y] !== Kind.Water && axis !== 3;
        // The 41-bit key is an exact integer. A positive shade distinguishes it from air.
        mask[j*w+i] = lit(axis, sky[q]) + flags * 256 + tex * 2**24 + Number(lowered) * 2**40;
      }
      merge(mask, w, h, (key, x, y, width, height) => {
        const lo = [0,0,0], hi = [0,0,0];
        lo[d] = hi[d] = (plane + 1 - (axis & 1)) * 16;
        lo[u] = x * 16; hi[u] = (x + width) * 16;
        lo[v] = y * 16; hi[v] = (y + height) * 16;
        if (key >= 2**40) {
          hi[1] -= 2;
          if (axis === 2) lo[1] -= 2;
        }
        quads.push(...lo, ...hi, axis, Math.floor(key / 2**24) & 65535, (key >>> 8) & 65535, key & 255);
      });
    }
  }

  // Bake small cutout and decorative shapes separately from the full-block masks.
  for (let i = 0; i < end; i++) {
    const p = queue[i], type = cells[p], name = palette[ids[p]];
    if (type < Kind.Plant && (type !== Kind.Water || !submerged.test(name))) continue;
    const x = ((p % Z)-1)*16, y = (Math.floor(p/Y)-1)*16, z = (Math.floor((p % Y)/Z)-1)*16;
    const light = sky[p];
    const solid = (q: number) => cells[q] === Kind.Solid || cells[q] === Kind.Fence;
    function box(a: number, b: number, c: number, w: number, h: number, l: number,
      tex: number, omit = 0, shade?: number) {
      for (let face = 0; face < 6; face++) {
        if (omit & (1 << face)) continue;
        const lo = [x+a, y+b, z+c], hi = [x+a+w, y+b+h, z+c+l];
        if (face & 1) hi[face>>1] = lo[face>>1];
        else lo[face>>1] = hi[face>>1];
        quads.push(...lo, ...hi, face, tex, 0, shade ?? lit(face, light));
      }
    }
    if (type === Kind.Cover) {
      const base = name.endsWith("moss_carpet") ? name.replace(/_carpet$/, "_block") : name.replace(/_carpet$/, "_wool");
      const height = name === "snow" ? 2 : 1;
      let omit = 0;
      for (const face of [0,1,3,4,5]) {
        const q = p+offsets[face];
        if (cells[q] === Kind.Solid || (face !== 3 && cells[q] === Kind.Cover && ids[q] === ids[p])) omit |= 1 << face;
      }
      box(0,0,0,16,height,16,texture(base),omit);
    } else if (type === Kind.Pane) {
      // Two-sided cutouts, joined at the block centre. A lone pane is a cross.
      const tex = texture(name.replace(/_pane$/, ""));
      const connects = (q: number) => cells[q] === Kind.Solid || cells[q] === Kind.Pane || cells[q] === Kind.Glass;
      const left = connects(p-1), right = connects(p+1), back = connects(p-Z), front = connects(p+Z);
      const isolated = !left && !right && !back && !front;
      if (left || right || isolated) quads.push(x+(right && !left ? 8 : 0), y, z+8,
        x+(left && !right ? 8 : 16), y+16, z+8, 4, tex, 1, lit(4, light));
      if (back || front || isolated) quads.push(x+8, y, z+(front && !back ? 8 : 0),
        x+8, y+16, z+(back && !front ? 8 : 16), 0, tex, 1, lit(0, light));
    } else if (type === Kind.Wall) {
      const tex = texture(faceTexture(name, 0));
      const connects = (q: number) => cells[q] === Kind.Solid || cells[q] === Kind.Wall;
      box(4,0,4,8,16,8,tex,(connects(p+Y) ? 4 : 0) | (connects(p-Y) ? 8 : 0));
      if (connects(p-1)) box(0,0,5,4,13,6,tex,3);
      if (connects(p+1)) box(12,0,5,4,13,6,tex,3);
      if (connects(p-Z)) box(5,0,0,6,13,4,tex,48);
      if (connects(p+Z)) box(5,0,12,6,13,4,tex,48);
    } else if (type === Kind.Fence) {
      const tex = texture(faceTexture(name, 0));
      box(6, 0, 6, 4, 16, 4, tex, (solid(p+Y) ? 4 : 0) | (solid(p-Y) ? 8 : 0));
      for (const h of [6,12]) {
        // The ends meet a post, a solid neighbour, or a continuation of the same rail.
        if (solid(p-1)) box(0, h, 7, 6, 3, 2, tex, 3);
        if (solid(p+1)) box(10, h, 7, 6, 3, 2, tex, 3);
        if (solid(p-Z)) box(7, h, 0, 2, 3, 6, tex, 48);
        if (solid(p+Z)) box(7, h, 10, 2, 3, 6, tex, 48);
      }
    } else if (type === Kind.Lantern) {
      const iron = texture("iron_block"), base = solid(p+Y) && !solid(p-Y) ? 4 : 0;
      box(5, base, 5, 6, 1, 6, iron, 4, 88);
      box(5, base+1, 5, 6, 6, 6, texture(name), 12, 255);
      box(5, base+7, 5, 6, 1, 6, iron, 8, 88);
      box(6, base+8, 6, 4, 1, 4, iron, 8, 102);
      box(6, base+9, 7, 1, 2, 2, iron, 12, 88);
      box(9, base+9, 7, 1, 2, 2, iron, 12, 88);
      box(6, base+11, 7, 4, 1, 2, iron, base ? 4 : 0, 88);
    } else if (type === Kind.Decal) {
      const floor = name === "leaf_litter" || name === "lily_pad";
      const side = floor ? 3 : offsets.findIndex(offset => occluder[p+offset]);
      if (side < 0) continue;
      const lo = [x,y,z], hi = [x+16,y+16,z+16], d = side >> 1;
      lo[d] = hi[d] = lo[d] + (side & 1 ? 1 : 15);
      quads.push(...lo, ...hi, side ^ 1, texture(name), 1, lit(side ^ 1, light));
    } else {
      const suffix = paired.test(name) ? (ids[p-Y] === ids[p] ? "_top" : "_bottom") : "";
      const tex = texture((name === "grass" ? "short_grass" : name) + suffix);
      for (const axis of [6,7]) quads.push(x,y,z, x+16,y+16,z+16, axis,tex,3,lit(2, light));
    }
  }
  return { quads: Uint16Array.from(quads), textures };
}
