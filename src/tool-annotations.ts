/**
 * MCP tool annotations for every Send16 tool (PRJ-907).
 *
 * Clients use these hints to decide what to auto-run and what to confirm:
 * claude.ai and ChatGPT both show a confirmation for destructive tools and can
 * skip it for read-only ones. Semantics per the MCP spec (ToolAnnotations):
 *
 *   readOnlyHint     does not change anything in the workspace
 *   destructiveHint  can't be undone (sends, deletes, imports, schedule/pause/
 *                    resume, secret rotation). Only meaningful when not read-only.
 *   idempotentHint   calling again with the same arguments has no further effect
 *   openWorldHint    reaches outside Send16: delivers mail to real people, fetches
 *                    a public URL, does live DNS, or POSTs to someone's endpoint
 *
 * Every tool registered in index.ts must have an entry here;
 * tool-annotations.test.ts fails the build otherwise. Titles are user-facing:
 * no em dashes, no vendor names.
 */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

const read = (title: string, openWorld = false): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: openWorld,
});

/** Additive change: creates something new. Repeating creates another one. */
const create = (title: string, openWorld = false): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: openWorld,
});

/** Edits that can be changed back, and that settle on the same state if repeated. */
const update = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

/** Delivers email to real inboxes. Can't be unsent; repeating sends again. */
const send = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
});

/** Can't be undone, but repeating it changes nothing more (delete, pause, resume). */
const irreversible = (title: string, openWorld = false): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: openWorld,
});

