/**
 * The "design an email, save it to Send16, images and all" path: the request
 * bodies the MCP tools send to the API, and how their results read back to
 * the model.
 *
 * The bodies live here, not inline in index.ts, so the contract tests can
 * hold them to the API's schemas. A field the API's zod schema doesn't know is
 * stripped, and the call "succeeds" with nothing changed: design-handoff.test.ts
 * checks every key against a snapshot, and packages/api's
 * mcp-contract.test.ts parses these exact bodies with the real schemas.
 */

// ── save_template ──────────────────────────────────────────────────────────

export interface SaveTemplateArgs {
  templateId?: string;
  name: string;
  html: string;
  description?: string;
  category?: string;
  mode?: "hybrid" | "html" | "blocks";
  hostImages?: boolean;
  convertMergeTags?: boolean;
  autofix?: boolean;
  preheader?: string;
}

/** POST /api/workspace-templates/import (importWorkspaceTemplateSchema). */
export function templateImportBody(a: SaveTemplateArgs): Record<string, unknown> {
  return {
    ...(a.templateId ? { templateId: a.templateId } : {}),
    name: a.name,
    html: a.html,
    ...(a.description !== undefined ? { description: a.description } : {}),
    // On an update the saved category stays unless one is given.
    ...(a.category ? { category: a.category } : a.templateId ? {} : { category: "custom" }),
    mode: a.mode ?? "hybrid",
    applyTagConversion: a.convertMergeTags ?? true,
    rehostRemoteImages: a.hostImages ?? true,
    autofix: a.autofix ?? true,
    ...(a.preheader ? { preheader: a.preheader } : {}),
  };
}

type MustFix = { code: string; severity?: string; problem?: string; fix?: string; where?: string[] };

export interface ImportResult {
  id: string;
  name: string;
  renderMode: string;
  updated?: boolean;
  convertedTags: number;
  rehostedImages: number;
  rehostWarnings?: string[];
  unhostedImages?: Array<{ src: string; reason: string }>;
  autofixed?: boolean;
  design?: { score: number; mustFix: MustFix[] } & Record<string, unknown>;
}

export const IMAGE_FIX_STEPS =
  "For each image listed: if you have the file or a URL anyone can open (no login), call upload_images with it; if the client has the file, give them create_upload_link. Put each returned https URL in the HTML in place of the broken src, then call save_template again with the same templateId.";

/** What save_template hands back. Images that won't show come first, with the fix. */
export function saveTemplateSummary(d: ImportResult, requestedId?: string): Record<string, unknown> {
  const mustFix = d.design?.mustFix ?? [];
  const unhosted = d.unhostedImages?.length
    ? d.unhostedImages
    : (mustFix.find((m) => m.code === "img_unreachable")?.where ?? []).map((w) => {
        const i = w.indexOf(": ");
        return i === -1 ? { src: w, reason: "" } : { src: w.slice(0, i), reason: w.slice(i + 2) };
      });
  const sameId = `templateId ${d.id}`;
  const next: string[] = [];
  if (unhosted.length) {
    next.push(`Stop: ${unhosted.length} image${unhosted.length === 1 ? "" : "s"} will be broken in every inbox (see imagesNotHosted). ${IMAGE_FIX_STEPS} Don't make a campaign from this template until it saves with no imagesNotHosted.`);
  }
  if (mustFix.some((m) => m.code !== "img_unreachable")) {
    next.push(`Fix the other mustFix items (update_brand for an address, the design for the rest) and save again with ${sameId}.`);
  }
  next.push(
    `Call render_email_preview with ${sameId} and show the client. Every time you change the design, call save_template with ${sameId} so it updates this template instead of making a copy.`,
  );
  if (!unhosted.length) next.push(`When the client is happy: send_template_test to their own address, then create_campaign with ${sameId}.`);
  return {
    success: true,
    ...(unhosted.length
      ? {
          imagesNotHosted: {
            count: unhosted.length,
            problem: "These images could not be copied onto Send16, so recipients will see broken images. The template was saved so nothing is lost, but it is not ready to send.",
            images: unhosted,
            howToFix: IMAGE_FIX_STEPS,
          },
        }
      : {}),
    templateId: d.id,
    updated: d.updated ?? (requestedId ? true : false),
    name: d.name,
    mode: d.renderMode,
    imagesHosted: d.rehostedImages,
    mergeTagsConverted: d.convertedTags,
    warnings: d.rehostWarnings ?? [],
    autofixed: d.autofixed ?? false,
    design: d.design,
    openInSend16: "https://app.send16.com/dashboard/templates",
    next: next.join(" "),
  };
}

