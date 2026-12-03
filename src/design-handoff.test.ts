/**
 * The design handoff: save (and update) a template, read it back, delete it,
 * upload images, and preview. Unit checks on design-handoff.ts, then the real
 * server over stdio against a stand-in API that records every request.
 *
 * Contract: every key the MCP sends must be one the API schema knows, or zod
 * strips it and the call "succeeds" with nothing changed. The snapshot below
 * is the MCP side (this package can't import @send16/shared); packages/api's
 * mcp-contract.test.ts parses the same bodies with the real schemas.
 *
 * Run: npx tsx src/design-handoff.test.ts
 */
import { after, before, test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  MAX_INLINE_CHARS_PER_CALL,
  imagesIn,
  renderPreviewBody,
  saveTemplateSummary,
  templateImportBody,
} from "./design-handoff.js";

// importWorkspaceTemplateSchema keys as of 0.10.0 (packages/shared/src/validation/index.ts).
const IMPORT_FIELDS = new Set([
  "templateId", "name", "description", "category", "html", "mode", "assetMap", "thumbnailUrl",
  "applyTagConversion", "rehostRemoteImages", "autofix", "preheader",
]);
// renderSchema keys (packages/api/src/lib/email-design/render-schema.ts).
const RENDER_FIELDS = new Set([
  "html", "templateId", "campaignId", "views", "contactSheet", "contactSheetOnly", "maxHeight", "store", "includeImages", "splitHeight",
]);

test("save_template sends only fields the import schema knows", () => {
  const full = templateImportBody({ templateId: "t1", name: "n", html: "<p>x</p>", description: "d", category: "c", mode: "html", hostImages: false, convertMergeTags: false, autofix: false, preheader: "p" });
  for (const k of Object.keys(full)) assert.ok(IMPORT_FIELDS.has(k), `unknown import field ${k}`);
  assert.equal(full.templateId, "t1");
  // An update without a category keeps the saved one; a new save defaults it.
  assert.equal("category" in templateImportBody({ templateId: "t1", name: "n", html: "x" }), false);
  assert.equal(templateImportBody({ name: "n", html: "x" }).category, "custom");
  assert.equal("templateId" in templateImportBody({ name: "n", html: "x" }), false);
});

test("render_email_preview sends only fields the render schema knows, and asks for legible parts", () => {
  for (const body of [renderPreviewBody({ templateId: "t" }), renderPreviewBody({ html: "x", views: ["outlook"], contactSheet: true }), renderPreviewBody({ campaignId: "c", contactSheet: true })]) {
    for (const k of Object.keys(body)) assert.ok(RENDER_FIELDS.has(k), `unknown render field ${k}`);
    assert.ok((body.splitHeight as number) <= 1568);
  }
  assert.deepEqual(renderPreviewBody({ templateId: "t" }).views, ["desktop", "mobile"]);
  assert.equal(renderPreviewBody({ templateId: "t" }).contactSheet, false);
  const sheet = renderPreviewBody({ templateId: "t", contactSheet: true });
  assert.equal(sheet.contactSheetOnly, true);
  assert.equal("views" in sheet, false);
});

test("a save with images that could not be hosted leads with them and says how to fix them", () => {
  const s = saveTemplateSummary({
    id: "t1", name: "n", renderMode: "hybrid", convertedTags: 0, rehostedImages: 1,
    unhostedImages: [{ src: "https://x.test/gone.png", reason: "the server says it does not exist (HTTP 404)" }],
    design: { score: 86, mustFix: [{ code: "img_unreachable", severity: "error" }] },
  });
  assert.equal(Object.keys(s)[1], "imagesNotHosted");
  const text = JSON.stringify(s);
  assert.match(text, /gone\.png/);
  assert.match(String(s.next), /^Stop: 1 image will be broken/);
  assert.match(String(s.next), /upload_images/);
  assert.match(String(s.next), /create_upload_link/);
  assert.match(String(s.next), /templateId t1/);
  assert.doesNotMatch(String(s.next), /create_campaign with/);
  assert.ok(!/[\u2014\u2013]/.test(text));
});

