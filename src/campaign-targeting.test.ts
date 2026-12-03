/**
 * Contract test for the MCP → API recipient-field mapping (PRJ-848).
 *
 * Every key emitted by buildRecipientPatch must be one updateCampaignSchema
 * (packages/shared/src/validation/index.ts) accepts, or the PATCH route's zod
 * strips it and the call "succeeds" while changing nothing — the exact bug
 * class of a207dc4 (previewText/html) and PRJ-848 (no recipient fields).
 *
 * The schema keys are duplicated here deliberately: this package publishes to
 * npm standalone and cannot depend on @send16/shared, so the ALLOWED set below
 * is the contract snapshot. If the API schema renames a recipient field, this
 * file is the list to update.
 *
 * Run: npx tsx src/campaign-targeting.test.ts
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { buildRecipientPatch, buildSendTarget, recipientSnapshot, resolveSendTiming } from "./campaign-targeting.js";

// Recipient-related keys accepted by updateCampaignSchema as of 2026-08-01.
const ALLOWED = new Set([
  "recipientType",
  "recipientListIds",
  "recipientSegmentId",
  "recipientContactIds",
  "recipientTagIds",
]);
const RECIPIENT_TYPES = new Set(["all", "tags", "segment", "contacts", "lists"]);

test("no targeting → empty patch (caller merges into other updates)", () => {
  const r = buildRecipientPatch({});
  assert.deepEqual(r, { ok: true, patch: {} });
});

test("audienceIds → lists targeting, preserving all IDs", () => {
  const r = buildRecipientPatch({ audienceIds: ["a", "b"] });
  assert.ok(r.ok);
  assert.deepEqual(r.patch, { recipientType: "lists", recipientListIds: ["a", "b"] });
});

test("segmentId → segment targeting", () => {
  const r = buildRecipientPatch({ segmentId: "seg-1" });
  assert.ok(r.ok);
  assert.deepEqual(r.patch, { recipientType: "segment", recipientSegmentId: "seg-1" });
});

test("contactIds → contacts targeting", () => {
  const r = buildRecipientPatch({ contactIds: ["c1"] });
  assert.ok(r.ok);
  assert.deepEqual(r.patch, { recipientType: "contacts", recipientContactIds: ["c1"] });
});

test("tagIds → tags targeting", () => {
  const r = buildRecipientPatch({ tagIds: ["t1"] });
  assert.ok(r.ok);
  assert.deepEqual(r.patch, { recipientType: "tags", recipientTagIds: ["t1"] });
});

test("sendToAll → all targeting with no stray ID fields", () => {
  const r = buildRecipientPatch({ sendToAll: true });
  assert.ok(r.ok);
  assert.deepEqual(r.patch, { recipientType: "all" });
});

test("two targeting modes → explicit error naming both, never a silent pick", () => {
  const r = buildRecipientPatch({ audienceIds: ["a"], segmentId: "s" });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /audienceIds \+ segmentId/);
  }
});

test("false counts as not-given, not as a mode", () => {
  const r = buildRecipientPatch({ sendToAll: false, segmentId: "s" });
  assert.ok(r.ok);
  assert.deepEqual(r.patch, { recipientType: "segment", recipientSegmentId: "s" });
});

test("an empty target is an error, never everyone", () => {
  for (const input of [{ audienceIds: [] }, { contactIds: [] }, { tagIds: [] }, { segmentId: "" }, { segmentId: "  " }, { audienceIds: [], sendToAll: true }]) {
    const r = buildRecipientPatch(input);
    assert.equal(r.ok, false, JSON.stringify(input));
    if (!r.ok) assert.match(r.error, /empty/);
  }
});

test("a topic alone narrows a draft: it never widens it to the workspace", () => {
  const r = buildSendTarget({ topicId: "t" });
  assert.ok(r.ok);
  assert.deepEqual(r.patch, { topicId: "t" });
});

test("a topic on top of an audience or segment keeps both", () => {
  const lists = buildSendTarget({ audienceId: "a", topicId: "t" });
  assert.ok(lists.ok);
  assert.deepEqual(lists.patch, { recipientType: "lists", recipientListIds: ["a"], topicId: "t" });
  const segment = buildSendTarget({ segmentId: "s", topicId: "t" });
  assert.ok(segment.ok);
  assert.deepEqual(segment.patch, { recipientType: "segment", recipientSegmentId: "s", topicId: "t" });
});

test("empty ids on a send are refused, never a send to the draft's list or everyone", () => {
  for (const input of [{ audienceId: "" }, { segmentId: "" }, { topicId: "" }, { audienceId: "  ", topicId: "t" }]) {
    assert.equal(buildSendTarget(input).ok, false, JSON.stringify(input));
  }
});

test("the snapshot is what PATCH takes back, with no null segment in it", () => {
  const snapshot = recipientSnapshot({
    id: "c", name: "n", content: {}, recipientType: "lists", recipientListIds: ["a"], recipientTagIds: [], recipientContactIds: [], recipientSegmentId: null, topicId: null,
  });
  assert.deepEqual(snapshot, { recipientType: "lists", recipientTagIds: [], recipientContactIds: [], recipientListIds: ["a"], topicId: null });
  assert.equal(recipientSnapshot({ recipientType: "segment", recipientSegmentId: "s" }).recipientSegmentId, "s");
});

const NOW = Date.parse("2026-11-01T00:00:00Z");

test("a full ISO-8601 time with a timezone is taken", () => {
  for (const [input, expected] of [
    ["2026-11-03T09:00:00+11:00", "2026-11-02T22:00:00.000Z"],
    ["2026-11-03T09:00+11:00", "2026-11-02T22:00:00.000Z"],
    ["2026-11-03T09:00:00.250Z", "2026-11-03T09:00:00.250Z"],
    ["2028-02-29T09:00:00Z", "2028-02-29T09:00:00.000Z"],
  ] as const) {
    assert.deepEqual(resolveSendTiming({ scheduleAt: input }, NOW), { ok: true, scheduledAt: expected }, input);
  }
});

test("anything else is refused, not guessed at", () => {
  for (const input of [
    "11/12/2026 09:00 +11:00",
    "Nov 12 2026 09:00 +11:00",
    "2026-02-31T09:00:00+11:00",
    "2027-02-29T09:00:00Z",
    "2026-13-01T09:00:00Z",
    "2026-11-03T25:00:00Z",
    "2026-11-03T09:61:00Z",
    "2026-11-03 09:00:00 +11:00",
    "2026-11-03T09:00:00+99:00",
    "x 2026-11-03T09:00:00Z",
  ]) {
    const r = resolveSendTiming({ scheduleAt: input }, NOW);
    assert.equal(r.ok, false, input);
    if (!r.ok) assert.equal(r.code, "INVALID_SCHEDULE", input);
  }
});

test("no timezone still gets its own message", () => {
  const r = resolveSendTiming({ scheduleAt: "2026-11-03T09:00:00" }, NOW);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "SCHEDULE_NEEDS_TIMEZONE");
});

// The contract test — catches the next field the API would silently strip.
test("every emitted key is one updateCampaignSchema accepts", () => {
  const inputs = [
    { audienceIds: ["a"] },
    { segmentId: "s" },
    { contactIds: ["c"] },
    { tagIds: ["t"] },
    { sendToAll: true },
  ];
  for (const input of inputs) {
    const r = buildRecipientPatch(input);
    assert.ok(r.ok, `unexpected error for ${JSON.stringify(input)}`);
    for (const key of Object.keys(r.patch)) {
      assert.ok(
        ALLOWED.has(key),
        `buildRecipientPatch emitted '${key}', which updateCampaignSchema does not accept — the API will strip it and the update silently no-ops`,
      );
    }
    const rt = (r.patch as Record<string, unknown>).recipientType;
    assert.ok(RECIPIENT_TYPES.has(rt as string), `invalid recipientType '${rt}'`);
  }
});
