/**
 * Google Spherical Video for a stitched, uncropped 360° × 180° panorama.
 * https://github.com/google/spatial-media/blob/master/docs/spherical-video-v2-rfc.md
 * https://github.com/google/spatial-media/blob/master/docs/spherical-video-rfc.md
 */
import { open, unlink, type FileHandle } from "node:fs/promises";

function box(type: string, ...parts: Buffer[]): Buffer {
  const result = Buffer.concat([Buffer.alloc(8), ...parts]);
  result.writeUInt32BE(result.length, 0);
  result.write(type, 4, "ascii");
  return result;
}

// V1 lives directly in the video track. V2 lives in its visual sample entry.
// The two describe the same mono panorama with the initial view at its center.
const sphericalId = Buffer.from("ffcc8263f8554a938814587a02521fdd", "hex");
const v1 = box("uuid", sphericalId, Buffer.from(
  '<rdf:SphericalVideo xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" ' +
  'xmlns:GSpherical="http://ns.google.com/videos/1.0/spherical/">' +
  "<GSpherical:Spherical>true</GSpherical:Spherical>" +
  "<GSpherical:Stitched>true</GSpherical:Stitched>" +
  "<GSpherical:StitchingSoftware>LiveCam Studio</GSpherical:StitchingSoftware>" +
  "<GSpherical:ProjectionType>equirectangular</GSpherical:ProjectionType>" +
  "<GSpherical:StereoMode>mono</GSpherical:StereoMode>" +
  "</rdf:SphericalVideo>",
));
const v2 = Buffer.concat([
  box("st3d", Buffer.alloc(5)), // zero version, flags and stereo mode
  box("sv3d",
    box("svhd", Buffer.alloc(4), Buffer.from("LiveCam Studio\0")),
    box("proj", box("prhd", Buffer.alloc(16)), box("equi", Buffer.alloc(20))),
  ),
]);

type Atom = { type: string; start: number; end: number; extended?: boolean };

function children(data: Buffer, parent: Atom, skip = 0): Atom[] {
  const boxes: Atom[] = [];
  for (let start = parent.start + 8 + skip; start < parent.end;) {
    if (start + 8 > parent.end) throw new Error(`Truncated MP4 box inside ${parent.type}`);
    const size = data.readUInt32BE(start);
    const type = data.toString("latin1", start + 4, start + 8);
    if (size < 8 || start + size > parent.end) throw new Error(`Invalid MP4 box size for ${type}`);
    boxes.push({ type, start, end: start + size });
    start += size;
  }
  return boxes;
}

function one(boxes: Atom[], ...types: string[]): Atom {
  const matches = boxes.filter(b => types.includes(b.type));
  if (matches.length !== 1) throw new Error(`Expected exactly one MP4 ${types.join("/")} box`);
  return matches[0];
}

function tagMovie(movie: Buffer): Buffer {
  const moov = { type: "moov", start: 0, end: movie.length };
  const tracks = children(movie, moov).filter(b => b.type === "trak");
  const video = tracks.filter(track => {
    const mdia = one(children(movie, track), "mdia");
    const hdlr = one(children(movie, mdia), "hdlr");
    if (hdlr.end - hdlr.start < 20) throw new Error("Truncated MP4 handler");
    return movie.toString("latin1", hdlr.start + 16, hdlr.start + 20) === "vide";
  });
  const trak = one(video, "trak");
  const track = children(movie, trak);
  const mdia = one(track, "mdia");
  const minf = one(children(movie, mdia), "minf");
  const stbl = one(children(movie, minf), "stbl");
  const stsd = one(children(movie, stbl), "stsd");
  const avc = one(children(movie, stsd, 8), "avc1");
  if (movie.readUInt32BE(stsd.start + 12) !== 1 || avc.end - avc.start < 86) {
    throw new Error("Expected one AVC visual sample description");
  }
  const width = movie.readUInt16BE(avc.start + 32);
  const height = movie.readUInt16BE(avc.start + 34);
  if (!height || width !== 2 * height) throw new Error(`Expected 2:1 panorama, got ${width}x${height}`);
  const extensions = children(movie, avc, 78);
  if (track.some(b => b.type === "uuid" && movie.subarray(b.start + 8, b.start + 24).equals(sphericalId)) ||
      extensions.some(b => b.type === "st3d" || b.type === "sv3d")) {
    throw new Error("Video already has spherical or stereo metadata");
  }
  const pasp = extensions.find(b => b.type === "pasp");
  if (pasp && (pasp.end - pasp.start !== 16 || !movie.readUInt32BE(pasp.start + 8) ||
      movie.readUInt32BE(pasp.start + 8) !== movie.readUInt32BE(pasp.start + 12))) {
    throw new Error("Expected square pixels for a 2:1 panorama");
  }

  // Insert V2 after the required AVC configuration, before optional pasp/clap.
  const insert = one(extensions, "avcC").end;
  for (const b of [moov, trak, mdia, minf, stbl, stsd, avc]) {
    const extra = b === moov || b === trak ? v1.length + v2.length : v2.length;
    movie.writeUInt32BE(b.end - b.start + extra, b.start);
  }
  return Buffer.concat([
    movie.subarray(0, insert), v2, movie.subarray(insert, trak.end), v1, movie.subarray(trak.end),
  ]);
}