test("an older API that only reports the must-fix still produces imagesNotHosted", () => {
  const s = saveTemplateSummary({
    id: "t1", name: "n", renderMode: "hybrid", convertedTags: 0, rehostedImages: 0,
    design: { score: 80, mustFix: [{ code: "img_unreachable", where: ["blob:https://claude.ai/1: it is a blob: URL"] }] },
  });
  assert.deepEqual((s.imagesNotHosted as { images: unknown[] }).images, [{ src: "blob:https://claude.ai/1", reason: "it is a blob: URL" }]);
});

test("a clean save points at preview, then the same templateId for every re-save", () => {
  const s = saveTemplateSummary({ id: "t9", name: "n", renderMode: "hybrid", convertedTags: 0, rehostedImages: 2, design: { score: 98, mustFix: [] } });
  assert.equal("imagesNotHosted" in s, false);
  assert.match(String(s.next), /render_email_preview with templateId t9/);
  assert.match(String(s.next), /save_template with templateId t9/);
  assert.match(String(s.next), /create_campaign with templateId t9/);
});

test("images in saved HTML are listed with whether they are on Send16", () => {
  assert.deepEqual(imagesIn(`<img src="https://api.send16.com/api/assets/file/a.png"><img src=https://x.test/b.png><img src='//cdn.send16.com/c.png'>`), [
    { src: "https://api.send16.com/api/assets/file/a.png", hosted: true },
    { src: "https://x.test/b.png", hosted: false },
    { src: "//cdn.send16.com/c.png", hosted: true },
  ]);
});

// ── the real server against a stand-in API ─────────────────────────────────

type Call = { method: string; url: string; body: any };
let calls: Call[] = [];
let answers: Record<string, { status?: number; body: unknown }> = {};
let api: Server;
let client: Client;
const textOf = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("\n");

before(async () => {
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      calls.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : undefined });
      const a = answers[`${req.method} ${(req.url || "").split("?")[0]}`];
      res.setHeader("content-type", "application/json");
      res.statusCode = a?.status ?? 200;
      res.end(JSON.stringify(a ? a.body : { success: true, data: {} }));
    });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const here = dirname(fileURLToPath(import.meta.url));
  client = new Client({ name: "design-handoff-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", join(here, "index.ts")],
      cwd: join(here, ".."),
      env: { ...(process.env as Record<string, string>), SEND16_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, SEND16_API_KEY: "sk_test_handoff", SEND16_MCP_PORT: "" },
    })
  );
});

after(async () => {
  await client.close();
  api.close();
});

const imported = (id: string, extra: Record<string, unknown> = {}) => ({
  body: { success: true, data: { id, name: "n", renderMode: "hybrid", convertedTags: 0, rehostedImages: 0, rehostWarnings: [], unhostedImages: [], design: { score: 95, mustFix: [] }, ...extra } },
});

test("save_template with templateId updates in place: same route, the id in the body", async () => {
  calls = [];
  answers = { "POST /api/workspace-templates/import": imported("t-123", { updated: true }) };
  const r = await client.callTool({ name: "save_template", arguments: { templateId: "t-123", name: "Spring", html: "<p>Café 🎉</p>" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/workspace-templates/import");
  assert.equal(calls[0].body.templateId, "t-123");
  assert.equal(calls[0].body.html, "<p>Café 🎉</p>");
  const out = JSON.parse(textOf(r));
  assert.equal(out.templateId, "t-123");
  assert.equal(out.updated, true);
});

test("save_template says so when the API made a new template instead of updating", async () => {
  answers = { "POST /api/workspace-templates/import": imported("t-new") };
  const out = JSON.parse(textOf(await client.callTool({ name: "save_template", arguments: { templateId: "t-old", name: "n", html: "<p>x</p>" } })));
  assert.equal(out.updated, false);
  assert.match(out.warning, /new template \(t-new\)/);
});

test("get_workspace_template reads a saved template back", async () => {
  calls = [];
  answers = {
    "GET /api/workspace-templates/t-1": {
      body: { success: true, data: { id: "t-1", name: "Spring", category: "newsletter", renderMode: "hybrid", htmlSource: `<p>Hi</p><img src="https://api.send16.com/api/assets/file/a.png"><img src="https://x.test/b.png">`, contentJson: { designHarness: { score: 91 } }, updatedAt: "2026-11-12T00:00:00Z" } },
    },
  };
  const out = JSON.parse(textOf(await client.callTool({ name: "get_workspace_template", arguments: { templateId: "t-1" } })));
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), ["GET /api/workspace-templates/t-1"]);
  assert.equal(out.name, "Spring");
  assert.match(out.html, /<p>Hi<\/p>/);
  assert.equal(out.images.length, 2);
  assert.deepEqual(out.imagesNotHosted, ["https://x.test/b.png"]);
  assert.equal(out.design.score, 91);
  assert.ok(out.sizeKB > 0);
});

test("delete_workspace_template deletes that one template", async () => {
  calls = [];
  answers = { "DELETE /api/workspace-templates/t-1": { body: { success: true, data: { id: "t-1" } } } };
  const r = await client.callTool({ name: "delete_workspace_template", arguments: { templateId: "t-1" } });
  assert.notEqual(r.isError, true);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), ["DELETE /api/workspace-templates/t-1"]);
});

