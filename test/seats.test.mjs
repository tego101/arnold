// Seat limits hold however an app signs in, and only the buyer can pick up a key.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { start } from "./server.mjs";

let s;
before(async () => { s = await start({ bindings: { GITHUB_SPONSORS_WEBHOOK_SECRET: "gh" } }); });
after(() => s.stop());

const make = async (body) => (await s.admin("", "POST", { product: "app", ...body })).json;
const post = (path, body) => s.send("/v1/" + path, "POST", { product: "app", ...body });
const claims = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
const minutes = (token) => { const c = claims(token); return (c.exp - c.iat) / 60; };
const device = async (key, machine_id) => {
  const { user_code, device_code } = (await post("device/start", { machine_id })).json;
  return { approve: await post("device/approve", { user_code, key }), device_code };
};

test('device sign-in refuses "*", which would work on every computer', async () => {
  const r = await post("device/start", { machine_id: "*" });
  assert.equal(r.status, 400);
  assert.equal(r.json.device_code, undefined);
});

test("device sign-in uses up an active day, once", async () => {
  const { key, id } = await make({ max_machines: 2, active_days_total: 1 });
  const used = async () => (await s.db.prepare("SELECT active_days_used n FROM licenses WHERE id = ?").bind(id).first()).n;
  assert.equal((await device(key, "a")).approve.status, 200);
  assert.equal(await used(), 1);
  assert.equal((await device(key, "b")).approve.status, 200);
  assert.equal(await used(), 1);
  await s.db.prepare("UPDATE licenses SET last_active_day = '2020-01-01' WHERE id = ?").bind(id).run();
  assert.equal((await device(key, "a")).approve.json.error, "active_days_exhausted");
});

test("device sign-in follows the seat and swap limits", async () => {
  const one = await make({ max_machines: 1 });
  assert.equal((await device(one.key, "a")).approve.status, 200);
  assert.equal((await device(one.key, "b")).approve.json.error, "limit_reached");
  const swaps = await make({ max_machines: 1, max_swaps_per_month: 1 });
  await post("activate", { key: swaps.key, machine_id: "a" });
  await post("deactivate", { key: swaps.key, machine_id: "a" });
  assert.equal((await device(swaps.key, "b")).approve.json.error, "swap_limit_reached");
});

test("a machine with a working offline file can't be replaced", async () => {
  const { key } = await make({ max_machines: 1, mode: "offline" });
  assert.equal((await post("portal/offline-file", { key, machine_id: "old" })).status, 200);
  const r = await post("activate", { key, machine_id: "new", replace_machine_id: "old" });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, "offline_locked");
  assert.equal((await post("refresh", { key, machine_id: "old" })).status, 200);
});

test("a burst seat stays short and never becomes an extra full seat", async () => {
  const { key } = await make({ max_machines: 1, burst_seats: 2 });
  await post("activate", { key, machine_id: "main" });
  const burst = await post("activate", { key, machine_id: "ci", burst: true });
  assert.equal(minutes(burst.json.token), 5);
  assert.equal((await post("activate", { key, machine_id: "ci" })).json.error, "limit_reached");
  assert.equal((await device(key, "ci")).approve.json.error, "limit_reached");
  const fresh = await post("refresh", { key, machine_id: "ci" });
  assert.equal(minutes(fresh.json.token), 5);
  assert.equal(claims(fresh.json.token).burst, true);
  assert.ok((await s.db.prepare("SELECT expires_at e FROM activations WHERE machine_id = 'ci'").first()).e);

  // With a seat free, the same machine can take it, and its burst seat is given back.
  await post("deactivate", { key, machine_id: "main" });
  assert.ok(minutes((await post("activate", { key, machine_id: "ci" })).json.token) > 1000);
  assert.equal((await post("activate", { key, machine_id: "main" })).json.error, "limit_reached");
  // Asking for a burst seat doesn't cost a machine the full seat it already has.
  await post("activate", { key, machine_id: "ci", burst: true });
  assert.ok(minutes((await post("refresh", { key, machine_id: "ci" })).json.token) > 1000);

  const off = await make({ max_machines: 1, burst_seats: 1, mode: "offline" });
  await post("activate", { key: off.key, machine_id: "main" });
  await post("activate", { key: off.key, machine_id: "ci", burst: true });
  assert.equal((await post("portal/offline-file", { key: off.key, machine_id: "ci" })).json.error, "limit_reached");
});

test("a sponsor's key can't be picked up with their public username and email", async () => {
  const body = JSON.stringify({ action: "created", sponsorship: { sponsor: { login: "octocat" }, tier: { name: "Gold" } } });
  const sig = "sha256=" + createHmac("sha256", "gh").update(body).digest("hex");
  assert.equal((await fetch(s.url + "/webhook/github-sponsors", { method: "POST", body, headers: { "x-hub-signature-256": sig } })).status, 200);
  const row = await s.db.prepare("SELECT email FROM licenses WHERE source_id = 'github:octocat'").first();
  assert.equal(row.email, null);
  for (const email of ["octocat@users.noreply.github.com", "octo@gh.com"]) {
    await s.db.prepare("UPDATE licenses SET email = ? WHERE source_id = 'github:octocat'").bind(email).run();
    assert.notEqual((await post("claim", { provider: "github_sponsors", order_id: "octocat", email })).status, 200);
  }
});

test("the claim and device pages follow PORTAL and Turnstile", async () => {
  const off = await start({ bindings: { PORTAL: "off" } });
  const human = await start({ bindings: { TURNSTILE_SECRET_KEY: "x", TURNSTILE_SITE_KEY: "site_1" } });
  try {
    for (const p of ["/claim", "/device"]) {
      assert.equal((await off.send(p)).status, 404);
      assert.equal((await s.send(p)).status, 200);
    }
    const page = await human.send("/claim");
    assert.match(page.text, /sitekey: "site_1", action: "claim"/);
    assert.match(page.headers.get("content-security-policy"), /frame-src https:\/\/challenges\.cloudflare\.com/);
    const claim = (turnstile_token) => human.send("/v1/claim", "POST", { provider: "polar", order_id: "x", email: "a@b.co", turnstile_token });
    assert.equal((await claim()).json.error, "turnstile_failed");
    assert.equal((await claim("good-redeem-1")).json.error, "turnstile_failed");
    assert.equal((await claim("good-claim-1")).status, 404);
  } finally { await Promise.all([off.stop(), human.stop()]); }
});
