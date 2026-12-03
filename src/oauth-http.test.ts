/**
 * End-to-end check of the hosted MCP server's OAuth gate: boots the real
 * server (index.ts in HTTP mode) against a stub Send16 API that plays the
 * authorization server's /oauth/token-info and two REST routes, then talks to
 * it the way claude.ai does.
 *
 *   - no credentials -> 401 + WWW-Authenticate pointing at the metadata
 *   - protected resource metadata at both well-known paths
 *   - a live OAuth token -> initialize + a real tool call, with the token
 *     forwarded to the API
 *   - a read-only token calling a write tool -> 403 insufficient_scope
 *   - a token for another audience, or a revoked one -> 401 invalid_token
 *   - sk_live_ API keys still work exactly as before
 *
 * Run: npx tsx src/oauth-http.test.ts
 */
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`OK ${name}`);
  } catch (err: any) {
    failed++;
    console.log(`FAIL ${name}\n  ${err?.stack || err}`);
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

// ── Stub Send16 API (authorization server + REST) ──────────────────────────
const mcpPort = await freePort();
const PUBLIC_URL = `http://localhost:${mcpPort}`;
const live = new Map<string, { scope: string; aud: string }>([
  ["s16at_good", { scope: "read write", aud: PUBLIC_URL }],
  ["s16at_readonly", { scope: "read", aud: PUBLIC_URL }],
  ["s16at_otheraud", { scope: "read write", aud: "https://elsewhere.example" }],
]);
const seenAuth: string[] = [];
let tokenInfoCalls = 0;

const stub = http.createServer((req, res) => {
  const auth = String(req.headers.authorization || "");
  const token = auth.replace(/^Bearer /, "");
  const send = (status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };
  if (req.url === "/oauth/token-info") {
    tokenInfoCalls++;
    const t = live.get(token);
    return t
      ? send(200, { active: true, scope: t.scope, aud: t.aud, exp: Math.floor(Date.now() / 1000) + 3600, client_id: "c1" })
      : send(401, { active: false });
  }
  if (req.url?.startsWith("/api/")) {
    seenAuth.push(auth);
    if (token.startsWith("s16at_") && !live.has(token)) return send(401, { success: false, error: { code: "UNAUTHORIZED", message: "revoked" } });
    if (req.url === "/api/workspace/current") {
      return send(200, { success: true, data: { id: "ws1", name: "Spruik", plan: "pro", emailsUsed: 1, emailsLimit: 1000 } });
    }
    return send(200, { success: true, data: {} });
  }
  send(404, {});
});
await new Promise<void>((r) => stub.listen(0, "127.0.0.1", () => r()));
const stubUrl = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;

// ── Boot the real MCP server ───────────────────────────────────────────────
const here = dirname(fileURLToPath(import.meta.url));
const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", join(here, "index.ts")], {
  cwd: join(here, ".."),
  env: {
    ...process.env,
    SEND16_MCP_PORT: String(mcpPort),
    SEND16_API_URL: stubUrl,
    SEND16_API_KEY: "",
    SEND16_MCP_PUBLIC_URL: PUBLIC_URL,
    SEND16_MCP_TOKEN_CACHE_SEC: "0",
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let childLog = "";
child.stderr?.on("data", (d) => { childLog += String(d); });

const base = `http://127.0.0.1:${mcpPort}`;
for (let i = 0; i < 100; i++) {
  try {
    await fetch(`${base}/.well-known/oauth-protected-resource`);
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "oauth-test", version: "1" } } };

async function rpc(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // Streamable HTTP answers as SSE: pull the JSON out of the data: lines.
  const dataLines = text.split(/\r?\n/).filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  let json: any = null;
  try {
    json = JSON.parse(dataLines.length ? dataLines[dataLines.length - 1] : text);
  } catch {
    /* empty body (202 for notifications) */
  }
  return { res, json };
}

async function connect(credential: string) {
  const init = await rpc("/", INIT, { authorization: `Bearer ${credential}` });
  assert.equal(init.res.status, 200, `initialize: ${init.res.status} ${JSON.stringify(init.json)}`);
  const sid = init.res.headers.get("mcp-session-id")!;
  assert.ok(sid);
  await rpc("/", { jsonrpc: "2.0", method: "notifications/initialized" }, { authorization: `Bearer ${credential}`, "mcp-session-id": sid });
  return sid;
}

try {
  await test("no credentials: 401 with a WWW-Authenticate challenge, even for initialize", async () => {
    const { res } = await rpc("/", INIT);
    assert.equal(res.status, 401);
    const h = res.headers.get("www-authenticate") || "";
    assert.match(h, /^Bearer /);
    assert.ok(h.includes(`resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource"`), h);
    assert.match(h, /scope="read write"/);
    assert.match(res.headers.get("access-control-expose-headers") || "", /WWW-Authenticate/);
  });

  await test("a path-style MCP URL points at the path-suffixed metadata", async () => {
    const { res } = await rpc("/mcp", INIT);
    assert.equal(res.status, 401);
    assert.ok((res.headers.get("www-authenticate") || "").includes(`${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`));
  });

  await test("protected resource metadata at both well-known paths", async () => {
    const root = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json() as any;
    assert.equal(root.resource, PUBLIC_URL);
    assert.deepEqual(root.authorization_servers, [stubUrl]);
    const sub = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json() as any;
    assert.equal(sub.resource, `${PUBLIC_URL}/mcp`);
  });

  await test("live OAuth token: initialize and a tool call, token forwarded to the API", async () => {
    const sid = await connect("s16at_good");
    const before = seenAuth.length;
    const call = await rpc("/", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } }, { authorization: "Bearer s16at_good", "mcp-session-id": sid });
    assert.equal(call.res.status, 200);
    assert.ok(!call.json.result.isError, JSON.stringify(call.json));
    assert.match(JSON.stringify(call.json.result.content), /Spruik/);
    assert.equal(seenAuth[before], "Bearer s16at_good");
  });

  await test("read-only token: reads work, a write tool gets 403 insufficient_scope", async () => {
    const sid = await connect("s16at_readonly");
    const read = await rpc("/", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whoami", arguments: {} } }, { authorization: "Bearer s16at_readonly", "mcp-session-id": sid });
    assert.equal(read.res.status, 200);
    const write = await rpc("/", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_contact", arguments: { email: "a@b.co" } } }, { authorization: "Bearer s16at_readonly", "mcp-session-id": sid });
    assert.equal(write.res.status, 403);
    const h = write.res.headers.get("www-authenticate") || "";
    assert.match(h, /error="insufficient_scope"/);
    assert.match(h, /scope="read write"/);
    assert.match(h, /resource_metadata=/);
  });

  await test("token issued for another resource: 401 invalid_token", async () => {
    const { res } = await rpc("/", INIT, { authorization: "Bearer s16at_otheraud" });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") || "", /error="invalid_token"/);
  });

  await test("revoked token: the next request gets 401 so the client re-authorises", async () => {
    live.set("s16at_temp", { scope: "read write", aud: PUBLIC_URL });
    const sid = await connect("s16at_temp");
    live.delete("s16at_temp");
    const { res } = await rpc("/", { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "whoami", arguments: {} } }, { authorization: "Bearer s16at_temp", "mcp-session-id": sid });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") || "", /invalid_token/);
  });

  await test("sk_live_ API keys still work, without a token-info lookup", async () => {
    const calls = tokenInfoCalls;
    const sid = await connect("sk_live_legacykey");
    const before = seenAuth.length;
    const call = await rpc("/", { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "whoami", arguments: {} } }, { authorization: "Bearer sk_live_legacykey", "mcp-session-id": sid });
    assert.equal(call.res.status, 200);
    assert.equal(seenAuth[before], "Bearer sk_live_legacykey");
    assert.equal(tokenInfoCalls, calls);
  });
} finally {
  child.kill();
  stub.close();
}

if (failed) console.log(`\n--- server log ---\n${childLog}`);
console.log(failed ? `\n${failed} test(s) failed` : "\nall hosted OAuth gate tests passed");
process.exit(failed ? 1 : 0);
