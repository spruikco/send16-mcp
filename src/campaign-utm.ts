/**
 * The `utm` input on create_campaign / update_campaign, mapped onto the API's
 * utmConfig, and the effective values a send will put on every link.
 *
 * This package publishes to npm standalone and can't import @send16/shared,
 * so effectiveUtm mirrors resolveCampaignUtm there (packages/shared/src/lib/utm.ts).
 * packages/api/src/tests/mcp-contract.test.ts checks the two agree and that
 * every key sent here survives the real create and update schemas.
 */

export interface UtmInput {
  enabled?: boolean;
  source?: string;
  medium?: string;
  campaign?: string;
}

export interface StoredUtm {
  enabled?: boolean;
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
}

/** The body fragment for the API: `{ utmConfig }` with only the keys given, or nothing. */
export function buildUtmPatch(utm: UtmInput | undefined): { utmConfig?: UtmInput } {
  if (!utm) return {};
  const out: UtmInput = {};
  if (typeof utm.enabled === "boolean") out.enabled = utm.enabled;
  for (const key of ["source", "medium", "campaign"] as const) {
    // An empty string is meaningful: it clears the value back to the default.
    if (typeof utm[key] === "string") out[key] = utm[key]!.trim();
  }
  return Object.keys(out).length > 0 ? { utmConfig: out } : {};
}

function slugify(name: string | undefined, id: string): string {
  const slug = String(name ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug || id;
}

/** What every link in this campaign will carry, as the tool result shows it. */
export function effectiveUtm(row: { id: string; name?: string; utmConfig?: StoredUtm | null }):
  | { enabled: true; source: string; medium: string; campaign: string }
  | { enabled: false } {
  const cfg = row.utmConfig;
  if (!cfg?.enabled) return { enabled: false };
  const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    enabled: true,
    source: clean(cfg.source) || "send16",
    medium: clean(cfg.medium) || "email",
    campaign: clean(cfg.campaign) || slugify(row.name, row.id),
  };
}
