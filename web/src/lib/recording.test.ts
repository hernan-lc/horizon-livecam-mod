import { expect, test } from "bun:test";
import { recordingMimeType, takeFilename } from "./recording";

const stamp = new Date("2026-12-10T15:01:02Z");

test("recording chooses the first available video format", () => {
  expect(recordingMimeType(mime => ["video/webm;codecs=vp8", "video/webm"].includes(mime)))
    .toBe("video/webm;codecs=vp8");
  expect(recordingMimeType(mime => mime === "video/mp4")).toBe("video/mp4");
  expect(recordingMimeType(() => false)).toBeUndefined();
});

test("recorded filename matches its actual container", () => {
  expect(takeFilename("video/webm;codecs=vp9", stamp)).toBe("livecam-take-2026-12-10T15-01-02.webm");
  expect(takeFilename("video/mp4;codecs=avc1", stamp)).toBe("livecam-take-2026-12-10T15-01-02.mp4");
});