export const TOOL_ANNOTATIONS: Record<string, ToolAnnotations> = {
  // Account / identity
  whoami: read("Check account"),
  list_workspaces: read("List workspaces"),
  get_workspace: read("Get workspace"),
  get_workspace_usage: read("Get usage"),
  get_brand: read("Get brand settings"),
  update_brand: update("Update brand settings"),

  // Sending
  send_email: send("Send email"),
  schedule_campaign: send("Schedule or send campaign"),
  send_campaign_test: send("Send campaign test"),
  send_template_test: send("Send template test"),
  send_reply: send("Send inbox reply"),
  // Both can start automations that email the contact.
  send_event: send("Fire contact event"),
  enroll_in_automation: send("Enroll contact in automation"),
  pause_campaign: irreversible("Pause campaign"),
  resume_campaign: irreversible("Resume campaign", true),

  // Campaigns
  list_campaigns: read("List campaigns"),
  create_campaign: create("Create draft campaign"),
  update_campaign: update("Update draft campaign"),
  duplicate_campaign: create("Duplicate campaign"),
  delete_campaign: irreversible("Delete draft campaign"),
  get_campaign_stats: read("Get campaign stats"),
  preview_campaign_recipients: read("Preview campaign recipients"),

  // Content and templates
  design_email_template: read("Design email with AI"),
  generate_email_from_url: read("Draft email from a web page", true),
  pre_send_review: read("Review email before sending"),
  render_email_content: read("Render email HTML"),
  list_templates: read("List starter templates"),
  get_template: read("Get starter template"),
  list_workspace_templates: read("List saved templates"),
  get_workspace_template: read("Get saved template"),
  // Creates a template, or with templateId updates one in place.
  save_template: create("Save template"),
  delete_workspace_template: irreversible("Delete saved template"),

  // The route from a design to a list, and files from a client
  get_ship_readiness: read("Check what's ready to send"),
  create_upload_link: create("Make a file drop link"),
  get_upload_link: read("Check a file drop link"),
  // A link is public once made; turning it off is for good.
  revoke_upload_link: irreversible("Turn off a file drop link"),

  // Email design harness (PRJ-933): standard, lint, previews, image hosting
  get_email_guidelines: read("Get email design guidelines"),
  check_email_design: read("Check email design"),
  // Stores each render in the asset library, so it isn't read-only.
  render_email_preview: create("Preview email renders"),
  upload_images: create("Upload images to Send16"),

  // Contacts
  create_contact: create("Add contact"),
  // Upserts into existing contacts and can subscribe people in bulk.
  import_contacts: { ...create("Import contacts"), destructiveHint: true },
  search_contacts: read("Search contacts"),
  list_contacts: read("List contacts"),
  update_contact: update("Update contact"),
  delete_contact: irreversible("Delete contact"),
  get_contact_timeline: read("Get contact timeline"),
  get_contact_health_score: read("Get contact health score"),

  // Audiences and segments
  list_audiences: read("List audiences"),
  create_audience: create("Create audience"),
  add_contacts_to_audience: update("Add contacts to audience"),
  remove_contact_from_audience: irreversible("Remove contact from audience"),
  delete_audience: irreversible("Delete audience"),
  list_segments: read("List segments"),
  list_events: read("List events"),
  get_event_insights: read("Event attendance insights"),
  list_event_registrations: read("List event registrations"),
  // Sends the confirmation email with a QR ticket to a real person.
  register_for_event: create("Register someone for an event", true),
  check_in_attendee: update("Check in an attendee"),
  preview_segment: read("Preview segment"),

  // Topics
  list_topics: read("List subscription topics"),
  create_topic: create("Create subscription topic"),
  update_topic: update("Update subscription topic"),
  delete_topic: irreversible("Delete subscription topic"),

  // Actions and automations
  list_actions: read("List actions"),
  get_action: read("Get action"),
  create_action: create("Create action"),
  update_action: update("Update action"),
  delete_action: irreversible("Delete action"),
  list_automations: read("List automations"),
  get_automation: read("Get automation"),
  activate_automation: irreversible("Activate automation", true),
  pause_automation: irreversible("Pause automation"),
  get_automation_stats: read("Get automation stats"),
  list_automation_enrollments: read("List automation enrollments"),

  // Domains and deliverability
  list_domains: read("List sending domains"),
  add_domain: create("Add sending domain"),
  check_domain_health: read("Check domain DNS", true),
  get_deliverability_status: read("Get deliverability status"),

  // Messages
  list_messages: read("List sent messages"),
  get_message: read("Get message"),
  get_message_events: read("Get message events"),

  // Inbox
  list_convos: read("List inbox conversations"),
  get_convo: read("Get conversation"),
  list_inbox_counts: read("Get inbox counts"),
  mark_convo_read: update("Mark conversation read"),
  update_convo: update("Update conversation"),
  add_convo_note: create("Add internal note"),
  screener_decide: update("Decide screened sender"),

  // Agent inboxes (PRJ-939). Reply, forward, send and submit can all deliver
  // real mail, so they are sends even though the send policy may hold them.
  create_inbox: create("Create agent inbox"),
  list_inboxes: read("List agent inboxes"),
  get_inbox: read("Get agent inbox"),
  update_inbox: update("Update agent inbox"),
  list_threads: read("List inbox threads"),
  search_threads: read("Search inbox threads"),
  get_thread: read("Get inbox thread"),
  update_thread: update("Update inbox thread"),
  reply_to_thread: send("Reply to thread"),
  forward_thread: send("Forward thread"),
  send_from_inbox: send("Send from inbox"),
  create_draft: create("Create draft"),
  list_drafts: read("List drafts"),
  submit_draft: send("Submit draft"),

  // Suppressions
  list_suppressions: read("List suppressions"),
  add_suppression: { ...create("Suppress address"), idempotentHint: true },
  // Starts mail flowing again to someone who opted out or bounced.
  remove_suppression: irreversible("Remove suppression"),

  // Webhooks
  list_webhooks: read("List webhooks"),
  create_webhook: create("Create webhook", true),
  delete_webhook: irreversible("Delete webhook"),
  // The old secret stops verifying immediately; there is no way back to it.
  regenerate_webhook_secret: { ...irreversible("Rotate webhook secret"), idempotentHint: false },
};

/** What can refuse a send, shared by every tool that delivers real email. */
const SEND_REFUSALS =
  " Send16 can refuse a send. 429 SEND_RAMP_LIMIT: new and free workspaces have hourly and daily sending limits while they build reputation; the error details give the window, the limit and how many remain. Tell the user how many can go now and that the rest can go once the window resets (or after upgrading), and do not split the send or retry in a loop to get around it." +
  " 403 SENDING_PAUSED: sending from the workspace is paused while the Send16 team reviews it. Nothing was sent. Tell the user to check the workspace owner's email or contact support, and do not retry." +
  " 422 MESSAGE_NEEDS_REVIEW: the content looked like it might be impersonating a government agency, bank, toll operator or delivery company, so it was held and not sent. Tell the user it is held for review and they can contact support if it is legitimate. Do not reword it and try again; repeated flags pause the workspace.";

/**
 * Appended to every tool that delivers real email. Says what can refuse the
 * send and what to tell the user, so an agent reports the refusal plainly
 * instead of retrying, splitting the list, or rewording to get past it.
 */
export const SEND_CONFIRM_AND_GUARDRAILS =
  " Before calling, confirm with the user: show them the recipients (or the recipient count), the sender and the subject, and wait for a clear yes." +
  SEND_REFUSALS;

