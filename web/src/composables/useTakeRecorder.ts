import { onScopeDispose, ref } from "vue";
import {
  CAPTURE_BITS_PER_SECOND,
  CAPTURE_CHUNK_MS,
  getPreviewStream,
  MAX_TAKE_BYTES,
  MAX_TAKE_SECONDS,
  recordingMimeType,
  stopTracks,
  supportsPreviewRecording,
  takeFilename,
} from "../lib/recording";

type Stage = "idle" | "choosing" | "armed" | "recording" | "paused" | "saving";
type Failure = "unsupported" | "denied" | "source" | "failed";
export type CaptureInterruption = "limit" | "sourceLost" | "recorderFailed";
type Output = { blob: Blob; filename: string };

const RECORDER_EVENT_TIMEOUT_MS = 3_000;

interface Capture {
  stream: MediaStream;
  track: MediaStreamTrack;
  recorder: MediaRecorder;
  mimeType: string;
  chunks: Blob[];
  bytes: number;
  started: boolean;
  stopped: boolean;
  limit?: ReturnType<typeof setTimeout>;
  finalizeLimit?: ReturnType<typeof setTimeout>;
  onInterrupt(reason: CaptureInterruption): void;
  finish(output?: Output): void;
  done: Promise<Output | undefined>;
}

function eventAfter(recorder: MediaRecorder, event: "start" | "resume" | "pause", change: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const dispose = () => {
      clearTimeout(timeout);
      recorder.removeEventListener(event, success);
      recorder.removeEventListener("stop", failed);
      recorder.removeEventListener("error", failed);
    };
    const success = () => { dispose(); resolve(); };
    const failed = () => { dispose(); reject(new Error("Capture did not advance")); };
    const timeout = setTimeout(failed, RECORDER_EVENT_TIMEOUT_MS);
    recorder.addEventListener(event, success, { once: true });
    recorder.addEventListener("stop", failed, { once: true });
    recorder.addEventListener("error", failed, { once: true });
    try { change(); }
    catch { failed(); }
  });
}

export function useTakeRecorder() {
  const supported = supportsPreviewRecording();
  const stage = ref<Stage>("idle");
  const failure = ref<Failure>();
  let capture: Capture | undefined;
  let disposed = false;

  function finalize(current: Capture): void {
    if (capture !== current) return;
    clearTimeout(current.limit);
    clearTimeout(current.finalizeLimit);
    stopTracks(current.stream);
    const output = current.started && current.bytes > 0
      ? { blob: new Blob(current.chunks, { type: current.recorder.mimeType || current.mimeType }), filename: takeFilename(current.mimeType) }
      : undefined;
    current.chunks = [];
    capture = undefined;
    stage.value = "idle";
    current.finish(output);
  }

  function finish(): Promise<Output | undefined> {
    const current = capture;
    if (!current) return Promise.resolve(undefined);
    if (current.stopped) return current.done;
    current.stopped = true;
    clearTimeout(current.limit);
    stage.value = "saving";
    if (!current.started) finalize(current);
    else {
      // Stop with the stream still active; the encoder flushes data before stop.
      current.finalizeLimit = setTimeout(() => { current.onInterrupt("recorderFailed"); finalize(current); }, RECORDER_EVENT_TIMEOUT_MS);
      try { if (current.recorder.state !== "inactive") current.recorder.stop(); }
      catch { current.onInterrupt("recorderFailed"); finalize(current); }
    }
    return current.done;
  }

  function interrupt(current: Capture, reason: CaptureInterruption): void {
    if (capture !== current || current.stopped) return;
    current.onInterrupt(reason);
    void finish();
  }

  async function arm(
    preview: HTMLElement,
    stillReady: () => boolean,
    onInterrupt: Capture["onInterrupt"],
  ): Promise<boolean> {
    if (!supported || stage.value !== "idle" || disposed) return false;
    failure.value = undefined;
    stage.value = "choosing";
    let stream: MediaStream | undefined;
    try {
      stream = await getPreviewStream(preview);
      if (disposed) { stopTracks(stream); return false; }
      if (!stillReady()) throw new DOMException("The preview is no longer available", "InvalidStateError");
      const mimeType = recordingMimeType(mime => MediaRecorder.isTypeSupported(mime));
      if (!mimeType) throw new DOMException("No recording format available", "NotSupportedError");
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: CAPTURE_BITS_PER_SECOND });
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== "live") throw new DOMException("Capture ended", "InvalidStateError");
      let resolve!: Capture["finish"];
      const done = new Promise<Output | undefined>(fn => { resolve = fn; });
      const current: Capture = { stream, track, recorder, mimeType, chunks: [], bytes: 0, started: false, stopped: false, done, finish: resolve, onInterrupt };
      capture = current;
      recorder.addEventListener("dataavailable", ({ data }) => {
        if (capture !== current || !data.size) return;
        const nextBytes = current.bytes + data.size;
        if (nextBytes <= MAX_TAKE_BYTES) {
          current.chunks.push(data);
          current.bytes = nextBytes;
        }
        if (nextBytes >= MAX_TAKE_BYTES) {
          // The last stop flush can also be the chunk that hits the limit.
          if (current.stopped) current.onInterrupt("limit");
          else interrupt(current, "limit");
        }
      });
      recorder.addEventListener("error", () => interrupt(current, "recorderFailed"));
      recorder.addEventListener("stop", () => {
        if (capture !== current) return;
        if (!current.stopped) current.onInterrupt("sourceLost");
        finalize(current);
      }, { once: true });
      track.addEventListener("ended", () => interrupt(current, "sourceLost"), { once: true });
      track.addEventListener("mute", () => {
        if (stage.value === "recording") interrupt(current, "sourceLost");
      });
      stage.value = "armed";
      current.limit = setTimeout(() => interrupt(current, "limit"), MAX_TAKE_SECONDS * 1000);
      return true;
    } catch (error) {
      stopTracks(stream);
      stage.value = "idle";
      if (disposed) return false;
      const name = error instanceof DOMException ? error.name : "";
      failure.value = name === "NotAllowedError" || name === "AbortError" ? "denied"
        : name === "InvalidStateError" || name === "NotFoundError" ? "source"
        : name === "NotSupportedError" ? "unsupported" : "failed";
      return false;
    }
  }

  async function resume(): Promise<void> {
    const current = capture;
    if (!current || current.stopped || current.track.readyState !== "live" || current.track.muted) throw new Error("Capture is not ready");
    if (!current.started) {
      await eventAfter(current.recorder, "start", () => {
        current.recorder.start(CAPTURE_CHUNK_MS);
        current.started = true;
        stage.value = "recording";
      });
    } else if (current.recorder.state === "paused") {
      await eventAfter(current.recorder, "resume", () => { current.recorder.resume(); stage.value = "recording"; });
    } else if (current.recorder.state !== "recording") throw new Error("Capture stopped");
    if (capture !== current || current.stopped) throw new Error("Capture stopped");
  }

  async function pause(): Promise<void> {
    const current = capture;
    if (!current || current.stopped || current.recorder.state !== "recording") throw new Error("Capture stopped");
    await eventAfter(current.recorder, "pause", () => { current.recorder.pause(); stage.value = "paused"; });
  }

  function waitForOutput(): Promise<Output | undefined> {
    return capture?.done ?? Promise.resolve(undefined);
  }

  onScopeDispose(() => { disposed = true; void finish(); });

  return { supported, stage, failure, arm, resume, pause, finish, waitForOutput };
}
