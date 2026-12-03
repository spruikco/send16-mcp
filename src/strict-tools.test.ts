/**
 * Every tool refuses an argument it doesn't know, and a refused call does
 * nothing. Built from the running server rather than a list, so a new tool is
 * covered the moment it registers.
 *
 * The server runs for real over stdio against a local stand-in for the API
 * that records what reaches it. For each tool the test builds valid arguments
 * from its published schema, adds one wrong key, and checks the call is refused,
 * names the key and the valid fields, and never touched the API. The same
 * arguments without the wrong key have to get through validation, or the tool
 * would be passing by refusing everything.
 *
 * Run: npx tsx src/strict-tools.test.ts
 */
import { after, before, test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const BAD_KEY = "definitelyNotAField";

type Schema = Record<string, any>;
interface Tool { name: string; inputSchema: Schema }

/** The smallest value a JSON schema accepts. */
function sample(schema: Schema): unknown {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return sample(schema.anyOf[0]);
  if (schema.default !== undefined) return schema.default;
  switch (schema.type) {
    case "boolean": return true;
    case "integer":
    case "number": return schema.minimum ?? 1;
    case "array": return Array.from({ length: Math.max(schema.minItems ?? 0, 1) }, () => sample(schema.items ?? { type: "string" }));
    case "object": {
      const out: Record<string, unknown> = {};
      for (const key of schema.required ?? []) out[key] = sample(schema.properties[key]);
      return out;
    }
    default:
      if (schema.format === "email") return "someone@example.test";
      if (schema.format === "uri" || schema.format === "url") return "https://example.test/a";
      if (schema.pattern) return "a_name";
      return "x".repeat(Math.max(schema.minLength ?? 0, 12));
  }
}

let apiCalls: string[] = [];
/** Answers for "METHOD /path". Anything else gets an empty success. */
let answers: Record<string, { status?: number; body: unknown }> = {};
let api: Server;
let client: Client;
let tools: Tool[] = [];

before(async () => {
  api = createServer((req, res) => {
    apiCalls.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const answer = answers[`${req.method} ${req.url}`];
      res.statusCode = answer?.status ?? 200;
      res.end(JSON.stringify(answer ? answer.body : { success: true, data: {} }));
    });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const port = (api.address() as AddressInfo).port;
  client = new Client({ name: "strict-tools-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", join(here, "index.ts")],
      cwd: join(here, ".."),
      env: {
        ...(process.env as Record<string, string>),
        SEND16_API_URL: `http://127.0.0.1:${port}`,
        SEND16_API_KEY: "sk_test_strict",
        SEND16_MCP_PORT: "",
      },
    })
  );
  tools = (await client.listTools()).tools as unknown as Tool[];
});

after(async () => {
  await client.close();
  api.close();
});

const textOf = (result: unknown) =>
  ((result as { content?: Array<{ type: string; text?: string }> }).content ?? []).map((c) => c.text ?? "").join("\n");

test("the server publishes every tool as a closed object that allows apiKey", () => {
  assert.ok(tools.length >= 100, `only ${tools.length} tools`);
  for (const t of tools) {
    assert.equal(t.inputSchema.additionalProperties, false, `${t.name} is open`);
    assert.ok(t.inputSchema.properties?.apiKey, `${t.name} has no apiKey`);
  }
});

test("every tool refuses an unknown key, says which, lists the valid ones, and does nothing", async () => {
  for (const t of tools) {
    apiCalls = [];
    const args = { ...(sample(t.inputSchema) as object), [BAD_KEY]: "x" };
    const result = await client.callTool({ name: t.name, arguments: args });
    const text = textOf(result);
    assert.equal(result.isError, true, `${t.name} accepted ${BAD_KEY}: ${text.slice(0, 120)}`);
    assert.ok(text.includes(BAD_KEY), `${t.name} didn't name the key: ${text.slice(0, 160)}`);
    assert.ok(text.includes("Valid arguments:") && text.includes("apiKey"), `${t.name} didn't list the fields: ${text.slice(0, 200)}`);
    assert.ok(text.includes("Nothing was done"), t.name);
    assert.deepEqual(apiCalls, [], `${t.name} reached the API`);
  }
});

test("every tool's own valid arguments get through validation", async () => {
  for (const t of tools) {
    const result = await client.callTool({ name: t.name, arguments: sample(t.inputSchema) as Record<string, unknown> });
    const text = textOf(result);
    assert.ok(!text.includes("Unknown argument") && !text.includes("Invalid arguments"), `${t.name}: ${text.slice(0, 200)}`);
  }
});