// Move moov ahead of mdat for Fast Start. Every track, including audio, uses
// absolute file offsets. Keep moov at the end if shifting a 32-bit table
// could cross the 4 GiB boundary.
function relocate(movie: Buffer, mdat: Atom, headerSize: number): boolean {
  const tables = children(movie, { type: "moov", start: 0, end: movie.length })
    .filter(b => b.type === "trak").map(track => {
      const mdia = one(children(movie, track), "mdia");
      const minf = one(children(movie, mdia), "minf");
      const stbl = one(children(movie, minf), "stbl");
      return one(children(movie, stbl), "stco", "co64");
    });
  const mediaSize = mdat.end - mdat.start;
  const payloadStart = mdat.start + (mdat.extended ? 16 : 8);
  const fastStart = headerSize + movie.length + mediaSize <= 2 ** 32 ||
    tables.every(b => b.type === "co64");
  const delta = headerSize + (fastStart ? movie.length : 0) - mdat.start;
  for (const table of tables) {
    const stride = table.type === "stco" ? 4 : 8;
    const count = movie.readUInt32BE(table.start + 12);
    if (!count || table.start + 16 + count * stride !== table.end) {
      throw new Error("Invalid MP4 chunk offset table");
    }
    for (let pos = table.start + 16; pos < table.end; pos += stride) {
      const old = stride === 4 ? movie.readUInt32BE(pos) : Number(movie.readBigUInt64BE(pos));
      if (old < payloadStart || old >= mdat.end) throw new Error("MP4 chunk outside mdat");
      if (stride === 4) movie.writeUInt32BE(old + delta, pos);
      else movie.writeBigUInt64BE(BigInt(old + delta), pos);
    }
  }
  return fastStart;
}

async function readAt(file: FileHandle, pos: number, data: Buffer): Promise<Buffer> {
  let done = 0;
  while (done < data.length) {
    const { bytesRead } = await file.read(data, done, data.length - done, pos + done);
    if (!bytesRead) throw new Error("Unexpected EOF in MP4");
    done += bytesRead;
  }
  return data;
}

async function topLevel(file: FileHandle): Promise<Atom[]> {
  const { size } = await file.stat();
  const boxes: Atom[] = [];
  for (let start = 0; start < size;) {
    const header = await readAt(file, start, Buffer.alloc(8));
    const type = header.toString("latin1", 4);
    let length = header.readUInt32BE(0);
    const extended = type === "mdat" && length === 1;
    if (extended) {
      length = Number((await readAt(file, start + 8, header)).readBigUInt64BE());
      if (length < 16) throw new Error("Invalid extended mdat size");
    }
    if (length < 8 || start + length > size) throw new Error(`Invalid MP4 size for ${type}`);
    if (!["ftyp", "free", "moov", "mdat"].includes(type)) {
      throw new Error(`Unsupported MP4 box ${type}. Encode a non-fragmented MP4 with FFmpeg.`);
    }
    boxes.push({ type, start, end: start + length, extended });
    start += length;
  }
  return boxes;
}

/**
 * Tag a non-fragmented FFmpeg H.264 MP4. Input pixels must already be a
 * full equirectangular panorama. Stream the encoded media unchanged, even
 * for multi-gigabyte recordings. Never replace an existing destination.
 */
export async function tagSphericalMp4(input: string, output: string): Promise<void> {
  const source = await open(input, "r");
  try {
    const boxes = await topLevel(source);
    const ftyp = one(boxes, "ftyp");
    const moov = one(boxes, "moov");
    const mdat = one(boxes, "mdat");
    if (moov.end - moov.start > 128 * 1024 * 1024 || ftyp.end - ftyp.start > 4096) {
      throw new Error("MP4 metadata exceeds size limit");
    }
    const header = await readAt(source, ftyp.start, Buffer.alloc(ftyp.end - ftyp.start));
    const movie = tagMovie(await readAt(source, moov.start, Buffer.alloc(moov.end - moov.start)));
    const fastStart = relocate(movie, mdat, header.length);
    const dest = await open(output, "wx");
    try {
      try {
        await dest.writeFile(header);
        if (fastStart) await dest.writeFile(movie);
        const chunk = Buffer.allocUnsafe(1024 * 1024);
        for (let pos = mdat.start; pos < mdat.end; pos += chunk.length) {
          await dest.writeFile(await readAt(source, pos, chunk.subarray(0, mdat.end - pos)));
        }
        if (!fastStart) await dest.writeFile(movie);
      } finally {
        await dest.close();
      }
    } catch (error) {
      await unlink(output);
      throw error;
    }
  } finally {
    await source.close();
  }
}
