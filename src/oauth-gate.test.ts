/**
 * Unit tests for oauth-gate.ts: what the hosted MCP server tells clients so
 * they can find the Send16 sign-in, and how it checks the tokens they bring.
 *
 * Run: npx tsx src/oauth-gate.test.ts
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  TokenVerifier,
  audienceMatches,
  classifyBearer,
  protectedResourceMetadata,
  prmPathFor,
  requiredScope,
  resourceFor,
  resourceMetadataUrl,
  wwwAuthenticate,
} from "./oauth-gate.js";
import { TOOL_ANNOTATIONS } from "./tool-annotations.js";

const cfg = { publicUrl: "https://mcp.send16.com", issuer: "https://api.send16.com" };

test("protected resource metadata names the exact URL the user entered and the issuer", () => {
  assert.equal(prmPathFor("/.well-known/oauth-protected-resource"), "/");
  assert.equal(prmPathFor("/.well-known/oauth-protected-resource/mcp"), "/mcp");
  assert.equal(prmPathFor("/mcp"), null);
  const root = protectedResourceMetadata(cfg, "/");
  assert.equal(root.resource, "https://mcp.send16.com");
  assert.deepEqual(root.authorization_servers, ["https://api.send16.com"]);
  assert.deepEqual(root.scopes_supported, ["read", "write"]);
  assert.ok(!root.scopes_supported.includes("offline_access" as never), "PRM must not advertise offline_access");
  assert.equal(protectedResourceMetadata(cfg, "/mcp").resource, "https://mcp.send16.com/mcp");
  assert.equal(resourceFor(cfg, "/mcp/"), "https://mcp.send16.com/mcp");
});

test("the 401 challenge points at the metadata for the path that was called", () => {
  assert.equal(resourceMetadataUrl(cfg, "/"), "https://mcp.send16.com/.well-known/oauth-protected-resource");
  assert.equal(resourceMetadataUrl(cfg, "/mcp"), "https://mcp.send16.com/.well-known/oauth-protected-resource/mcp");
  const h = wwwAuthenticate(cfg, "/");
  assert.match(h, /^Bearer /);
  assert.match(h, /resource_metadata="https:\/\/mcp\.send16\.com\/\.well-known\/oauth-protected-resource"/);
  assert.match(h, /scope="read write"/);
  const s = wwwAuthenticate(cfg, "/mcp", { error: "insufficient_scope", scope: "read write", description: 'needs "write"' });
  assert.match(s, /error="insufficient_scope"/);
  assert.match(s, /error_description="needs write"/, "quotes inside values are stripped");
});

test("bearer classification keeps sk_live_ keys on the old path", () => {
  assert.equal(classifyBearer(""), "none");
  assert.equal(classifyBearer("s16at_abc"), "oauth");
  assert.equal(classifyBearer("sk_live_abc"), "api_key");
});

test("audience must be this server's origin", () => {
  assert.ok(audienceMatches("https://mcp.send16.com", cfg));
  assert.ok(audienceMatches("https://mcp.send16.com/mcp", cfg));
  assert.equal(audienceMatches("https://mcp.other.example", cfg), false);
  assert.equal(audienceMatches(undefined, cfg), false);
});

test("write scope is required for any tool that is not read-only, and for unknown tools", () => {
  const ro = (n: string) => TOOL_ANNOTATIONS[n]?.readOnlyHint === true;
  assert.equal(requiredScope({ method: "tools/list" }, ro), null);
  assert.equal(requiredScope({ method: "tools/call", params: { name: "whoami" } }, ro), null);
  assert.equal(requiredScope({ method: "tools/call", params: { name: "list_contacts" } }, ro), null);
  assert.equal(requiredScope({ method: "tools/call", params: { name: "send_email" } }, ro), "write");
  assert.equal(requiredScope({ method: "tools/call", params: { name: "delete_contact" } }, ro), "write");
  assert.equal(requiredScope({ method: "tools/call", params: { name: "no_such_tool" } }, ro), "write");
  // The design handoff tools: reading a template back is read-only; saving,
  // deleting and previews (which store files) need write.
  assert.equal(requiredScope({ method: "tools/call", params: { name: "get_workspace_template" } }, ro), null);
  assert.equal(requiredScope({ method: "tools/call", params: { name: "delete_workspace_template" } }, ro), "write");
  assert.equal(requiredScope({ method: "tools/call", params: { name: "save_template" } }, ro), "write");
  assert.equal(requiredScope({ method: "tools/call", params: { name: "render_email_preview" } }, ro), "write");
  assert.equal(requiredScope([{ method: "tools/call", params: { name: "whoami" } }, { method: "tools/call", params: { name: "send_email" } }], ro), "write");
});

test("token verifier caches live answers no longer than a minute or the token's expiry", async () => {
  let t = 1_000_000_000_000;
  let calls = 0;
  let active = true;
  const v = new TokenVerifier("https://api.send16.com", async (url, init) => {
    calls++;
    assert.equal(url, "https://api.send16.com/oauth/token-info");
    assert.equal(init.headers.authorization, "Bearer s16at_x");
    return active
      ? { status: 200, json: async () => ({ active: true, scope: "read write", aud: "https://mcp.send16.com", exp: Math.floor(t / 1000) + 3600, client_id: "c" }) }
      : { status: 401, json: async () => ({ active: false }) };
  }, "test", () => t);
  const a = await v.check("s16at_x");
  assert.equal(a.status, "active");
  await v.check("s16at_x");
  assert.equal(calls, 1, "cached");
  active = false;
  t += 61_000;
  assert.equal((await v.check("s16at_x")).status, "inactive", "re-checked after a minute");
  assert.equal(calls, 2);
});

test("token verifier reports an outage instead of a false 401", async () => {
  const v = new TokenVerifier("https://api.send16.com", async () => { throw new Error("ECONNREFUSED"); }, "test");
  assert.equal((await v.check("s16at_x")).status, "unavailable");
  const v5 = new TokenVerifier("https://api.send16.com", async () => ({ status: 502, json: async () => ({}) }), "test");
  assert.equal((await v5.check("s16at_x")).status, "unavailable");
});