// ── get_workspace_template ─────────────────────────────────────────────────

const OWN_HOST = /^https?:\/\/([a-z0-9-]+\.)*send16\.com\//i;

/** Every <img> src in the HTML (quoted or not), with whether it's on Send16. */
export function imagesIn(html: string): Array<{ src: string; hosted: boolean }> {
  const out = new Map<string, boolean>();
  for (const tag of html.match(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi) ?? []) {
    const m = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
    const src = m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
    if (!src) continue;
    const shown = src.startsWith("data:") ? `${src.slice(0, 40)}...` : src;
    out.set(shown, OWN_HOST.test(src.startsWith("//") ? `https:${src}` : src));
  }
  return [...out].map(([src, hosted]) => ({ src, hosted }));
}

export interface WorkspaceTemplateRow {
  id: string;
  name: string;
  description?: string | null;
  category?: string;
  renderMode?: string;
  htmlSource?: string | null;
  contentJson?: { rawHtml?: string; designHarness?: Record<string, unknown> } & Record<string, unknown>;
  updatedAt?: string;
  createdAt?: string;
}

export function workspaceTemplateView(t: WorkspaceTemplateRow, includeHtml: boolean): Record<string, unknown> {
  const html = t.htmlSource || t.contentJson?.rawHtml || "";
  const images = imagesIn(html);
  const notHosted = images.filter((i) => !i.hosted && !/^(cid:|\{\{)/i.test(i.src));
  return {
    success: true,
    templateId: t.id,
    name: t.name,
    description: t.description ?? null,
    category: t.category,
    mode: t.renderMode,
    subject: null,
    subjectNote: "Templates don't carry a subject line. Set it on the campaign (create_campaign subject).",
    sizeKB: Math.round(Buffer.byteLength(html, "utf8") / 102.4) / 10,
    images,
    ...(notHosted.length ? { imagesNotHosted: notHosted.map((i) => i.src), howToFix: IMAGE_FIX_STEPS } : {}),
    design: t.contentJson?.designHarness ?? null,
    updatedAt: t.updatedAt,
    ...(includeHtml ? { html } : { html: undefined, htmlNote: "Pass includeHtml: true for the HTML." }),
    next: `To change it, edit the HTML and call save_template with templateId ${t.id}. render_email_preview with templateId ${t.id} shows it.`,
  };
}

// ── render_email_preview ───────────────────────────────────────────────────

/** Claude scales down images with a long edge over about 1568px. */
export const PREVIEW_SPLIT_HEIGHT = 1500;
export const DEFAULT_PREVIEW_VIEWS = ["desktop", "mobile"] as const;

export interface RenderArgs {
  templateId?: string;
  campaignId?: string;
  html?: string;
  views?: string[];
  contactSheet?: boolean;
}

/** POST /api/email-design/render (renderSchema). */
export function renderPreviewBody(a: RenderArgs): Record<string, unknown> {
  const sheetOnly = a.contactSheet === true && !a.views;
  return {
    ...(a.templateId ? { templateId: a.templateId } : a.campaignId ? { campaignId: a.campaignId } : { html: a.html }),
    ...(sheetOnly ? {} : { views: a.views ?? [...DEFAULT_PREVIEW_VIEWS] }),
    contactSheet: a.contactSheet === true,
    contactSheetOnly: sheetOnly,
    store: true,
    includeImages: true,
    splitHeight: PREVIEW_SPLIT_HEIGHT,
  };
}

// ── upload_images ──────────────────────────────────────────────────────────

/**
 * Inline data the model passes in one upload_images call. The hosted server
 * takes at most 4MB per request, and base64 is a third bigger than the file,
 * so this keeps a call comfortably under it.
 */
export const MAX_INLINE_CHARS_PER_CALL = 2_500_000;

export function inlineTooBigMessage(chars: number): string {
  const mb = (chars / (1024 * 1024)).toFixed(1);
  return (
    `Nothing was uploaded: the inline image data in this call is ${mb}MB, over the ${(MAX_INLINE_CHARS_PER_CALL / (1024 * 1024)).toFixed(1)}MB a single call can carry. ` +
    "Send one or two images per call, pass https URLs instead of data, or use create_upload_link for big files (the client drops them on a page and you read the hosted URLs with get_upload_link)."
  );
}
