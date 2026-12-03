/**
 * Every tool registered in index.ts must carry annotations (PRJ-907), and the
 * hints must say what the tool really does: clients skip confirmation for
 * read-only tools, so a send or delete marked read-only would run unasked.
 *
 * Tool names are read from the source rather than by booting createServer(),
 * because importing index.ts starts the server.
 *
 * Run: npx tsx src/tool-annotations.test.ts
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  TOOL_ANNOTATIONS,
  SEND_CONFIRM_AND_GUARDRAILS,
  TEST_SEND_CONFIRM,
  GUARDRAIL_NEXT_STEP,
  AI_PLAN_NEXT_STEP,
  INBOX_SEND_RULES,
  PENDING_APPROVAL_NEXT_STEP,
  PENDING_APPROVAL_LIST_NOTE,
} from "./tool-annotations.js";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "index.ts"), "utf8");
const registered = [...source.matchAll(/server\.tool\(\s*"([a-z_]+)"/g)].map((m) => m[1]);

test("index.ts registers tools (sanity check on the regex)", () => {
  assert.ok(registered.length >= 80, `found only ${registered.length} tools`);
  assert.equal(new Set(registered).size, registered.length, "duplicate tool name");
});

test("every registered tool has annotations", () => {
  const missing = registered.filter((n) => !TOOL_ANNOTATIONS[n]);
  assert.deepEqual(missing, []);
});

test("no annotations for tools that do not exist", () => {
  const known = new Set(registered);
  const stale = Object.keys(TOOL_ANNOTATIONS).filter((n) => !known.has(n));
  assert.deepEqual(stale, []);
});

test("every annotation sets all four hints and a title", () => {
  for (const [name, a] of Object.entries(TOOL_ANNOTATIONS)) {
    assert.ok(a.title && a.title.length > 0, `${name} title`);
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
      assert.equal(typeof a[k], "boolean", `${name}.${k}`);
    }
    if (a.readOnlyHint) assert.equal(a.destructiveHint, false, `${name} is read-only AND destructive`);
  }
});

test("sends, deletes, imports and campaign/automation state changes are destructive", () => {
  const mustBeDestructive = registered.filter(
    (n) =>
      n.startsWith("send_") ||
      n.startsWith("delete_") ||
      n.startsWith("remove_") ||
      n.startsWith("import_") ||
      ["schedule_campaign", "pause_campaign", "resume_campaign", "activate_automation", "pause_automation", "enroll_in_automation"].includes(n)
  );
  assert.ok(mustBeDestructive.length >= 20);
  for (const n of mustBeDestructive) {
    assert.equal(TOOL_ANNOTATIONS[n].readOnlyHint, false, `${n} readOnly`);
    assert.equal(TOOL_ANNOTATIONS[n].destructiveHint, true, `${n} destructive`);
  }
});

test("list_/get_/search_/preview_ tools are read-only", () => {
  for (const n of registered.filter((n) => /^(list|get|search|preview)_/.test(n))) {
    assert.equal(TOOL_ANNOTATIONS[n].readOnlyHint, true, n);
  }
});

test("every send tool's description asks the agent to confirm first", () => {
  for (const n of ["send_email", "schedule_campaign", "resume_campaign"]) {
    const block = source.slice(source.indexOf(`"${n}",`), source.indexOf(`"${n}",`) + 4000);
    assert.ok(block.includes("SEND_CONFIRM_AND_GUARDRAILS"), `${n} lacks guardrail text`);
  }
  for (const n of ["send_campaign_test", "send_template_test"]) {
    const block = source.slice(source.indexOf(`"${n}",`), source.indexOf(`"${n}",`) + 1500);
    assert.ok(block.includes("TEST_SEND_CONFIRM"), `${n} lacks confirm text`);
  }
  for (const code of ["SEND_RAMP_LIMIT", "SENDING_PAUSED", "MESSAGE_NEEDS_REVIEW"]) {
    assert.ok(SEND_CONFIRM_AND_GUARDRAILS.includes(code), code);
    assert.ok(GUARDRAIL_NEXT_STEP[code], `next_step for ${code}`);
  }
});

const INBOX_SENDS = ["reply_to_thread", "forward_thread", "send_from_inbox", "submit_draft"];

test("every tool that can deliver inbox mail is marked as a send and carries the rules", () => {
  for (const n of INBOX_SENDS) {
    assert.equal(TOOL_ANNOTATIONS[n].destructiveHint, true, `${n} destructive`);
    assert.equal(TOOL_ANNOTATIONS[n].openWorldHint, true, `${n} open world`);
    const block = source.slice(source.indexOf(`"${n}",`), source.indexOf(`"${n}",`) + 400);
    assert.ok(block.includes("INBOX_SEND_RULES"), `${n} lacks the send rules`);
  }
  for (const code of ["SEND_RAMP_LIMIT", "SENDING_PAUSED", "MESSAGE_NEEDS_REVIEW", "pending_approval"]) {
    assert.ok(INBOX_SEND_RULES.includes(code), code);
  }
});

test("agents can't approve: no approve or reject tool, and update_inbox can't set the policy", () => {
  for (const n of registered) assert.ok(!/approve|reject/.test(n), n);
  const update = source.slice(source.indexOf(`"update_inbox",`), source.indexOf(`"list_threads",`));
  assert.ok(!/send_policy:/.test(update), "update_inbox exposes send_policy");
  const create = source.slice(source.indexOf(`"create_inbox",`), source.indexOf(`"list_inboxes",`));
  assert.ok(!/"auto"/.test(create), "create_inbox lets an agent pick auto");
});

test("the shared domain holds new recipients, so no tool promises a refusal", () => {
  assert.ok(!source.includes("SHARED_DOMAIN_NEW_RECIPIENT"));
  assert.ok(!INBOX_SEND_RULES.includes("SHARED_DOMAIN_NEW_RECIPIENT"));
  assert.match(INBOX_SEND_RULES, /anyone new is always held/);
});

test("the published tool count matches what is registered", () => {
  const count = registered.length;
  const pkg = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));
  assert.ok(pkg.description.includes(`${count} tools`), "package.json description");
  assert.ok(readFileSync(join(here, "../README.md"), "utf8").includes(`${count} tools`), "README");
  const marketing = join(here, "../../../marketing-site/src/lib/mcp.ts");
  if (existsSync(marketing)) {
    assert.ok(readFileSync(marketing, "utf8").includes(`MCP_TOOL_COUNT = ${count}`), "marketing-site/src/lib/mcp.ts");
  }
});

test("agent-facing text has no em dashes or vendor names", () => {
  const strings = [
    SEND_CONFIRM_AND_GUARDRAILS,
    TEST_SEND_CONFIRM,
    INBOX_SEND_RULES,
    PENDING_APPROVAL_NEXT_STEP,
    PENDING_APPROVAL_LIST_NOTE,
    ...Object.values(GUARDRAIL_NEXT_STEP),
    ...Object.values(AI_PLAN_NEXT_STEP),
    ...Object.values(TOOL_ANNOTATIONS).map((a) => a.title ?? ""),
  ];
  for (const s of strings) {
    assert.ok(!/[—–]/.test(s), `dash in: ${s.slice(0, 60)}`);
    assert.ok(!/\b(Resend|SES|Amazon|AWS|Postal|Mailchimp|Klaviyo)\b/.test(s), `vendor in: ${s.slice(0, 60)}`);
  }
});
