export const MAX_TAKE_SECONDS = 90;
export const MAX_TAKE_BYTES = 64 * 1024 * 1024;
export const CAPTURE_FPS = 30;
export const CAPTURE_BITS_PER_SECOND = 4_000_000;
export const CAPTURE_AUDIO_BITS_PER_SECOND = 128_000;

export type TabAudioCapture = "off" | "included" | "unavailable" | "interrupted";
export const CAPTURE_CHUNK_MS = 1_000;

const VIDEO_FORMATS = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
  "video/mp4",
] as const;

const VIDEO_AND_AUDIO_FORMATS = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
  "video/mp4",
] as const;

export function recordingMimeType(supports: (mime: string) => boolean, includeAudio = false): string | undefined {
  return (includeAudio ? VIDEO_AND_AUDIO_FORMATS : VIDEO_FORMATS).find(supports);
}

export function takeFilename(mimeType: string, date = new Date()): string {
  const ext = mimeType.split(";")[0] === "video/mp4" ? "mp4" : "webm";
  return `livecam-take-${date.toISOString().slice(0, 19).replace(/:/g, "-")}.${ext}`;
}

type RestrictedTrack = MediaStreamTrack & { restrictTo?(target: unknown): Promise<void> };
type ElementCapture = { fromElement(element: Element): Promise<unknown> };
const DISPLAY_OPTIONS = {
  video: { displaySurface: "browser", frameRate: { ideal: CAPTURE_FPS } },
  preferCurrentTab: true,
  selfBrowserSurface: "include",
  surfaceSwitching: "exclude",
  monitorTypeSurfaces: "exclude",
  systemAudio: "exclude",
  windowAudio: "exclude",
} as const;

function restrictionTarget(): ElementCapture | undefined {
  return (globalThis as typeof globalThis & { RestrictionTarget?: ElementCapture }).RestrictionTarget;
}

export function supportsPreviewRecording(): boolean {
  return Boolean(
    typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
      typeof MediaRecorder !== "undefined" && typeof restrictionTarget()?.fromElement === "function" &&
      recordingMimeType(mime => MediaRecorder.isTypeSupported(mime)),
  );
}

export function stopTracks(stream: MediaStream | undefined): void {
  stream?.getTracks().forEach(track => track.stop());
}

/** Request only display capture; audio is opt-in and only retained for this tab. */
export async function getPreviewStream(preview: HTMLElement, includeAudio: boolean): Promise<MediaStream> {
  const targetFactory = restrictionTarget();
  if (!targetFactory) throw new DOMException("Element capture unavailable", "NotSupportedError");
  // Invoke the browser picker immediately, while the user's click has activation.
  const stream = await navigator.mediaDevices.getDisplayMedia({
    ...DISPLAY_OPTIONS,
    audio: includeAudio,
  });
  try {
    const track: RestrictedTrack | undefined = stream.getVideoTracks()[0];
    if (!track?.restrictTo || track.getSettings().displaySurface !== "browser") {
      throw new DOMException("Use the Studio tab", "InvalidStateError");
    }
    // A RestrictionTarget from this document can only restrict its own tab.
    // Never begin recording a whole tab/window if this step fails.
    try {
      await track.restrictTo(await targetFactory.fromElement(preview));
    } catch {
      throw new DOMException("Cannot restrict capture to this preview", "InvalidStateError");
    }
    if (track.readyState !== "live" || !preview.isConnected) {
      throw new DOMException("The preview is no longer available", "InvalidStateError");
    }
    // Browser UI hints (system/window audio exclusions) aren't a trust boundary.
    // Only a successfully element-restricted same-tab selection reaches here.
    if (!includeAudio) discardAudioTracks(stream);
    return stream;
  } catch (error) {
    stopTracks(stream);
    throw error;
  }
}

export function discardAudioTracks(stream: MediaStream): void {
  for (const track of stream.getAudioTracks()) {
    track.stop();
    stream.removeTrack(track);
  }
}
