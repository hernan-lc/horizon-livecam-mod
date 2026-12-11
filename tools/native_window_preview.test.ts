import { describe, expect, test } from "bun:test";
import { jpegFramer, readOptions } from "./native_window_preview";

describe("native window preview", () => {
  test("requires the explicit isolated display and an actual XID", () => {
    expect(readOptions(["--help"])).toBeNull();
    expect(readOptions(["--display", ":2", "--window-id", "0x400002"])).toMatchObject({ fps: 30, windowId: "0x400002", display: ":2" });
    expect(() => readOptions(["--display", ":0", "--window-id", "0x400002"])).toThrow();
    expect(() => readOptions(["--display", "other:2", "--window-id", "0x400002"])).toThrow();
    expect(() => readOptions(["--display", ":2", "--window-id", "0x0"])).toThrow();
    expect(() => readOptions(["--display", ":2", "--window-id", "123", "--studio-origin", "http://example.test"])).toThrow();
    expect(() => readOptions(["--display", ":2", "--window-id", "123", "--bind", "0.0.0.0"])).toThrow();
  });

  test("delivers only complete JPEGs across arbitrary chunks", () => {
    const frames: Buffer[] = [];
    const read = jpegFramer(frame => frames.push(frame));
    read(Uint8Array.from([0, 255]));
    read(Uint8Array.from([216, 4, 255]));
    read(Uint8Array.from([217, 255, 216, 5, 255, 217]));
    expect(frames.map(frame => Array.from(frame))).toEqual([[255, 216, 4, 255, 217], [255, 216, 5, 255, 217]]);
  });

  test("recovers after an oversized malformed frame", () => {
    let frames = 0;
    const read = jpegFramer(() => { frames++; });
    read(Uint8Array.from([255, 216]));
    read(new Uint8Array(3 * 1024 * 1024));
    read(Uint8Array.from([255, 216, 4, 255, 217]));
    expect(frames).toBe(1);
  });
});
