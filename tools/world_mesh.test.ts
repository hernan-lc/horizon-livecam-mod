import { expect, test } from "bun:test";
import { meshVolume } from "./world_mesh";

function scene(sx: number, sy: number, sz: number) {
  const blocks = new Uint16Array(sx * sy * sz), palette = ["air"];
  function set(x: number, y: number, z: number, name: string) {
    if (!palette.includes(name)) palette.push(name);
    blocks[x + sx * (z + sz * y)] = palette.indexOf(name);
  }
  function layer(y: number, name: string) {
    for (let x = 0; x < sx; x++) for (let z = 0; z < sz; z++) set(x, y, z, name);
  }
  function mesh() {
    const { quads, textures } = meshVolume({ blocks, palette }, { sx, sy, sz });
    return Array.from({ length: quads.length / 10 }, (_, i) => {
      const [x,y,z,X,Y,Z,axis,id,flags,shade] = quads.subarray(i*10, i*10+10);
      return { x,y,z,X,Y,Z,axis, name: textures[id], material: flags & 255, ao: flags >> 8, shade };
    });
  }
  return { set, layer, mesh, blocks, palette };
}

test("closed cuts and buried cavities contribute no faces or textures", () => {
  const world = scene(7, 5, 6);
  expect(world.mesh()).toEqual([]);
  for (let i = 0; i < 3; i++) world.layer(i, "stone");
  world.layer(3, "grass_block");
  world.set(2, 1, 3, "air");
  world.set(3, 1, 3, "red_wool");
  expect(world.mesh()).toEqual([{
    x:0, y:64, z:0, X:112, Y:64, Z:96, axis:2, name:"grass_block_top", material:0, ao:0, shade:255,
  }]);
});

test("adjacent opaque blocks merge on each plane and retain directional surfaces", () => {
  const world = scene(6, 4, 5);
  world.set(1, 1, 2, "oak_log");
  world.set(2, 1, 2, "oak_log");
  const faces = world.mesh();
  expect(faces.map(f => f.axis)).toEqual([0,1,2,3,4,5]);
  expect(faces.map(f => f.name)).toEqual(["oak_log","oak_log","oak_log_top","oak_log_top","oak_log","oak_log"]);
  expect(faces[0].x).toBe(48);
  expect(faces[1].X).toBe(16);
  expect(faces[2].X - faces[2].x).toBe(32);
  expect(faces[4].z).toBe(48);
  expect(faces[5].Z).toBe(32);
  expect(faces[2].shade).toBeGreaterThan(faces[3].shade);
});

test("corner occlusion follows low X, low Z first on horizontal faces", () => {
  const world = scene(5, 4, 5);
  world.set(2, 1, 2, "stone");
  world.set(1, 2, 1, "stone"); // one diagonal at corner 0
  world.set(3, 2, 2, "stone"); // +x side
  world.set(2, 2, 3, "stone"); // +z side
  const top = world.mesh().find(f => f.axis === 2 && f.y === 32)!;
  expect(top.ao).toBe(1 | (1 << 2) | (1 << 4) | (3 << 6));
});

test("soft vertical skylight passes through leaves and glass with no baked directional shadow", () => {
  const world = scene(8, 5, 8);
  world.set(3, 0, 3, "dirt");
  const light = () => world.mesh().find(f => f.axis === 2 && f.name === "dirt")!.shade;
  const open = light();
  world.set(2, 3, 3, "stone");
  expect(light()).toBe(open);
  world.set(3, 3, 3, "glass");
  expect(light()).toBe(open);
  world.set(3, 3, 3, "oak_leaves");
  const leaves = light();
  expect(world.mesh().find(f => f.name === "oak_leaves")?.material).toBe(1);
  world.set(3, 3, 3, "yellow_wool");
  expect(light()).toBeLessThan(leaves);
  expect(light()).toBeGreaterThan(open * .75);
  expect(leaves).toBeLessThan(open);
});

test("local contact shade fades out below high silhouettes", () => {
  const world = scene(5, 14, 5);
  world.set(2, 0, 2, "grass_block");
  const light = () => world.mesh().find(f => f.name === "grass_block_top")!.shade;
  const open = light();
  world.set(2, 12, 2, "red_wool");
  expect(light()).toBe(open);
  world.set(2, 6, 2, "red_wool");
  const middle = light();
  expect(middle).toBeLessThan(open);
  world.set(2, 2, 2, "red_wool");
  expect(light()).toBeLessThan(middle);
});

