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
  constructor(readonly stream: { getAudioTracks(): FakeTrack[] }, readonly options: { mimeType: string }) {
    super();
  }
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

async function withCapture(
  audio: FakeTrack | undefined,
  run: (fixture: {
    capture: ReturnType<typeof useTakeRecorder>;
    video: FakeTrack;
    requested: DisplayMediaStreamOptions[];
    currentAudio(): FakeTrack[];
  }) => Promise<void>,
  surface = "browser",
) {
  const scope = effectScope();
  const video = new FakeTrack();
  video.getSettings = () => ({ displaySurface: surface });
  let audioTracks = audio ? [audio] : [];
  const stream = {
    getVideoTracks: () => [video],
    getAudioTracks: () => audioTracks,
    getTracks: () => [video, ...audioTracks],
    removeTrack(track: FakeTrack) { audioTracks = audioTracks.filter(next => next !== track); },
  };
  const requested: DisplayMediaStreamOptions[] = [];
  const overrides = {
    navigator: { mediaDevices: { getDisplayMedia: async (options: DisplayMediaStreamOptions) => {
      requested.push(options);
      return stream;
    } } },
    MediaRecorder: FakeRecorder,
    RestrictionTarget: { fromElement: () => Promise.resolve({}) },
  };
  const restore = Object.keys(overrides).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(overrides)) Object.defineProperty(globalThis, key, { value, configurable: true });
  try {
    await run({ capture: scope.run(useTakeRecorder)!, video, requested, currentAudio: () => audioTracks });
  } finally {
    scope.stop();
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const viewport = { isConnected: true } as HTMLElement;
const stillReady = () => true;
const noInterrupt = () => {};

test("consent once, skip preroll, pause between shots, preserve data on ended track", async () => {
  await withCapture(undefined, async ({capture, video, requested}) => {
    const reasons: string[] = [];
    expect(await capture.arm(viewport, { stillReady, onInterrupt: reason => reasons.push(reason) })).toBe(true);
    const output = capture.waitForOutput();
    expect(capture.stage.value).toBe("armed");
    expect(requested).toHaveLength(1);
    await capture.resume();
    expect(capture.stage.value).toBe("recording");
    await capture.pause();
    expect(capture.stage.value).toBe("paused");
    await capture.resume();
    expect(capture.stage.value).toBe("recording");
    video.readyState = "ended";
    video.dispatchEvent(new Event("ended"));
    expect((await output)?.blob.size).toBe(13);
    expect(capture.stage.value).toBe("idle");
    expect(reasons).toEqual(["sourceLost"]);
    expect(requested).toHaveLength(1);
  });
});

test("default-off strips unexpected audio even if the display API yields an audio track", async () => {
  const audio = new FakeTrack();
  await withCapture(audio, async ({ capture, requested, currentAudio }) => {
    expect(await capture.arm(viewport, { stillReady, onInterrupt: noInterrupt })).toBe(true);
    expect(requested).toEqual([expect.objectContaining({ audio: false, systemAudio: "exclude", windowAudio: "exclude" })]);
    expect(currentAudio()).toEqual([]);
    expect(audio.readyState).toBe("ended");
    await capture.resume();
    expect((await capture.finish())?.tabAudio).toBe("off");
  });
});

test("opt-in requests audio once and preserves video when the tab audio track ends", async () => {
  const audio = new FakeTrack();
  await withCapture(audio, async ({ capture, requested, currentAudio }) => {
    expect(await capture.arm(viewport, { includeAudio: true, stillReady, onInterrupt: noInterrupt })).toBe(true);
    expect(requested).toEqual([expect.objectContaining({ audio: true, systemAudio: "exclude", windowAudio: "exclude" })]);
    expect(capture.tabAudio.value).toBe("included");
    expect(currentAudio()).toEqual([audio]);
    await capture.resume();
    await capture.pause();
    audio.readyState = "ended";
    audio.dispatchEvent(new Event("ended"));
    expect(capture.tabAudio.value).toBe("interrupted");
    expect(capture.stage.value).toBe("paused");
    await capture.resume();
    expect((await capture.finish())?.tabAudio).toBe("interrupted");
    expect(requested).toHaveLength(1);
  });
});

test("opt-in reports missing audio and arms video without a second picker", async () => {
  await withCapture(undefined, async ({ capture, requested }) => {
    expect(await capture.arm(viewport, { includeAudio: true, stillReady, onInterrupt: noInterrupt })).toBe(true);
    expect(capture.tabAudio.value).toBe("unavailable");
    await capture.resume();
    expect((await capture.finish())?.tabAudio).toBe("unavailable");
    expect(requested).toHaveLength(1);
  });
});

test("non-tab capture is rejected and both tracks are released", async () => {
  const audio = new FakeTrack();
  await withCapture(audio, async ({ capture, video }) => {
    expect(await capture.arm(viewport, { includeAudio: true, stillReady, onInterrupt: noInterrupt })).toBe(false);
    expect(capture.failure.value).toBe("source");
    expect(video.readyState).toBe("ended");
    expect(audio.readyState).toBe("ended");
  }, "window");
});
