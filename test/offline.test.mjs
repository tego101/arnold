// An offline license file can't be recalled, so nobody may collect more of them than they paid for.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { verify } from "../clients/js/license.mjs";
import { start } from "./server.mjs";

let s;
before(async () => { s = await start(); });
after(() => s.stop());

const DAY = 86400, NOW = Math.floor(Date.now() / 1000);
const make = async (body) => (await s.admin("", "POST", { product: "app", mode: "offline", max_machines: 1, ...body })).json;
const portal = (path, body) => s.send("/v1/portal/" + path, "POST", body);
const file = (key, machine_id) => portal("offline-file", { key, machine_id });
const api = (path, key, machine_id) => s.send("/v1/" + path, "POST", { key, machine_id, product: "app" });
const seats = async (key) => (await portal("license", { key })).json.activations;

test("a machine with an offline file keeps its seat, whichever way the customer tries to free it", async () => {
  const l = await make();
  assert.equal((await file(l.key, "pc-1")).status, 200);
  for (const r of [
    await portal("deactivate", { key: l.key, machine_id: "pc-1" }),
    await api("deactivate", l.key, "pc-1"),
    await api("release", l.key, "pc-1"),
  ]) {
    assert.equal(r.status, 409);
    assert.equal(r.json.error, "offline_locked");
  }
  assert.equal((await file(l.key, "pc-2")).json.error, "limit_reached");
  assert.equal((await file(l.key, "pc-1")).status, 200, "the same machine can download its file again");
  assert.equal((await seats(l.key)).length, 1);
});

test("machines without an offline file can still be freed", async () => {
  const l = await make();
  assert.equal((await api("activate", l.key, "pc-1")).status, 200);
  assert.equal((await portal("deactivate", { key: l.key, machine_id: "pc-1" })).status, 200);
  assert.equal((await portal("deactivate", { key: l.key, machine_id: "never-seen" })).status, 200);
  assert.equal((await file(l.key, "pc-2")).status, 200);
});

test("stale cleanup, replacing the oldest machine, leases and the nightly job don't free it either", async () => {
  const l = await make({ stale_days: 1, evict_lru: true });
  await file(l.key, "pc-1");
  await s.db.prepare("UPDATE activations SET last_seen = ? WHERE license_id = ?").bind(NOW - 30 * DAY, l.id).run();
  assert.equal((await api("activate", l.key, "pc-2")).json.error, "limit_reached");
  assert.equal((await file(l.key, "pc-2")).json.error, "limit_reached");

  await s.db.prepare("UPDATE activations SET expires_at = ? WHERE license_id = ?").bind(NOW - 60, l.id).run();
  const lease = await make({ mode: "floating" });
  await api("activate", lease.key, "pc-9");
  await s.db.prepare("UPDATE activations SET expires_at = ? WHERE license_id = ?").bind(NOW - 60, lease.id).run();
  await s.nightly();
  const left = (await s.db.prepare("SELECT license_id FROM activations WHERE license_id IN (?, ?)").bind(l.id, lease.id).all()).results;
  assert.deepEqual(left.map((a) => a.license_id), [l.id], "the nightly job removes the ended lease only");
  assert.deepEqual((await seats(l.key)).map((a) => a.machine_id), ["pc-1"]);
});

test("the seat is free again once the file has expired, or when an admin frees it", async () => {
  const l = await make();
  await file(l.key, "pc-1");
  await s.db.prepare("UPDATE activations SET offline_until = ? WHERE license_id = ?").bind(NOW - 1, l.id).run();
  assert.equal((await portal("deactivate", { key: l.key, machine_id: "pc-1" })).status, 200);

  await file(l.key, "pc-2");
  assert.equal((await s.admin(`/${l.id}/activations?machine_id=pc-2`, "DELETE")).status, 200);
  assert.equal((await file(l.key, "pc-3")).status, 200);
});

test("a file made by an admin also holds the machine's seat", async () => {
  const l = await make();
  await api("activate", l.key, "pc-1");
  await s.admin(`/${l.id}/offline-file`, "POST", { machine_id: "pc-1" });
  assert.equal((await api("deactivate", l.key, "pc-1")).json.error, "offline_locked");
});

test("an AI app can't free a machine that has an offline file", async () => {
  const l = await make();
  await file(l.key, "pc-1");
  const { token } = (await s.ai("/tokens", "POST", { name: "t", can_write: true })).json;
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(s.url + "/mcp"), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const r = await client.callTool({ name: "free_machine", arguments: { license_id: l.id, machine_id: "pc-1" } });
  await client.close();
  assert.equal(r.isError, true);
  assert.equal((await seats(l.key)).length, 1);
});

