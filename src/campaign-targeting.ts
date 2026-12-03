/**
 * Recipient-targeting translation for campaign tools.
 *
 * MCP-facing vocabulary ("audiences") → Send16 API recipient fields
 * (recipientType + recipientListIds/...). Kept as a pure module so the
 * mapping can be unit-tested without booting the MCP server — index.ts pulls
 * in the SDK and HTTP machinery, and this exact seam (MCP field names vs API
 * schema names) has now produced two silent-no-op bugs:
 *
 *   1. `previewText`/`html` sent as-is → stripped by the route's zod schema
 *      (fixed in a207dc4 by mapping to `preheader`/`content`).
 *   2. update_campaign exposed no recipient fields at all, so re-targeting a
 *      draft via MCP was impossible even though the PATCH route accepts every
 *      recipient field (PRJ-848).
 *
 * The rule: everything returned here MUST be a key updateCampaignSchema
 * (packages/shared/src/validation/index.ts) actually accepts.
 */

export type SendTiming =
  | { ok: true; scheduledAt?: string }
  | { ok: false; code: string; message: string };

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))$/i;

/**
 * Date.parse takes far more than ISO-8601: "11/12/2026 09:00 +11:00" comes back
 * as November the 12th in US order, and February 31 rolls into March. A send
 * time that's wrong by a month is worse than a refusal.
 */
function parseIsoInstant(value: string): Date | null {
  const m = ISO_INSTANT.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = m.slice(1).map((n) => (n === undefined ? 0 : Number(n)));
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 14 || offsetMinute > 59) return null;
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? at : null;
}

/**
 * When a send goes out. It has to be said out loud: leaving both fields off
 * sends nothing, because "omit to send now" is how a dropped field became a
 * send to a whole list.
 */
export function resolveSendTiming(input: { scheduleAt?: string; sendNow?: boolean }, now: number = Date.now()): SendTiming {
  const { scheduleAt, sendNow } = input;
  if (scheduleAt !== undefined && sendNow === true) {
    return { ok: false, code: "CONFLICTING_TIMING", message: "Nothing was sent. Pass scheduleAt or sendNow: true, not both." };
  }
  if (scheduleAt === undefined) {
    if (sendNow === true) return { ok: true };
    return {
      ok: false,
      code: "SEND_TIME_REQUIRED",
      message: "Nothing was sent. Say when: scheduleAt with a future time, or sendNow: true to send straight away. Only use sendNow if the user has asked for it to go now.",
    };
  }
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(scheduleAt.trim())) {
    return {
      ok: false,
      code: "SCHEDULE_NEEDS_TIMEZONE",
      message: `Nothing was sent. "${scheduleAt}" has no timezone, so it could mean several times. Use ISO-8601 with an offset, e.g. 2026-11-03T09:00:00+11:00.`,
    };
  }
  const at = parseIsoInstant(scheduleAt.trim());
  if (!at) {
    return { ok: false, code: "INVALID_SCHEDULE", message: `Nothing was sent. "${scheduleAt}" isn't a date. Use ISO-8601, e.g. 2026-11-03T09:00:00+11:00.` };
  }
  if (at.getTime() <= now) {
    return { ok: false, code: "SCHEDULE_IN_PAST", message: `Nothing was sent. ${scheduleAt} has already passed. Pick a time in the future.` };
  }
  return { ok: true, scheduledAt: at.toISOString() };
}

/**
 * One audience or one segment, and a topic on top of either. Both of the first
 * two used to mean the segment was silently dropped.
 *
 * A topic on its own narrows the recipients already on the draft. Going to "all"
 * here sent a confirmed 200 to the whole workspace.
 */
export function buildSendTarget(input: { audienceId?: string; segmentId?: string; topicId?: string }): TargetingResult {
  const { audienceId, segmentId, topicId } = input;
  for (const [name, value] of Object.entries({ audienceId, segmentId, topicId })) {
    if (value !== undefined && !value.trim()) {
      return { ok: false, error: `Nothing was sent. ${name} is empty. Pass a real id, or leave it out.` };
    }
  }
  if (audienceId && segmentId) {
    return { ok: false, error: "Nothing was sent. Pass audienceId or segmentId, not both." };
  }
  const patch: Record<string, unknown> = {};
  if (audienceId) {
    patch.recipientType = "lists";
    patch.recipientListIds = [audienceId];
  } else if (segmentId) {
    patch.recipientType = "segment";
    patch.recipientSegmentId = segmentId;
  }
  if (topicId) patch.topicId = topicId;
  return { ok: true, patch };
}

/**
 * A refusal comes with a code of its own, and nothing happened. A dropped
 * connection or a crash could have come after the send committed, so all that's
 * known is that the answer didn't arrive.
 */
export function sendOutcomeUnknown(error: { code?: string } | undefined): boolean {
  return !error?.code || error.code === "NETWORK_ERROR" || error.code === "INTERNAL_ERROR";
}

