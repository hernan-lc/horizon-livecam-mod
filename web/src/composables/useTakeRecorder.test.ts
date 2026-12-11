import { expect, test } from "bun:test";
import { effectScope } from "vue";
import { useTakeRecorder } from "./useTakeRecorder";

class FakeTrack extends EventTarget {
  muted = false;
  readyState = "live";
  getSettings() { return { displaySurface: "browser" }; }
  restrictTo() { return Promise.resolve(); }
  stop() { this.readyState = "ended"; }
}

class FakeRecorder extends EventTarget {
  static isTypeSupported() { return true; }
  state: RecordingState = "inactive";
  mimeType = "video/webm";
  start() { this.changeState("recording", "start"); }
  resume() { this.changeState("recording", "resume"); }
  pause() { this.changeState("paused", "pause"); }
  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      const chunk = Object.assign(new Event("dataavailable"), { data: new Blob(["recorded shot"]) });
      this.dispatchEvent(chunk);
      this.dispatchEvent(new Event("stop"));
    });
  }
  private changeState(state: RecordingState, event: string): void {
    this.state = state;
    queueMicrotask(() => this.dispatchEvent(new Event(event)));
  }
}

test("consent once, skip preroll, pause between shots, preserve data on ended track", async () => {
  const scope = effectScope();
  const track = new FakeTrack();
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  let pickerRequests = 0;
  const overrides = {
    navigator: { mediaDevices: { getDisplayMedia: async () => { pickerRequests++; return stream; } } },
    MediaRecorder: FakeRecorder,
    RestrictionTarget: { fromElement: () => Promise.resolve({}) },
  };
  const restore = Object.keys(overrides).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(overrides)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const viewport = { isConnected: true } as HTMLElement;
  try {
    const capture = scope.run(useTakeRecorder)!;
    const reasons: string[] = [];
    expect(await capture.arm(viewport, () => true, reason => reasons.push(reason))).toBe(true);
    const output = capture.waitForOutput();
    expect(capture.stage.value).toBe("armed");
    expect(pickerRequests).toBe(1);
    await capture.resume();
    expect(capture.stage.value).toBe("recording");
    await capture.pause();
    expect(capture.stage.value).toBe("paused");
    await capture.resume();
    expect(capture.stage.value).toBe("recording");
    track.readyState = "ended";
    track.dispatchEvent(new Event("ended"));
    expect((await output)?.blob.size).toBe(13);
    expect(capture.stage.value).toBe("idle");
    expect(reasons).toEqual(["sourceLost"]);
    expect(pickerRequests).toBe(1);
  } finally {
    scope.stop();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
