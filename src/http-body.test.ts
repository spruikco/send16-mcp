/**
 * The hosted server's body reader (http-body.ts): multi-byte UTF-8 split
 * across network chunks must survive, and the size caps still hold.
 *
 * Run: npx tsx src/http-body.test.ts
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { BODY_TOO_LARGE, bodyTooLargeMessage, readJsonBody } from "./http-body.js";

class FakeReq extends EventEmitter {
  destroyed = false;
  destroy() {
    this.destroyed = true;
  }
}

/** Feed `buf` in the given chunk sizes (cycled), then end. */
async function feed(buf: Buffer, sizes: number[], opts = { maxBytes: 4 * 1024 * 1024, hardCeiling: 32 * 1024 * 1024 }) {
  const req = new FakeReq();
  const p = readJsonBody(req, opts);
  let i = 0;
  let k = 0;
  while (i < buf.length) {
    const n = sizes[k++ % sizes.length];
    req.emit("data", buf.subarray(i, i + n));
    i += n;
  }
  req.emit("end");
  return { value: await p, req };
}

const TEXT = "Café crème, naïve façade, Zürich, São Paulo, Ōtautahi 🎉👩🏽‍💻🇦🇺 done";

test("multi-byte characters split at every possible chunk boundary come through intact", async () => {
  const body = Buffer.from(JSON.stringify({ html: `<p>${TEXT}</p>` }), "utf8");
  for (const size of [1, 2, 3, 5, 7, 11]) {
    const { value } = await feed(body, [size]);
    assert.deepEqual(value, { html: `<p>${TEXT}</p>` }, `chunk size ${size}`);
  }
  // Uneven chunks that land inside a 4-byte emoji.
  const { value } = await feed(body, [9, 1, 2, 13, 3]);
  assert.equal((value as { html: string }).html.includes("�"), false);
});

test("a large email with accents and emoji keeps every character (the 663 KB case)", async () => {
  const html = `<html><body>${`<p>${TEXT}</p>`.repeat(8000)}</body></html>`;
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { arguments: { html } } }), "utf8");
  assert.ok(body.length > 600_000);
  // Typical socket chunk sizes, offset so boundaries fall mid-character.
  const { value } = await feed(body, [65_536, 16_383, 65_537]);
  const got = (value as { params: { arguments: { html: string } } }).params.arguments.html;
  assert.equal(got.length, html.length);
  assert.equal(got.includes("�"), false);
  assert.equal(got, html);
});

test("over the cap gives the sentinel after draining, past the ceiling cuts the socket", async () => {
  const big = Buffer.alloc(3000, 0x61);
  const over = await feed(big, [500], { maxBytes: 1000, hardCeiling: 10_000 });
  assert.equal(over.value, BODY_TOO_LARGE);
  assert.equal(over.req.destroyed, false);
  const huge = await feed(Buffer.alloc(20_000, 0x61), [500], { maxBytes: 1000, hardCeiling: 10_000 });
  assert.equal(huge.value, BODY_TOO_LARGE);
  assert.equal(huge.req.destroyed, true);
});

test("empty and malformed bodies read as undefined", async () => {
  assert.equal((await feed(Buffer.alloc(0), [1])).value, undefined);
  assert.equal((await feed(Buffer.from("{not json"), [3])).value, undefined);
});

test("the 413 message tells the model what to do", () => {
  const m = bodyTooLargeMessage(4 * 1024 * 1024);
  assert.match(m, /4MB/);
  assert.match(m, /upload_images/);
  assert.match(m, /create_upload_link/);
  assert.match(m, /https image URLs/);
  assert.ok(!/[\u2014\u2013]/.test(m));
});
