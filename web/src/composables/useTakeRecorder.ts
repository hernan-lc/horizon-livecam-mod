import { onScopeDispose, ref, shallowRef } from "vue";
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

type Stage = "idle" | "choosing" | "recording" | "saving";
type Failure = "unsupported" | "denied" | "source" | "failed";

export function useTakeRecorder() {
  const supported = supportsPreviewRecording();
  const stage = ref<Stage>("idle");
  const failure = ref<Failure>();
  const take = shallowRef<{ blob: Blob; filename: string }>();
  const limited = ref(false);
  let stream: MediaStream | undefined;
  let recorder: MediaRecorder | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function release(): void {
    clearTimeout(limit);
    stopTracks(stream);
    stream = undefined;
    recorder = undefined;
  }

  function stop(hitLimit = false): void {
    if (stage.value !== "recording" || !recorder || recorder.state === "inactive") return;
    stage.value = "saving";
    limited.value = hitLimit;
    clearTimeout(limit);
    recorder.stop(); // the final dataavailable event precedes stop
    stopTracks(stream);
  }

  async function start(preview: HTMLElement, stillReady: () => boolean): Promise<boolean> {
    if (!supported || stage.value !== "idle" || disposed) return false;
    failure.value = undefined;
    stage.value = "choosing";
    let chunks: Blob[] = [];
    let bytes = 0;
    try {
      const input = await getPreviewStream(preview);
      if (disposed) { stopTracks(input); return false; }
      stream = input;
      if (!stillReady()) throw new DOMException("The preview is no longer available", "InvalidStateError");
      const mimeType = recordingMimeType(mime => MediaRecorder.isTypeSupported(mime));
      if (!mimeType) throw new DOMException("No recording format available", "NotSupportedError");
      const current = new MediaRecorder(input, { mimeType, videoBitsPerSecond: CAPTURE_BITS_PER_SECOND });
      recorder = current;
      current.addEventListener("dataavailable", ({ data }) => {
        if (disposed || !data.size) return;
        chunks.push(data);
        bytes += data.size;
        if (bytes >= MAX_TAKE_BYTES) stop(true);
      });
      current.addEventListener("error", () => {
        if (!disposed) failure.value = "failed";
        stop();
      });
      current.addEventListener("stop", () => {
        const type = current.mimeType || mimeType;
        if (!disposed && !failure.value && bytes) {
          take.value = { blob: new Blob(chunks, { type }), filename: takeFilename(type) };
        } else if (!disposed) {
          failure.value = "failed";
        }
        chunks = [];
        release();
        stage.value = "idle";
      }, { once: true });
      input.getVideoTracks()[0]?.addEventListener("ended", () => stop(), { once: true });
      current.start(CAPTURE_CHUNK_MS);
      limited.value = false;
      stage.value = "recording";
      limit = setTimeout(() => stop(true), MAX_TAKE_SECONDS * 1000);
      return true;
    } catch (error) {
      release();
      stage.value = "idle";
      if (disposed) return false;
      const name = error instanceof DOMException ? error.name : "";
      failure.value = name === "NotAllowedError" || name === "AbortError" ? "denied"
        : name === "InvalidStateError" || name === "NotFoundError" ? "source"
        : name === "NotSupportedError" ? "unsupported" : "failed";
      return false;
    }
  }

  onScopeDispose(() => {
    disposed = true;
    stop();
    release();
    take.value = undefined;
  });

  return { supported, stage, failure, take, limited, start, stop };
}