/** What to tell the agent then, from the status the campaign now has. */
export function unknownSendMessage(status: string | undefined): string {
  if (status === "draft") return "The send call failed, and the campaign is still a draft, so it hasn't gone out. It's safe to try again.";
  if (status) return `The send call failed part way, but the campaign is now ${status}, so it went through. Don't send it again. Check it with get_campaign_stats, and pause_campaign stops what's left if it needs stopping.`;
  return "The send call failed, and the campaign's status couldn't be read, so it may have gone out. Don't send it again until get_campaign_stats shows where it got to.";
}

/** The same for resume_campaign, which also starts sending. */
export function unknownResumeMessage(status: string | undefined): string {
  if (status === "paused") return "The resume call failed, and the campaign is still paused, so nothing more has gone out. It's safe to try again.";
  if (status) return `The resume call failed part way, but the campaign is now ${status}, so it went through. Don't resume it again. Check it with get_campaign_stats, and pause_campaign stops what's left if it needs stopping.`;
  return "The resume call failed, and the campaign's status couldn't be read, so it may be sending. Check get_campaign_stats before trying again.";
}

/** The recipient fields of a draft, as PATCH takes them back. */
export function recipientSnapshot(row: Record<string, unknown>): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const key of ["recipientType", "recipientTagIds", "recipientContactIds", "recipientListIds", "topicId"]) {
    if (row[key] !== undefined) snapshot[key] = row[key];
  }
  // PATCH takes an id or nothing here. With no segment on the draft, recipientType already rules it out.
  if (typeof row.recipientSegmentId === "string") snapshot.recipientSegmentId = row.recipientSegmentId;
  return snapshot;
}

export interface TargetingInput {
  /** Audience (list) IDs — Send16 lists. Sets recipientType 'lists'. */
  audienceIds?: string[];
  /** Segment ID. Sets recipientType 'segment'. */
  segmentId?: string;
  /** Explicit contact IDs. Sets recipientType 'contacts'. */
  contactIds?: string[];
  /** Tag IDs. Sets recipientType 'tags'. */
  tagIds?: string[];
  /** Target every subscribed contact in the workspace. */
  sendToAll?: boolean;
}

export type TargetingResult =
  | { ok: true; patch: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Translate MCP targeting params into a campaign PATCH body.
 *
 * Exactly one targeting mode may be supplied. Zero is fine (returns an empty
 * patch — caller merges it into whatever else it is updating). More than one
 * is an error rather than a precedence rule: an agent that passes both
 * audienceIds and segmentId has a wrong mental model, and silently picking
 * one for it is how mis-sends happen.
 *
 * An empty target is an error too. A draft's default is every subscribed
 * contact, so audienceIds: [] has to fail, not fall through to everyone.
 */
export function buildRecipientPatch(input: TargetingInput): TargetingResult {
  const empty = [
    ...(["audienceIds", "contactIds", "tagIds"] as const).filter((k) => Array.isArray(input[k]) && input[k]!.length === 0),
    ...(input.segmentId !== undefined && !input.segmentId.trim() ? ["segmentId"] : []),
  ];
  if (empty.length > 0) {
    return { ok: false, error: `${empty.join(" and ")} ${empty.length === 1 ? "is" : "are"} empty, so nothing was changed. Pass real ids, or leave ${empty.length === 1 ? "it" : "them"} out.` };
  }

  const modes: Array<{ name: string; given: boolean }> = [
    { name: "audienceIds", given: Array.isArray(input.audienceIds) && input.audienceIds.length > 0 },
    { name: "segmentId", given: typeof input.segmentId === "string" && input.segmentId.length > 0 },
    { name: "contactIds", given: Array.isArray(input.contactIds) && input.contactIds.length > 0 },
    { name: "tagIds", given: Array.isArray(input.tagIds) && input.tagIds.length > 0 },
    { name: "sendToAll", given: input.sendToAll === true },
  ];
  const given = modes.filter((m) => m.given);

  if (given.length === 0) return { ok: true, patch: {} };
  if (given.length > 1) {
    return {
      ok: false,
      error:
        `Provide exactly ONE targeting option (got ${given.map((m) => m.name).join(" + ")}). ` +
        `Use audienceIds (lists) OR segmentId OR contactIds OR tagIds OR sendToAll.`,
    };
  }

  switch (given[0].name) {
    case "audienceIds":
      return { ok: true, patch: { recipientType: "lists", recipientListIds: input.audienceIds } };
    case "segmentId":
      return { ok: true, patch: { recipientType: "segment", recipientSegmentId: input.segmentId } };
    case "contactIds":
      return { ok: true, patch: { recipientType: "contacts", recipientContactIds: input.contactIds } };
    case "tagIds":
      return { ok: true, patch: { recipientType: "tags", recipientTagIds: input.tagIds } };
    default:
      return { ok: true, patch: { recipientType: "all" } };
  }
}
