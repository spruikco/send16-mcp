/**
 * Link tracking on create_campaign / update_campaign (0.10.1).
 *
 * Contract: every key the MCP sends must be one the API schema knows, or zod
 * strips it and the call "succeeds" with nothing changed. UTM_FIELDS is the
 * MCP-side snapshot (this package can't import @send16/shared);
 * packages/api/src/tests/mcp-contract.test.ts parses the same bodies with the
 * real createCampaignSchema and updateCampaignSchema made strict.
 *
 * Run: npx tsx src/campaign-utm.test.ts
 */
import { after, before, test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildUtmPatch, effectiveUtm } from "./campaign-utm.js";

// utmConfigSchema keys as of 0.10.1 (packages/shared/src/validation/index.ts).
const UTM_FIELDS = new Set(["enabled", "source", "medium", "campaign", "term", "content"]);
// Both campaign schemas carry utmConfig under this key.
const BODY_KEY = "utmConfig";

test("buildUtmPatch sends only utmConfig, and only keys the schema knows", () => {
  const full = buildUtmPatch({ enabled: true, source: " acme ", medium: "email", campaign: "Spring 2026" });
  assert.deepEqual(Object.keys(full), [BODY_KEY]);
  for (const k of Object.keys(full.utmConfig!)) assert.ok(UTM_FIELDS.has(k), `unknown utm field ${k}`);
  assert.deepEqual(full.utmConfig, { enabled: true, source: "acme", medium: "email", campaign: "Spring 2026" });
});

test("buildUtmPatch: nothing given sends nothing; a partial patch sends only what was given", () => {
  assert.deepEqual(buildUtmPatch(undefined), {});
  assert.deepEqual(buildUtmPatch({}), {});
  assert.deepEqual(buildUtmPatch({ source: "newsletter" }), { utmConfig: { source: "newsletter" } });
  assert.deepEqual(buildUtmPatch({ enabled: false }), { utmConfig: { enabled: false } });
  // Empty string is a real value: it clears the field back to the default.
  assert.deepEqual(buildUtmPatch({ campaign: "" }), { utmConfig: { campaign: "" } });
});

test("effectiveUtm mirrors the send: send16 / email / a slug of the name", () => {
  assert.deepEqual(effectiveUtm({ id: "c1", name: "Spring newsletter 2026 (DRAFT, not approved)", utmConfig: { enabled: true } }), {
    enabled: true, source: "send16", medium: "email", campaign: "spring-newsletter-2026-draft-not-approved",
  });
  assert.deepEqual(effectiveUtm({ id: "c1", name: "x", utmConfig: { enabled: true, source: "acme", campaign: " As Typed " } }), {
    enabled: true, source: "acme", medium: "email", campaign: "As Typed",
  });
  assert.deepEqual(effectiveUtm({ id: "c1", name: "x", utmConfig: { enabled: false } }), { enabled: false });
  assert.deepEqual(effectiveUtm({ id: "c1", name: "x" }), { enabled: false });
  assert.equal((effectiveUtm({ id: "c1", name: "🎉", utmConfig: { enabled: true } }) as { campaign: string }).campaign, "c1");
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
  client = new Client({ name: "campaign-utm-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", join(here, "index.ts")],
      cwd: join(here, ".."),
      env: { ...(process.env as Record<string, string>), SEND16_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, SEND16_API_KEY: "sk_test_utm", SEND16_MCP_PORT: "" },
    })
  );
});

after(async () => {
  await client.close();
  api.close();
});

const row = (extra: Record<string, unknown>) => ({
  body: { success: true, data: { id: "c-1", name: "Spring Sale", subject: "s", fromName: "f", fromEmail: "f@acme.example", status: "draft", recipientType: "all", ...extra } },
});

test("create_campaign sends utm as utmConfig and reports the effective tags", async () => {
  calls = [];
  answers = { "POST /api/campaigns": row({ utmConfig: { enabled: true, source: "acme", medium: "email" } }) };
  const r = await client.callTool({
    name: "create_campaign",
    arguments: { name: "Spring Sale", subject: "s", fromName: "f", fromEmail: "f@acme.example", html: "<p>x</p>", utm: { source: "acme" } },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.utmConfig, { source: "acme" });
  assert.equal("utm" in calls[0].body, false);
  const out = JSON.parse(textOf(r));
  assert.deepEqual(out.data.utm, { enabled: true, source: "acme", medium: "email", campaign: "spring-sale" });
});

test("create_campaign without utm sends no utmConfig, so workspace defaults apply", async () => {
  calls = [];
  answers = { "POST /api/campaigns": row({ utmConfig: { enabled: true, source: "send16", medium: "email" } }) };
  await client.callTool({ name: "create_campaign", arguments: { name: "Spring Sale", subject: "s", fromName: "f", fromEmail: "f@acme.example", html: "<p>x</p>" } });
  assert.equal("utmConfig" in calls[0].body, false);
});

test("update_campaign sends just the utm keys given, and refuses an unknown one", async () => {
  calls = [];
  answers = { "PATCH /api/campaigns/c-1": row({ utmConfig: { enabled: false, source: "acme" } }) };
  const r = await client.callTool({ name: "update_campaign", arguments: { campaignId: "c-1", utm: { enabled: false } } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { utmConfig: { enabled: false } });
  assert.deepEqual(JSON.parse(textOf(r)).data.utm, { enabled: false });

  calls = [];
  const bad = await client.callTool({ name: "update_campaign", arguments: { campaignId: "c-1", utm: { utmSource: "x" } } });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /utmSource/);
  assert.equal(calls.length, 0);
});
