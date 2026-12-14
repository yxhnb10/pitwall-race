import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createPreview } from "./preview.mjs";

const source = path.join(import.meta.dirname, "racewall");
const folder = process.argv[2] ? path.resolve(process.argv[2]) : source;
const asset = "media/lobby-audio-check.m4a";
const original = readFileSync(path.join(source, asset));
assert.deepEqual(readFileSync(path.join(folder, asset)), original, "build preserves the supplied audio");
const server = createPreview(folder);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const size = original.length;
const read = async (route, init) => {
  const response = await fetch(origin + route, init);
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
};
try {
  const url = "/drive/" + asset;
  const head = await read(url, { method: "HEAD", headers: { range: "bytes=0-1" } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "audio/mp4");
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  assert.equal(head.headers.get("content-length"), String(size));
  assert.equal(head.headers.has("content-range"), false);
  assert.equal(head.body.length, 0);
  const etag = head.headers.get("etag");
  assert(etag);
  for (const [route, value, start, end, ifRange] of [
    [url, "bytes=0-1", 0, 1],
    ["/toy/librecorsa-lab/" + asset, "bytes=" + (size - 40) + "-", size - 40, size - 1],
    ["/" + asset, "bytes=-12", size - 12, size - 1, etag],
    [url, "bytes=" + (size - 3) + "-" + (size + 10), size - 3, size - 1],
  ]) {
    const part = await read(route, { headers: { range: value, ...(ifRange && { "if-range": ifRange }) } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
    assert.equal(part.headers.get("content-length"), String(end - start + 1));
    assert.deepEqual(part.body, original.subarray(start, end + 1));
  }
  for (const range of ["bytes=-", "bytes=-0", "bytes=9-2", "bytes=first-last", "bytes=" + size + "-", "bytes=999999999999999999999999-"]) {
    const invalid = await read(url, { headers: { range } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get("content-range"), "bytes */" + size);
    assert.equal(invalid.body.length, 0);
  }
  const cached = await read(url, { headers: { range: "bytes=0-1", "if-none-match": etag } });
  assert.equal(cached.status, 304);
  for (const headers of [
    { range: "bytes=0-1", "if-range": '"older-audio-version"' },
    { range: "bytes=0-1,4-6" },
    { range: "pages=0-1" },
  ]) {
    const full = await read(url, { headers });
    assert.equal(full.status, 200);
    assert.equal(full.headers.has("content-range"), false);
    assert.deepEqual(full.body, original);
  }
  const surface = await read(folder === source ? "/about.html" : "/index.html", { headers: { range: "bytes=0-1" } });
  assert.equal(surface.status, 200);
  assert.equal(surface.headers.has("accept-ranges"), false);
  assert.equal(surface.headers.has("content-range"), false);
  console.log(JSON.stringify({ ok: true, state: folder === source ? "source" : "build", audioBytes: size,
    rangeCases: ["first two bytes", "suffix", "open ended", "clamped end", "invalid and unsatisfiable",
      "HEAD", "If-Range", "If-None-Match", "other paths unchanged"] }));
} finally {
  await new Promise(resolve => server.close(resolve));
}