test("customers can't get a license that works on any machine", async () => {
  const l = await make();
  for (const m of ["*", " * "]) {
    assert.equal((await file(l.key, m)).status, 400);
    assert.equal((await api("activate", l.key, m)).status, 400);
    assert.equal((await api("refresh", l.key, m)).status, 400);
  }
  assert.equal((await seats(l.key)).length, 0);
  const trials = await start({ bindings: { TRIAL_DAYS: "7" } });
  try {
    assert.equal((await trials.send("/v1/trial", "POST", { product: "app", machine_id: "*" })).status, 400);
    assert.equal((await trials.send("/v1/trial", "POST", { product: "app", machine_id: "pc" })).status, 201);
  } finally { await trials.stop(); }
  // An admin still can.
  const any = await s.admin(`/${l.id}/offline-file`, "POST", {});
  assert.ok(await verify(any.json.license_file, { publicKey: s.publicKey, product: "app", machineId: "whatever" }));
});

test("a sub-key's offline file follows its team license", async () => {
  const expires_at = NOW + 30 * DAY;
  const team = await make({ max_machines: 3, expires_at });
  const sub = (await portal("subkeys", { key: team.key })).json;

  await s.admin(`/${team.id}`, "PATCH", { suspended: true });
  assert.equal((await file(sub.key, "pc-1")).json.error, "suspended");
  await s.admin(`/${team.id}`, "PATCH", { suspended: false });

  await s.db.prepare("UPDATE licenses SET paid = 0 WHERE id = ?").bind(team.id).run();
  assert.equal((await file(sub.key, "pc-1")).json.error, "not_paid");
  await s.db.prepare("UPDATE licenses SET paid = 1 WHERE id = ?").bind(team.id).run();

  const ok = await file(sub.key, "pc-1");
  assert.equal(ok.json.expires_at, expires_at, "it ends with the team license, not in 10 years");
  assert.equal((await s.admin(`/${sub.id}/offline-file`, "POST", {})).json.expires_at, expires_at);

  await s.admin(`/${team.id}`, "PATCH", { expires_at: NOW - 1 });
  assert.equal((await file(sub.key, "pc-1")).json.error, "expired");
});

test("sub-keys can't be recycled or stacked to get extra files", async () => {
  const team = await make({ max_machines: 2 });
  const [a, b] = [(await portal("subkeys", { key: team.key })).json, (await portal("subkeys", { key: team.key })).json];
  assert.equal((await file(a.key, "pc-1")).status, 200);
  assert.equal((await portal("subkeys/revoke", { key: team.key, subkey_id: a.id })).json.error, "offline_locked");
  assert.equal((await file(team.key, "pc-3")).json.error, "limit_reached", "sub-keys use up the team's seats");
  assert.equal((await portal("subkeys/revoke", { key: team.key, subkey_id: b.id })).status, 200, "an unused one can be revoked");
  assert.equal((await portal("subkeys/revoke", { key: team.key, subkey_id: b.id })).status, 404);
});

test("simultaneous requests can't exceed the seats", async () => {
  const team = await make({ max_machines: 3 });
  const subs = await Promise.all(Array.from({ length: 8 }, () => portal("subkeys", { key: team.key })));
  assert.equal(subs.filter((r) => r.status === 201).length, 3);
  const l = await make({ max_machines: 2 });
  const files = await Promise.all(Array.from({ length: 8 }, (_, i) => file(l.key, "pc-" + i)));
  assert.equal(files.filter((r) => r.status === 200).length, 2);
});

test("updating keeps the seats of files that were already downloaded", () => {
  const db = new DatabaseSync(":memory:");
  const run = (f) => db.exec(readFileSync("migrations/" + f, "utf8"));
  for (const f of ["0001_init.sql", "0002_ai_access.sql", "0003_licensing_methods.sql", "0004_platform_features.sql", "0005_ecosystem_upgrades.sql", "0006_vouchers_suites_ops.sql"]) run(f);
  db.exec(`INSERT INTO licenses (id, key_hash, source_id, product, mode, expires_at) VALUES
    (1, 'a', 'a', 'app', 'offline', NULL), (2, 'b', 'b', 'app', 'offline', 5000), (3, 'c', 'c', 'app', 'node_locked', NULL);
    INSERT INTO activations (license_id, machine_id, name, last_seen) VALUES
    (1, 'file', 'Offline machine', 1000), (1, 'online', 'Mac', 1000), (2, 'file', 'Offline machine', 1000), (3, 'pc', 'Offline machine', 1000);`);
  run("0007_offline_seats.sql");
  const got = db.prepare("SELECT license_id AS l, machine_id AS m, offline_until AS u FROM activations ORDER BY l, m").all().map((r) => [r.l, r.m, r.u]);
  assert.deepEqual(got, [[1, "file", 1000 + 3650 * DAY], [1, "online", null], [2, "file", 5000], [3, "pc", null]]);
});