test("snow and carpets sit on the floor, with one layer of material visible at their edges", () => {
  const world = scene(5, 4, 5);
  world.layer(0, "stone");
  world.set(1, 1, 1, "snow");
  world.set(2, 1, 1, "red_carpet");
  world.set(3, 1, 1, "red_carpet");
  const faces = world.mesh().filter(f => f.name !== "stone");
  expect(faces.filter(f => f.axis === 2).map(f => f.y).sort()).toEqual([17,17,18]);
  expect(faces.some(f => f.axis === 3)).toBe(false);
  expect(faces.filter(f => f.name === "red_wool" && f.axis <= 1).map(f => f.x)).toEqual([32,64]);
});

test("connected panes use two-sided partial rectangles and walls reuse shaped building materials", () => {
  const world = scene(6, 4, 5);
  world.set(1, 1, 1, "cyan_stained_glass_pane");
  world.set(2, 1, 1, "cyan_stained_glass_pane");
  world.set(3, 1, 1, "oak_stairs");
  world.set(2, 1, 3, "stone_brick_wall");
  world.set(3, 1, 3, "stone_brick_wall");
  const faces = world.mesh();
  const panes = faces.filter(f => f.material === 1);
  expect(panes.map(f => [f.name, f.x, f.X, f.z, f.Z])).toEqual([
    ["cyan_stained_glass", 24, 32, 24, 24], ["cyan_stained_glass", 32, 48, 24, 24],
  ]);
  expect(faces.some(f => f.name === "oak_planks")).toBe(true);
  expect(faces.some(f => f.name === "stone_bricks" && f.Y-f.y === 13)).toBe(true);
});

test("shallow water exposes the bed while deep water omits buried geometry", () => {
  const world = scene(4, 8, 4);
  world.layer(0, "gravel");
  world.layer(1, "water");
  const shallow = world.mesh();
  expect(shallow.map(f => f.name)).toContain("gravel");
  expect(shallow.find(f => f.material === 2)?.y).toBe(30);
  for (let y = 2; y <= 6; y++) world.layer(y, "water");
  const deep = world.mesh();
  expect(deep).toHaveLength(2);
  expect(deep.every(f => f.name === "water_still")).toBe(true);
  expect(deep.find(f => f.material === 0)?.y).toBe(48);
  expect(deep.find(f => f.material === 2)?.y).toBe(110);
});

test("flowers and tall grass use crossed cutouts while baskets and lanterns have sub-block detail", () => {
  const world = scene(7, 5, 5);
  world.set(1,1,1,"poppy");
  world.set(2,1,1,"tall_grass");
  world.set(2,2,1,"tall_grass");
  world.set(3,1,1,"spruce_fence");
  world.set(4,1,1,"spruce_fence");
  world.set(5,1,1,"lantern");
  const faces = world.mesh();
  for (const name of ["poppy","tall_grass_bottom","tall_grass_top"])
    expect(faces.filter(f => f.name === name && f.material === 3).map(f => f.axis)).toEqual([6,7]);
  expect(faces.some(f => f.name === "spruce_planks" && f.y === 22 && f.Y === 25)).toBe(true);
  expect(faces.some(f => f.name === "lantern" && f.shade === 255 && f.Y-f.y === 6)).toBe(true);
  for (const f of faces) {
    expect(f.x <= f.X && f.X <= 112 && f.y <= f.Y && f.Y <= 80 && f.z <= f.Z && f.Z <= 80).toBe(true);
    if (f.axis < 6) expect([f.X-f.x,f.Y-f.y,f.Z-f.z][f.axis >> 1]).toBe(0);
  }
});

test("reject invalid block IDs and dimensions before publishing geometry", () => {
  const world = scene(1,1,1);
  world.blocks[0] = 1;
  expect(world.mesh).toThrow("Invalid block index");
  expect(() => meshVolume(world, { sx: 2, sy: 1, sz: 1 })).toThrow("Invalid world volume");
});
