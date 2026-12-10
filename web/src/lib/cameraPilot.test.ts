import { describe, expect, test } from "bun:test";
import { advanceCamera, MAX_TRAVEL_DELTA_SECONDS, normalizeYaw, parseCameraPose, type Direction } from "./cameraPilot";

const pose = {x:0,y:80,z:0,yaw:0,pitch:0};
const step = (moves: Direction[], start = pose) => advanceCamera(start, new Set(moves), "normal", 0.1);

describe("camera pilot", () => {
  test("uses Minecraft yaw and altitude for player-like movement", () => {
    expect(step(["forward"]).z).toBeCloseTo(0.4);
    expect(step(["right"]).x).toBeCloseTo(-0.4);
    expect(step(["forward"], {...pose,yaw:90}).x).toBeCloseTo(-0.4);
    expect(step(["up"]).y).toBeCloseTo(80.4);
    expect(step(["back","forward"])).toEqual(pose);
    expect(Math.hypot(step(["forward","right"]).x,step(["forward","right"]).z)).toBeCloseTo(0.4);
  });
  test("normalizes yaw, clamps pitch and caps slow-frame movement", () => {
    expect(normalizeYaw(190)).toBe(-170);
    expect(advanceCamera({...pose,pitch:85},new Set(),"fast",8,{x:0,y:500}).pitch).toBe(90);
    expect(advanceCamera(pose,new Set(["forward"]),"fast",5).z).toBeCloseTo(12*MAX_TRAVEL_DELTA_SECONDS);
  });
  test("rejects incomplete or invalid camera replies", () => {
    expect(parseCameraPose({...pose,x:"10"})).toBeNull();
    expect(parseCameraPose({...pose,pitch:91})).toBeNull();
    expect(parseCameraPose(pose)).toEqual(pose);
  });
});
