/**
 * Email design harness pieces of the MCP server (PRJ-934/936):
 *   - image sniffing + sizing for upload_images
 *   - the bundled standard matches its markdown source (the API test checks
 *     every copy; this keeps the npm package honest on its own)
 *   - server instructions stay short, and the new tools are registered
 *
 * Run: npx tsx src/email-design.test.ts
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { imageSize, normaliseImageInput, sniffImage, mimeForPath } from "./images.js";
import { EMAIL_DESIGN_STANDARD_MD, EMAIL_DESIGN_RULES_SHORT } from "./email-design-standard.generated.js";

const here = dirname(fileURLToPath(import.meta.url));

// 3x2 PNG and a 1x1 GIF, generated once and inlined.
const PNG_3x2 = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEklEQVR4nGP4z8DAwMDAwMAAAA4AAWWa0XAAAAAASUVORK5CYII=";
const GIF_1x1 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

test("sniffs and sizes PNG and GIF, from base64 or a data: URI", () => {
  const png = normaliseImageInput(`data:image/png;base64,${PNG_3x2}`);
  assert.ok(png);
  assert.equal(png.mime, "image/png");
  assert.deepEqual(imageSize(png.buf), { width: 3, height: 2 });
  const gif = normaliseImageInput(GIF_1x1);
  assert.equal(gif?.mime, "image/gif");
  assert.deepEqual(imageSize(gif!.buf), { width: 1, height: 1 });
});

test("rejects things that are not raster images", () => {
  assert.equal(normaliseImageInput(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")), null);
  assert.equal(sniffImage(Buffer.from("hello")), null);
  assert.equal(mimeForPath("logo.svg"), null);
  assert.equal(mimeForPath("Hero@2x.JPG"), "image/jpeg");
});

test("bundled standard matches the markdown source", () => {
  const md = readFileSync(join(here, "../../shared/src/email-design/EMAIL_DESIGN_STANDARD.md"), "utf8").replace(/\r\n/g, "\n");
  const body = md.replace(/^---\n[\s\S]*?\n---\n/, "").trim() + "\n";
  assert.equal(EMAIL_DESIGN_STANDARD_MD, body, "run node scripts/gen-email-design-standard.mjs");
  assert.ok(EMAIL_DESIGN_RULES_SHORT.length < 4000);
});

test("server sets instructions and registers the harness tools", () => {
  const source = readFileSync(join(here, "index.ts"), "utf8");
  assert.match(source, /\{ instructions: MCP_INSTRUCTIONS \}/);
  for (const tool of ["get_email_guidelines", "check_email_design", "render_email_preview", "upload_images"]) {
    assert.match(source, new RegExp(`server\\.tool\\(\\s*"${tool}"`), tool);
  }
  assert.match(source, /registerResource\(\s*"email-design-standard"/);
  // Hosted sessions must never read local files.
  assert.match(source, /createServer\(\{ hosted: true \}\)/);
});
