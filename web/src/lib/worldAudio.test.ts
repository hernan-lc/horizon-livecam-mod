import { expect, test } from "bun:test";
import { decodeWorldAudio, moviePcm } from "./worldAudio";

function channels(...data: number[][]) {
  const buffers = data.map(values => Float32Array.from(values));
  return {
    length: buffers[0]!.length,
    numberOfChannels: data.length,
    sampleRate: 48_000,
    getChannelData: (index: number) => buffers[index]!,
  };
}

test("movie PCM clips peaks and writes stereo signed 16-bit samples in little-endian order", () => {
  const samples = channels([-1.1, 0.5, 0], [1.1, -0.5, 1 / 32767]);
  expect([...moviePcm({ name: "local", samples, volume: 100 })]).toEqual([
    0x00, 0x80, 0xff, 0x7f,
    0x00, 0x40, 0x00, 0xc0,
    0x00, 0x00, 0x01, 0x00,
  ]);
});

test("mono is duplicated, volume is applied once per export and never changes the source", () => {
  const samples = channels([-1]);
  const track = { name: "local", samples, volume: 50 };
  expect([...moviePcm(track)]).toEqual([0, 0xc0, 0, 0xc0]);
  expect([...moviePcm({ ...track, volume: 0 })]).toEqual([0, 0, 0, 0]);
  expect([...moviePcm({ ...track, volume: 100 })]).toEqual([0, 0x80, 0, 0x80]);
  expect(() => moviePcm({ ...track, volume: NaN })).toThrow("world.audioDecode");
});

test("the decoder uses 48 kHz and releases the audio context on success and failure", async () => {
  const file = new File([new Uint8Array([3])], "local");
  const samples = channels([0]);
  let closed = 0;
  const create = (rate: number) => ({
    async decodeAudioData(bytes: ArrayBuffer) {
      expect(rate).toBe(48_000);
      expect([...new Uint8Array(bytes)]).toEqual([3]);
      if (closed) throw new Error("bad input");
      return samples;
    },
    async close() { closed++; },
  });
  expect(await decodeWorldAudio(file, create)).toBe(samples);
  await expect(decodeWorldAudio(file, create)).rejects.toThrow("world.audioDecode");
  expect(closed).toBe(2);
});

test("oversized input never opens the decoder and unsupported decoded audio is rejected", async () => {
  let opened = false;
  const oversized = { size: 128 * 1024 * 1024 + 1 } as File;
  await expect(decodeWorldAudio(oversized, () => { opened = true; throw new Error(); })).rejects.toThrow("world.audioSize");
  expect(opened).toBe(false);
  const file = new File(["test"], "local");
  const decode = (params: Partial<ReturnType<typeof channels>>) => decodeWorldAudio(file, () => ({
    async decodeAudioData() { return { ...channels([0]), ...params }; },
    async close() {},
  }));
  expect((await decode({ length: 600 * 48_000 })).length).toBe(600 * 48_000);
  await expect(decode({ length: 600 * 48_000 + 1 })).rejects.toThrow("world.audioDuration");
  await expect(decode({ length: 0 })).rejects.toThrow("world.audioDecode");
  await expect(decode({ sampleRate: 44_100 })).rejects.toThrow("world.audioDecode");
  await expect(decode({ numberOfChannels: 6 })).rejects.toThrow("world.audioDecode");
});
