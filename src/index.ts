#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AsyncLocalStorage } from "node:async_hooks";

// Per-request API key for hosted (HTTP) mode. Each incoming request carries the
// caller's own `Authorization: Bearer sk_live_...`; we stash it here for the
// duration of that request so every tool's apiRequest() uses the connecting
// user's key — making one hosted process safely multi-tenant. Stdio mode leaves
// this empty and falls back to the SEND16_API_KEY env var.
const requestApiKey = new AsyncLocalStorage<string>();

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const API_URL = process.env.SEND16_API_URL || "https://api.send16.com";
const API_KEY = process.env.SEND16_API_KEY || "";

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

async function apiRequest<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  apiKeyOverride?: string
): Promise<ApiResponse<T>> {
  const key = apiKeyOverride || requestApiKey.getStore() || API_KEY;
  if (!key) {
    return {
      success: false,
      error: {
        code: "NO_API_KEY",
        message:
          "No API key provided. Set SEND16_API_KEY environment variable or pass apiKey parameter.",
      },
    };
  }

  const url = `${API_URL}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };

  const opts: RequestInit = { method, headers };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }

  try {
    const res = await fetch(url, opts);
    const json = (await res.json()) as ApiResponse<T>;
    return json;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: { code: "NETWORK_ERROR", message: `Request failed: ${message}` },
    };
  }
}

function formatResponse(result: ApiResponse): string {
  if (!result.success) {
    return JSON.stringify(
      {
        error: true,
        code: result.error?.code,
        message: result.error?.message,
      },
      null,
      2
    );
  }

  const output: Record<string, unknown> = { success: true };
  if (result.data !== undefined) output.data = result.data;
  if (result.pagination) output.pagination = result.pagination;
  return JSON.stringify(output, null, 2);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

// A fresh server per call — HTTP (hosted) mode creates one per MCP session so
// concurrent clients never share transport/session state. All tools are
// stateless w.r.t. the caller (the API key is supplied per-request via
// requestApiKey / AsyncLocalStorage), so every instance is identical.
function createServer() {
  const server = new McpServer({
    name: "send16",
    version: "0.5.8",
  });

// ═══════════════════════════════════════════════════════════════════════════
// ACCOUNT / IDENTITY
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "whoami",
  "Verify the API key and return the authenticated workspace: name, plan, email quota (used/limit), and owner. Call this first to confirm the key works before sending. Pair with list_domains to see which `from` addresses are allowed.",
  {
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/workspace/current", undefined, apiKey);
    // Trim the response to the fields an agent actually needs to reason about
    // its account — the raw workspace row carries dozens of internal columns.
    if (result.success && result.data) {
      const w = result.data as Record<string, unknown>;
      const trimmed = {
        success: true,
        data: {
          id: w.id,
          name: w.name,
          plan: w.plan,
          authType: w.authType,
          emailsUsed: w.emailsUsed,
          emailsLimit: w.emailsLimit,
          owner: w.owner,
        },
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(trimmed, null, 2) }] };
    }
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// EMAIL TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "send_email",
  "Send a transactional email through Send16. Provide `html`, `text`, or both (text-only is fine for OTPs/receipts/alerts). `from_email` must belong to a domain that is verified in the workspace — call `whoami` for the account and `list_domains` to see which senders are allowed; a send from an unverified domain returns a clear error, not a silent failure. For a zero-setup first send, use from_email `onboarding@send16.com` — the sandbox sender delivers with no DNS, but only to your own account email.",
  {
    to: z
      .union([z.string().email(), z.array(z.string().email()).min(1).max(50)])
      .describe("Recipient email address or array of addresses (max 50)"),
    subject: z.string().max(255).describe("Email subject line"),
    html: z.string().optional().describe("HTML body content"),
    text: z.string().optional().describe("Plain text body content"),
    from_name: z
      .string()
      .max(255)
      .optional()
      .describe('Sender display name (e.g. "Acme Co")'),
    from_email: z
      .string()
      .email()
      .optional()
      .describe("Sender email address (must be from a verified domain)"),
    reply_to: z.string().email().optional().describe("Reply-to email address"),
    template: z
      .string()
      .optional()
      .describe("Transactional template slug to use instead of inline content"),
    variables: z
      .record(z.string(), z.any())
      .optional()
      .describe("Template variables for merge tags"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ to, subject, html, text, from_name, from_email, reply_to, template, variables, apiKey }) => {
    const body: Record<string, unknown> = { to, subject };
    if (html) body.html = html;
    if (text) body.text = text;
    if (from_name) body.from_name = from_name;
    if (from_email) body.from_email = from_email;
    if (reply_to) body.reply_to = reply_to;
    if (template) body.template = template;
    if (variables) body.variables = variables;

    const result = await apiRequest("POST", "/api/transactional/api/send", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "send_campaign_test",
  "Send a test email for an existing campaign to preview how it will look in recipients' inboxes.",
  {
    campaignId: z.string().describe("Campaign ID to send test for"),
    testEmail: z.string().email().describe("Email address to send the test to"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, testEmail, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/campaigns/${campaignId}/send-test`,
      { email: testEmail },
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "create_campaign",
  "Create a new email campaign in Send16. The campaign is created in draft status and can be edited before sending.",
  {
    name: z.string().min(1).max(255).describe("Campaign name (internal label)"),
    subject: z.string().min(1).max(255).describe("Email subject line"),
    fromName: z.string().max(255).describe("Sender display name"),
    fromEmail: z
      .string()
      .email()
      .describe("Sender email (must be from a verified domain)"),
    replyTo: z.string().email().optional().describe("Reply-to email address"),
    previewText: z
      .string()
      .max(255)
      .optional()
      .describe("Preview text shown in inbox alongside subject"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ name, subject, fromName, fromEmail, replyTo, previewText, apiKey }) => {
    const body: Record<string, unknown> = {
      name,
      subject,
      fromName,
      fromEmail,
    };
    if (replyTo) body.replyTo = replyTo;
    if (previewText) body.previewText = previewText;

    const result = await apiRequest("POST", "/api/campaigns", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "design_email_template",
  "Use AI to generate a complete email HTML template based on a description. Returns ready-to-use HTML that can be sent or used in campaigns.",
  {
    type: z
      .enum([
        "marketing",
        "transactional",
        "newsletter",
        "announcement",
        "welcome",
        "promotional",
      ])
      .describe("Type of email template to generate"),
    style: z
      .enum(["minimal", "modern", "bold", "elegant", "playful", "corporate"])
      .describe("Visual style/aesthetic for the template"),
    description: z
      .string()
      .min(10)
      .max(1000)
      .describe(
        "Detailed description of the email content and purpose (e.g. 'Welcome email for a SaaS product with feature highlights and CTA to start trial')"
      ),
    brandColor: z
      .string()
      .optional()
      .describe('Primary brand color as hex code (e.g. "#4F46E5")'),
    companyName: z
      .string()
      .optional()
      .describe("Company or brand name to include in the template"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ type, style, description, brandColor, companyName, apiKey }) => {
    const body: Record<string, unknown> = { type, style, description };
    // API field names: primaryColor / brandName (AI Builder plan feature).
    if (brandColor) body.primaryColor = brandColor;
    if (companyName) body.brandName = companyName;

    const result = await apiRequest(
      "POST",
      "/api/ai/generate-template",
      body,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "list_campaigns",
  "List email campaigns with optional status filtering and pagination.",
  {
    status: z
      .enum(["draft", "scheduled", "sending", "sent", "paused"])
      .optional()
      .describe("Filter campaigns by status"),
    page: z.number().int().min(1).optional().default(1).describe("Page number"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe("Results per page (max 100)"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ status, page, pageSize, apiKey }) => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));

    const result = await apiRequest(
      "GET",
      `/api/campaigns?${params.toString()}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// CONTACT TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "create_contact",
  "Add a new contact to your Send16 audience. Contacts are automatically subscribed to receive emails.",
  {
    email: z.string().email().describe("Contact email address"),
    firstName: z.string().max(255).optional().describe("Contact first name"),
    lastName: z.string().max(255).optional().describe("Contact last name"),
    tags: z
      .array(z.string())
      .optional()
      .describe("Tag names to assign to this contact"),
    customFields: z
      .record(z.string(), z.string())
      .optional()
      .describe("Custom field key-value pairs"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ email, firstName, lastName, tags, customFields, apiKey }) => {
    const body: Record<string, unknown> = { email };
    if (firstName) body.firstName = firstName;
    if (lastName) body.lastName = lastName;
    if (tags) body.tags = tags;
    if (customFields) body.customFields = customFields;

    const result = await apiRequest("POST", "/api/contacts", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "search_contacts",
  "Search contacts by email address or name. Returns matching contacts with their tags and subscription status.",
  {
    query: z
      .string()
      .min(1)
      .describe("Search query (matches against email, first name, last name)"),
    page: z.number().int().min(1).optional().default(1).describe("Page number"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe("Results per page (max 100)"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ query, page, pageSize, apiKey }) => {
    const params = new URLSearchParams();
    params.set("search", query);
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));

    const result = await apiRequest(
      "GET",
      `/api/contacts?${params.toString()}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "list_contacts",
  "List all contacts with optional filtering by subscription status and tag. Supports pagination.",
  {
    page: z.number().int().min(1).optional().default(1).describe("Page number"),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(20)
      .describe("Results per page (max 100)"),
    subscribed: z
      .enum(["true", "false"])
      .optional()
      .describe("Filter by subscription status"),
    tagId: z.string().optional().describe("Filter by tag ID"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ page, pageSize, subscribed, tagId, apiKey }) => {
    const params = new URLSearchParams();
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));
    if (subscribed) params.set("subscribed", subscribed);
    if (tagId) params.set("tagId", tagId);

    const result = await apiRequest(
      "GET",
      `/api/contacts?${params.toString()}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "import_contacts",
  "Bulk import contacts from CSV data. Each row should have at minimum an email column. Tags can be applied to all imported contacts.",
  {
    csvData: z
      .string()
      .describe(
        'CSV string with headers. Required column: "email". Optional: "firstName", "lastName", "tags" (comma-separated within quotes)'
      ),
    tags: z
      .array(z.string())
      .optional()
      .describe("Tag names to apply to all imported contacts"),
    updateExisting: z
      .boolean()
      .optional()
      .default(false)
      .describe("Whether to update contacts that already exist"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ csvData, tags, updateExisting, apiKey }) => {
    // Parse CSV into contacts array
    const lines = csvData.trim().split("\n");
    if (lines.length < 2) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                error: true,
                code: "INVALID_CSV",
                message:
                  "CSV must have a header row and at least one data row.",
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const headers = lines[0].split(",").map((h) => h.trim().toLowerCase().replace(/"/g, ""));
    const emailIdx = headers.indexOf("email");
    if (emailIdx === -1) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                error: true,
                code: "MISSING_EMAIL_COLUMN",
                message: 'CSV must contain an "email" column.',
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const firstNameIdx = headers.indexOf("firstname");
    const lastNameIdx = headers.indexOf("lastname");

    const contacts: Array<{
      email: string;
      firstName?: string;
      lastName?: string;
    }> = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(",").map((c) => c.trim().replace(/"/g, ""));
      const email = cols[emailIdx];
      if (!email) continue;

      const contact: { email: string; firstName?: string; lastName?: string } = { email };
      if (firstNameIdx !== -1 && cols[firstNameIdx]) contact.firstName = cols[firstNameIdx];
      if (lastNameIdx !== -1 && cols[lastNameIdx]) contact.lastName = cols[lastNameIdx];
      contacts.push(contact);
    }

    const body: Record<string, unknown> = {
      contacts,
      updateExisting,
    };
    if (tags) body.tags = tags;

    const result = await apiRequest("POST", "/api/contacts/import", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// DOMAIN TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_domains",
  "List all sending domains configured in your Send16 workspace, including their verification status and DNS records.",
  {
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/domains", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "check_domain_health",
  "Check the DNS health of a specific domain, including DKIM, SPF, DMARC, and MX record verification status. Triggers a fresh DNS lookup.",
  {
    domainId: z.string().describe("Domain ID to check health for"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ domainId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/domains/${domainId}/verify`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// ANALYTICS TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "get_campaign_stats",
  "Get detailed performance statistics for a specific campaign including open rate, click rate, bounce rate, and delivery metrics.",
  {
    campaignId: z.string().describe("Campaign ID to get stats for"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/campaigns/${campaignId}`,
      undefined,
      apiKey
    );

    // Reshape to focus on stats if the campaign was found
    if (result.success && result.data) {
      const campaign = result.data as Record<string, unknown>;
      const stats = campaign.stats as Record<string, number> | undefined;
      const reshaped = {
        success: true,
        data: {
          campaignId: campaign.id,
          name: campaign.name,
          status: campaign.status,
          subject: campaign.subject,
          sentAt: campaign.sentAt,
          stats: stats || {
            total: campaign.statsTotal,
            sent: campaign.statsSent,
            delivered: campaign.statsDelivered,
            opened: campaign.statsOpened,
            clicked: campaign.statsClicked,
            bounced: campaign.statsBounced,
            complained: campaign.statsComplained,
            unsubscribed: campaign.statsUnsubscribed,
          },
          rates: (() => {
            const s = stats || {
              sent: (campaign.statsSent as number) || 0,
              delivered: (campaign.statsDelivered as number) || 0,
              opened: (campaign.statsOpened as number) || 0,
              clicked: (campaign.statsClicked as number) || 0,
              bounced: (campaign.statsBounced as number) || 0,
            };
            const sent = (s.sent as number) || 0;
            const delivered = (s.delivered as number) || 0;
            const opened = (s.opened as number) || 0;
            return {
              deliveryRate: sent > 0 ? `${((delivered / sent) * 100).toFixed(1)}%` : "N/A",
              openRate: delivered > 0 ? `${((opened / delivered) * 100).toFixed(1)}%` : "N/A",
              clickRate: opened > 0 ? `${(((s.clicked as number) / opened) * 100).toFixed(1)}%` : "N/A",
              bounceRate: sent > 0 ? `${(((s.bounced as number) / sent) * 100).toFixed(1)}%` : "N/A",
            };
          })(),
        },
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(reshaped, null, 2) }],
      };
    }

    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_deliverability_status",
  "Get your workspace's deliverability summary — sending reputation, domain authentication status, and recent bounce/complaint health. (Deliverability Hub plan feature.)",
  {
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest(
      "GET",
      "/api/deliverability-hub/summary",
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// AUTOMATION TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_automations",
  "List all automations in the workspace, including draft/active/paused status and trigger types.",
  {
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/automations", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_automation",
  "Get a single automation by ID, including its trigger, steps, and current status.",
  {
    automationId: z.string().describe("Automation ID"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ automationId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/automations/${encodeURIComponent(automationId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "enroll_in_automation",
  "Manually enroll a contact in an active automation. The automation must be in 'active' status. Use send_event for event-driven enrollment.",
  {
    automationId: z.string().describe("Automation ID to enroll into"),
    contactId: z.string().describe("Contact UUID (use search_contacts to look up by email first)"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ automationId, contactId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/automations/${encodeURIComponent(automationId)}/enroll`,
      { contactId },
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// EVENT TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "send_event",
  "Fire a custom event for a contact. Automations whose trigger is `{type:'custom_event', eventName:'<name>'}` will enroll the contact and start running. Payload is exposed to condition steps as `event.<key>`.",
  {
    name: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9_.-]+$/, 'Lowercase identifier ([a-z0-9_.-])')
      .describe("Event name (e.g. 'trial_started', 'order.placed')"),
    contactId: z.string().optional().describe("Contact UUID (provide either this or contactEmail)"),
    contactEmail: z.string().email().optional().describe("Contact email (provide either this or contactId)"),
    payload: z
      .record(z.string(), z.any())
      .optional()
      .describe("Arbitrary JSON metadata available to automation conditions"),
    occurredAt: z
      .string()
      .optional()
      .describe("ISO-8601 timestamp; defaults to now"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ name, contactId, contactEmail, payload, occurredAt, apiKey }) => {
    if (!contactId && !contactEmail) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                error: true,
                code: "MISSING_CONTACT",
                message: "Either contactId or contactEmail is required.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
    const body: Record<string, unknown> = { name };
    if (contactId) body.contactId = contactId;
    if (contactEmail) body.contactEmail = contactEmail;
    if (payload) body.payload = payload;
    if (occurredAt) body.occurredAt = occurredAt;

    const result = await apiRequest(
      "POST",
      "/api/transactional/api/events",
      body,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// TEMPLATE TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_templates",
  "List starter-gallery email templates available to every workspace.",
  {
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/templates", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_template",
  "Get a single starter template by ID, including its EmailContent JSON.",
  {
    templateId: z.string().describe("Template ID (slug)"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ templateId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/templates/${encodeURIComponent(templateId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// RENDER TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "render_email_content",
  "Compile an EmailContent JSON object (the shape used by the Send16 builder + templates) into HTML using the platform's authoritative renderer. Returns the exact HTML the API would send. Useful for previews and post-processing.",
  {
    content: z
      .record(z.string(), z.any())
      .describe("EmailContent JSON (from get_template or the builder)"),
    variables: z
      .record(z.string(), z.string())
      .optional()
      .describe("Variable replacements (e.g. {firstName:'Alice'})"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ content, variables, apiKey }) => {
    const body: Record<string, unknown> = { content };
    if (variables) body.variables = variables;
    const result = await apiRequest(
      "POST",
      "/api/transactional/api/render",
      body,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// DOMAIN MUTATION TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "add_domain",
  "Register a new sending domain. Returns the DNS records the user must add to their DNS provider, after which they should call check_domain_health to verify.",
  {
    domain: z
      .string()
      .min(3)
      .max(255)
      .describe("FQDN to register (e.g. 'mail.example.com')"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ domain, apiKey }) => {
    const result = await apiRequest(
      "POST",
      "/api/domains",
      { domain },
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// AI TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "pre_send_review",
  "Run an AI pre-send review on an email's HTML before sending. Surfaces tone issues, broken links, missing alt text, spam triggers, and accessibility problems.",
  {
    subject: z.string().describe("Email subject line"),
    html: z.string().describe("Full HTML body to review"),
    audience: z
      .string()
      .optional()
      .describe("Short description of the audience (helps tone analysis)"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ subject, html, audience, apiKey }) => {
    const body: Record<string, unknown> = { subject, html };
    if (audience) body.audience = audience;
    const result = await apiRequest(
      "POST",
      "/api/ai/pre-send-review",
      body,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "generate_email_from_url",
  "Scrape a URL (e.g. a launch blog post or product page) and generate an email draft from its content. Returns subject, preview text, and HTML body.",
  {
    url: z
      .string()
      .url()
      .describe("Public URL to scrape and turn into an email"),
    instructions: z
      .string()
      .optional()
      .describe("Additional guidance — e.g. 'announcement style, focus on the new feature'"),
    apiKey: z
      .string()
      .optional()
      .describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ url, instructions, apiKey }) => {
    const body: Record<string, unknown> = { url };
    if (instructions) body.instructions = instructions;
    const result = await apiRequest(
      "POST",
      "/api/ai/generate-from-url",
      body,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// MESSAGE LOG TOOLS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_messages",
  "List messages from the unified send log (transactional + campaign). Filter by recipient, sender, status, date range, or source.",
  {
    to_email: z.string().email().optional().describe("Recipient email filter"),
    from_email: z.string().email().optional().describe("Sender email filter"),
    status: z
      .enum([
        "queued",
        "sent",
        "delivered",
        "opened",
        "clicked",
        "bounced",
        "failed",
      ])
      .optional()
      .describe("Delivery status filter"),
    source: z
      .enum(["transactional", "campaign"])
      .optional()
      .describe("Restrict to one message source"),
    created_after: z
      .string()
      .optional()
      .describe("ISO-8601 timestamp lower bound"),
    created_before: z
      .string()
      .optional()
      .describe("ISO-8601 timestamp upper bound"),
    limit: z.number().int().min(1).max(100).optional().describe("Page size (default 50)"),
    offset: z.number().int().min(0).optional().describe("Page offset"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...params }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const path = qs.toString() ? `/api/messages?${qs}` : "/api/messages";
    const result = await apiRequest("GET", path, undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_message",
  "Fetch a single message with its full event timeline (created → sent → delivered → opened → clicked → ...).",
  {
    id: z.string().describe("Message ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ id, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/messages/${encodeURIComponent(id)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_message_events",
  "Get just the delivery event timeline for a message — no body or recipient details.",
  {
    id: z.string().describe("Message ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ id, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/messages/${encodeURIComponent(id)}/events`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// INBOX / CONVOS (our moat — unified inbox + send)
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_convos",
  "List inbox conversations. Filter by state, mailbox, label, screener status, or full-text search. Send16's unified inbox combines transactional reply threading with team-managed shared inboxes.",
  {
    state: z
      .enum(["open", "closed", "snoozed", "spam", "trash"])
      .optional()
      .describe("Conversation state"),
    mailboxId: z.string().optional().describe("Filter to one mailbox"),
    label: z.string().optional().describe("Filter by label slug"),
    screener_status: z
      .enum(["pending", "approved", "rejected"])
      .optional()
      .describe("Screener gate status"),
    search: z.string().optional().describe("Full-text search across subject + body"),
    limit: z.number().int().min(1).max(100).optional().describe("Page size (default 50)"),
    offset: z.number().int().min(0).optional().describe("Page offset"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...params }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const path = qs.toString() ? `/api/convos?${qs}` : "/api/convos";
    const result = await apiRequest("GET", path, undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_convo",
  "Get a single conversation with its full thread of posts (incoming + outgoing).",
  {
    id: z.string().describe("Conversation ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ id, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/convos/${encodeURIComponent(id)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "send_reply",
  "Reply to an inbox conversation. The reply is sent from the original recipient address (the alias the convo arrived on) and threaded back to the contact.",
  {
    convoId: z.string().describe("Conversation ID"),
    html: z.string().optional().describe("HTML body of the reply"),
    text: z.string().optional().describe("Plain text body of the reply"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ convoId, html, text, apiKey }) => {
    const body: Record<string, unknown> = {};
    if (html) body.html = html;
    if (text) body.text = text;
    const result = await apiRequest(
      "POST",
      `/api/convos/${encodeURIComponent(convoId)}/reply`,
      body,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "mark_convo_read",
  "Mark a conversation as read for the current viewer.",
  {
    convoId: z.string().describe("Conversation ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ convoId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/convos/${encodeURIComponent(convoId)}/read`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "update_convo",
  "Update conversation state (open/closed/snoozed/spam/trash), star, or assignee.",
  {
    convoId: z.string().describe("Conversation ID"),
    state: z
      .enum(["open", "closed", "snoozed", "spam", "trash"])
      .optional()
      .describe("New state"),
    starred: z.boolean().optional().describe("Star/unstar"),
    assigneeId: z.string().nullable().optional().describe("Workspace member ID, or null to unassign"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ convoId, apiKey, ...patch }) => {
    const result = await apiRequest(
      "PATCH",
      `/api/convos/${encodeURIComponent(convoId)}`,
      patch,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "add_convo_note",
  "Add a private internal note on a conversation. Notes are visible only to workspace members.",
  {
    convoId: z.string().describe("Conversation ID"),
    body: z.string().min(1).describe("Note body (markdown supported)"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ convoId, body, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/convos/${encodeURIComponent(convoId)}/notes`,
      { body },
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "screener_decide",
  "Decide a pending screener conversation (first-time sender). 'allow' lets future emails through, 'reject' blocks, 'cold' marks as cold outreach.",
  {
    convoId: z.string().describe("Conversation ID"),
    decision: z.enum(["allow", "reject", "cold"]).describe("Screener decision"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ convoId, decision, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/convos/${encodeURIComponent(convoId)}/screener`,
      { decision },
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "list_inbox_counts",
  "Get unread/total counts per category and label for the inbox sidebar (newsletter, transactional, marketing, calendar, social, cold).",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/convos/counts", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// SUBSCRIPTION TOPICS (granular preferences — Phase P)
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_topics",
  "List subscription topics. Topics are granular categories contacts can subscribe to (e.g. 'product-updates', 'weekly-digest'). Campaigns and automations can be gated to subscribers of a specific topic.",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/subscription-topics", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "create_topic",
  "Create a new subscription topic. Contacts opt into topics individually via the preference center.",
  {
    name: z.string().min(1).max(100).describe("Display name shown to contacts"),
    slug: z.string().min(1).max(100).regex(/^[a-z0-9-]+$/).optional().describe("URL-safe slug (auto-derived from name if omitted)"),
    description: z.string().max(500).optional().describe("Description shown in the preference center"),
    isDefault: z.boolean().optional().describe("Auto-subscribe new contacts to this topic"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, name, slug, ...rest }) => {
    // The API requires a slug; derive one from the name when the caller omits it.
    const finalSlug =
      slug || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100) || "topic";
    const result = await apiRequest("POST", "/api/subscription-topics", { name, slug: finalSlug, ...rest }, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "update_topic",
  "Update a subscription topic (name, description, default).",
  {
    topicId: z.string().describe("Topic ID"),
    name: z.string().optional(),
    description: z.string().optional(),
    isDefault: z.boolean().optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ topicId, apiKey, ...patch }) => {
    const result = await apiRequest(
      "PATCH",
      `/api/subscription-topics/${encodeURIComponent(topicId)}`,
      patch,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "delete_topic",
  "Delete a subscription topic. All subscribers will be detached.",
  {
    topicId: z.string().describe("Topic ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ topicId, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/subscription-topics/${encodeURIComponent(topicId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// ACTIONS (event-triggered single-shot sends — Phase M)
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_actions",
  "List Actions. Actions fire a transactional template when a custom event arrives — Plunk-style 'event_name → template' pairings, simpler than full automations.",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/actions", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_action",
  "Get a single Action with its trigger config and template binding.",
  {
    actionId: z.string().describe("Action ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ actionId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/actions/${encodeURIComponent(actionId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "create_action",
  "Create an Action that maps an event name to a transactional template. Each matching event sends one email to the contact.",
  {
    name: z.string().min(1).max(255).describe("Display name"),
    eventName: z.string().min(1).max(100).describe("Event name to match (e.g. 'order.placed')"),
    templateSlug: z.string().describe("Transactional template slug to send"),
    enabled: z.boolean().optional().default(true),
    sendOnce: z.boolean().optional().describe("Only send once per contact regardless of how many times the event fires"),
    delaySeconds: z.number().int().min(0).optional().describe("Delay before sending"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...body }) => {
    const result = await apiRequest("POST", "/api/actions", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "update_action",
  "Update an Action (toggle enabled, change template, change event name).",
  {
    actionId: z.string().describe("Action ID"),
    name: z.string().optional(),
    eventName: z.string().optional(),
    templateSlug: z.string().optional(),
    enabled: z.boolean().optional(),
    sendOnce: z.boolean().optional(),
    delaySeconds: z.number().int().min(0).optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ actionId, apiKey, ...patch }) => {
    const result = await apiRequest(
      "PATCH",
      `/api/actions/${encodeURIComponent(actionId)}`,
      patch,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "delete_action",
  "Delete an Action.",
  {
    actionId: z.string().describe("Action ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ actionId, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/actions/${encodeURIComponent(actionId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// AUDIENCES / LISTS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_audiences",
  "List audiences (lists). An audience is a static, manually-managed group of contacts.",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/lists", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "create_audience",
  "Create a new audience.",
  {
    name: z.string().min(1).max(255),
    description: z.string().max(500).optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...body }) => {
    const result = await apiRequest("POST", "/api/lists", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "add_contacts_to_audience",
  "Add contacts (by ID) to an audience.",
  {
    audienceId: z.string().describe("Audience ID"),
    contactIds: z.array(z.string()).min(1).max(1000).describe("Contact IDs to add"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ audienceId, contactIds, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/lists/${encodeURIComponent(audienceId)}/contacts`,
      { contactIds },
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "remove_contact_from_audience",
  "Remove a contact from an audience.",
  {
    audienceId: z.string().describe("Audience ID"),
    contactId: z.string().describe("Contact ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ audienceId, contactId, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/lists/${encodeURIComponent(audienceId)}/contacts/${encodeURIComponent(contactId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "delete_audience",
  "Delete an audience (list). Contacts are not deleted — only the list and its memberships are removed.",
  {
    audienceId: z.string().describe("Audience ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ audienceId, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/lists/${encodeURIComponent(audienceId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// SEGMENTS (dynamic groups)
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_segments",
  "List dynamic segments. Segments compute their members from a filter expression at send time.",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/segments", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "preview_segment",
  "Preview the contacts that match a segment without sending.",
  {
    segmentId: z.string().describe("Segment ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ segmentId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/segments/${encodeURIComponent(segmentId)}/preview`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// CONTACTS — mutations + timeline
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "update_contact",
  "Update a contact's profile fields, custom fields, or subscription state.",
  {
    contactId: z.string().describe("Contact ID"),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    customFields: z.record(z.string(), z.any()).optional(),
    subscribed: z.boolean().optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ contactId, apiKey, ...patch }) => {
    const result = await apiRequest(
      "PATCH",
      `/api/contacts/${encodeURIComponent(contactId)}`,
      patch,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "delete_contact",
  "Delete a contact and all associated events. Irreversible.",
  {
    contactId: z.string().describe("Contact ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ contactId, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/contacts/${encodeURIComponent(contactId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_contact_timeline",
  "Get a contact's full activity timeline: emails received, events fired, opens, clicks, automation enrollments, topic changes.",
  {
    contactId: z.string().describe("Contact ID"),
    limit: z.number().int().min(1).max(200).optional().describe("Page size"),
    cursor: z.string().optional().describe("Pagination cursor"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ contactId, apiKey, ...params }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) qs.set(k, String(v));
    }
    const path = `/api/contacts/${encodeURIComponent(contactId)}/timeline${qs.toString() ? `?${qs}` : ""}`;
    const result = await apiRequest("GET", path, undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_contact_health_score",
  "Get a contact's 0-100 health score based on recent engagement (opens, clicks, replies).",
  {
    contactId: z.string().describe("Contact ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ contactId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/contacts/${encodeURIComponent(contactId)}/health`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// CAMPAIGNS — full lifecycle + one-shot broadcast
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "send_broadcast",
  "One-shot broadcast: create a campaign and immediately schedule it to send. Mirrors Resend's one-call broadcast API. Pass either an audienceId, segmentId, topicId, or fully-qualified filter. Provide html OR templateSlug.",
  {
    name: z.string().min(1).max(255).describe("Internal campaign name"),
    subject: z.string().min(1).max(255),
    fromName: z.string().max(255),
    fromEmail: z.string().email().describe("Must be a verified domain"),
    replyTo: z.string().email().optional(),
    previewText: z.string().max(255).optional(),
    audienceId: z.string().optional().describe("Send to all contacts in this audience"),
    segmentId: z.string().optional().describe("Send to all contacts matching this segment"),
    topicId: z.string().optional().describe("Send to all subscribers of this topic"),
    html: z.string().optional().describe("Full HTML body (one of html/templateSlug required)"),
    templateSlug: z.string().optional().describe("Workspace template slug to use"),
    scheduleAt: z.string().optional().describe("ISO-8601 future datetime; omit to send immediately"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, scheduleAt, audienceId, segmentId, topicId, html, templateSlug, name, subject, fromName, fromEmail, replyTo, previewText }) => {
    if (!html && !templateSlug) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: true, code: "MISSING_BODY", message: "Either html or templateSlug is required." }, null, 2) }],
      };
    }
    if (!audienceId && !segmentId && !topicId) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: true, code: "MISSING_AUDIENCE", message: "One of audienceId, segmentId, or topicId is required." }, null, 2) }],
      };
    }

    // Resolve templateSlug → content if needed.
    let contentJson: unknown;
    if (templateSlug && !html) {
      const tpl = await apiRequest<{ content?: unknown }>(
        "GET",
        `/api/templates/${encodeURIComponent(templateSlug)}`,
        undefined,
        apiKey
      );
      if (tpl.success && tpl.data?.content) {
        contentJson = tpl.data.content;
      } else {
        return { content: [{ type: "text" as const, text: formatResponse(tpl) }] };
      }
    }

    const body: Record<string, unknown> = {
      name, subject, fromName, fromEmail,
    };
    if (replyTo) body.replyTo = replyTo;
    if (previewText) body.preheader = previewText;
    if (html) body.html = html;
    else if (contentJson) body.content = contentJson;
    if (scheduleAt) body.scheduledAt = scheduleAt;
    if (topicId) body.topicId = topicId;

    if (audienceId) {
      body.recipientType = "lists";
      body.recipientListIds = [audienceId];
    } else if (segmentId) {
      body.recipientType = "segment";
      body.recipientSegmentId = segmentId;
    } else {
      // Topic-only — send to all subscribed contacts and let server-side topic gating filter.
      body.recipientType = "all";
    }

    const result = await apiRequest("POST", "/api/campaigns/send", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "schedule_campaign",
  "Schedule (or send immediately) an existing draft campaign to an audience/segment/topic.",
  {
    campaignId: z.string().describe("Campaign ID"),
    audienceId: z.string().optional(),
    segmentId: z.string().optional(),
    topicId: z.string().optional(),
    scheduleAt: z.string().optional().describe("ISO-8601 future datetime; omit to send immediately"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, audienceId, segmentId, topicId, scheduleAt, apiKey }) => {
    // If recipient targeting is supplied, PATCH the campaign first.
    if (audienceId || segmentId || topicId) {
      const patch: Record<string, unknown> = {};
      if (audienceId) {
        patch.recipientType = "lists";
        patch.recipientListIds = [audienceId];
      } else if (segmentId) {
        patch.recipientType = "segment";
        patch.recipientSegmentId = segmentId;
      } else if (topicId) {
        patch.topicId = topicId;
        patch.recipientType = "all";
      }
      const patched = await apiRequest(
        "PATCH",
        `/api/campaigns/${encodeURIComponent(campaignId)}`,
        patch,
        apiKey
      );
      if (!patched.success) {
        return { content: [{ type: "text" as const, text: formatResponse(patched) }] };
      }
    }

    const body: Record<string, unknown> = {};
    if (scheduleAt) body.scheduledAt = scheduleAt;
    const result = await apiRequest(
      "POST",
      `/api/campaigns/${encodeURIComponent(campaignId)}/send`,
      body,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "update_campaign",
  "Update a draft campaign's content, subject, preview text, or sender info.",
  {
    campaignId: z.string().describe("Campaign ID"),
    subject: z.string().optional(),
    fromName: z.string().optional(),
    fromEmail: z.string().email().optional(),
    replyTo: z.string().email().optional(),
    previewText: z.string().optional(),
    html: z.string().optional(),
    templateSlug: z.string().optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, apiKey, ...patch }) => {
    const result = await apiRequest(
      "PATCH",
      `/api/campaigns/${encodeURIComponent(campaignId)}`,
      patch,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "pause_campaign",
  "Pause a sending campaign. Already-sent messages are unaffected; remaining sends halt.",
  {
    campaignId: z.string().describe("Campaign ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/campaigns/${encodeURIComponent(campaignId)}/pause`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "resume_campaign",
  "Resume a paused campaign.",
  {
    campaignId: z.string().describe("Campaign ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/campaigns/${encodeURIComponent(campaignId)}/resume`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "duplicate_campaign",
  "Duplicate a campaign as a new draft. Useful for A/B variants or re-using a successful template.",
  {
    campaignId: z.string().describe("Campaign ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/campaigns/${encodeURIComponent(campaignId)}/duplicate`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "delete_campaign",
  "Delete a draft campaign. Sent campaigns cannot be deleted (only archived).",
  {
    campaignId: z.string().describe("Campaign ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/campaigns/${encodeURIComponent(campaignId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "preview_campaign_recipients",
  "Preview the recipient set for a campaign before sending. Returns count + sample list.",
  {
    campaignId: z.string().describe("Campaign ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ campaignId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/campaigns/${encodeURIComponent(campaignId)}/recipients/preview`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// AUTOMATIONS — control + insights
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "activate_automation",
  "Activate an automation. New events matching its triggers will start enrolling contacts.",
  {
    automationId: z.string().describe("Automation ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ automationId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/automations/${encodeURIComponent(automationId)}/activate`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "pause_automation",
  "Pause an automation. Existing enrollments freeze in place; no new contacts enroll.",
  {
    automationId: z.string().describe("Automation ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ automationId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/automations/${encodeURIComponent(automationId)}/pause`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_automation_stats",
  "Get aggregate analytics for an automation: total enrollments, completed, exited, open/click rates per step.",
  {
    automationId: z.string().describe("Automation ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ automationId, apiKey }) => {
    const result = await apiRequest(
      "GET",
      `/api/automations/${encodeURIComponent(automationId)}/stats`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "list_automation_enrollments",
  "List active and historical enrollments for an automation.",
  {
    automationId: z.string().describe("Automation ID"),
    state: z.enum(["active", "completed", "exited"]).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ automationId, apiKey, ...params }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) qs.set(k, String(v));
    }
    const path = `/api/automations/${encodeURIComponent(automationId)}/enrollments${qs.toString() ? `?${qs}` : ""}`;
    const result = await apiRequest("GET", path, undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// WORKSPACE + BRAND
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_workspaces",
  "List workspaces the authenticated user has access to (owner or member).",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/workspace/list", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_workspace",
  "Get the current workspace (the one the API key belongs to).",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/workspace/current", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_brand",
  "Get the workspace's brand settings: colors, logo, fonts, and the DESIGN.md spec injected into AI generation prompts.",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/workspace/current/brand", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "update_brand",
  "Update workspace brand settings. The designSpec field is a Markdown DESIGN.md document fed into AI generation system prompts — use it to encode voice, do/don't lists, and visual rules.",
  {
    primaryColor: z.string().optional().describe("Hex color (e.g. '#4F46E5')"),
    secondaryColor: z.string().optional().describe("Hex color"),
    logoUrl: z.string().url().optional(),
    fontFamily: z.string().optional(),
    designSpec: z.string().optional().describe("Markdown DESIGN.md spec for AI generation"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...patch }) => {
    const result = await apiRequest("PATCH", "/api/workspace/current/brand", patch, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "get_workspace_usage",
  "Get the current month's send count, contact count, and plan limits.",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/workspace/current/usage", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// SUPPRESSIONS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_suppressions",
  "List suppressed email addresses (bounces, complaints, unsubscribes, manual).",
  {
    reason: z.enum(["bounce", "complaint", "unsubscribe", "manual"]).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...params }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) qs.set(k, String(v));
    }
    const path = qs.toString() ? `/api/suppressions?${qs}` : "/api/suppressions";
    const result = await apiRequest("GET", path, undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "add_suppression",
  "Add an email to the suppression list. Future sends to this address will be blocked.",
  {
    email: z.string().email(),
    reason: z.enum(["bounce", "complaint", "unsubscribe", "manual"]).default("manual"),
    notes: z.string().optional(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...body }) => {
    const result = await apiRequest("POST", "/api/suppressions", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "remove_suppression",
  "Remove an email from the suppression list. Use only when you've confirmed the recipient wants to receive mail again.",
  {
    email: z.string().email(),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ email, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/suppressions/${encodeURIComponent(email)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// OUTGOING WEBHOOKS
// ═══════════════════════════════════════════════════════════════════════════

server.tool(
  "list_webhooks",
  "List configured outgoing webhooks (your endpoints that Send16 POSTs delivery events to). Outgoing webhooks are a plan feature.",
  {
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey }) => {
    const result = await apiRequest("GET", "/api/outgoing-webhooks", undefined, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "create_webhook",
  "Register an outgoing webhook endpoint. Send16 POSTs event JSON to this URL with an HMAC-SHA256 signature. Outgoing webhooks are a plan feature.",
  {
    name: z.string().min(1).max(255).describe("A label for this endpoint"),
    url: z.string().url().describe("HTTPS endpoint to receive events"),
    events: z
      .array(z.enum([
        "contact.created", "contact.updated", "contact.deleted",
        "contact.subscribed", "contact.unsubscribed",
        "campaign.sent", "campaign.completed",
        "email.delivered", "email.opened", "email.clicked",
        "email.bounced", "email.complained",
        "form.submitted",
      ]))
      .min(1)
      .describe("Event types to subscribe to"),
    enabled: z.boolean().optional().describe("Whether the endpoint is active (default true)"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ apiKey, ...body }) => {
    const result = await apiRequest("POST", "/api/outgoing-webhooks", body, apiKey);
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "delete_webhook",
  "Delete an outgoing webhook endpoint.",
  {
    webhookId: z.string().describe("Webhook ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ webhookId, apiKey }) => {
    const result = await apiRequest(
      "DELETE",
      `/api/outgoing-webhooks/${encodeURIComponent(webhookId)}`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

server.tool(
  "regenerate_webhook_secret",
  "Rotate the HMAC signing secret for an outgoing webhook endpoint. Returns the new secret once.",
  {
    webhookId: z.string().describe("Webhook ID"),
    apiKey: z.string().optional().describe("Send16 API key (overrides SEND16_API_KEY env var)"),
  },
  async ({ webhookId, apiKey }) => {
    const result = await apiRequest(
      "POST",
      `/api/outgoing-webhooks/${encodeURIComponent(webhookId)}/regenerate-secret`,
      undefined,
      apiKey
    );
    return { content: [{ type: "text" as const, text: formatResponse(result) }] };
  }
);

  return server;
}

// ---------------------------------------------------------------------------
// Start server (stdio by default; HTTP if SEND16_MCP_PORT is set)
// ---------------------------------------------------------------------------

async function main() {
  // `npx send16-mcp install` writes the MCP config for known hosts
  // (Claude Desktop, Cursor, Claude Code, Windsurf, VS Code) in one shot —
  // no JSON-editing required. Subcommand short-circuits the server boot.
  if (process.argv[2] === 'install') {
    const { runInstall } = await import('./install.js');
    await runInstall(process.argv.slice(3));
    return;
  }

  const port = process.env.SEND16_MCP_PORT
    ? parseInt(process.env.SEND16_MCP_PORT, 10)
    : null;

  if (port && Number.isFinite(port)) {
    // HTTP transport — hosted, multi-tenant MCP (Claude Web, ChatGPT custom
    // GPTs). Each MCP session gets its OWN transport + server instance, so
    // concurrent clients never share session state. Each request carries the
    // caller's own Send16 API key via Authorization, threaded through the whole
    // request (requestApiKey) so tools act on that caller's workspace. No key
    // (and no SEND16_API_KEY fallback) → 401.
    const { StreamableHTTPServerTransport } = await import(
      "@modelcontextprotocol/sdk/server/streamableHttp.js"
    );
    const { isInitializeRequest } = await import(
      "@modelcontextprotocol/sdk/types.js"
    );
    const http = await import("node:http");

    type Req = import("node:http").IncomingMessage;
    type Res = import("node:http").ServerResponse;
    type Transport = InstanceType<typeof StreamableHTTPServerTransport>;
    const transports: Record<string, Transport> = {};

    const keyFromReq = (req: Req): string => {
      const auth = req.headers["authorization"];
      if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
        return auth.slice(7).trim();
      }
      const x = req.headers["x-api-key"];
      if (typeof x === "string" && x) return x.trim();
      return "";
    };

    const readBody = (req: Req): Promise<unknown> =>
      new Promise((resolve) => {
        let data = "";
        req.on("data", (c) => (data += c));
        req.on("end", () => {
          try {
            resolve(data ? JSON.parse(data) : undefined);
          } catch {
            resolve(undefined);
          }
        });
        req.on("error", () => resolve(undefined));
      });

    const jsonRpcError = (res: Res, status: number, code: number, message: string) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
    };

    const httpServer = http.createServer(async (req, res) => {
      // CORS — allow browser-based MCP clients; expose the session-id header.
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Accept, Mcp-Session-Id, mcp-session-id"
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, mcp-session-id");
      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        res.end();
        return;
      }

      const key = keyFromReq(req) || API_KEY;
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      // Read the POST body up-front so auth can be gated per JSON-RPC method:
      // discovery calls (initialize / tools-list / ping / notifications) are
      // allowed WITHOUT a key so registries and MCP clients can introspect the
      // server; anything that can touch a workspace (tools/call) still requires
      // the caller's key. Tool handlers also guard a missing key at apiRequest(),
      // so a keyless data call can never leak — this just returns a clean 401.
      const body = req.method === "POST" ? await readBody(req) : undefined;
      const rpcMethod =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as { method?: string }).method
          : undefined;
      const KEYLESS_METHODS = new Set([
        "initialize",
        "notifications/initialized",
        "notifications/cancelled",
        "ping",
        "tools/list",
        "prompts/list",
        "resources/list",
        "resources/templates/list",
        "completion/complete",
      ]);
      if (
        req.method === "POST" &&
        !KEYLESS_METHODS.has(rpcMethod ?? "") &&
        !key
      ) {
        jsonRpcError(
          res,
          401,
          -32001,
          "Unauthorized: this call needs a Send16 API key via 'Authorization: Bearer sk_live_...'. (initialize and tools/list work without one for discovery.)"
        );
        return;
      }

      try {
        // Everything runs under the caller's key (may be empty for keyless
        // discovery) so each tool's apiRequest() reads it from AsyncLocalStorage.
        await requestApiKey.run(key, async () => {
          if (req.method === "POST") {
            if (sessionId && transports[sessionId]) {
              await transports[sessionId].handleRequest(req, res, body);
            } else if (!sessionId && isInitializeRequest(body)) {
              const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => crypto.randomUUID(),
                onsessioninitialized: (id: string) => {
                  transports[id] = transport;
                },
              });
              transport.onclose = () => {
                const sid = transport.sessionId;
                if (sid && transports[sid]) delete transports[sid];
              };
              const srv = createServer();
              await srv.connect(transport);
              await transport.handleRequest(req, res, body);
            } else {
              jsonRpcError(
                res,
                400,
                -32000,
                "Bad Request: no valid session — send an initialize request first."
              );
            }
          } else if (req.method === "GET" || req.method === "DELETE") {
            if (sessionId && transports[sessionId]) {
              await transports[sessionId].handleRequest(req, res);
            } else {
              jsonRpcError(res, 404, -32001, "Session not found. Please re-initialize.");
            }
          } else {
            jsonRpcError(res, 405, -32000, "Method not allowed.");
          }
        });
      } catch (err) {
        console.error("HTTP transport error:", err);
        if (!res.headersSent) jsonRpcError(res, 500, -32603, "Internal server error");
      }
    });

    httpServer.listen(port, () => {
      console.error(
        `Send16 MCP server listening on http://0.0.0.0:${port} (hosted mode — per-session, per-request API key)`
      );
    });
  } else {
    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // Server is now running on stdio — it stays alive until the transport closes.
  }
}

main().catch((err) => {
  console.error("Fatal error starting Send16 MCP server:", err);
  process.exit(1);
});
