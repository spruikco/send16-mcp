/**
 * OAuth for the hosted MCP server (mcp.send16.com), per the MCP authorization
 * spec (revision 2026-07-28).
 *
 * The MCP server is the protected resource. The Send16 API is the
 * authorization server (api.send16.com/.well-known/oauth-authorization-server,
 * routes/oauth.ts in packages/api). This module is what the HTTP transport in
 * index.ts needs to play its part:
 *
 *   - Protected Resource Metadata (RFC 9728) at
 *     /.well-known/oauth-protected-resource and the path-suffixed form;
 *   - the 401 + WWW-Authenticate challenge that makes claude.ai, ChatGPT and
 *     other clients start the sign-in flow (a 200 never does);
 *   - validation of OAuth access tokens (s16at_...) against the API, with the
 *     audience checked against this server (RFC 8707);
 *   - a 403 insufficient_scope challenge when a read-only connection calls a
 *     tool that changes things, so the client can ask for more access.
 *
 * sk_live_ API keys keep working exactly as before: they're passed through to
 * the API, which validates them on every call.
 */
import { createHash } from "node:crypto";

export const OAUTH_SCOPES = ["read", "write"] as const;
export const ACCESS_TOKEN_PREFIX = "s16at_";

export interface GateConfig {
  /** Public origin of this MCP server, e.g. https://mcp.send16.com */
  publicUrl: string;
  /** Authorization server issuer, e.g. https://api.send16.com */
  issuer: string;
}

function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

/** The resource identifier for the MCP endpoint at `path` (no trailing slash, per spec guidance). */
export function resourceFor(cfg: GateConfig, path: string): string {
  const base = stripTrailingSlash(cfg.publicUrl);
  const clean = stripTrailingSlash((path || "/").split("?")[0]);
  return clean && clean !== "/" ? `${base}${clean}` : base;
}

const PRM_PREFIX = "/.well-known/oauth-protected-resource";

/** Is this request for protected resource metadata? Returns the MCP path it describes. */
export function prmPathFor(urlPath: string): string | null {
  const p = urlPath.split("?")[0];
  if (p === PRM_PREFIX || p === `${PRM_PREFIX}/`) return "/";
  if (p.startsWith(`${PRM_PREFIX}/`)) return p.slice(PRM_PREFIX.length);
  return null;
}

/** RFC 9728 document. `resource` must equal the URL the user typed into the client, path included. */
export function protectedResourceMetadata(cfg: GateConfig, mcpPath: string) {
  return {
    resource: resourceFor(cfg, mcpPath),
    authorization_servers: [stripTrailingSlash(cfg.issuer)],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Send16",
    resource_documentation: "https://send16.com/mcp",
  };
}

/** Where a client should look for this endpoint's metadata. */
export function resourceMetadataUrl(cfg: GateConfig, mcpPath: string): string {
  const base = stripTrailingSlash(cfg.publicUrl);
  const clean = stripTrailingSlash((mcpPath || "/").split("?")[0]);
  return clean && clean !== "/" ? `${base}${PRM_PREFIX}${clean}` : `${base}${PRM_PREFIX}`;
}

function quote(v: string): string {
  return `"${v.replace(/["\\]/g, "")}"`;
}

/** The Bearer challenge for 401 (sign in) and 403 (insufficient_scope) responses. */
export function wwwAuthenticate(
  cfg: GateConfig,
  mcpPath: string,
  opts: { error?: "invalid_token" | "insufficient_scope"; description?: string; scope?: string } = {},
): string {
  const parts: string[] = [];
  if (opts.error) parts.push(`error=${quote(opts.error)}`);
  if (opts.description) parts.push(`error_description=${quote(opts.description)}`);
  parts.push(`resource_metadata=${quote(resourceMetadataUrl(cfg, mcpPath))}`);
  parts.push(`scope=${quote(opts.scope ?? OAUTH_SCOPES.join(" "))}`);
  return `Bearer ${parts.join(", ")}`;
}

export type BearerKind = "none" | "oauth" | "api_key";

export function classifyBearer(token: string): BearerKind {
  if (!token) return "none";
  if (token.startsWith(ACCESS_TOKEN_PREFIX)) return "oauth";
  return "api_key";
}

/** True when the token's audience is this server (same origin; every path is the same server). */
export function audienceMatches(aud: unknown, cfg: GateConfig): boolean {
  if (typeof aud !== "string") return false;
  try {
    return new URL(aud).origin === new URL(cfg.publicUrl).origin;
  } catch {
    return false;
  }
}

// ── Scope needed by a JSON-RPC body ────────────────────────────────────────

type ReadOnlyLookup = (toolName: string) => boolean;

/**
 * 'write' when the body calls a tool that changes something (or a tool we
 * don't know, to be safe), otherwise null. Batches are checked as a whole.
 */
export function requiredScope(body: unknown, isReadOnly: ReadOnlyLookup): "write" | null {
  const msgs = Array.isArray(body) ? body : [body];
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    const msg = m as { method?: unknown; params?: { name?: unknown } };
    if (msg.method !== "tools/call") continue;
    const name = msg.params?.name;
    if (typeof name !== "string" || !isReadOnly(name)) return "write";
  }
  return null;
}

// ── Token verification against the authorization server ────────────────────

export type TokenCheck =
  | { status: "active"; scopes: string[]; aud: string; exp: number; clientId: string }
  | { status: "inactive" }
  | { status: "unavailable" };

type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Checks access tokens with GET {issuer}/oauth/token-info, caching live
 * answers for up to a minute (never past the token's expiry) and dead ones
 * for a few seconds. Revocation still bites immediately where it matters:
 * every tool call goes to the API, which re-validates the token itself.
 */
export class TokenVerifier {
  private cache = new Map<string, { check: TokenCheck; until: number }>();

  constructor(
    private readonly issuer: string,
    private readonly fetchFn: FetchLike,
    private readonly userAgent: string,
    private readonly now: () => number = Date.now,
    private readonly positiveTtlMs = 60_000,
    private readonly negativeTtlMs = 5_000,
  ) {}

  async check(token: string): Promise<TokenCheck> {
    const key = createHash("sha256").update(token).digest("hex");
    const hit = this.cache.get(key);
    const t = this.now();
    if (hit && hit.until > t) return hit.check;

    let check: TokenCheck;
    try {
      const res = await this.fetchFn(`${stripTrailingSlash(this.issuer)}/oauth/token-info`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": this.userAgent },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status === 401) {
        check = { status: "inactive" };
      } else if (res.status !== 200) {
        return { status: "unavailable" };
      } else {
        const j = (await res.json()) as { active?: boolean; scope?: string; aud?: string; exp?: number; client_id?: string };
        check = j.active
          ? {
              status: "active",
              scopes: (j.scope || "").split(/\s+/).filter(Boolean),
              aud: String(j.aud || ""),
              exp: Number(j.exp || 0),
              clientId: String(j.client_id || ""),
            }
          : { status: "inactive" };
      }
    } catch {
      return { status: "unavailable" };
    }

    const until =
      check.status === "active"
        ? Math.min(t + this.positiveTtlMs, check.exp * 1000)
        : t + this.negativeTtlMs;
    if (this.cache.size > 10_000) this.cache.clear();
    this.cache.set(key, { check, until });
    return check;
  }
}