test("apiKey is accepted everywhere", async () => {
  apiCalls = [];
  const result = await client.callTool({ name: "whoami", arguments: { apiKey: "sk_test_other" } });
  assert.notEqual(result.isError, true, textOf(result));
  assert.equal(apiCalls.length, 1);
});

test("nested objects are strict too", async () => {
  apiCalls = [];
  const result = await client.callTool({
    name: "upload_images",
    arguments: { images: [{ url: "https://example.test/a.png", caption: "x" }] },
  });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /caption/);
  assert.deepEqual(apiCalls, []);
});

test("the error reads as a sentence, not a JSON dump", async () => {
  const result = await client.callTool({ name: "schedule_campaign", arguments: { campaignId: "c1", sendAt: "2030-01-01T00:00:00Z" } });
  const text = textOf(result);
  assert.match(text, /Unknown argument "sendAt" on schedule_campaign\. Nothing was done\. Valid arguments: campaignId, audienceId/);
  assert.ok(!text.includes('"code"'), text);
});

// ── A wrong field or a missing date must never send ─────────────────────────

const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

async function refused(name: string, args: Record<string, unknown>, expect: RegExp) {
  apiCalls = [];
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} went through: ${textOf(result)}`);
  assert.match(textOf(result), expect);
  assert.deepEqual(apiCalls, [], `${name} reached the API`);
}

test("schedule_campaign with no date and no sendNow sends nothing", async () => {
  await refused("schedule_campaign", { campaignId: "c1" }, /Nothing was sent.*sendNow: true/);
  await refused("schedule_campaign", { campaignId: "c1", sendNow: false }, /Nothing was sent/);
  // Retargeting mustn't happen on a refused call either.
  await refused("schedule_campaign", { campaignId: "c1", audienceId: "a1" }, /Nothing was sent/);
});

test("schedule_campaign refuses a past date, a bad date and a date with no timezone", async () => {
  await refused("schedule_campaign", { campaignId: "c1", scheduleAt: "2020-01-01T09:00:00+11:00" }, /already passed/);
  await refused("schedule_campaign", { campaignId: "c1", scheduleAt: "next tuesday" }, /Nothing was sent/);
  await refused("schedule_campaign", { campaignId: "c1", scheduleAt: "2030-01-01T09:00:00" }, /no timezone/);
});

test("schedule_campaign refuses both a time and sendNow, and an audience with a segment", async () => {
  await refused("schedule_campaign", { campaignId: "c1", scheduleAt: tomorrow(), sendNow: true }, /not both/);
  await refused("schedule_campaign", { campaignId: "c1", sendNow: true, audienceId: "a1", segmentId: "s1" }, /not both/);
});

const crash = { status: 500, body: { success: false, error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred" } } };
const scheduleNow = () => client.callTool({ name: "schedule_campaign", arguments: { campaignId: "c1", sendNow: true } });

test("a crash after the send committed isn't reported as nothing sent", async () => {
  answers = { "POST /api/campaigns/c1/send": crash, "GET /api/campaigns/c1": { body: { success: true, data: { status: "sending" } } } };
  const text = textOf(await scheduleNow());
  answers = {};
  assert.doesNotMatch(text, /Nothing was sent/);
  assert.match(text, /now sending, so it went through. Don't send it again/);
});

test("a crash before it committed says it's still a draft", async () => {
  answers = { "POST /api/campaigns/c1/send": crash, "GET /api/campaigns/c1": { body: { success: true, data: { status: "draft" } } } };
  const text = textOf(await scheduleNow());
  answers = {};
  assert.match(text, /still a draft, so it hasn't gone out/);
});

test("when the status can't be read either, it says it may have gone", async () => {
  const down = { status: 500, body: { success: false, error: { code: "INTERNAL_ERROR", message: "x" } } };
  answers = { "POST /api/campaigns/c1/send": crash, "GET /api/campaigns/c1": down };
  const text = textOf(await scheduleNow());
  answers = {};
  assert.match(text, /may have gone out. Don't send it again/);
  assert.doesNotMatch(text, /Nothing was sent/);
});

test("resume_campaign takes a campaign id and nothing else, and pause_campaign too", async () => {
  await refused("resume_campaign", { campaignId: "c1", sendNow: true }, /sendNow/);
  await refused("resume_campaign", { campaignId: "c1", audienceId: "a1" }, /audienceId/);
  await refused("resume_campaign", {}, /campaignId/);
  await refused("pause_campaign", { campaignId: "c1", force: true }, /force/);
});

const resumeNow = () => client.callTool({ name: "resume_campaign", arguments: { campaignId: "c1" } });

test("a refused resume is an error, and needs no status check", async () => {
  answers = { "POST /api/campaigns/c1/resume": { status: 409, body: { success: false, error: { code: "NOT_RESUMABLE", message: "This send can't be resumed" } } } };
  apiCalls = [];
  const result = await resumeNow();
  answers = {};
  assert.equal((result as { isError?: boolean }).isError, true);
  assert.deepEqual(apiCalls, ["POST /api/campaigns/c1/resume"]);
  assert.match(textOf(result), /NOT_RESUMABLE/);
});

test("a refused pause is an error", async () => {
  answers = { "POST /api/campaigns/c1/pause": { status: 400, body: { success: false, error: { code: "INVALID_STATUS", message: "This campaign is sent" } } } };
  const result = await client.callTool({ name: "pause_campaign", arguments: { campaignId: "c1" } });
  answers = {};
  assert.equal((result as { isError?: boolean }).isError, true);
});

test("a crash during a resume reads the status rather than guessing", async () => {
  answers = { "POST /api/campaigns/c1/resume": crash, "GET /api/campaigns/c1": { body: { success: true, data: { status: "sending" } } } };
  const sent = textOf(await resumeNow());
  answers = { "POST /api/campaigns/c1/resume": crash, "GET /api/campaigns/c1": { body: { success: true, data: { status: "paused" } } } };
  const held = textOf(await resumeNow());
  answers = {};
  assert.match(sent, /now sending, so it went through. Don't resume it again/);
  assert.match(held, /still paused, so nothing more has gone out/);
});

test("a coded refusal needs no status check", async () => {
  answers = { "POST /api/campaigns/c1/send": { status: 400, body: { success: false, error: { code: "NO_CONTENT", message: "Campaign must have content before sending" } } } };
  apiCalls = [];
  const text = textOf(await scheduleNow());
  answers = {};
  assert.deepEqual(apiCalls, ["POST /api/campaigns/c1/send"]);
  assert.match(text, /NO_CONTENT/);
});

test("schedule_campaign passes a future time through, and sendNow only when it's true", async () => {
  apiCalls = [];
  await client.callTool({ name: "schedule_campaign", arguments: { campaignId: "c1", scheduleAt: tomorrow() } });
  assert.deepEqual(apiCalls, ["POST /api/campaigns/c1/send"]);
  apiCalls = [];
  await client.callTool({ name: "schedule_campaign", arguments: { campaignId: "c1", sendNow: true } });
  assert.deepEqual(apiCalls, ["POST /api/campaigns/c1/send"]);
});

test("create_campaign needs exactly one of templateId or html", async () => {
  const base = { name: "n", subject: "s", fromName: "f", fromEmail: "a@example.test" };
  await refused("create_campaign", base, /exactly one of templateId or html/);
  await refused("create_campaign", { ...base, templateId: "t1", html: "<p>x</p>" }, /exactly one of templateId or html/);
  await refused("update_campaign", { campaignId: "c1", templateId: "t1", html: "<p>x</p>" }, /not both/);
});

test("a plan refusal on the AI tools points at doing it without them", async () => {
  const before = api.listeners("request")[0] as (...a: unknown[]) => void;
  api.removeAllListeners("request");
  api.on("request", (req, res) => {
    req.resume();
    req.on("end", () => {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ success: false, error: { code: "PLAN_FEATURE_UNAVAILABLE", message: "AI email writer is available on the Starter plan and above." } }));
    });
  });
  try {
    const design = await client.callTool({
      name: "design_email_template",
      arguments: { type: "newsletter", style: "modern", description: "A monthly newsletter for a bakery" },
    });
    assert.match(textOf(design), /design the email yourself/);
    assert.match(textOf(design), /save_template/);
    const review = await client.callTool({ name: "pre_send_review", arguments: { subject: "s", html: "<p>x</p>" } });
    assert.match(textOf(review), /get_ship_readiness/);
  } finally {
    api.removeAllListeners("request");
    api.on("request", before);
  }
});
