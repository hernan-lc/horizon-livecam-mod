import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { tagSphericalMp4 } from "./spherical_mp4.ts";

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

function atom(name: string, ...parts: Buffer[]): Buffer {
  const payload = Buffer.concat(parts);
  return Buffer.concat([uint32(payload.length + 8), Buffer.from(name), payload]);
}

// Minimal synthetic sample tables. One 64-bit offset and a large-size mdat
// header exercise the >4 GiB layout without allocating a large recording.
function fixture(width = 128) {
  const ftyp = atom("ftyp", Buffer.from("isom"));
  const mdat = Buffer.concat([uint32(1), Buffer.from("mdat"), uint32(0), uint32(21), Buffer.from("frame")]);
  const visual = Buffer.alloc(78);
  visual.writeUInt16BE(width, 24);
  visual.writeUInt16BE(64, 26);
  const avc = atom("avc1", visual, atom("avcC"), atom("pasp", uint32(1), uint32(1)));
  const stsd = atom("stsd", uint32(0), uint32(1), avc);
  const co64 = atom("co64", uint32(0), uint32(1), uint32(0), uint32(ftyp.length + 16));
  const hdlr = atom("hdlr", Buffer.alloc(8), Buffer.from("vide"));
  const mdia = atom("mdia", hdlr, atom("minf", atom("stbl", stsd, co64)));
  return Buffer.concat([ftyp, mdat, atom("moov", atom("trak", mdia))]);
}

describe("tagSphericalMp4", () => {
  let dir: string, input: string, output: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "livecam-mp4-"));
    input = path.join(dir, "input.mp4");
    output = path.join(dir, "output.mp4");
  });
  afterEach(() => rmSync(dir, { force: true, recursive: true }));

  test("writes matching V1 and V2 metadata and relocates 64-bit chunk offsets", async () => {
    writeFileSync(input, fixture());
    await tagSphericalMp4(input, output);
    const mp4 = readFileSync(output);
    expect(readFileSync(input)).toEqual(fixture());
    expect(mp4.indexOf("moov")).toBeLessThan(mp4.indexOf("mdat"));
    expect(mp4.readBigUInt64BE(mp4.indexOf("co64") + 12)).toBe(BigInt(mp4.indexOf("frame")));
    expect(mp4.indexOf("st3d")).toBeGreaterThan(mp4.indexOf("avcC"));
    expect(mp4.indexOf("sv3d")).toBeGreaterThan(mp4.indexOf("st3d"));
    expect(mp4.indexOf("pasp")).toBeGreaterThan(mp4.indexOf("equi"));
    const uuid = mp4.indexOf("uuid");
    expect(mp4.subarray(uuid + 4, uuid + 20).toString("hex")).toBe("ffcc8263f8554a938814587a02521fdd");
    expect(mp4.includes("<GSpherical:ProjectionType>equirectangular</GSpherical:ProjectionType>")).toBe(true);
    expect(mp4.includes("<GSpherical:StereoMode>mono</GSpherical:StereoMode>")).toBe(true);
    await expect(tagSphericalMp4(output, path.join(dir, "duplicate.mp4"))).rejects.toThrow(/already/);
  });

  test("refuses to overwrite a previous take or its input", async () => {
    writeFileSync(input, fixture());
    writeFileSync(output, "saved");
    await expect(tagSphericalMp4(input, output)).rejects.toThrow(/EEXIST/);
    await expect(tagSphericalMp4(input, input)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(output, "utf8")).toBe("saved");
    expect(readFileSync(input)).toEqual(fixture());
  });

  test("rejects wrong aspect, truncated metadata and out-of-range offsets before writing", async () => {
    const invalid = fixture();
    invalid.writeBigUInt64BE(BigInt(invalid.indexOf("mdat") + 4), invalid.indexOf("co64") + 12);
    const anamorphic = fixture();
    anamorphic.writeUInt32BE(2, anamorphic.indexOf("pasp") + 4);
    for (const [sample, error] of [
      [fixture(96), /2:1/],
      [anamorphic, /square pixels/],
      [fixture().subarray(0, -1), /size/],
      [invalid, /outside mdat/],
    ] as const) {
      writeFileSync(input, sample);
      await expect(tagSphericalMp4(input, output)).rejects.toThrow(error);
      expect(existsSync(output)).toBe(false);
    }
  });

  const hasTools = Bun.which("ffprobe") && Bun.which("ffmpeg") &&
    execFileSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).includes("libx264 ");
  test.skipIf(!hasTools)("FFprobe recognizes the panorama and FFmpeg decodes unchanged audio/video", async () => {
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=128x64:r=5",
      "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "1",
      "-map", "1:a", "-map", "0:v", "-c:a", "aac", "-c:v", "libx264", input,
    ]);
    await tagSphericalMp4(input, output);
    const { streams } = JSON.parse(execFileSync("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_type:stream_side_data", "-of", "json", output,
    ], { encoding: "utf8" }));
    expect(streams[0].codec_type).toBe("audio");
    expect(streams[1].side_data_list).toContainEqual(expect.objectContaining({
      side_data_type: "Spherical Mapping", projection: "equirectangular", yaw: 0, pitch: 0, roll: 0,
    }));
    // FFmpeg 9 appends hashes for side data. Only pixel and sample hashes should match.
    const decoded = (file: string) => execFileSync("ffmpeg", [
      "-v", "error", "-xerror", "-i", file, "-map", "0", "-f", "streamhash", "-",
    ], { encoding: "utf8" }).replace(/, S=.*$/gm, "");
    expect(decoded(output)).toBe(decoded(input));
  });
});
