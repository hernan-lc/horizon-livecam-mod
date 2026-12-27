import { expect, test } from "bun:test";
import { frameChannel, frameCount, movieOptions, renderWorldMovie } from "./world_movie";

const local = "http://127.0.0.1:3100/scene-key/web/";
const options = ["--url", local + "?path=shot&projection=360", "--out", "sample.mp4"];

test("flat output preserves the selected route, removes projection overrides and sets an offline clock", () => {
  const movie = movieOptions(options);
  expect(movie.url.searchParams.get("path")).toBe("shot");
  expect(movie.url.searchParams.get("projection")).toBeNull();
  expect(movie.url.searchParams.get("render")).toBe("1");
  expect([movie.width, movie.height, movie.fps, movie.spherical]).toEqual([1920, 1080, 30, false]);
});

test("360 output requests equirectangular pixels and requires even 2:1 dimensions", () => {
  const sphere = movieOptions([...options, "--spherical", "--width", "2048"]);
  expect([sphere.width, sphere.height, sphere.spherical]).toEqual([2048, 1024, true]);
  expect(sphere.url.searchParams.get("projection")).toBe("360");
  expect(() => movieOptions([...options, "--spherical", "--width", "1920", "--height", "1080"])).toThrow("2:1");
  expect(() => movieOptions([...options, "--spherical", "--width", "2050"])).toThrow("even");
});

test("only loopback scene URLs and usable encoder dimensions are accepted", () => {
  for (const url of ["https://example.com/movie", local.replace("127.0.0.1", "localhost"), local.replace("web/", "studio/"),
                     local.replace("127.", "user@127."), "file:///tmp/index.html"]) {
    expect(() => movieOptions(["--url", url, "--out", "sample.mp4"])).toThrow();
  }
  for (const pair of [
    ["--width", "0"], ["--height", "641"], ["--fps", "0"], ["--fps", "61"],
    ["--seconds", "0"], ["--start", "-1"], ["--gpu", "unknown"], ["--out", "bad.txt"],
  ]) expect(() => movieOptions([...options, ...pair])).toThrow();
});

test("clip selection visits exactly the scheduled frame times before the exclusive end", () => {
  const movie = movieOptions([...options, "--start", "0.3", "--seconds", "1.1", "--fps", "30"]);
  expect(frameCount(2, movie)).toBe(33);
  expect(frameCount(.4, movie)).toBe(3);
  expect(frameCount(.41, movie)).toBe(4);
  expect(frameCount(.3001, movie)).toBe(1);
  expect(() => frameCount(.3, movie)).toThrow("beyond");
  expect(() => frameCount(NaN, movie)).toThrow("duration");
});

test("cancellation before launch does not require a browser or encoder", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await expect(renderWorldMovie(movieOptions(options), { signal: controller.signal })).rejects.toThrow("cancelled");
});

test("the private loopback stages five files and only accepts the next same-origin JPEG", async () => {
  const requests: URL[] = [];
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const source = new URL(req.url);
      requests.push(source);
      const data = source.pathname.endsWith("/scene.json") ? JSON.stringify({ path: { frames: [] } }) : "scene";
      return new Response(data, { headers: { "content-security-policy": "default-src 'self'" } });
    },
  });
  const args = movieOptions(["--url", fixture.url.href + "key/web/?path=test", "--out", "sample.mp4"]);
  const channel = await frameChannel(args).finally(() => fixture.stop(true));
  try {
    expect(requests).toHaveLength(5);
    expect(requests.find(r => r.pathname.endsWith("/scene.json"))?.searchParams.get("path")).toBe("test");
    const base = channel.url;
    const index = await fetch(base);
    expect(index.headers.get("content-security-policy")).toBe("default-src 'self'");
    expect(await index.text()).toBe("scene");
    expect((await fetch(new URL("./other", base))).status).toBe(403);
    const jpeg = new Uint8Array([255, 216, 0, 0, 255, 217]);
    const post = async (n: number, headers = {}, body = jpeg) => (await fetch(new URL("./frame/" + n, base), {
      method: "POST", body,
      headers: { "content-type": "image/jpeg", "sec-fetch-site": "same-origin", origin: base.origin, ...headers },
    })).status;
    expect(await post(0, { origin: "https://example.org" })).toBe(403);
    expect(await post(0, { "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await post(0, { "content-type": "image/png" })).toBe(403);
    expect(await post(0, {}, new Uint8Array(5))).toBe(403);
    expect(await post(1)).toBe(403);
    expect(await post(0)).toBe(204);
    expect(await post(0)).toBe(403);
    expect(() => channel.take(1)).toThrow("out-of-order");
    expect(channel.take(0)).toEqual(jpeg);
    expect(await post(0)).toBe(403);
    expect(await post(1)).toBe(204);
    expect(channel.take(1)).toEqual(jpeg);
  } finally {
    channel.close();
  }
});