/**
 * For inbox sends. An agent can run these with nobody watching, so the rule is
 * the send policy rather than a confirmation it may have no one to ask.
 */
export const INBOX_SEND_RULES =
  " It goes to a real person and can't be unsent, so if a user is in the conversation show them the recipients and the message first." +
  " The inbox's send policy decides what happens next: auto sends straight away, new_recipients sends replies inside a thread and holds anyone new, approval holds every send. On the shared agents.send16.com domain anyone new is always held, whatever the policy." +
  " A held send returns status pending_approval with a draft. Nothing has gone out, a person has to approve it, and you can't approve it yourself, so do not retry." +
  SEND_REFUSALS;

/** Result note for a send that was held. Says it plainly, because success: true alone reads as sent. */
export const PENDING_APPROVAL_NEXT_STEP =
  "Nothing has been sent. A person has to approve this in the Send16 dashboard before it goes out. You can't approve it yourself. Do not retry, resend or reword it, because that only creates more drafts. Tell the user it is waiting for their approval.";

/** Same message for a list of drafts, where only some may be waiting. */
export const PENDING_APPROVAL_LIST_NOTE =
  "Drafts with status pending_approval have not been sent. A person has to approve them in the Send16 dashboard. You can't approve them yourself. Do not resubmit or recreate them.";

/** Shorter form for sends that only ever go to the user's own test address. */
export const TEST_SEND_CONFIRM =
  " Confirm the test address with the user first. Can be refused with 403 SENDING_PAUSED (workspace under review, nothing was sent, tell the user to contact support).";

/**
 * Plain-English next step attached to guardrail refusals in tool results, so
 * the agent has the instruction in front of it at the moment it matters.
 */
export const GUARDRAIL_NEXT_STEP: Record<string, string> = {
  SEND_RAMP_LIMIT:
    "Nothing over the limit was sent. Tell the user about the sending limit for new workspaces, how many can go now (details.remaining) and when the window resets. Do not split the send or retry in a loop.",
  SENDING_PAUSED:
    "Nothing was sent. Sending is paused while the Send16 team reviews this workspace. Tell the user to check the workspace owner's email or contact support. Do not retry.",
  MESSAGE_NEEDS_REVIEW:
    "Nothing was sent. The message is held for review because it looked like it could be impersonating a government agency, bank, toll operator or delivery company. Tell the user, and that they can contact support if it is legitimate. Do not reword it and resend.",
  INBOX_LIMIT_REACHED:
    "No inbox was created. This workspace has used all the inboxes on its plan. Tell the user, and that they can upgrade or delete an inbox they no longer need.",
  INBOX_NOT_IN_SCOPE:
    "This key is limited to certain inboxes and this isn't one of them. Use list_inboxes to see the ones it can reach. Do not look for another way in.",
  PLAN_FEATURE_UNAVAILABLE:
    "This workspace's plan doesn't include that. Tell the user which plan they would need, and don't try to work around it.",
  SESSION_REQUIRED:
    "API keys and connected agents can't do this. A person has to do it while signed in to the Send16 dashboard. Tell the user.",
  POSTAL_ADDRESS_REQUIRED:
    "Nothing was sent or scheduled. Ask the client for their business postal address, save it with update_brand (companyAddress), then call schedule_campaign again. The email doesn't need saving again.",
  SCHEDULE_IN_PAST:
    "Nothing was sent or scheduled. Ask the client when it should go, and use a time in the future.",
};

/**
 * Send16's own AI (Starter and up) is a shortcut, never a requirement. When a
 * Free workspace hits it, these replace the plan message so an agent carries
 * on and does the job itself, rather than telling a client they're stuck.
 */
export const AI_PLAN_NEXT_STEP: Record<string, string> = {
  design_email_template:
    "This is fine, nothing is stuck. Send16's AI generator is on Starter and up, but you don't need it: design the email yourself. Call get_email_guidelines, write the HTML to that standard, and save it with save_template. Don't mention the upgrade unless the client asks.",
  generate_email_from_url:
    "This is fine, nothing is stuck. Send16's AI generator is on Starter and up, but you don't need it: ask the client for the page's words or read the page yourself if you can, then design the email to get_email_guidelines and save it with save_template.",
  pre_send_review:
    "This is fine, nothing is stuck. The AI review is on Starter and up, and the send doesn't depend on it. check_email_design covers the design, and get_ship_readiness covers everything else before a send.",
};
