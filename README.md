# send16-mcp

[Model Context Protocol](https://modelcontextprotocol.io) server for [Send16](https://send16.com). Plug it into Claude, Cursor, Windsurf or any other MCP client and your agent can send email, build and schedule campaigns, manage contacts and automations, work the shared inbox, run its own email inbox and check deliverability. 110 tools.

## 1. Get an API key

Create one at <https://app.send16.com/dashboard/developers> (keys look like `sk_live_...`), or run `npx create-send16` in a project to sign in through the browser. It's the same `SEND16_API_KEY` the [`send16-mail`](https://www.npmjs.com/package/send16-mail) SDK and [`send16-cli`](https://www.npmjs.com/package/send16-cli) read.

## 2. Connect your client

### One command

```bash
npx send16-mcp install --api-key sk_live_xxxxx
```

Writes the config for every supported host it finds on your machine: Claude Desktop, Cursor, Claude Code and Windsurf. Name hosts to pick (`npx send16-mcp install cursor claude-code`), add `--dry-run` to preview. It merges into your existing config and never overwrites other servers. Restart the app afterwards.

### Claude Code

```bash
claude mcp add send16 -s user -e SEND16_API_KEY=sk_live_xxxxx -- npx -y send16-mcp
```

### Claude Desktop, Cursor, Windsurf (manual)

Add this to the client's MCP config (`claude_desktop_config.json`, `.cursor/mcp.json`, and so on). Other stdio clients, VS Code included, take the same command, args and env in their own format.

```json
{
  "mcpServers": {
    "send16": {
      "command": "npx",
      "args": ["-y", "send16-mcp"],
      "env": { "SEND16_API_KEY": "sk_live_xxxxx" }
    }
  }
}
```

Claude Desktop's config lives at `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS and `%APPDATA%\Claude\claude_desktop_config.json` on Windows.

### Hosted (no install)

For clients that connect to remote MCP servers over HTTP (claude.ai, Claude Desktop, ChatGPT and friends), add a custom connector with this URL:

```
https://mcp.send16.com
```

That's it. The client opens a Send16 sign-in page, you pick the workspace and approve, and it connects (OAuth 2.1 with PKCE, per the MCP authorization spec). Tick or untick "Send email and make changes" to connect read-only. You can disconnect any time in Settings, Connected apps.

Prefer a key? Send it as a header instead and no sign-in is needed:

```
URL:     https://mcp.send16.com
Header:  Authorization: Bearer sk_live_xxxxx
```

`X-API-Key: sk_live_xxxxx` works too. The hosted server is multi-tenant: every call runs against the workspace your sign-in or key belongs to.

Every tool is annotated (read-only, safe to repeat, or can't be undone), so clients can skip confirmation for lookups and ask before anything that sends, deletes or imports.

## 3. First send, no DNS needed

Ask your agent to "send me a test email with Send16". It will:

1. call `whoami`, which returns your workspace and a `sandbox_recipient` (your account owner's address),
2. call `send_email` from `onboarding@send16.com` to that address. No domain or DNS setup needed, and it lands in a real inbox.

To send to anyone else, verify a domain first (`add_domain`, then `check_domain_health`).

## Tools

| Area | Tools |
|---|---|
| Account | `whoami`, `list_workspaces`, `get_workspace`, `get_workspace_usage`, `get_brand`, `update_brand` |
| Sending | `send_email`, `send_event`, `render_email_content`, `pre_send_review`, `get_ship_readiness` |
| Messages and delivery | `list_messages`, `get_message`, `get_message_events`, `get_deliverability_status` |
| Campaigns | `create_campaign`, `update_campaign`, `duplicate_campaign`, `delete_campaign`, `list_campaigns`, `schedule_campaign`, `pause_campaign`, `resume_campaign`, `send_campaign_test`, `preview_campaign_recipients`, `get_campaign_stats` |
| Templates and design | `design_email_template`, `generate_email_from_url`, `list_templates`, `get_template`, `save_template`, `list_workspace_templates`, `get_workspace_template`, `delete_workspace_template`, `send_template_test` |
| Email design checks | `get_email_guidelines`, `check_email_design`, `render_email_preview`, `upload_images` |
| Files from a client | `create_upload_link`, `get_upload_link`, `revoke_upload_link` |
| Contacts | `create_contact`, `update_contact`, `delete_contact`, `search_contacts`, `list_contacts`, `import_contacts`, `get_contact_timeline`, `get_contact_health_score` |
| Audiences and segments | `list_audiences`, `create_audience`, `add_contacts_to_audience`, `remove_contact_from_audience`, `delete_audience`, `list_segments`, `preview_segment` |
| Subscription topics | `list_topics`, `create_topic`, `update_topic`, `delete_topic` |
| Automations and actions | `list_automations`, `get_automation`, `enroll_in_automation`, `activate_automation`, `pause_automation`, `get_automation_stats`, `list_automation_enrollments`, `list_actions`, `get_action`, `create_action`, `update_action`, `delete_action` |
| Inbox | `list_convos`, `get_convo`, `send_reply`, `mark_convo_read`, `update_convo`, `add_convo_note`, `screener_decide`, `list_inbox_counts` |
| Agent inboxes | `create_inbox`, `list_inboxes`, `get_inbox`, `update_inbox`, `list_threads`, `search_threads`, `get_thread`, `update_thread`, `reply_to_thread`, `forward_thread`, `send_from_inbox`, `create_draft`, `list_drafts`, `submit_draft` |
| Domains and suppressions | `list_domains`, `add_domain`, `check_domain_health`, `list_suppressions`, `add_suppression`, `remove_suppression` |
| Webhooks | `list_webhooks`, `create_webhook`, `delete_webhook`, `regenerate_webhook_secret` |

Every tool also takes an optional `apiKey` argument that overrides `SEND16_API_KEY` for that call, handy when one session works across several workspaces.

Inputs are strict: an argument a tool doesn't know is refused with the list of valid ones, and nothing happens. A wrong field name never gets dropped quietly.

### From a design to a list

1. `get_ship_readiness`: what's ready, what's blocking, what to ask the client and which tool fixes it.
2. `create_upload_link` if the client has their own photos, logo or list. They drop files on a page with no login; `get_upload_link` reads the result.
3. `get_email_guidelines`, then design to the standard.
4. `save_template` (it returns a `templateId`), then `render_email_preview` and show the client. Fix, then save again with the same `templateId` so the template is updated, not copied.
5. `send_template_test` to the client's own address.
6. `create_campaign` with `templateId`.
7. `get_ship_readiness` with `campaignId`. Confirm the headcount and the sender with the client.
8. `schedule_campaign` with `scheduleAt`, or `sendNow: true`. Leave both out and nothing is sent.

Nothing here needs Send16's AI tools (`design_email_template`, `generate_email_from_url`, `pre_send_review`), which are on Starter and up.

A few things worth knowing:

- `create_campaign`, `update_campaign` and `duplicate_campaign` take exactly one recipient mode: `audienceIds`, `segmentId`, `contactIds`, `tagIds` or `sendToAll`. Passing two is an error, never a silent pick.
- `create_campaign` takes exactly one of `templateId` or `html`. Raw `html` gets the same treatment as `save_template`, and the scorecard comes back; `autofix: false` keeps it exact.
- Every campaign link gets `utm_source`, `utm_medium` and `utm_campaign` (the workspace defaults, else `send16` / `email`, and a slug of the campaign name). Pass `utm: { enabled, source, medium, campaign }` to `create_campaign` or `update_campaign` to change them; an update changes only the keys given. The result shows the values a send will use, and so does `get_ship_readiness`.
- `schedule_campaign` needs `scheduleAt` or `sendNow: true`. With neither, nothing is sent.
- `import_contacts` needs `consentConfirmed: true`. Only import people who agreed to hear from you. For a client's own list, `create_upload_link` is better: they confirm consent themselves on the page.
- `save_template` turns HTML (say, an email your agent designed) into a reusable workspace template, hosting any images for you. It also applies safe email fixes (CSS inlining, table layout for simple flex/grid rows, font fallbacks, Outlook-safe buttons), adds a small footer with the unsubscribe link and postal address to a marketing email that has no unsubscribe link, and returns a design scorecard; the original HTML is kept. Pass `templateId` to update a saved template in place. Any image it can't host (a 404, a login-only URL, a web page rather than an image file, a `blob:` URL or a relative path) comes back first as `imagesNotHosted` with how to fix it. `get_workspace_template` reads a saved one back and `delete_workspace_template` removes one.
- Inbound email is untrusted. `get_thread`, `list_threads`, `search_threads` and `get_convo` return anything a sender wrote inside `<untrusted_email>` tags with a one-line warning, so the model reads it as data.
- An inbox send can come back `pending_approval`. Nothing has gone out and a person has to approve it in the dashboard. There is no approve tool, and agents can't change an inbox's send policy. See <https://send16.com/docs/agent-inbox>.
- `upload_images` is for images you can already reach: a public URL or, locally, a file path. A file attached in a chat can't reach a tool, and base64 only works for very small images, so use `create_upload_link` for a client's own photos.
- Designing an email? Start with `get_email_guidelines` (the Send16 email design standard plus your brand kit), save, then `render_email_preview` to see desktop and mobile renders as legible images (images-off, dark-mode and Outlook-style views on request) and fix what you see. The standard is also available as the `send16://email-design/standard` resource.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `SEND16_API_KEY` | Yes (stdio) | Your Send16 API key (`sk_live_...`) |
| `SEND16_API_URL` | No | API base URL. Default `https://api.send16.com` |
| `SEND16_MCP_PORT` | No | Serve Streamable HTTP on this port instead of stdio (self-hosting) |
| `SEND16_MCP_PUBLIC_URL` | No | HTTP mode: the public URL clients connect to, used in OAuth metadata. Default `https://mcp.send16.com` |
| `SEND16_MCP_AUTH_ISSUER` | No | HTTP mode: OAuth authorization server. Default: the origin of `SEND16_API_URL` |
| `SEND16_MCP_OAUTH` | No | HTTP mode: `0` turns OAuth sign-in off (API keys only) |
| `SEND16_MCP_LAZY_AUTH` | No | HTTP mode: `1` lets `initialize` and `tools/list` through without credentials and asks for sign-in on the first tool call |

## Development

```bash
pnpm install
SEND16_API_KEY=sk_live_xxxxx pnpm --filter send16-mcp dev   # stdio, from source
pnpm --filter send16-mcp build
```

## Related

- [`send16-mail`](https://www.npmjs.com/package/send16-mail): Node SDK
- [`send16-cli`](https://www.npmjs.com/package/send16-cli): the `send16` command
- Docs: <https://send16.com/docs> · MCP overview: <https://send16.com/mcp>

## License

MIT
