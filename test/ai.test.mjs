import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { start } from "./server.mjs";

let s;
const clients = [];
before(async () => { s = await start(); });
after(async () => { await Promise.all(clients.map((c) => c.close())); await s.stop(); });

async function connect(can_write) {
  const { id, token } = (await s.ai("/tokens", "POST", { name: "test", can_write })).json;
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(s.url + "/mcp"), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  const use = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  return { id, token, use, tools: async () => (await client.listTools()).tools.map((t) => t.name).sort() };
}
const license = async (body) => (await s.admin("", "POST", { product: "my-app", ...body })).json;
const activate = (key, machine_id) => s.send("/v1/activate", "POST", { key, machine_id, product: "my-app" });

test("needs its own valid token, and tokens can't reach the admin API", async () => {
  assert.equal((await s.send("/mcp", "POST", {})).status, 401);
  assert.equal((await s.send("/mcp", "POST", {}, { authorization: "Bearer admin-test-token" })).status, 401);
  assert.equal((await s.send("/testslug/admin/api/ai")).status, 401);
  const a = await connect(true);
  assert.equal((await s.send("/testslug/admin/api/licenses", "GET", undefined, { authorization: `Bearer ${a.token}` })).status, 401);
  await s.ai("/tokens/" + a.id, "DELETE");
  assert.equal((await s.send("/mcp", "POST", {}, { authorization: `Bearer ${a.token}` })).status, 401);
});

test("read-only tokens can look but not change, and never see keys", async () => {
  const a = await connect(false);
  assert.deepEqual(await a.tools(), ["get_license", "search_licenses"]);
  const { id, key } = await license({ email: "full@example.com", max_machines: 1 });
  await license({ email: "roomy@example.com" });
  await activate(key, "pc");
  const full = await a.use("search_licenses", { at_machine_limit: true });
  assert.deepEqual(full.licenses.map((l) => l.id), [id]);
  assert.equal((await a.use("search_licenses", { query: key })).licenses[0].id, id);
  assert.equal((await a.use("search_licenses", { status: "suspended" })).licenses.length, 0);
  const one = await a.use("get_license", { license_id: id });
  assert.equal(one.machines[0].machine_id, "pc");
  assert.ok(!JSON.stringify([full, one]).includes(key));
  const r = await a.use("free_machine", { license_id: id, machine_id: "pc" }).catch((e) => ({ error: e.message }));
  assert.ok(r.error);
  assert.equal((await a.use("get_license", { license_id: id })).machines_used, 1);
});

test("freeing a machine is immediate and logged", async () => {
  const a = await connect(true);
  const { id, key } = await license({ max_machines: 1 });
  await activate(key, "old");
  assert.equal((await activate(key, "new")).status, 409);
  assert.ok((await a.use("free_machine", { license_id: id, machine_id: "typo" })).error);
  assert.equal((await a.use("free_machine", { license_id: id, machine_id: "old" })).status, "done");
  assert.equal((await activate(key, "new")).status, 200);
  const log = (await s.ai("")).json.recent[0];
  assert.deepEqual([log.action, log.license_id, log.args.machine_id], ["free_machine", id, "old"]);
});

test("a new license exists only after approval, and only once", async () => {
  const a = await connect(true), other = await connect(true);
  const { request_id } = await a.use("request_new_license", {
    product: "my-app", email: "beta@example.com", max_machines: 2, expires_on: "2099-01-31",
    mode: "floating", plan: "team", features: ["ai", "sync"], lease_seconds: 600,
  });
  const found = async () => (await s.admin("?q=beta@example.com")).json.licenses;
  assert.equal((await found()).length, 0);
  assert.equal((await a.use("check_request", { request_id })).key, undefined);
  const both = await Promise.all([1, 2].map(() => s.ai("/requests/" + request_id, "POST", { approve: true })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const [l] = await found();
  assert.equal((await found()).length, 1);
  assert.deepEqual([l.max_machines, l.expires_at, l.mode, l.plan], [2, Date.parse("2099-01-31T23:59:59Z") / 1000, "floating", "team"]);
  assert.deepEqual(l.features, ["ai", "sync"]);
  const done = await a.use("check_request", { request_id });
  assert.equal(done.license_id, l.id);
  assert.equal((await activate(done.key, "pc")).status, 200);
  assert.equal((await s.admin("/" + l.id)).json.key, done.key);
  assert.ok((await other.use("check_request", { request_id })).error);

  // Key rotation via MCP requires approval and returns the rotated key via check_request
  const rot = await a.use("request_key_rotation", { license_id: l.id, clear_activations: true, reason: "leaked" });
  assert.equal(rot.status, "pending");
  assert.equal((await s.ai("/requests/" + rot.request_id, "POST", { approve: true })).status, 200);
  const rotDone = await a.use("check_request", { request_id: rot.request_id });
  assert.equal(rotDone.status, "done");
  assert.ok(rotDone.key && rotDone.key !== done.key);
  assert.equal((await activate(done.key, "pc")).status, 404);
  assert.equal((await activate(rotDone.key, "pc")).status, 200);
});

test("suspensions wait for approval, and rejecting or revoking stops them", async () => {
  const a = await connect(true);
  const { id, key } = await license({});
  const request = async (suspended) => (await a.use("request_suspension", { license_id: id, suspended, reason: "chargeback" })).request_id;
  const decide = (r, approve) => s.ai("/requests/" + r, "POST", { approve });
  const first = await request(true);
  assert.equal((await activate(key, "pc")).status, 200);
  await decide(first, false);
  assert.equal((await decide(first, true)).status, 409);
  assert.equal((await activate(key, "pc")).status, 200);
  await decide(await request(true), true);
  assert.equal((await activate(key, "pc")).json.error, "suspended");
  await decide(await request(false), true);
  assert.equal((await activate(key, "pc")).status, 200);
  const last = await request(true);
  await s.ai("/tokens/" + a.id, "DELETE");
  assert.equal((await decide(last, true)).status, 409);
});

test("clients on the 2025 protocol still work", async () => {
  const { token } = (await s.ai("/tokens", "POST", { name: "old" })).json;
  const r = await s.send("/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } } },
  { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" });
  assert.equal(r.status, 200);
  assert.match(r.text, /"protocolVersion":"2025-06-18"/);
});