test("get_template on a workspace id points at get_workspace_template", async () => {
  answers = { "GET /api/templates/0b7c3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d": { status: 404, body: { success: false, error: { code: "NOT_FOUND", message: "Template not found" } } } };
  const text = textOf(await client.callTool({ name: "get_template", arguments: { templateId: "0b7c3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d" } }));
  assert.match(text, /get_workspace_template/);
});

test("upload_images refuses an oversized batch before uploading anything, naming create_upload_link", async () => {
  calls = [];
  const big = "A".repeat(MAX_INLINE_CHARS_PER_CALL / 2 + 10);
  const r = await client.callTool({ name: "upload_images", arguments: { images: [{ data: big }, { data: big }] } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /create_upload_link/);
  assert.deepEqual(calls, []);
});

test("upload_images checks a local file's bytes, not its extension", async () => {
  calls = [];
  const dir = mkdtempSync(join(tmpdir(), "s16-handoff-"));
  const fake = join(dir, "hero.png");
  writeFileSync(fake, "<!doctype html><html>not an image</html>");
  const r = await client.callTool({ name: "upload_images", arguments: { images: [{ path: fake }] } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /hero\.png is not a PNG, JPG, GIF or WebP image/);
  assert.deepEqual(calls, []);
});

test("upload_images by URL uses the pixel size the API reports", async () => {
  answers = { "POST /api/assets/upload": { body: { success: true, data: { url: "https://api.send16.com/api/assets/file/x.png", width: 800, height: 400 } } } };
  const out = JSON.parse(textOf(await client.callTool({ name: "upload_images", arguments: { images: [{ url: "https://example.test/x.png" }] } })));
  assert.equal(out.results[0].pixels, "800x400");
  assert.match(out.results[0].img, /width="400"/);
});

test("render_email_preview by default returns desktop and mobile as separate images, in parts", async () => {
  calls = [];
  const tile = (top: number) => ({ png: "iVBORw0KGgo=", top, width: 800, height: 1500 });
  answers = {
    "POST /api/email-design/render": {
      body: { success: true, data: {
        views: [
          { name: "desktop", label: "Desktop", width: 800, height: 3000, truncated: false, notes: [], url: "u1", tiles: [tile(0), tile(1500)] },
          { name: "mobile", label: "Mobile", width: 375, height: 1400, truncated: false, notes: [], url: "u2", tiles: [{ ...tile(0), width: 375, height: 1400 }] },
        ],
        blockedRequests: [], hints: [], timingMs: 1,
      } },
    },
  };
  const r = await client.callTool({ name: "render_email_preview", arguments: { templateId: "t-1" } });
  assert.deepEqual(calls[0].body.views, ["desktop", "mobile"]);
  assert.equal(calls[0].body.splitHeight, 1500);
  const content = (r as { content: Array<{ type: string; text?: string }> }).content;
  assert.equal(content.filter((c) => c.type === "image").length, 3);
  assert.ok(content.some((c) => c.text === "Desktop (part 2 of 2, from 1500px down)"));
  assert.match(textOf(r), /save_template with templateId t-1/);
});

test("send_template_test hands back the message id", async () => {
  answers = { "POST /api/workspace-templates/t-1/test": { body: { success: true, data: { sent: true, messageId: "msg_abc" } } } };
  const out = JSON.parse(textOf(await client.callTool({ name: "send_template_test", arguments: { templateId: "t-1", email: "me@example.test" } })));
  assert.equal(out.messageId, "msg_abc");
});
