/**
 * Register this MCP server in a Chord workspace and give its tools to a teammate.
 *
 *   npm run chord:connect
 *
 * Reads from .env: CHORD_API_KEY, CHORD_WORKSPACE_ID, CHORD_TEAMMATE_ID, MCP_AUTH_TOKEN,
 * and optionally CHORD_BASE_URL (default https://api.chordhq.xyz) and MCP_SERVER_URL
 * (default https://station-abc-fuel-attendant.vercel.app/mcp).
 *
 * Safe to re-run: reuses an already-registered server with the same URL and brings its
 * identity binding up to date.
 * The API key needs: teammate:read, teammate:update, mcp:create, mcp:read, mcp:manage.
 *
 * Identity: only the four order tools are bound to the verified customer
 * ({{chord.sender_id}} → customer_id). A server-wide templated header would make Chord block
 * EVERY tool (prices included) in chats without a verified sender, like the builder console.
 */
const need = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) {
    console.error(`✗ ${k} is not set in .env`);
    process.exit(1);
  }
  return v;
};

const base = (process.env.CHORD_BASE_URL ?? "https://api.chordhq.xyz").replace(/\/$/, "");
const key = need("CHORD_API_KEY");
const ws = need("CHORD_WORKSPACE_ID");
const teammate = need("CHORD_TEAMMATE_ID");
const mcpToken = need("MCP_AUTH_TOKEN");
const serverUrl = process.env.MCP_SERVER_URL ?? "https://station-abc-fuel-attendant.vercel.app/mcp";
const SERVER_NAME = "Station ABC fuel";
const ORDER_TOOLS = ["create_fuel_order", "verify_payment", "get_order_status", "cancel_order"];
const IDENTITY = {
  headers: {}, // no templated headers: see note above
  argument_bindings: ORDER_TOOLS.map((tool) => ({ tool, argument: "customer_id", value: "{{chord.sender_id}}" })),
};

type Json = any; // Chord responses vary by endpoint; we read them defensively.

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json: Json = text;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    /* keep text */
  }
  return { status: res.status, json };
}

const list = (j: Json): Json[] =>
  Array.isArray(j) ? j : (j?.data ?? j?.items ?? j?.mcp_servers ?? j?.servers ?? j?.teammates ?? j?.results ?? []);

function fail(step: string, r: { status: number; json: Json }): never {
  console.error(`✗ ${step} failed: HTTP ${r.status}\n${JSON.stringify(r.json, null, 2)}`);
  process.exit(1);
}

// 1. Key works, teammate exists
let r = await api("GET", "/v1/teammates");
if (r.status !== 200) fail("Listing teammates (is CHORD_API_KEY right?)", r);
const teammates = list(r.json);
const tm = teammates.find((t: Json) => [t.id, t.identifier, t.slug, t.teammate_id].includes(teammate));
console.log(`✓ API key works. Teammates: ${teammates.map((t: Json) => `${t.display_name ?? t.name} (${t.id})`).join(", ") || "(none listed)"}`);
if (!tm) console.warn(`! Teammate ${teammate} wasn't in that list; continuing, the assign step will confirm it.`);

// 2. Register (or reuse) the MCP server
r = await api("GET", `/v1/workspaces/${encodeURIComponent(ws)}/mcp-servers`);
if (r.status !== 200) fail("Listing MCP servers (is CHORD_WORKSPACE_ID right?)", r);
let server = list(r.json).find((s: Json) => s.url === serverUrl);
if (server) {
  console.log(`✓ Already registered: ${server.id}`);
  r = await api("PUT", `/v1/workspaces/${encodeURIComponent(ws)}/mcp-servers/${server.id}`, {
    ...IDENTITY,
    auth_token: mcpToken, // re-send so a rotated MCP_AUTH_TOKEN is picked up
    enabled: true,
  });
  if (r.status >= 300) fail("Updating the server's identity binding", r);
  console.log("✓ Identity bound per order tool: customer_id ← {{chord.sender_id}}; templated headers removed");
} else {
  r = await api("POST", `/v1/workspaces/${encodeURIComponent(ws)}/mcp-servers`, {
    name: SERVER_NAME,
    url: serverUrl,
    transport: "streamable_http",
    auth_type: "bearer",
    auth_token: mcpToken,
    enabled: true,
    // Chord fills customer_id per conversation; the model can't choose whose orders it touches.
    ...IDENTITY,
  });
  if (r.status >= 300) fail("Registering the MCP server", r);
  server = r.json?.data ?? r.json;
  console.log(`✓ Registered MCP server: ${server.id}`);
}
const serverId: string = server.id;

// 3. Can Chord reach it?
r = await api("POST", `/v1/workspaces/${encodeURIComponent(ws)}/mcp-servers/${serverId}/health`);
const health = r.json?.data ?? r.json;
console.log(`${health?.status === "ok" ? "✓" : "✗"} Health from Chord: HTTP ${r.status}, status=${health?.status ?? "?"}${health?.error ? `, error=${health.error}` : ""}`);

r = await api("POST", `/v1/workspaces/${encodeURIComponent(ws)}/mcp-servers/${serverId}/tools`);
const tools = list(r.json?.data?.tools ? r.json.data.tools : r.json?.tools ?? r.json);
console.log(`${tools.length === 6 ? "✓" : "!"} Tools Chord discovered (${tools.length}): ${tools.map((t: Json) => t.name).join(", ")}`);

// 4. Give the tools to the teammate (keeps any servers it already has)
r = await api("PUT", `/v1/teammates/${encodeURIComponent(teammate)}`, { add_mcp_server_ids: [serverId] });
if (r.status >= 300) {
  console.warn(`! add_mcp_server_ids returned HTTP ${r.status}; trying the /mcp-servers endpoint`);
  const cur = await api("GET", `/v1/teammates/${encodeURIComponent(teammate)}/mcp-servers`);
  const ids = new Set<string>(list(cur.json?.mcp_server_ids ?? cur.json).map((x: Json) => (typeof x === "string" ? x : x.id)));
  ids.add(serverId);
  r = await api("PUT", `/v1/teammates/${encodeURIComponent(teammate)}/mcp-servers`, { mcp_server_ids: [...ids] });
  if (r.status >= 300) fail("Assigning the server to the teammate", r);
}
const after = await api("GET", `/v1/teammates/${encodeURIComponent(teammate)}/mcp-servers`);
console.log(`✓ Teammate ${teammate} MCP servers: ${JSON.stringify(after.json?.mcp_server_ids ?? list(after.json).map((x: Json) => x.id ?? x))}`);
console.log("\nNext: in Chord, open the teammate → Settings → Tools and check the tools show On, then test in its chat.");
