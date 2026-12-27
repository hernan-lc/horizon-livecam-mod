import { MAX_PATH_SECONDS } from "./worldView";

const SAMPLE_RATE = 48_000;
const MAX_FILE_BYTES = 128 * 1024 * 1024;

type Samples = Pick<AudioBuffer, "getChannelData" | "sampleRate" | "length" | "numberOfChannels">;
type Decoder = { decodeAudioData(data: ArrayBuffer): Promise<Samples>; close(): Promise<void> };
export type MovieTrack = { name: string; volume: number; samples: Samples };

export class AudioProblem extends Error {
  constructor(readonly key: "world.audioDecode" | "world.audioSize" | "world.audioDuration") {
    super(key);
  }
}

function checkSamples(buffer: Samples) {
  if (buffer.length > MAX_PATH_SECONDS * SAMPLE_RATE) throw new AudioProblem("world.audioDuration");
  if (!Number.isSafeInteger(buffer.length) || buffer.length < 1 || buffer.sampleRate !== SAMPLE_RATE ||
      (buffer.numberOfChannels !== 1 && buffer.numberOfChannels !== 2)) {
    throw new AudioProblem("world.audioDecode");
  }
}

/** decodeAudioData resamples to the context rate, without starting playback. */
export async function decodeWorldAudio(file: File, create = (sampleRate: number): Decoder => new AudioContext({ sampleRate })) {
  if (file.size > MAX_FILE_BYTES) throw new AudioProblem("world.audioSize");
  if (!file.size) throw new AudioProblem("world.audioDecode");
  let context: Decoder | undefined;
  try {
    context = create(SAMPLE_RATE);
    const samples = await context.decodeAudioData(await file.arrayBuffer());
    checkSamples(samples);
    return samples;
  } catch (error) {
    throw error instanceof AudioProblem ? error : new AudioProblem("world.audioDecode");
  } finally {
    await context?.close().catch(() => {});
  }
}

function int16(value: number) {
  if (value >= 1) return 32767;
  if (value <= -1) return -32768;
  return Math.round(value * (value < 0 ? 32768 : 32767));
}

/** FFmpeg s16le, stereo (duplicate mono). Keep the original samples for volume changes. */
export function moviePcm({ samples, volume }: MovieTrack) {
  checkSamples(samples);
  if (!Number.isFinite(volume) || volume < 0 || volume > 100) throw new AudioProblem("world.audioDecode");
  const gain = volume / 100;
  const left = samples.getChannelData(0);
  const right = samples.numberOfChannels === 2 ? samples.getChannelData(1) : left;
  const bytes = new Uint8Array(samples.length * 4);
  const pcm = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    pcm.setInt16(i * 4, int16(left[i] * gain), true);
    pcm.setInt16(i * 4 + 2, int16(right[i] * gain), true);
  }
  return bytes;
}
